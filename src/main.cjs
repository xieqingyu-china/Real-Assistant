const { app, BrowserWindow, ipcMain, screen, shell, net, safeStorage } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { Adb } = require('./adb.cjs')
const { Codex } = require('./codex.cjs')
const { providers, normalizeProfile, listModels, modelDetails, testModel } = require('./providers.cjs')
const { modelRecord, enrichModels } = require('./model-metadata.cjs')
const { startModelBridge } = require('./model-bridge.cjs')

const windows = {}
let quitting = false
let codex, adb, directory, output, config
let thread = null
let active = null
let login = null
let messages = []
let account = null
let models = []
let notice = ''
let selectedModel = ''
let installingAdb = false
let providerId = 'chatgpt'
let profiles = {}
let modelBridge

function publicProfiles() {
  return Object.fromEntries(Object.entries(profiles).map(([id, { encryptedKey, ...profile }]) =>
    [id, { ...profile, hasKey: Boolean(encryptedKey) }]))
}

function state() {
  return { messages, pending: Boolean(active), activity: active?.activity || '', login: Boolean(login),
    account, models, notice, selectedModel, providerId, providers, profiles: publicProfiles() }
}

function persist(provider, model, savedProfiles) {
  const temporary = `${config}.tmp`
  fs.writeFileSync(temporary, JSON.stringify({ provider, model, profiles: savedProfiles }), 'utf8')
  fs.renameSync(temporary, config)
}

function credential(input, profile) {
  if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const secret = input.apiKey.trim()
    if (secret.length > 4096 || /[\r\n\0]/.test(secret)) throw new Error('API Key 格式无效。')
    return secret
  }
  const saved = profiles[profile.provider]
  if (!input.clearKey && saved?.baseUrl === profile.baseUrl && saved.encryptedKey) {
    try { return safeStorage.decryptString(Buffer.from(saved.encryptedKey, 'base64')) }
    catch { throw new Error('无法读取已保存的 API Key，请重新输入。') }
  }
  return ''
}

function modelProfile(input) {
  const profile = normalizeProfile(input)
  return { ...profile, apiKey: credential(input, profile) }
}

function resetConversation() {
  thread = null
  messages = []
  notice = ''
  modelBridge?.reset()
}

function closeModelBridge() {
  codex.stop()
  modelBridge?.close()
  modelBridge = undefined
  codex.modelBaseUrl = undefined
  codex.providerWebSearch = false
}

function selectProvider(input) {
  if (active || login || installingAdb) throw new Error('请等待当前操作结束后切换厂商。')
  if (input?.provider === 'chatgpt') {
    persist('chatgpt', selectedModel, profiles)
    if (providerId !== 'chatgpt') {
      closeModelBridge()
      providerId = 'chatgpt'
      resetConversation()
      broadcast()
    }
    return
  }
  const { apiKey, ...profile } = modelProfile(input)
  if (!profile.model) throw new Error('请先输入模型 ID。')
  if (apiKey && !safeStorage.isEncryptionAvailable()) throw new Error('当前 Windows 会话无法安全保存 API Key。')
  const encryptedKey = apiKey ? safeStorage.encryptString(apiKey).toString('base64') : ''
  const next = { ...profiles, [profile.provider]: { ...profile, encryptedKey } }
  persist(profile.provider, selectedModel, next)
  closeModelBridge()
  profiles = next
  providerId = profile.provider
  resetConversation()
  broadcast()
}

function broadcast() {
  const value = state()
  for (const window of Object.values(windows)) {
    if (window && !window.isDestroyed()) window.webContents.send('state', value)
  }
}

function createWindow(role, options) {
  const window = new BrowserWindow({
    icon: path.join(__dirname, 'brand', 'real-assistant.ico'),
    show: false, autoHideMenuBar: true, title: 'Real Assistant', backgroundColor: '#f7f8fa',
    ...options,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  })
  windows[role] = window
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.on('close', event => {
    if (quitting || role === 'orb') return
    event.preventDefault()
    window.hide()
  })
  window.loadFile(path.join(__dirname, 'ui', 'index.html'), { query: { role } })
  return window
}

function showMain(page) {
  windows.quick?.hide()
  windows.main.show()
  windows.main.focus()
  if (page) windows.main.webContents.send('page', page)
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
function moveOrb(x, y) {
  const orb = windows.orb
  const { workArea: area } = screen.getDisplayNearestPoint({ x: Math.round(x + 34), y: Math.round(y + 34) })
  orb.setPosition(Math.round(clamp(x, area.x, area.x + area.width - 68)),
    Math.round(clamp(y, area.y, area.y + area.height - 68)))
}

function toggleQuick() {
  const { orb, quick } = windows
  if (quick.isVisible()) return quick.hide()
  const anchor = orb.getBounds()
  const { workArea: area } = screen.getDisplayMatching(anchor)
  const width = Math.min(420, area.width)
  const height = Math.min(540, area.height)
  const x = clamp(anchor.x + anchor.width - width, area.x, area.x + area.width - width)
  const below = anchor.y + anchor.height + 8
  const y = below + height <= area.y + area.height ? below : clamp(anchor.y - height - 8, area.y, area.y + area.height - height)
  quick.setBounds({ x, y, width, height })
  quick.show()
  quick.focus()
  quick.webContents.send('focus-composer')
}

function complete(error = '') {
  if (!active) return
  active = null
  notice = error
  broadcast()
}

function notification(method, params) {
  if (method === 'account/login/completed') {
    login = null
    if (!params.success) notice = '登录未完成，请重试。'
    else void connection().catch(connectionError)
    broadcast()
    return
  }
  if (!active || params?.threadId !== thread) return
  if (method === 'turn/started') {
    active.turn = params.turn.id
    if (active.stopping) void interrupt(active)
  }
  if (method === 'item/agentMessage/delta' || (method === 'item/completed' && params.item.type === 'agentMessage')) {
    const id = params.itemId || params.item.id
    let message = messages.find(entry => entry.id === id)
    if (!message) {
      message = { id, role: 'assistant', text: '' }
      messages.push(message)
    }
    message.text = params.delta === undefined ? params.item.text : message.text + params.delta
  }
  if (method === 'item/started') {
    active.activity = ({
      commandExecution: '正在执行操作', webSearch: '正在搜索网页', fileChange: '正在更新文件'
    })[params.item.type] || '正在处理'
  }
  if (method === 'turn/completed') {
    const { status, error } = params.turn
    complete(status === 'failed' ? (error?.message || '操作失败，请重试。') : status === 'interrupted' ? '操作已停止。' : '')
  } else {
    broadcast()
  }
}

async function send(text) {
  if (active) throw new Error('已有任务正在执行。')
  if (installingAdb) throw new Error('请等待 ADB 安装完成。')
  if (typeof text !== 'string' || !text.trim() || text.length > 24000) throw new Error('请输入 1 至 24000 字。')
  const job = { activity: '正在连接', stopping: false, turn: null }
  active = job
  messages.push({ role: 'user', text: text.trim() })
  notice = ''
  broadcast()
  try {
    if (providerId === 'chatgpt') {
      const result = await codex.call('account/read', { refreshToken: false })
      if (result.requiresOpenaiAuth && !result.account) throw new Error('请先在模型设置中登录 ChatGPT 或保存厂商 API 设置。')
    } else if (!modelBridge) {
      const profile = modelProfile(profiles[providerId])
      modelBridge = await startModelBridge(profile, net.fetch)
      codex.modelBaseUrl = modelBridge.baseUrl
      codex.providerWebSearch = profile.protocol === 'responses' && profile.baseUrl === 'https://api.openai.com/v1'
    }
    if (job.stopping) return complete('操作已停止。')
    thread ??= await codex.thread(providerId === 'chatgpt' ? selectedModel : profiles[providerId].model)
    if (job.stopping) return complete('操作已停止。')
    const response = await codex.call('turn/start', {
      threadId: thread,
      input: [{ type: 'text', text: text.trim(), text_elements: [] }]
    })
    if (active === job && !job.turn) {
      job.turn = response.turn.id
      if (job.stopping) void interrupt(job)
    }
  } catch (error) {
    if (active === job) complete(error.message)
  }
}

async function interrupt(job) {
  try {
    await codex.call('turn/interrupt', { threadId: thread, turnId: job.turn })
  } catch (error) {
    if (active !== job) return
    job.stopping = false
    job.activity = '正在处理'
    notice = `停止失败。${error.message}`
    broadcast()
  }
}

function connectionError(error) {
  notice = error.message
  broadcast()
}

async function connection() {
  if (providerId !== 'chatgpt') return
  const current = await codex.call('account/read', { refreshToken: false })
  account = current.account ? { type: current.account.type, email: current.account.email } : null
  broadcast()
  const available = []
  let cursor = null
  do {
    const response = await codex.call('model/list', { cursor, limit: 100, includeHidden: false })
    available.push(...response.data)
    cursor = response.nextCursor
  } while (cursor)
  const records = available.filter(model => !model.hidden).flatMap(model => {
    const record = modelRecord({ ...model, id: model.model }, 'Codex 模型目录')
    return record ? [{ ...record, default: model.isDefault }] : []
  })
  models = records
  broadcast()
  const enriched = await enrichModels(net.fetch, 'chatgpt', records)
  if (models === records && providerId === 'chatgpt') {
    models = enriched
    broadcast()
  }
}

function setModel(model) {
  if (active || providerId !== 'chatgpt') throw new Error('当前无法切换 ChatGPT 模型。')
  if (model && !models.some(entry => entry.id === model)) throw new Error('此模型不在当前列表中。')
  persist(providerId, model, profiles)
  selectedModel = model
  resetConversation()
  broadcast()
}

function wire() {
  const handlers = {
    state,
    send,
    stop: () => {
      if (!active || active.stopping) return
      active.stopping = true
      active.activity = '正在停止'
      if (active.turn) void interrupt(active)
      broadcast()
    },
    reset: () => {
      if (active) throw new Error('请在当前任务结束后开启新对话。')
      resetConversation()
      broadcast()
    },
    connection,
    model: setModel,
    'provider-save': selectProvider,
    'provider-models': input => listModels(net.fetch, modelProfile(input)),
    'provider-model-details': input => modelDetails(net.fetch, modelProfile(input)),
    'provider-test': input => testModel(net.fetch, modelProfile(input)),
    chatgpt: async () => {
      if (providerId !== 'chatgpt' || active || login || installingAdb) throw new Error('请先切换到 ChatGPT 账号并等待当前操作结束。')
      const result = await codex.call('account/login/start', { type: 'chatgpt' })
      login = result.loginId
      notice = ''
      broadcast()
      await shell.openExternal(new URL(result.authUrl).href)
    },
    'cancel-login': async () => {
      if (!login) return
      await codex.call('account/login/cancel', { loginId: login })
      login = null
      broadcast()
    },
    logout: async () => {
      if (providerId !== 'chatgpt' || active || login || installingAdb) throw new Error('请先切换到 ChatGPT 账号并等待当前操作结束。')
      await codex.call('account/logout')
      thread = null
      notice = ''
      await connection()
    },
    'adb-status': () => adb.status(),
    'adb-install': async () => {
      if (active || login || installingAdb) throw new Error('请在当前操作结束后安装 ADB。')
      installingAdb = true
      try {
        await adb.install()
        if (codex.child) {
          codex.stop()
          thread = null
        }
        return await adb.status()
      } finally {
        installingAdb = false
      }
    },
    'adb-action': (id, name) => adb.action(id, name),
    'open-output': async () => {
      const error = await shell.openPath(output)
      if (error) throw new Error(error)
    },
    'open-url': async raw => {
      const url = new URL(raw)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只能打开网页链接。')
      await shell.openExternal(url.href)
    },
    'main': page => showMain(page),
    'quick': toggleQuick,
    'orb-position': () => windows.orb.getPosition(),
    'orb-move': (x, y) => {
      if (Number.isFinite(x) && Number.isFinite(y)) {
        windows.quick.hide()
        moveOrb(x, y)
      }
    },
    quit: () => { app.quit() }
  }
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(name, async (event, ...args) => {
      if (!Object.values(windows).some(window => window.webContents === event.sender) || event.senderFrame?.parent) {
        return { error: '无效的窗口请求。' }
      }
      try { return { value: await handler(...args) } } catch (error) { return { error: error.message } }
    })
  }
  ipcMain.handle('window-control', (event, action) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window !== windows.main && window !== windows.quick) return {}
    if (action === 'hide') window.hide()
    if (action === 'minimize') window.minimize()
    if (action === 'maximize') window.isMaximized() ? window.unmaximize() : window.maximize()
    return {}
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.setAppUserModelId('org.realassistant.desktop')
  app.on('second-instance', () => { if (windows.main) showMain() })
  app.on('before-quit', () => { quitting = true; if (codex) closeModelBridge() })
  app.whenReady().then(() => {
    directory = app.getPath('userData')
    output = path.join(directory, '成果')
    config = path.join(directory, 'preferences.json')
    const home = path.join(directory, 'codex')
    fs.mkdirSync(output, { recursive: true })
    fs.mkdirSync(home, { recursive: true })
    try {
      const saved = JSON.parse(fs.readFileSync(config, 'utf8'))
      if (typeof saved.model === 'string') selectedModel = saved.model
      for (const provider of providers.filter(entry => entry.protocol)) {
        const profile = saved.profiles?.[provider.id]
        if (!profile) continue
        try {
          profiles[provider.id] = { ...normalizeProfile({ ...profile, provider: provider.id }),
            encryptedKey: typeof profile.encryptedKey === 'string' ? profile.encryptedKey : '' }
        } catch {}
      }
      if (typeof saved.provider === 'string' && Object.hasOwn(profiles, saved.provider)) providerId = saved.provider
    } catch {}
    adb = new Adb(path.join(directory, 'android'), net.fetch)
    codex = new Codex({ home, workspace: output, adb, packaged: app.isPackaged, resourcesPath: process.resourcesPath })
    codex.on('notification', notification)
    codex.on('disconnect', error => {
      thread = null
      login = null
      if (active) complete(error.message)
      else broadcast()
    })
    wire()
    const main = createWindow('main', {
      width: 1080, height: 745, minWidth: 640, minHeight: 480, frame: false
    })
    const area = screen.getPrimaryDisplay().workArea
    const orb = createWindow('orb', {
      width: 68, height: 68, x: area.x + area.width - 88, y: area.y + Math.round(area.height * .65),
      frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: false,
      alwaysOnTop: true, skipTaskbar: true, hasShadow: false
    })
    createWindow('quick', { width: 420, height: 540, frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true })
    main.once('ready-to-show', () => main.show())
    orb.once('ready-to-show', () => orb.showInactive())
    void connection().catch(connectionError)
  })
}
