const { spawn } = require('node:child_process')
const { createWriteStream, existsSync } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pipeline } = require('node:stream/promises')
const yauzl = require('yauzl')

const archiveUrl = 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip'
const binaries = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']
const actions = {
  settings: ['am', 'start', '-a', 'android.settings.SETTINGS'],
  display: ['am', 'start', '-a', 'android.settings.DISPLAY_SETTINGS'],
  home: ['input', 'keyevent', 'KEYCODE_HOME']
}

function parseDevices(stdout) {
  return stdout.split(/\r?\n/).map(line => {
    const match = line.trim().match(/^(\S+)\s+(device|unauthorized|offline|recovery|sideload|bootloader)(?:\s+(.*))?$/)
    if (!match) return null
    return { id: match[1], status: match[2], model: match[3]?.match(/\bmodel:(\S+)/)?.[1]?.replaceAll('_', ' ') || '' }
  }).filter(Boolean)
}

async function extract(zip, directory) {
  const entries = await yauzl.openPromise(zip, { lazyEntries: true })
  const written = new Set()
  try {
    for await (const entry of entries.eachEntry()) {
      const name = binaries.find(binary => entry.fileName === `platform-tools/${binary}`)
      if (!name) continue
      await pipeline(await entries.openReadStreamPromise(entry), createWriteStream(path.join(directory, name), { flags: 'wx' }))
      written.add(name)
    }
  } finally {
    entries.close()
  }
  if (written.size !== binaries.length) throw new Error('下载的压缩包缺少 ADB 文件。')
}

class Adb {
  constructor(directory, fetch) {
    this.directory = directory
    this.fetch = fetch
  }

  get bundled() {
    const directory = path.join(this.directory, 'platform-tools')
    return binaries.every(binary => existsSync(path.join(directory, binary))) ? directory : null
  }

  run(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bundled ? path.join(this.bundled, 'adb.exe') : 'adb.exe', args, {
        windowsHide: true,
        timeout: 12000,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => {
        if (code === 0) resolve(stdout)
        else reject(new Error(stderr.trim() || stdout.trim() || 'ADB 操作未完成。'))
      })
    })
  }

  async status() {
    try {
      const stdout = await this.run(['devices', '-l'])
      return { installed: true, devices: parseDevices(stdout) }
    } catch (error) {
      if (error.code === 'ENOENT') return { installed: false, devices: [] }
      throw error
    }
  }

  async action(id, name) {
    if (!Object.hasOwn(actions, name)) throw new Error('未知的手机操作。')
    const { devices } = await this.status()
    if (!devices.some(device => device.id === id && device.status === 'device')) {
      throw new Error('手机已断开或尚未授权。')
    }
    const result = await this.run(['-s', id, 'shell', ...actions[name]])
    if (/^(Error|Exception)/im.test(result)) throw new Error(result.trim())
  }

  install() {
    if (this.bundled) return Promise.resolve()
    this.downloading ??= this.download().finally(() => { this.downloading = null })
    return this.downloading
  }

  async download() {
    await fs.mkdir(this.directory, { recursive: true })
    const temporary = await fs.mkdtemp(path.join(this.directory, 'adb-download-'))
    try {
      const response = await this.fetch(archiveUrl, { signal: AbortSignal.timeout(120000) })
      if (!response.ok) throw new Error(`下载 ADB 失败（HTTP ${response.status}）。`)
      const zip = path.join(temporary, 'tools.zip')
      await fs.writeFile(zip, Buffer.from(await response.arrayBuffer()))
      const extracted = path.join(temporary, 'platform-tools')
      await fs.mkdir(extracted)
      await extract(zip, extracted)
      await fs.rename(extracted, path.join(this.directory, 'platform-tools'))
    } finally {
      await fs.rm(temporary, { recursive: true, force: true })
    }
  }
}

module.exports = { Adb, parseDevices }
