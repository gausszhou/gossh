// 浏览器侧会话通道帧/事件解码契约:确认新增的 EventExited(0x03)与断开
// 原因结构在 TS 端编码、解码、回调链路中保持一致。
import assert from 'node:assert/strict'
import { loadTsModuleGraph } from './ts-module.mjs'

const sc = await loadTsModuleGraph('../src/utils/session-channel.ts')

assert.equal(sc.EVENT_PREEMPTED, 0x01)
assert.equal(sc.EVENT_DESTROYED, 0x02)
assert.equal(sc.EVENT_EXITED, 0x03)

const sid = 'abc0123456789def'
const frame = sc.encodeRouted(sid, sc.MSG_SESSION_EVENT, new Uint8Array([sc.EVENT_EXITED]))
const decoded = sc.decodeRouted(frame)
assert.ok(decoded)
assert.equal(decoded.sid, sid)
assert.equal(decoded.type, sc.MSG_SESSION_EVENT)
assert.deepEqual(Array.from(decoded.payload), [sc.EVENT_EXITED])

const wire = { send() {}, detach() {} }
let eventStatus = null
let closeNotice = null
let goneCalls = 0
const channel = new sc.SessionChannel(sid, wire, {
    onEvent: (status) => {
        eventStatus = status
    },
    onClose: (notice) => {
        closeNotice = notice
    },
    onGone: () => {
        goneCalls++
    },
})
channel._reopen()
channel._deliverEvent(sc.EVENT_EXITED)
assert.equal(eventStatus, sc.EVENT_EXITED)
channel._deliverClose({ kind: 'unreachable' })
assert.deepEqual(closeNotice, { kind: 'unreachable' })
// 断开后探测确认 gone 仍必须通知上层终态。
channel._deliverGone()
assert.equal(goneCalls, 1)

let retiredCallback = false
const retired = new sc.SessionChannel(sid, wire, {
    onClose: () => {
        retiredCallback = true
    },
})
retired._retire()
retired._deliverClose({ kind: 'unreachable' })
assert.equal(retiredCallback, false)

console.log('web session-channel tests passed')
