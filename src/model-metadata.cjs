const origins = {
  openai: 'openai', chatgpt: 'openai', deepseek: 'deepseek', minimax: 'minimax', 'minimax-cn': 'minimax-cn',
  kimi: 'moonshotai', 'kimi-cn': 'moonshotai-cn', gemini: 'google', qwen: 'alibaba-cn',
  glm: 'zhipuai', doubao: 'volcengine', grok: 'xai', mistral: 'mistral', groq: 'groq',
  siliconflow: 'siliconflow-cn', openrouter: 'openrouter'
}
const modalities = new Set(['text', 'image', 'audio', 'video', 'file', 'pdf', 'image_url'])
let publicCatalog

function count(...values) {
  return values.find(value => Number.isSafeInteger(value) && value > 0)
}

function inputs(value) {
  const entries = typeof value === 'string' ? value.split(/[+, ]+/) : value
  if (!Array.isArray(entries)) return undefined
  const normalized = entries.map(entry => typeof entry === 'string' ? entry.toLowerCase() : '')
    .filter(entry => modalities.has(entry)).map(entry => entry === 'image_url' ? 'image' : entry)
  return normalized.length ? [...new Set(normalized)] : undefined
}

function modelRecord(model, source = '厂商 API') {
  if (!model || typeof model !== 'object') return null
  const id = typeof model.id === 'string' && model.id.trim()
  if (!id || id.length > 256 || /[\r\n\0]/.test(id)) return null
  const name = [model.display_name, model.displayName, model.name].find(value => typeof value === 'string' && value.trim())
  const [architectureInput, architectureOutput] = typeof model.architecture?.modality === 'string' ?
    model.architecture.modality.split('->') : []
  const input = inputs(model.input_modalities ?? model.inputModalities ?? model.architecture?.input_modalities ??
    model.modalities?.input ?? architectureInput)
  const output = inputs(model.output_modalities ?? model.outputModalities ?? model.architecture?.output_modalities ??
    model.modalities?.output ?? architectureOutput)
  const values = {
    name: name?.trim().slice(0, 256),
    context: count(model.context_length, model.context_window, model.context_window_tokens, model.max_context_length, model.limit?.context),
    inputLimit: count(model.inputTokenLimit, model.input_token_limit, model.max_input_tokens, model.limit?.input),
    outputLimit: count(model.outputTokenLimit, model.output_token_limit, model.max_output_tokens, model.max_completion_tokens,
      model.top_provider?.max_completion_tokens, model.limit?.output),
    input,
    output,
    multimodal: typeof model.multimodal === 'boolean' ? model.multimodal :
      typeof model.capabilities?.vision === 'boolean' && model.capabilities.vision ? true :
        input ? input.some(mode => mode !== 'text') : undefined,
    tools: [model.tool_call, model.supports_tools, model.capabilities?.tool_call, model.capabilities?.function_calling,
      Array.isArray(model.supported_parameters) ? model.supported_parameters.includes('tools') : undefined]
      .find(value => typeof value === 'boolean')
  }
  const sources = {}
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) sources[key] = source
  }
  return { id, ...values, sources }
}

function fillModel(primary, supplement) {
  if (!supplement) return primary
  const result = { ...primary, sources: { ...primary.sources } }
  for (const key of Object.keys(supplement.sources)) {
    if (result[key] !== undefined) continue
    result[key] = supplement[key]
    result.sources[key] = supplement.sources[key]
  }
  return result
}

async function loadCatalog(fetch) {
  const now = Date.now()
  if (publicCatalog && now < publicCatalog.expires) return publicCatalog.result
  const result = Promise.resolve().then(() => fetch('https://models.dev/api.json', {
    headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4500)
  })).then(response => response.ok ? response.json() : null).catch(() => null)
  publicCatalog = { result, expires: now + 3600000 }
  if (!(await result) && publicCatalog?.result === result) publicCatalog = undefined
  return result
}

async function enrichModels(fetch, provider, records) {
  if (!Object.hasOwn(origins, provider) || !records.length) return records
  const catalog = (await loadCatalog(fetch))?.[origins[provider]]?.models
  if (!catalog) return records
  return records.map(record => {
    if (!Object.hasOwn(catalog, record.id)) return record
    return fillModel(record, modelRecord({ ...catalog[record.id], id: record.id }, 'models.dev'))
  })
}

async function geminiModels(fetch, apiKey, signal) {
  const records = []
  let next
  do {
    const url = new URL('https://generativelanguage.googleapis.com/v1beta/models')
    url.searchParams.set('pageSize', '1000')
    if (next) url.searchParams.set('pageToken', next)
    const response = await fetch(url, {
      headers: { 'x-goog-api-key': apiKey }, credentials: 'omit', redirect: 'error', signal
    })
    if (!response.ok) throw new Error('Gemini 模型信息不可用。')
    const data = await response.json()
    for (const model of data.models || []) {
      const id = typeof model?.name === 'string' ? model.name.replace(/^models\//, '') : ''
      if (id) records.push(modelRecord({ ...model, id, name: model.displayName }))
    }
    next = data.nextPageToken
  } while (next && records.length < 5000)
  return records.filter(Boolean)
}

async function ollamaModel(fetch, profile, signal) {
  const url = new URL(profile.baseUrl)
  url.pathname = url.pathname.replace(/\/v1$/, '') + '/api/show'
  const headers = { 'Content-Type': 'application/json' }
  if (profile.apiKey) headers.Authorization = `Bearer ${profile.apiKey}`
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify({ model: profile.model }),
    credentials: 'omit', redirect: 'error', signal
  })
  if (!response.ok) return null
  const data = await response.json()
  const architecture = data.model_info?.['general.architecture']
  const capabilities = Array.isArray(data.capabilities) ? data.capabilities : null
  return modelRecord({
    id: profile.model,
    name: data.model_info?.['general.name'],
    context_length: data.model_info?.[`${architecture}.context_length`],
    input_modalities: capabilities ? ['text', ...(capabilities.includes('vision') ? ['image'] : []),
      ...(capabilities.includes('audio') ? ['audio'] : [])] : undefined,
    supports_tools: capabilities?.includes('tools')
  })
}

module.exports = { modelRecord, fillModel, enrichModels, geminiModels, ollamaModel }
