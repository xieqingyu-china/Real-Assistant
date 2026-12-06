const { modelRecord, fillModel, enrichModels, geminiModels, ollamaModel } = require('./model-metadata.cjs')

const providerIcons = {
  chatgpt: 'openai', openai: 'openai', deepseek: 'deepseek-color', 'minimax-cn': 'minimax-color',
  minimax: 'minimax-color', 'kimi-cn': 'kimi-color', kimi: 'kimi-color', gemini: 'gemini-color', qwen: 'qwen-color',
  glm: 'zhipu-color', doubao: 'doubao-color', grok: 'grok', mistral: 'mistral-color', groq: 'groq',
  siliconflow: 'siliconcloud-color', openrouter: 'openrouter-color', ollama: 'ollama'
}

const providers = [
  { id: 'chatgpt', name: 'ChatGPT 账号' },
  { id: 'openai', name: 'OpenAI / GPT', baseUrl: 'https://api.openai.com/v1', protocol: 'responses', models: ['gpt-6.2-astra'] },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', protocol: 'responses', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  { id: 'minimax-cn', name: 'MiniMax（中国）', baseUrl: 'https://api.minimax.cn/v1', protocol: 'chat', models: ['MiniMax-M4', 'MiniMax-M3.1-Flash'] },
  { id: 'minimax', name: 'MiniMax（国际）', baseUrl: 'https://api.minimax.io/v1', protocol: 'chat', models: ['MiniMax-M4', 'MiniMax-M3.1-Flash'] },
  { id: 'kimi-cn', name: 'Kimi / 月之暗面（中国）', baseUrl: 'https://api.moonshot.cn/v1', protocol: 'responses', models: ['kimi-k3.1-pro'] },
  { id: 'kimi', name: 'Kimi / Moonshot（国际）', baseUrl: 'https://api.moonshot.ai/v1', protocol: 'responses', models: ['kimi-k3.1-pro'] },
  { id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', protocol: 'chat', models: ['gemini-4-hydrogen'] },
  { id: 'qwen', name: '通义千问 / 阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'chat', models: ['qwen-plus'] },
  { id: 'glm', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'chat', models: [] },
  { id: 'doubao', name: '豆包 / 火山方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', protocol: 'responses', models: [] },
  { id: 'grok', name: 'Grok / xAI', baseUrl: 'https://api.x.ai/v1', protocol: 'responses', models: [] },
  { id: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', protocol: 'chat', models: ['mistral-small-latest'] },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', protocol: 'chat', models: ['openai/gpt-oss-20b'] },
  { id: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', protocol: 'chat', models: [] },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', protocol: 'chat', models: [] },
  { id: 'ollama', name: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434/v1', protocol: 'chat', models: [] },
  { id: 'custom', name: '自定义兼容接口', baseUrl: '', protocol: 'chat', models: [] }
].map(provider => ({ ...provider, icon: providerIcons[provider.id], search: ({
  openai: 'GPT', gemini: '谷歌', deepseek: '深度求索', 'minimax-cn': '稀宇', minimax: '稀宇',
  qwen: 'Qwen Alibaba DashScope', doubao: 'Doubao Volcengine', glm: 'Zhipu Z.ai', siliconflow: 'SiliconFlow SiliconCloud'
})[provider.id] }))

function normalizeProfile(input) {
  const provider = providers.find(entry => entry.id === input?.provider && entry.protocol)
  if (!provider) throw new Error('请选择 API 厂商。')
  const raw = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : ''
  let url
  try { url = new URL(raw) } catch { throw new Error('请输入完整的 Base URL。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      raw.length > 2048) throw new Error('Base URL 应为 HTTP(S) 地址，且不包含账号、查询参数或锚点。')
  if (!['responses', 'chat'].includes(input.protocol)) throw new Error('请选择接口协议。')
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses|models)$/, '')
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (model.length > 256 || /[\r\n\0]/.test(model)) throw new Error('模型 ID 格式无效。')
  return { provider: provider.id, baseUrl: `${url.origin}${path}`, protocol: input.protocol, model }
}

function apiError(status) {
  const statusMessages = {
    401: 'API Key 无效或不属于此接口',
    403: '当前账号无权访问此接口或模型',
    404: '找不到接口或模型，请检查 Base URL、协议和模型 ID',
    429: '请求受限，请检查额度或稍后重试'
  }
  return new Error(`${statusMessages[status] || '厂商 API 请求失败'}（HTTP ${status}）。`)
}

async function fetchProvider(fetch, profile, endpoint, body, signal) {
  const headers = { Accept: body?.stream ? 'text/event-stream' : 'application/json' }
  if (profile.apiKey) headers.Authorization = `Bearer ${profile.apiKey}`
  const options = { headers, redirect: 'error', signal }
  if (body) {
    options.method = 'POST'
    headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  let response
  try { response = await fetch(`${profile.baseUrl}/${endpoint}`, options) }
  catch (error) {
    if (signal.aborted) throw new Error('连接超时或已取消。')
    throw new Error('无法连接厂商，请检查网络和 Base URL。')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw apiError(response.status)
  }
  return response
}

async function listModels(fetch, profile) {
  const provider = providers.find(entry => entry.id === profile.provider)
  const canonical = provider?.baseUrl === profile.baseUrl
  const signal = AbortSignal.timeout(12000)
  const native = canonical && provider.id === 'gemini' && profile.apiKey
    ? geminiModels(fetch, profile.apiKey, signal).catch(() => []) : Promise.resolve([])
  const standard = fetchProvider(fetch, profile, 'models', null, signal).then(async response => {
    const data = await response.json().catch(() => null)
    if (!Array.isArray(data?.data)) throw new Error('厂商未返回标准模型列表，请手动输入模型 ID。')
    return data.data.map(model => modelRecord(model)).filter(Boolean)
  })
  const [compatible, extra] = await Promise.allSettled([standard, native])
  if (compatible.status === 'rejected' && !extra.value?.length) throw compatible.reason
  const nativeById = new Map(extra.value?.map(record => [record.id, record]))
  const records = compatible.status === 'fulfilled' ? compatible.value.map(record => fillModel(record, nativeById.get(record.id))) :
    extra.value
  const unique = [...new Map(records.map(record => [record.id, record])).values()].sort((a, b) => a.id.localeCompare(b.id))
  return canonical ? enrichModels(fetch, profile.provider, unique) : unique
}

async function modelDetails(fetch, profile) {
  if (!profile.model) return null
  const signal = AbortSignal.timeout(7000)
  let record = modelRecord({ id: profile.model })
  const result = profile.provider === 'ollama' && profile.baseUrl.endsWith('/v1')
    ? ollamaModel(fetch, profile, signal)
    : fetchProvider(fetch, profile, `models/${encodeURIComponent(profile.model)}`, null, signal)
      .then(response => response.json()).then(data => modelRecord({ ...data, id: profile.model }))
  record = fillModel(record, await result.catch(() => null))
  const provider = providers.find(entry => entry.id === profile.provider)
  if (provider?.baseUrl !== profile.baseUrl) return record
  return (await enrichModels(fetch, profile.provider, [record]))[0]
}

async function testModel(fetch, profile) {
  if (!profile.model) throw new Error('请先输入模型 ID。')
  const native = profile.protocol === 'responses'
  const response = await fetchProvider(fetch, profile, native ? 'responses' : 'chat/completions',
    native ? { model: profile.model, input: 'Reply with OK.', store: false } :
      { model: profile.model, messages: [{ role: 'user', content: 'Reply with OK.' }] },
    AbortSignal.timeout(45000))
  const json = await response.json().catch(() => null)
  const valid = native ? json?.status === 'completed' : json?.choices?.[0]?.message
  if (!valid) throw new Error('厂商未返回有效回复，请检查模型 ID 和协议。')
}

module.exports = { providers, normalizeProfile, fetchProvider, listModels, modelDetails, testModel }
