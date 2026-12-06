const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { once } = require('node:events')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Adb, parseDevices } = require('../src/adb.cjs')
const { Codex } = require('../src/codex.cjs')
const { normalizeProfile, listModels, modelDetails, testModel } = require('../src/providers.cjs')
const { startModelBridge } = require('../src/model-bridge.cjs')

async function stopExecutor(executor, directory) {
  const child = executor.child
  const closed = child && once(child, 'close')
  executor.stop()
  await closed
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

test('distinguishes authorized, unauthorized and offline Android devices', () => {
  assert.deepEqual(parseDevices([
    '* daemon started successfully',
    'List of devices attached',
    'Pixel123   device product:foo model:Pixel_8 device:foo',
    'needs-access    unauthorized',
    'emulator-5554   offline',
    ''
  ].join('\r\n')), [
    { id: 'Pixel123', status: 'device', model: 'Pixel 8' },
    { id: 'needs-access', status: 'unauthorized', model: '' },
    { id: 'emulator-5554', status: 'offline', model: '' }
  ])
})

test('checks Android authorization before running a device command', async () => {
  const adb = new Adb('')
  const calls = []
  adb.run = async args => {
    calls.push(args)
    return args[0] === 'devices' ? 'Ready    device\nNotReady    unauthorized\n' : 'Starting: Intent'
  }
  await assert.rejects(adb.action('NotReady', 'display'), /尚未授权/)
  await adb.action('Ready', 'display')
  assert.deepEqual(calls, [
    ['devices', '-l'],
    ['devices', '-l'],
    ['-s', 'Ready', 'shell', 'am', 'start', '-a', 'android.settings.DISPLAY_SETTINGS']
  ])
})

test('starts the real isolated Codex App Server in full-access mode', { skip: process.platform !== 'win32' }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'real-assistant-test-'))
  const executor = new Codex({ home: path.join(directory, 'codex'), workspace: directory, adb: {} })
  t.after(() => stopExecutor(executor, directory))
  await fs.mkdir(executor.home)
  const account = await executor.call('account/read', { refreshToken: false })
  assert.equal(account.account ?? null, null)
  const thread = await executor.thread('')
  assert.ok(thread)
})

test('normalizes vendor endpoints and uses the entered API key for listing and testing', async () => {
  const profile = { ...normalizeProfile({ provider: 'gemini', protocol: 'chat', baseUrl: 'https://example.test/openai/chat/completions/', model: ' example ' }), apiKey: 'test-key' }
  assert.equal(profile.baseUrl, 'https://example.test/openai')
  assert.throws(() => normalizeProfile({ ...profile, baseUrl: 'https://example.test/v1?secret=owned' }), /查询参数/)
  const fetch = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test-key')
    assert.equal(options.redirect, 'error')
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'example' }, { id: 'example' }] })
    assert.equal(url, 'https://example.test/openai/chat/completions')
    assert.equal(JSON.parse(options.body).model, 'example')
    return Response.json({ choices: [{ message: { content: 'OK' } }] })
  }
  assert.deepEqual((await listModels(fetch, profile)).map(model => model.id), ['example'])
  await testModel(fetch, profile)
})

test('passes native Responses SSE through without modifying vendor output', async t => {
  const vendorOutput = 'event: response.completed\ndata: {"type":"response.completed"}\n\n'
  const bridge = await startModelBridge({ baseUrl: 'https://native.test/v1', protocol: 'responses' }, async (url, options) => {
    assert.equal(url, 'https://native.test/v1/responses')
    assert.deepEqual(JSON.parse(options.body).input, 'hello')
    return new Response(vendorOutput, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  t.after(() => bridge.close())
  const response = await fetch(`${bridge.baseUrl}/responses`, { method: 'POST', body: JSON.stringify({ stream: true, input: 'hello' }) })
  assert.equal(await response.text(), vendorOutput)
})

test('merges Gemini model limits with compatible-list metadata and exact catalog matches', async () => {
  const profile = { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', protocol: 'chat', apiKey: 'fixture-only' }
  const fetch = async (url, options) => {
    const target = String(url)
    if (target === 'https://models.dev/api.json') {
      assert.equal(options.headers.Authorization, undefined)
      assert.equal(options.headers['x-goog-api-key'], undefined)
      return Response.json({ google: { models: {
        'gemini-example': { id: 'gemini-example', name: 'Catalog name', limit: { input: 400, context: 600 },
          modalities: { input: ['text', 'image'], output: ['text'] } },
        unlisted: { id: 'unlisted', name: 'Unlisted Model' }
      } } })
    }
    if (target.includes('/openai/')) return Response.json({ data: [{ id: 'gemini-example' }, { id: 'other' }] })
    assert.equal(options.headers['x-goog-api-key'], 'fixture-only')
    return Response.json({ models: [{ name: 'models/gemini-example', displayName: 'Official name',
      inputTokenLimit: 500, outputTokenLimit: 80 }] })
  }
  const [model, other] = await listModels(fetch, profile)
  assert.equal(model.name, 'Official name')
  assert.equal(model.inputLimit, 500)
  assert.equal(model.outputLimit, 80)
  assert.equal(model.context, 600)
  assert.equal(model.multimodal, true)
  assert.equal(model.sources.context, 'models.dev')
  assert.equal(model.sources.inputLimit, '厂商 API')
  assert.equal(other.multimodal, undefined)
})

test('reads model details from the configured Ollama server without a public catalog', async () => {
  const profile = { provider: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'vision-example' }
  const record = await modelDetails(async (url, options) => {
    assert.equal(String(url), 'http://localhost:11434/api/show')
    assert.equal(JSON.parse(options.body).model, profile.model)
    return Response.json({ capabilities: ['completion', 'vision'], model_info: {
      'general.name': 'Vision Example', 'general.architecture': 'example', 'example.context_length': 10000
    } })
  }, profile)
  assert.equal(record.context, 10000)
  assert.equal(record.multimodal, true)
  assert.equal(record.tools, false)
  assert.equal(record.outputLimit, undefined)
})

test('real Codex executes a Chat Completions tool call and sends its output back', { skip: process.platform !== 'win32' }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'real-assistant-bridge-'))
  const codex = new Codex({ home: directory, workspace: directory, adb: {} })
  let requests = 0
  let toolResult
  let receivedPersona = false
  const bridge = await startModelBridge({ baseUrl: 'https://bridge.test/v1', protocol: 'chat', apiKey: 'fixture' }, async (url, options) => {
    const request = JSON.parse(options.body)
    const tool = request.tools.find(tool => tool.function.name === 'exec_command')
    if (url !== 'https://bridge.test/v1/chat/completions' || !tool) return new Response(null, { status: 404 })
    const first = ++requests === 1
    if (first) receivedPersona = request.messages.some(message => message.role === 'system' && String(message.content).includes('你叫小真'))
    if (!first) toolResult = request.messages.find(message => message.role === 'tool')
    const deltas = first
      ? [
          { delta: { reasoning_content: 'Run a harmless test.', tool_calls: [
            { index: 0, id: 'fixture-call', function: { name: 'exec_command', arguments: '{"cmd":' } }
          ] } },
          { delta: { tool_calls: [{ index: 0, function: { arguments: '"Write-Output RA_TOOL_FIXTURE"}' } }] }, finish_reason: 'tool_calls' }
        ]
      : [{ delta: { content: 'Tool run verified' }, finish_reason: 'stop' }]
    return new Response(deltas.map(delta => `data: ${JSON.stringify({ choices: [delta] })}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  t.after(async () => {
    bridge.close()
    await stopExecutor(codex, directory)
  })
  codex.modelBaseUrl = bridge.baseUrl
  const threadId = await codex.thread('fixture-model')
  const done = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Codex bridge test timed out')), 12000)
    codex.on('notification', (method, params) => {
      if (method !== 'turn/completed') return
      clearTimeout(timeout)
      resolve(params.turn)
    })
  })
  await codex.call('turn/start', { threadId, input: [{ type: 'text', text: 'Test a tool call', text_elements: [] }] })
  const turn = await done
  assert.equal(turn.status, 'completed', turn.error?.message)
  assert.equal(requests, 2)
  assert.ok(receivedPersona, 'The provider must receive the built-in assistant identity')
  assert.equal(toolResult?.tool_call_id, 'fixture-call')
  assert.match(toolResult.content, /RA_TOOL_FIXTURE/)
  assert.ok(turn.items.some(item => item.text === 'Tool run verified'))
})
