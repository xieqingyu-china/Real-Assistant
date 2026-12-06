const { contextBridge, ipcRenderer } = require('electron')

const methods = [
  'state', 'send', 'stop', 'reset', 'connection', 'model', 'chatgpt', 'cancel-login', 'logout',
  'provider-save', 'provider-models', 'provider-model-details', 'provider-test',
  'adb-status', 'adb-install', 'adb-action', 'open-output', 'open-url', 'main', 'quick',
  'orb-position', 'orb-move', 'quit', 'window-control'
]
const api = Object.fromEntries(methods.map(method => [method, async (...args) => {
  const { value, error } = await ipcRenderer.invoke(method, ...args)
  if (error) throw new Error(error)
  return value
}]))
for (const [name, channel] of [['onState', 'state'], ['onPage', 'page'], ['onFocus', 'focus-composer']]) {
  api[name] = callback => ipcRenderer.on(channel, (_event, value) => callback(value))
}
contextBridge.exposeInMainWorld('assistant', api)
