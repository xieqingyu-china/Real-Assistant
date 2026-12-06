const { createServer } = require('node:http')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { fetchProvider } = require('./providers.cjs')

function outputText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content.flatMap(part => {
    if (typeof part.text === 'string') return [part.text]
    if (part.type === 'input_image' && part.image_url) {
      return [{ type: 'image_url', image_url: { url: part.image_url } }]
    }
    return []
  })
}

function chatRequest(request, replay) {
  const messages = request.instructions ? [{ role: 'system', content: request.instructions }] : []
  const items = typeof request.input === 'string' ? [{ role: 'user', content: request.input }] : request.input || []
  for (const item of items) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      let message = messages.at(-1)
      if (message?.role !== 'assistant') {
        message = { role: 'assistant', content: null }
        messages.push(message)
      }
      const saved = replay.get(item.call_id)
      if (saved?.reasoning) message.reasoning_content = saved.reasoning
      if (saved?.reasoningDetails) message.reasoning_details = saved.reasoningDetails
      message.tool_calls ??= []
      message.tool_calls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments ?? JSON.stringify({ input: item.input }) },
        ...(saved?.extraContent ? { extra_content: saved.extraContent } : {})
      })
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const output = outputText(item.output)
      messages.push({ role: 'tool', tool_call_id: item.call_id,
        content: Array.isArray(output) ? output.filter(part => typeof part === 'string').join('\n') : output })
    } else if (item.type === 'message' || item.role) {
      const role = item.role === 'developer' ? 'system' : item.role
      const content = outputText(item.content)
      const saved = replay.get(item.id) || (role === 'assistant' && replay.get(JSON.stringify(content)))
      messages.push({ role,
        content: !Array.isArray(content) ? content : content.every(part => typeof part === 'string')
          ? content.join('\n') : content.map(part => typeof part === 'string' ? { type: 'text', text: part } : part),
        ...(saved?.reasoning ? { reasoning_content: saved.reasoning } : {}),
        ...(saved?.reasoningDetails ? { reasoning_details: saved.reasoningDetails } : {})
      })
    }
  }
  const tools = (request.tools || []).flatMap(tool => {
    if (tool.type === 'function' && !tool.defer_loading) {
      const { name, description, parameters } = tool
      return [{ type: 'function', function: { name, description, parameters } }]
    }
    if (tool.type === 'custom') {
      const format = tool.format?.syntax === 'lark' ? '' : tool.format?.definition
      return [{ type: 'function', function: {
        name: tool.name,
        description: [tool.description, format].filter(Boolean).join('\n'),
        parameters: { type: 'object', properties: { input: { type: 'string', description: 'The original tool input as plain text.' } },
          required: ['input'], additionalProperties: false }
      } }]
    }
    return []
  })
  const merged = []
  for (const message of messages) {
    const previous = merged.at(-1)
    if (message.role === 'system' && previous?.role === 'system' &&
        typeof previous.content === 'string' && typeof message.content === 'string') {
      previous.content += `\n\n${message.content}`
    } else {
      merged.push(message)
    }
  }
  const body = { model: request.model, messages: merged, stream: true }
  if (tools.length) {
    body.tools = tools
    if (typeof request.tool_choice === 'string') body.tool_choice = request.tool_choice
    else if (['function', 'custom'].includes(request.tool_choice?.type)) {
      body.tool_choice = { type: 'function', function: { name: request.tool_choice.name } }
    }
  }
  if (request.text?.format?.type === 'json_schema') {
    const { name, schema, strict } = request.text.format
    body.response_format = { type: 'json_schema', json_schema: { name, schema, strict } }
  }
  return body
}

async function* chatChunks(response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    yield await response.json()
    return
  }
  let buffer = ''
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    let match
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const data = buffer.slice(0, match.index).split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n')
      buffer = buffer.slice(match.index + match[0].length)
      if (data === '[DONE]') return
      if (data) yield JSON.parse(data)
    }
  }
}

async function translateChat(upstream, request, replay, client) {
  const id = `resp_${randomUUID()}`
  const details = { id, object: 'response', model: request.model, created_at: Math.floor(Date.now() / 1000) }
  const output = []
  let sequence = 0
  let usage = null
  const send = (type, fields) => client.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`)
  const response = (status, extra = {}) => ({ ...details, status, output, usage, ...extra })
  const remember = (key, data) => {
    replay.set(key, data)
    if (replay.size > 512) replay.delete(replay.keys().next().value)
  }
  client.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  send('response.created', { response: response('in_progress') })
  let message
  let text = ''
  let reasoning = ''
  const reasoningDetails = []
  const calls = new Map()
  let finished
  try {
    for await (const chunk of chatChunks(upstream)) {
      if (chunk.error || chunk.base_resp?.status_code) throw new Error('厂商拒绝了模型或工具请求。')
      if (chunk.usage) {
        const { prompt_tokens = 0, completion_tokens = 0, total_tokens = 0 } = chunk.usage
        usage = { input_tokens: prompt_tokens, output_tokens: completion_tokens, total_tokens }
      }
      const choice = chunk.choices?.[0]
      if (!choice) continue
      const delta = choice.delta || choice.message || {}
      if (choice.finish_reason) finished = choice.finish_reason
      reasoning += delta.reasoning_content || delta.reasoning || ''
      if (Array.isArray(delta.reasoning_details)) reasoningDetails.push(...delta.reasoning_details)
      const part = Array.isArray(delta.content)
        ? delta.content.filter(part => part.type === 'text').map(part => part.text).join('')
        : delta.content || delta.refusal
      if (typeof part === 'string' && part) {
        if (!message) {
          message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [], status: 'in_progress' }
          output.push(message)
          send('response.output_item.added', { output_index: 0, item: message })
          send('response.content_part.added', { output_index: 0, item_id: message.id, content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] } })
        }
        text += part
        send('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: part, logprobs: [] })
      }
      for (const [index, part] of (delta.tool_calls || []).entries()) {
        const key = part.index ?? index
        const call = calls.get(key) || { id: null, name: '', arguments: '' }
        call.id = part.id || call.id
        call.name += part.function?.name || ''
        call.arguments += part.function?.arguments || ''
        call.extraContent = part.extra_content || call.extraContent
        calls.set(key, call)
      }
    }
    if (!finished) throw new Error('厂商的模型响应未完整结束。')
    if (['length', 'content_filter'].includes(finished)) throw new Error('厂商中止了回复，可能达到输出长度或内容限制。')
    if (message) {
      const part = { type: 'output_text', text, annotations: [] }
      message.content = [part]
      message.status = 'completed'
      if (reasoning || reasoningDetails.length) {
        const data = { reasoning, reasoningDetails: reasoningDetails.length ? reasoningDetails : undefined }
        remember(message.id, data)
        remember(JSON.stringify([text]), data)
      }
      send('response.output_text.done', { output_index: 0, item_id: message.id, content_index: 0, text, logprobs: [] })
      send('response.content_part.done', { output_index: 0, item_id: message.id, content_index: 0, part })
      send('response.output_item.done', { output_index: 0, item: message })
    }
    for (const call of calls.values()) {
      let args
      try { args = JSON.parse(call.arguments) } catch { throw new Error('厂商返回了无效的工具参数。') }
      if (!call.name || !args || typeof args !== 'object') throw new Error('厂商返回了不完整的工具调用。')
    }
    for (const call of calls.values()) {
      const custom = request.tools?.some(tool => tool.type === 'custom' && tool.name === call.name)
      const callId = call.id || `call_${randomUUID()}`
      const item = { id: `fc_${randomUUID()}`, type: custom ? 'custom_tool_call' : 'function_call',
        name: call.name, call_id: callId, status: 'completed',
        ...(custom ? { input: JSON.parse(call.arguments).input || '' } : { arguments: call.arguments }) }
      remember(callId, { reasoning, reasoningDetails: reasoningDetails.length ? reasoningDetails : undefined,
        extraContent: call.extraContent })
      const outputIndex = output.push(item) - 1
      send('response.output_item.added', { output_index: outputIndex, item: { ...item, status: 'in_progress' } })
      send('response.output_item.done', { output_index: outputIndex, item })
    }
    if (!output.length) throw new Error('厂商没有返回文本或工具调用。')
    send('response.completed', { response: response('completed') })
  } catch (error) {
    send('response.failed', { response: response('failed', {
      error: { code: 'provider_error', message: error instanceof SyntaxError ? '厂商返回了无法解析的响应。' : error.message }
    }) })
  }
  client.end()
}

async function startModelBridge(profile, fetch) {
  const token = randomUUID()
  const replay = new Map()
  const server = createServer(async (incoming, client) => {
    if (incoming.method !== 'POST' || incoming.url !== `/${token}/responses`) {
      client.writeHead(404).end()
      return
    }
    const controller = new AbortController()
    client.on('close', () => { if (!client.writableEnded) controller.abort() })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)])
    try {
      const chunks = []
      let length = 0
      for await (const part of incoming) {
        length += part.length
        if (length > 32 * 1024 * 1024) throw new Error('模型请求过大。')
        chunks.push(part)
      }
      const request = JSON.parse(Buffer.concat(chunks))
      if (profile.protocol === 'responses') {
        const response = await fetchProvider(fetch, profile, 'responses', request, signal)
        client.writeHead(200, { 'Content-Type': response.headers.get('content-type') || 'text/event-stream' })
        await pipeline(Readable.fromWeb(response.body), client)
      } else {
        const upstream = await fetchProvider(fetch, profile, 'chat/completions', chatRequest(request, replay), signal)
        await translateChat(upstream, request, replay, client)
      }
    } catch (error) {
      if (client.destroyed) return
      if (client.headersSent) client.destroy()
      else client.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: error.message } }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/${token}`,
    reset: () => replay.clear(),
    close: () => { server.close(); server.closeAllConnections() }
  }
}

module.exports = { startModelBridge }
