import assert from 'node:assert/strict'
import { loadTsModule } from './ts-module.mjs'

const { SharedTerminalRegistry } = await loadTsModule('../src/utils/share-terminals.ts')
const registry = new SharedTerminalRegistry()
const changes = []
const unsubscribe = registry.subscribe((change) => changes.push(change))
const snapshot = { columns: 80, rows: 24, scrollOffset: 2, serialized: 'terminal content' }
let reads = 0
const source = { capture: async () => { reads++; return snapshot } }
const unregister = registry.register('session-a', source)
assert.deepEqual(registry.ids(), ['session-a'])
assert.equal(reads, 0, 'registering must not read terminal content')
registry.changed('session-a', source)
assert.equal(reads, 0, 'notifications must not read terminal content')
assert.deepEqual(await registry.capture('session-a'), snapshot)
assert.equal(reads, 1)
assert.throws(() => registry.register('session-a', source), /duplicate/)
unregister()
assert.deepEqual(registry.ids(), [])
await assert.rejects(registry.capture('session-a'), /unavailable/)
assert.deepEqual(changes.map((change) => change.kind), ['added', 'changed', 'removed'])

let complete
const stale = { capture: () => new Promise((resolve) => { complete = resolve }) }
const removeStale = registry.register('session-a', stale)
const capture = registry.capture('session-a')
removeStale()
const removeNew = registry.register('session-a', source)
removeStale()
assert.deepEqual(registry.ids(), ['session-a'], 'old cleanup must not remove a replacement')
complete(snapshot)
await assert.rejects(capture, /changed during capture/)
unsubscribe()
removeNew()
assert.deepEqual(registry.ids(), [])
console.log('web share terminal registry tests passed')
