import assert from 'node:assert/strict'
import xterm from '@xterm/headless'
import serialize from '@xterm/addon-serialize'

const { Terminal } = xterm
const { SerializeAddon } = serialize
const write = (term, data) => new Promise((resolve) => term.write(data, resolve))
const create = () => new Terminal({ cols: 20, rows: 4, scrollback: 1000, allowProposedApi: true })
const contents = (term) => {
    const buffer = term.buffer.active
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true))
}

const original = create()
const addon = new SerializeAddon()
original.loadAddon(addon)
await write(original, 'first\r\n\x1b[31mred\x1b[0m\r\nthird\r\nfourth\r\nfifth')
const restored = create()
await write(restored, addon.serialize({ scrollback: 1000 }))
assert.deepEqual(contents(restored), contents(original), 'normal buffer and scrollback')
assert.equal(restored.buffer.active.cursorX, original.buffer.active.cursorX)
assert.equal(restored.buffer.active.cursorY, original.buffer.active.cursorY)
assert.equal(restored.buffer.active.getLine(1).getCell(0).getFgColor(), original.buffer.active.getLine(1).getCell(0).getFgColor())

await write(original, '\x1b[?1049h\x1b[32malt screen\x1b[0m')
const restoredAlt = create()
await write(restoredAlt, addon.serialize({ scrollback: 1000 }))
assert.equal(restoredAlt.buffer.active.type, 'alternate')
assert.deepEqual(contents(restoredAlt), contents(original), 'alternate buffer')
await write(original, '\x1b[?1049l')
await write(restoredAlt, '\x1b[?1049l')
assert.deepEqual(contents(restoredAlt), contents(original), 'normal buffer after leaving alternate screen')
original.dispose()
restored.dispose()
restoredAlt.dispose()
console.log('web terminal serialization tests passed')
