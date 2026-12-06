const api = window.assistant
const $ = id => document.getElementById(id)
const role = new URLSearchParams(location.search).get('role')
const quick = role === 'quick'
const prompt = $('prompt')
let current = {}
let providerBusy = false
let draftProvider = ''
let lastActiveProvider = ''
let matches = []
let highlighted = -1
let modelRecords = new Map()
let modelRequest = 0
let detailsTimer
let listRequest = 0
let loadingModels = false
const tokenFormatter = new Intl.NumberFormat('zh-CN')

for (const element of document.querySelectorAll('[data-icon]')) {
  const img = document.createElement('img')
  img.src = `../../node_modules/lucide-static/icons/${element.dataset.icon}.svg`
  img.className = 'icon'
  img.alt = ''
  element.prepend(img)
}

function action(method, feedback, ...args) {
  return api[method](...args).catch(error => {
    $(feedback).textContent = error.message
  })
}

function showPage(page) {
  if (quick) return
  for (const panel of document.querySelectorAll('[data-view]')) panel.hidden = panel.dataset.view !== page
  for (const button of document.querySelectorAll('[data-page]')) {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }
  if (page === 'chat') prompt.focus()
  if (page === 'models') {
    if (current.providerId === 'chatgpt') void action('connection', 'models-status')
    else if (draftProvider === current.providerId && !modelRecords.size) autoLoadModels()
  }
  if (page === 'android') void checkAdb()
}

function render(state) {
  const first = current.messages !== state.messages && current.messages?.length !== state.messages.length
  current = state
  const scroll = $('dialog')
  const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60
  $('welcome').hidden = state.messages.length > 0
  $('messages').replaceChildren(...state.messages.map(({ role, text }) => {
    const item = document.createElement('div')
    item.className = `message ${role}`
    let end = 0
    for (const match of text.matchAll(/https?:\/\/[^\s<>"）。，、)]+/g)) {
      item.append(text.slice(end, match.index))
      const button = document.createElement('button')
      button.className = 'message-link'
      button.textContent = match[0]
      button.onclick = () => action('open-url', 'notice', match[0])
      item.append(button)
      end = match.index + match[0].length
    }
    item.append(text.slice(end))
    return item
  }))
  if (first || atBottom) scroll.scrollTop = scroll.scrollHeight
  $('notice').textContent = state.notice || state.activity || ''
  $('send').hidden = state.pending
  $('stop').hidden = !state.pending
  $('new').disabled = state.pending
  const status = $('connection-chip')
  const profile = state.profiles[state.providerId]
  status.classList.toggle('connected', Boolean(state.account && state.providerId === 'chatgpt') || Boolean(profile))
  if (profile) {
    status.textContent = `${state.providers.find(provider => provider.id === state.providerId)?.name} · ${profile.model}`
  } else if (state.account) {
    status.textContent = state.models.find(model => model.id === state.selectedModel)?.name || '模型已连接'
  } else if (!status.querySelector('button')) {
    const link = document.createElement('button')
    link.textContent = '连接模型'
    link.onclick = () => quick ? api.main('models') : showPage('models')
    status.replaceChildren(link)
  }
  $('account').textContent = state.login ? '等待浏览器登录' : state.account?.email || (state.account ? 'API Key 已保存' : '尚未连接账号')
  $('login').hidden = Boolean(state.account || state.login)
  $('cancel').hidden = !state.login
  $('logout').hidden = !state.account
  $('model').disabled = state.pending
  const model = $('model')
  const options = [new Option('自动选择', ''), ...state.models.map(item => new Option(item.name || item.id, item.id))]
  if (state.selectedModel && !options.some(option => option.value === state.selectedModel)) {
    options.push(new Option(state.selectedModel, state.selectedModel))
  }
  if (JSON.stringify([...model.options].map(option => [option.value, option.text])) !==
      JSON.stringify(options.map(option => [option.value, option.text]))) model.replaceChildren(...options)
  model.value = state.selectedModel
  if (!draftProvider && state.providers.length) {
    showProvider(state.providerId)
    if (!document.querySelector('[data-view="models"]').hidden) autoLoadModels()
  } else if (lastActiveProvider !== state.providerId && draftProvider !== state.providerId) {
    showProvider(state.providerId)
  }
  lastActiveProvider = state.providerId
  $('active-provider').textContent = `当前使用 ${state.providers.find(entry => entry.id === state.providerId)?.name ?? ''}`
  renderProviderControls()
  renderModelDetails()
}

function setModelSuggestions(models) {
  $('available-models').replaceChildren(...models.slice(0, 3000).map(model => new Option(model.name || model.id, model.id)))
}

function iconSource(provider) {
  return provider.icon ? `../../node_modules/@lobehub/icons-static-svg/icons/${provider.icon}.svg` :
    '../../node_modules/lucide-static/icons/plug.svg'
}

function highlightProvider(index) {
  const search = $('provider-search')
  $('provider-options').children[highlighted]?.classList.remove('highlighted')
  highlighted = index
  const option = $('provider-options').children[index]
  if (option) {
    option.classList.add('highlighted')
    option.scrollIntoView({ block: 'nearest' })
    search.setAttribute('aria-activedescendant', option.id)
  } else {
    search.removeAttribute('aria-activedescendant')
  }
}

function filterProviders() {
  const query = $('provider-search').value.trim().toLowerCase().split(/\s+/)
  matches = current.providers.filter(provider => {
    const keywords = `${provider.name} ${provider.id} ${provider.search || ''}`.toLowerCase()
    return query.every(word => keywords.includes(word))
  })
  $('provider-empty').hidden = Boolean(matches.length)
  $('provider-options').replaceChildren(...matches.map(provider => {
    const option = document.createElement('button')
    option.type = 'button'
    option.tabIndex = -1
    option.id = `provider-option-${provider.id}`
    option.className = 'picker-option'
    option.setAttribute('role', 'option')
    option.setAttribute('aria-selected', provider.id === draftProvider)
    const logo = new Image()
    logo.className = 'provider-logo'
    logo.alt = ''
    logo.src = iconSource(provider)
    option.append(logo, provider.name)
    option.onmousedown = event => event.preventDefault()
    option.onclick = () => chooseProvider(provider.id)
    return option
  }))
  highlightProvider(matches.length ? Math.max(0, matches.findIndex(item => item.id === draftProvider)) : -1)
}

function togglePicker(open, focus = false) {
  $('provider-popover').hidden = !open
  $('provider').setAttribute('aria-expanded', open)
  $('provider-search').setAttribute('aria-expanded', open)
  if (open) {
    $('provider-search').value = ''
    filterProviders()
    $('provider-search').focus()
  } else if (focus) {
    $('provider').focus()
  }
}

function renderProviderControls() {
  $('provider').disabled = providerBusy || current.pending || current.login
  if ($('provider').disabled && !$('provider-popover').hidden) togglePicker(false)
  $('save-provider').disabled = providerBusy || current.pending || current.login
  $('get-models').disabled = providerBusy || loadingModels
  $('test-provider').disabled = providerBusy
  const chatgpt = draftProvider === 'chatgpt'
  for (const id of ['chatgpt-account', 'chatgpt-model']) $(id).hidden = !chatgpt
  $('api-form').hidden = chatgpt
}

function showProvider(id, keepModels = false) {
  const provider = current.providers.find(entry => entry.id === id)
  if (!provider) return
  const saved = current.profiles[id]
  draftProvider = id
  $('provider-logo').src = iconSource(provider)
  $('provider-value').textContent = provider.name
  $('base-url').value = saved?.baseUrl || provider.baseUrl || ''
  $('protocol').value = saved?.protocol || provider.protocol || 'chat'
  $('api-model').value = saved?.model || provider.models?.[0] || ''
  $('api-key').value = ''
  $('api-key').placeholder = saved?.hasKey ? '已保存，留空则保留' : '输入厂商 API Key'
  $('clear-key').checked = false
  $('clear-key-label').hidden = !saved?.hasKey
  const options = keepModels ? [...modelRecords.values()] : []
  clearModelLookup()
  modelRecords = new Map(options.map(model => [model.id, model]))
  setModelSuggestions(options.length ? options : (provider.models || []).map(id => ({ id })))
  if (!keepModels || !options.length) $('details-status').textContent = ''
  renderProviderControls()
  renderModelDetails()
}

async function chooseProvider(id) {
  togglePicker(false, true)
  if (id === draftProvider) return
  $('models-status').textContent = ''
  if (id === 'chatgpt' && current.providerId !== id) {
    try {
      await api['provider-save']({ provider: id })
      await api.connection()
    } catch (error) { $('models-status').textContent = error.message }
    showProvider(current.providerId)
  } else {
    showProvider(id)
    autoLoadModels()
  }
}

function providerDraft() {
  return { provider: draftProvider, baseUrl: $('base-url').value, protocol: $('protocol').value,
    model: $('api-model').value, apiKey: $('api-key').value, clearKey: $('clear-key').checked }
}

function clearModelLookup() {
  modelRequest++
  listRequest++
  clearTimeout(detailsTimer)
  loadingModels = false
  modelRecords.clear()
}

function renderModelDetails() {
  const id = draftProvider === 'chatgpt'
    ? $('model').value || current.models?.find(model => model.default)?.id
    : $('api-model').value.trim()
  const model = draftProvider === 'chatgpt' ? current.models?.find(model => model.id === id) : modelRecords.get(id)
  const text = { text: '文本', image: '图片', audio: '音频', video: '视频', file: '文件', pdf: 'PDF' }
  const tokens = value => value ? `${tokenFormatter.format(value)} tokens` : undefined
  const fields = {
    id,
    name: model?.name,
    context: tokens(model?.context),
    multimodal: model?.multimodal === undefined ? undefined : model.multimodal
      ? `支持${model.input?.length ? ` · ${model.input.map(mode => text[mode]).join('、')}` : ''}` : '仅文本',
    output: model?.output?.map(mode => text[mode]).join('、'),
    inputLimit: tokens(model?.inputLimit),
    outputLimit: tokens(model?.outputLimit),
    tools: model?.tools === undefined ? undefined : model.tools ? '支持' : '不支持'
  }
  for (const [key, value] of Object.entries(fields)) {
    const output = $(`info-${key}`)
    output.textContent = value || (id ? '未提供' : '—')
    output.classList.toggle('unknown', !value)
    if (value && model?.sources?.[key]) {
      const source = document.createElement('small')
      source.textContent = model.sources[key]
      output.append(source)
    }
  }
}

function eligibleForLookup() {
  const provider = current.providers?.find(entry => entry.id === draftProvider)
  if (!provider?.protocol || !$('base-url').value || !$('base-url').validity.valid) return false
  const saved = current.profiles[draftProvider]
  const base = $('base-url').value.trim().replace(/\/+$/, '')
  return Boolean($('api-key').value.trim() || (!($('clear-key').checked) && saved?.hasKey && saved.baseUrl === base) ||
    (['ollama', 'openrouter'].includes(draftProvider) && base === provider.baseUrl))
}

function autoLoadModels() {
  if (eligibleForLookup()) void loadModelList()
}

async function loadModelList() {
  if (providerBusy || loadingModels || !$('base-url').reportValidity()) return
  const ticket = ++listRequest
  const input = providerDraft()
  loadingModels = true
  renderProviderControls()
  $('details-status').textContent = '正在获取模型列表…'
  try {
    const records = await api['provider-models'](input)
    if (ticket !== listRequest) return
    modelRecords = new Map(records.map(model => [model.id, model]))
    setModelSuggestions(records)
    if (!$('api-model').value && records.length === 1) $('api-model').value = records[0].id
    $('details-status').textContent = records.length ? `已获取 ${records.length} 个模型` : '厂商未返回模型'
    renderModelDetails()
    scheduleDetails(true)
  } catch (error) {
    if (ticket !== listRequest) return
    $('details-status').textContent = error.message
    scheduleDetails(true)
  } finally {
    if (ticket === listRequest) {
      loadingModels = false
      renderProviderControls()
    }
  }
}

function scheduleDetails(explicit = false) {
  const ticket = ++modelRequest
  clearTimeout(detailsTimer)
  renderModelDetails()
  if (draftProvider === 'chatgpt' || (!explicit && !eligibleForLookup())) return
  const input = providerDraft()
  if (!input.model.trim()) return
  const existing = modelRecords.get(input.model.trim())
  if (existing?.context && existing?.multimodal !== undefined && existing?.name && existing?.tools !== undefined) return
  detailsTimer = setTimeout(async () => {
    try {
      const details = await api['provider-model-details'](input)
      if (ticket !== modelRequest || !details) return
      const primary = modelRecords.get(details.id)
      if (primary) {
        for (const key of Object.keys(primary.sources)) {
          if (details[key] !== undefined && details.sources[key] !== 'models.dev') continue
          details[key] = primary[key]
          details.sources[key] = primary.sources[key]
        }
      }
      modelRecords.set(details.id, details)
      renderModelDetails()
    } catch {}
  }, 260)
}

async function providerAction(method, progress, complete) {
  if (providerBusy) return
  if (!$('base-url').reportValidity() || (method !== 'provider-models' && !$('api-model').reportValidity())) return
  providerBusy = true
  renderProviderControls()
  $('models-status').textContent = progress
  try { complete(await api[method](providerDraft())) }
  catch (error) { $('models-status').textContent = error.message }
  finally {
    providerBusy = false
    renderProviderControls()
  }
}

function renderAdb(state) {
  $('install-adb').hidden = state.installed
  $('adb-status').textContent = !state.installed ? '尚未安装' : (state.devices.length ? '已安装' : '已安装 · 未检测到设备')
  const labels = { device: '已授权', unauthorized: '请在手机上允许 USB 调试', offline: '设备离线' }
  $('devices').replaceChildren(...state.devices.map(device => {
    const row = document.createElement('div')
    row.className = 'setting-row'
    const info = document.createElement('div')
    const title = document.createElement('h2')
    const description = document.createElement('p')
    title.textContent = device.model || device.id
    description.textContent = labels[device.status] || device.status
    info.append(title, description)
    row.append(info)
    if (device.status === 'device') {
      const controls = document.createElement('div')
      controls.className = 'row-actions'
      for (const [name, label] of [['settings', '打开设置'], ['display', '显示设置'], ['home', '返回桌面']]) {
        const button = document.createElement('button')
        button.className = 'action'
        button.textContent = label
        button.onclick = async () => {
          button.disabled = true
          await api['adb-action'](device.id, name).then(() => {
            $('adb-feedback').textContent = `已执行「${label}」。`
          }).catch(error => { $('adb-feedback').textContent = error.message })
          button.disabled = false
        }
        controls.append(button)
      }
      row.append(controls)
    }
    return row
  }))
}

async function checkAdb() {
  const button = $('refresh-adb')
  button.disabled = true
  $('adb-feedback').textContent = ''
  const result = await action('adb-status', 'adb-feedback')
  if (result) renderAdb(result)
  button.disabled = false
}

function initOrb() {
  document.body.classList.add('orb-body')
  $('orb-view').hidden = false
  const orb = $('orb')
  let drag
  orb.onpointerdown = event => {
    if (event.button !== 0) return
    orb.setPointerCapture(event.pointerId)
    drag = { x: event.screenX, y: event.screenY }
    const start = drag
    void api['orb-position']().then(([x, y]) => { start.origin = [x, y] })
  }
  orb.onpointermove = event => {
    if (!drag?.origin) return
    const dx = event.screenX - drag.x
    const dy = event.screenY - drag.y
    if (Math.hypot(dx, dy) >= 5) drag.moved = true
    if (drag.moved) void api['orb-move'](drag.origin[0] + dx, drag.origin[1] + dy)
  }
  orb.onpointerup = event => {
    if (drag && !drag.moved && Math.hypot(event.screenX - drag.x, event.screenY - drag.y) < 5) void api.quick()
    drag = null
  }
  orb.onpointercancel = () => { drag = null }
  orb.onclick = event => { if (event.detail === 0) void api.quick() }
}

function initApp() {
  document.body.classList.toggle('quick', quick)
  $('app').hidden = false
  showPage('chat')
  api.onState(render)
  api.onPage(showPage)
  api.onFocus(() => prompt.focus())
  void api.state().then(render)
  for (const button of document.querySelectorAll('[data-control]')) {
    button.onclick = () => api['window-control'](button.dataset.control)
  }
  for (const button of document.querySelectorAll('[data-page]')) button.onclick = () => showPage(button.dataset.page)
  for (const button of document.querySelectorAll('[data-action]')) {
    button.onclick = () => action(button.dataset.action, button.dataset.action === 'connection' ? 'models-status' : 'notice')
  }
  for (const button of document.querySelectorAll('[data-prompt]')) {
    button.onclick = () => { prompt.value = button.dataset.prompt; prompt.focus() }
  }
  $('composer').onsubmit = event => {
    event.preventDefault()
    if (!prompt.value.trim() || current.pending) return
    const text = prompt.value
    prompt.value = ''
    void api.send(text).catch(error => {
      if (!prompt.value) prompt.value = text
      $('notice').textContent = error.message
    })
  }
  prompt.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      $('composer').requestSubmit()
    }
  }
  $('new').onclick = () => action('reset', 'notice')
  $('stop').onclick = () => action('stop', 'notice')
  $('expand').onclick = () => api.main()
  $('login').onclick = () => action('chatgpt', 'models-status')
  $('cancel').onclick = () => action('cancel-login', 'models-status')
  $('logout').onclick = () => action('logout', 'models-status')
  $('provider-chevron').src = '../../node_modules/lucide-static/icons/chevron-down.svg'
  $('provider').onclick = () => togglePicker($('provider-popover').hidden, true)
  $('provider').onkeydown = event => {
    if (event.key === 'ArrowDown' && $('provider-popover').hidden) {
      event.preventDefault()
      togglePicker(true)
    }
  }
  $('provider-search').oninput = filterProviders
  $('provider-search').onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      togglePicker(false, true)
    } else if (event.key === 'Tab') {
      togglePicker(false, true)
    } else if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      highlightProvider((highlighted + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
    } else if (event.key === 'Enter' && matches[highlighted]) {
      event.preventDefault()
      void chooseProvider(matches[highlighted].id)
    }
  }
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('.provider-picker') && !$('provider-popover').hidden) togglePicker(false)
  })
  $('base-url').oninput = () => {
    clearModelLookup()
    setModelSuggestions([])
    $('details-status').textContent = ''
    renderProviderControls()
    renderModelDetails()
  }
  $('base-url').onchange = autoLoadModels
  $('api-key').onchange = () => {
    clearModelLookup()
    autoLoadModels()
  }
  $('api-model').oninput = () => scheduleDetails()
  $('api-model').onchange = () => scheduleDetails()
  $('api-form').onsubmit = event => {
    event.preventDefault()
    void providerAction('provider-save', '正在保存…', () => {
      showProvider(draftProvider, true)
      $('models-status').textContent = '已保存，新的对话将使用此模型。'
      if (!modelRecords.size) autoLoadModels()
    })
  }
  $('get-models').onclick = loadModelList
  $('test-provider').onclick = () => {
    void providerAction('provider-test', '正在测试模型连接…', () => {
      $('models-status').textContent = '连接成功，模型已返回测试回复。'
    })
  }
  $('model').onchange = () => {
    renderModelDetails()
    void action('model', 'models-status', $('model').value)
  }
  $('refresh-adb').onclick = checkAdb
  $('install-adb').onclick = async () => {
    const button = $('install-adb')
    button.disabled = true
    $('adb-feedback').textContent = '正在从 Google 下载 Android Platform Tools…'
    const result = await action('adb-install', 'adb-feedback')
    if (result) {
      renderAdb(result)
      $('adb-feedback').textContent = 'ADB 已安装。'
    }
    button.disabled = false
  }
  window.addEventListener('keydown', event => {
    if (quick && event.key === 'Escape') void api['window-control']('hide')
  })
}

if (role === 'orb') initOrb()
else initApp()
