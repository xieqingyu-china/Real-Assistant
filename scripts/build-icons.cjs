const fs = require('node:fs')
const path = require('node:path')
const { Resvg } = require('@resvg/resvg-js')

const directory = path.join(__dirname, '..', 'src', 'brand')
const source = fs.readFileSync(path.join(directory, 'real-assistant.svg'))
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const header = Buffer.alloc(6 + sizes.length * 16)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
let offset = header.length
const frames = sizes.map((size, index) => {
  const png = new Resvg(source, { fitTo: { mode: 'width', value: size } }).render().asPng()
  const entry = 6 + index * 16
  header[entry] = header[entry + 1] = size % 256
  header.writeUInt16LE(1, entry + 4)
  header.writeUInt16LE(32, entry + 6)
  header.writeUInt32LE(png.length, entry + 8)
  header.writeUInt32LE(offset, entry + 12)
  offset += png.length
  if (size === 256) fs.writeFileSync(path.join(directory, 'real-assistant.png'), png)
  return png
})
fs.writeFileSync(path.join(directory, 'real-assistant.ico'), Buffer.concat([header, ...frames]))
