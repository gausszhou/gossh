import assert from 'node:assert/strict'
import { loadTsModule, loadTsModuleGraph } from './ts-module.mjs'

const { SharedTerminalRegistry } = await loadTsModule('../src/utils/share-terminals.ts')
const { TerminalPublisher, TerminalReceiver } = await loadTsModuleGraph('../src/utils/share-sync.ts')
const registry = new SharedTerminalRegistry()
let current = { columns: 80, rows: 24, scrollOffset: 0, serialized: 'initial' }
const source = { capture: async () => current }
const remove = registry.register('one', source)
let state = {}
let sharedUI
const frames = []
const receiver = new TerminalReceiver(
    (snapshot) => { state = { ...snapshot } },
    (id, snapshot) => { if (snapshot) state[id] = snapshot; else delete state[id] },
    (ui) => { sharedUI = ui },
)
const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (data) => { frames.push(data); receiver.accept(data) },
}
let failure
const publisher = new TerminalPublisher(registry, socket, 7, (error) => { failure = error })
const ui = {
    hosts: [{ id: 'host', name: 'demo', address: 'localhost', user: 'alice', credential: { kind: 'key', key_path: '/secret/key' }, password: 'secret-password' }],
    tabs: [{ id: 'one', kind: 'ssh', title: 'shell', sessionId: 'one', createdAt: 0 }],
    activeId: 'one', sidebarCollapsed: false, sidebarWidth: 264, theme: 'dark', language: 'en',
    hostForm: { edit: false, name: 'demo', address: 'localhost', port: 22, user: 'alice',
        credentialKind: 'key', keyPresent: true, passwordPresent: true, savePassword: false,
        password: 'secret-password', key_path: '/secret/key' },
    credentialOpen: false, settingsOpen: false, networkOpen: false, forwardsOpen: false,
    credentialDialog: null, settingsDialog: null, networkDialog: null, forwardsDialog: null,
    hostList: { menuHostId: 'host', confirmingDeleteId: '', scrollTop: 32, deleteFailed: false,
        secret: 'host-menu-secret' },
}
publisher.setUI(ui)
await publisher.start()
assert.equal(state.one.serialized, 'initial')
assert.equal(sharedUI.activeId, 'one')
assert.equal(sharedUI.hostForm.keyPresent, true)
assert.equal(sharedUI.hostList.menuHostId, 'host')
assert.equal(sharedUI.hostList.scrollTop, 32)
assert.equal(JSON.stringify(sharedUI).includes('host-menu-secret'), false)
const initialPayload = frames.map((frame) => JSON.parse(frame))
    .filter((frame) => frame.type === 'snapshot-chunk')
    .map((frame) => Buffer.from(frame.data, 'base64'))
assert.equal(Buffer.concat(initialPayload).toString('utf8').includes('secret-password'), false)
assert.equal(Buffer.concat(initialPayload).toString('utf8').includes('/secret/key'), false)
assert.equal(JSON.stringify(sharedUI).includes('/secret/key'), false)
assert.equal(JSON.parse(frames[0]).type, 'snapshot-begin')

current = { ...current, serialized: '中'.repeat(30_000), scrollOffset: 3 }
registry.changed('one', source)
await new Promise((resolve) => setTimeout(resolve, 160))
assert.equal(failure, undefined)
assert.equal(state.one.serialized, current.serialized, 'chunked UTF-8 terminal update')
assert.equal(state.one.scrollOffset, 3)
publisher.setUI({
    ...ui, activeId: 'two', sidebarCollapsed: true,
    credentialOpen: true, settingsOpen: true, networkOpen: true, forwardsOpen: true,
    credentialDialog: { message: 'Authentication required', passwordPresent: true, passphrasePresent: true,
        savePassword: false, busy: false, hasError: false, password: 'credential-secret', passphrase: 'phrase-secret' },
    settingsDialog: { tokenPresent: true, knownHosts: [{ addr: 'example', keyType: 'ssh-ed25519',
        fingerprint: 'SHA256:abc', privateKey: 'private-secret' }], knownHostsLoading: false,
        knownHostsError: false, theme: 'system', language: 'en', systemTheme: 'dark',
        title: 'Draft title', saving: false, titleStatus: '', token: 'token-secret' },
    networkDialog: { connected: true, latency: '4 ms', jitter: '1 ms', upSpeed: '2 B/s',
        downSpeed: '3 B/s', upTraffic: '4 B', downTraffic: '5 B' },
    forwardsDialog: { kind: 'local', bind: 'localhost:5000', target: 'localhost:80',
        rows: [{ kind: 'local', bind: 'localhost:5000', target: 'localhost:80', enabled: true,
            status: 'running', error: 'error-secret' }], busy: false, hasError: false },
})
await new Promise((resolve) => setTimeout(resolve, 160))
assert.equal(sharedUI.activeId, 'two')
assert.equal(sharedUI.sidebarCollapsed, true)
assert.equal(sharedUI.credentialDialog.passwordPresent, true)
assert.equal(sharedUI.settingsDialog.title, 'Draft title')
assert.equal(sharedUI.settingsDialog.knownHosts[0].fingerprint, 'SHA256:abc')
assert.equal(sharedUI.networkDialog.latency, '4 ms')
assert.equal(sharedUI.forwardsDialog.rows[0].target, 'localhost:80')
for (const secret of ['secret-password', 'credential-secret', 'phrase-secret', 'private-secret', 'token-secret', 'error-secret']) {
    assert.equal(JSON.stringify(sharedUI).includes(secret), false, `must not expose ${secret}`)
}
assert.ok(frames.filter((frame) => JSON.parse(frame).type === 'delta').length > 1)
assert.ok(frames.every((frame) => new TextEncoder().encode(frame).length <= 64 * 1024))

remove()
await new Promise((resolve) => setTimeout(resolve, 160))
assert.equal(state.one, undefined)
publisher.stop()

// 快照异步等待时，终端与 UI 同时变化：初始快照之后必须继续发送最新状态。
const concurrentRegistry = new SharedTerminalRegistry()
let releaseCapture
let captures = 0
const concurrentSource = {
    capture: () => {
        captures++
        if (captures === 1) return new Promise((resolve) => { releaseCapture = resolve })
        return Promise.resolve({ columns: 80, rows: 24, scrollOffset: 0, serialized: 'new terminal state' })
    },
}
concurrentRegistry.register('concurrent', concurrentSource)
let concurrentTerminals = {}
let concurrentUI
const concurrentReceiver = new TerminalReceiver(
    (value) => { concurrentTerminals = { ...value } },
    (id, value) => { if (value) concurrentTerminals[id] = value; else delete concurrentTerminals[id] },
    (value) => { concurrentUI = value },
)
const concurrentSocket = { readyState: 1, bufferedAmount: 0, send: (data) => concurrentReceiver.accept(data) }
let concurrentError
const concurrentPublisher = new TerminalPublisher(concurrentRegistry, concurrentSocket, 8, (error) => { concurrentError = error })
concurrentPublisher.setUI(ui)
const starting = concurrentPublisher.start()
concurrentRegistry.changed('concurrent', concurrentSource)
concurrentPublisher.setUI({ ...ui, activeId: 'changed-while-capturing' })
releaseCapture({ columns: 80, rows: 24, scrollOffset: 0, serialized: 'old terminal state' })
await starting
await new Promise((resolve) => setTimeout(resolve, 160))
assert.equal(concurrentError, undefined)
assert.equal(concurrentTerminals.concurrent.serialized, 'new terminal state')
assert.equal(concurrentUI.activeId, 'changed-while-capturing')
concurrentPublisher.stop()

// 慢观看者不能造成无限排队，也不能在失败后继续发布。
const slowRegistry = new SharedTerminalRegistry()
let slowFailure
let slowSends = 0
const slowSocket = { readyState: 1, bufferedAmount: 8 * 1024 * 1024 + 1, send: () => { slowSends++ } }
const slowPublisher = new TerminalPublisher(slowRegistry, slowSocket, 9, (error) => { slowFailure = error })
await slowPublisher.start()
assert.match(String(slowFailure), /slow/)
assert.equal(slowSends, 0)
slowRegistry.register('later', source)
await new Promise((resolve) => setTimeout(resolve, 160))
assert.equal(slowSends, 0, 'aborted publisher must unsubscribe')

// 停止分享时，仍在等待的终端捕获不得向旧世代发送数据。
const stoppedRegistry = new SharedTerminalRegistry()
let finishStoppedCapture
stoppedRegistry.register('pending', { capture: () => new Promise((resolve) => { finishStoppedCapture = resolve }) })
const stoppedFrames = []
const stoppedPublisher = new TerminalPublisher(stoppedRegistry,
    { readyState: 1, bufferedAmount: 0, send: (data) => stoppedFrames.push(data) }, 10,
    () => assert.fail('stopping must not report a transport failure'))
const stoppedStart = stoppedPublisher.start()
stoppedPublisher.stop()
finishStoppedCapture(current)
await stoppedStart
assert.deepEqual(stoppedFrames, [])

const invalid = new TerminalReceiver(() => {}, () => {})
assert.throws(() => invalid.accept(JSON.stringify({ v: 1, type: 'delta', generation: 1, seq: 1, changes: [] })), /generation/)
const broken = new TerminalReceiver(() => {}, () => {})
broken.accept(JSON.stringify({ v: 1, type: 'snapshot-begin', generation: 1, seq: 0, chunks: 1, bytes: 1 }))
assert.throws(() => broken.accept(JSON.stringify({ v: 1, type: 'snapshot-chunk', generation: 1, index: 1, data: 'YQ==' })), /order/)
console.log('web share sync tests passed')
