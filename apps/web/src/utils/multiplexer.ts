import { logger } from './logger'
import { getToken } from './api'
import {
    SessionChannel,
    type ChannelHandlers,
    type ChannelWire,
    encodeRouted,
    encodeConnLevel,
    decodeRouted,
    MSG_ATTACH,
    MSG_DETACH,
    MSG_ATTACH_OK,
    MSG_ATTACH_FAIL,
    MSG_SESSION_EVENT,
} from './session-channel'
import { NetworkStats, type NetworkSnapshot } from './network'

// 全局唯一的一条 WebSocket:所有会话的终端都跑在它上面,靠帧头的
// session_id 路由。浏览器同域 ~6 条 WS 的上限因此不再限制能同时打开
// 多少个常驻会话(v-show 视图)。见 docs/design/ws-multiplex.md。

const WS_PROTOCOLS = ['webtty']

// Ping 是连接级消息:一条 socket 一个心跳,测出的 RTT 是整条共享连接的
// 属性(浏览器 ↔ gossh 服务端,第一段延时),由顶部工具条全局展示。
const MSG_PING = 0x32 // '2'
const MSG_PONG = 0x32 // '2'

// 心跳周期与"未回应"上限:连接级 '2' 两个方向共用同一字节,客户端收到
// 只能按 Pong 处理、绝不回包(回包会与服务端"任何连接级 '2' 都回 Pong"
// 构成无限反射环,见 docs/design/ws-multiplex.md)。
const PING_INTERVAL_MS = 5000
// 连续发出但没收到 Pong 的心跳数上限,达到即判定连接已死(半开/黑洞路由)。
// 用计数而不是"多久没收到 Pong":后台标签页的定时器被节流到分钟级是
// 合法行为,墙钟判断会误杀健康但被节流的连接;计数只在"发了没回"时增长。
const PONG_MISS_LIMIT = 3
// 探测不到服务端时的退避上限。
const RETRY_MAX_MS = 30_000

const EMPTY = new Uint8Array(0)
const decoder = new TextDecoder()

// 抢占现在走会话事件 'E',不再用 1013 关闭整条连接 —— 多路复用下一条
// 连接上还有别的会话,不能因为一个会话被接管就全部断开。
function disconnectMessage(code: number, text: string): string {
    if (text) return text
    switch (code) {
        case 1006:
            return 'Network connection lost'
        case 1011:
            return 'Server error'
        default:
            return 'Connection closed'
    }
}

interface Attachment {
    channel: SessionChannel
    handlers: ChannelHandlers
}

export class Multiplexer implements ChannelWire {
    private ws: WebSocket | null = null
    private attachments = new Map<string, Attachment>()
    private pingTimer: ReturnType<typeof setInterval> | null = null
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null
    private pendingPingAt: number | null = null
    private reconnectSeconds = 0
    // 自上次收到 Pong 以来已发出、尚未被回应的心跳数(存活判定)。
    private pingsSincePong = 0
    // 连续"探测不到服务端"的次数,用于重连退避;连接成功建立后清零。
    private reconnectAttempt = 0
    // 共享 WS 的连接级 RTT(第一段延时)。所有会话共用同一个值,null 表示
    // 当前没有连接或尚未测得。
    private wsLatency: number | null = null
    private wsLatencyListeners = new Set<(ms: number | null) => void>()
    // keepAliveEnabled:页面取得令牌后调用 keepAlive(),使这条唯一的共享
    // WS 在没有会话附着时也保持在线(顶部 WS 徽标持续有值)。
    private keepAliveEnabled = false
    // ── 网络信息统计(连接级,见 utils/network.ts)──────────────────────
    // 字节数只累计应用层帧(路由头 + 载荷),不含 TCP/IP 头:这是能把
    // "上下行流量"落在可解释口径上的最小成本做法,弹窗里也如实标注。
    private stats = new NetworkStats()
    // probeIntervalMs 是 RTT 采样周期:默认恒等于心跳周期,网络信息弹窗
    // 打开时由 setProbeInterval(1000) 临时加快;关窗后恢复。
    private probeIntervalMs = PING_INTERVAL_MS

    // ---- 对外 API ----

    /** 附着一个会话,返回它的逻辑通道。重复 attach 同一 sid 会复用同一条通道。 */
    attach(sid: string, handlers: ChannelHandlers = {}): SessionChannel {
        const existing = this.attachments.get(sid)
        if (existing) {
            existing.handlers = handlers
            existing.channel._reopen()
            logger.debug('mux', 'reusing channel for session=%s', sid)
            return existing.channel
        }

        const channel = new SessionChannel(sid, this, handlers)
        this.attachments.set(sid, { channel, handlers })
        logger.info('mux', 'attach session=%s (%d on this connection)', sid, this.attachments.size)

        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.sendRouted(sid, MSG_ATTACH)
        } else {
            this.open() // onopen 会把表里的会话逐一附着
        }
        return channel
    }

    /** ChannelWire:通道发一条会话级帧。 */
    send(sid: string, type: number, payload: Uint8Array = EMPTY): void {
        this.sendRouted(sid, type, payload)
    }

    /** ChannelWire:通道主动分离。 */
    detach(sid: string): void {
        const att = this.attachments.get(sid)
        if (!att) return
        this.attachments.delete(sid)
        this.sendFrame(encodeRouted(sid, MSG_DETACH, EMPTY))
        logger.info('mux', 'detach session=%s (%d left)', sid, this.attachments.size)
    }

    /** 服务端下发的重连秒数(SetReconnect 帧),连接级共享。 */
    setReconnectSeconds(seconds: number): void {
        if (seconds > 0) this.reconnectSeconds = seconds
    }

    /** 立刻重开一条连接(断开弹窗里手动点"重新连接")。 */
    reconnectNow(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        // 用户主动重连:退避从头开始。
        this.reconnectAttempt = 0
        for (const [, att] of this.attachments) att.channel._reopen()
        this.dropSocket()
        this.open()
    }

    /**
     * 订阅共享 WS 的连接级 RTT(第一段延时)。回调会立刻收到当前值,
     * 断开/未知时为 null。返回取消订阅函数。
     */
    onWsLatency(cb: (ms: number | null) => void): () => void {
        this.wsLatencyListeners.add(cb)
        cb(this.wsLatency)
        return () => {
            this.wsLatencyListeners.delete(cb)
        }
    }

    /**
     * 保持这条共享 WS 在线(页面取得令牌后调用):没有会话附着也不收掉
     * 连接,断线按退避自动重连,直到页面关闭。
     */
    keepAlive(): void {
        this.keepAliveEnabled = true
        this.open()
    }

    /** 当前是否连着(供 UI 判断)。 */
    get connected(): boolean {
        return this.ws !== null && this.ws.readyState === WebSocket.OPEN
    }

    // ---- 连接管理 ----

    private open(): void {
        // 新开会话/显式建连时取消仍在排队的重连定时器,避免它到期后
        // 关闭这条刚建立的健康连接。
        this.clearReconnectTimer()
        if (this.ws) return
        const scheme = window.location.protocol === 'https:' ? 'wss://' : 'ws://'
        const token = getToken()
        // 关键:多路复用端点不带 session_id —— 带了会走旧的单会话协议。
        const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : ''
        const url = `${scheme}${window.location.host}/ws${tokenQuery}`

        const ws = new WebSocket(url, WS_PROTOCOLS)
        ws.binaryType = 'arraybuffer'
        this.ws = ws

        ws.onopen = () => {
            // 旧 socket 迟到的事件:它已被更早的 error/重连替换,整段忽略,
            // 否则会用旧连接的状态清掉新连接的心跳。
            if (this.ws !== ws) return
            logger.info('mux', 'connected, attaching %d session(s)', this.attachments.size)
            this.reconnectAttempt = 0
            this.startPing()
            for (const sid of this.attachments.keys()) {
                this.sendRouted(sid, MSG_ATTACH)
            }
        }

        ws.onmessage = (ev) => {
            if (this.ws !== ws) return
            if (!(ev.data instanceof ArrayBuffer)) {
                logger.warn('mux', 'skip non-binary message (%s)', typeof ev.data)
                return
            }
            const data = new Uint8Array(ev.data)
            this.stats.addBytesIn(data.byteLength)
            this.dispatch(data)
        }

        ws.onclose = (ev) => {
            // 同 onopen:stale socket 的 close 不能把新连接误报成断开。
            if (this.ws !== ws) return
            this.teardown(disconnectMessage(ev.code, ev.reason), ev.code)
        }
    }

    // teardown 是连接失效的统一收敛点(真实 close 与心跳超时共用)。
    // 必须把 this.ws 摘成 null:浏览器 WebSocket 没有 terminate(),close()
    // 在半开连接上可能迟迟不回调 onclose;先摘引用并自己收尾,才能保证
    // "界面立刻显示断开、重连立刻能建新连接",旧 socket 迟到的事件会被
    // open() 里的 `this.ws !== ws` 守卫丢弃。
    private teardown(message: string, code: number): void {
        this.stopPing()
        // 旧连接的 RTT 采样不再代表"当前网络":清空,重连后重新积累。
        // 累计字节数保留(页面级流量),断线重连不清零。
        this.stats.clearRtt()
        this.ws = null
        this.setWsLatency(null)
        logger.info('mux', 'connection down code=%d msg=%s', code, message)
        // 连接整体断开:所有通道收 onDisconnect(各自按 reconnectSeconds 重连)。
        // 通道保持注册,以便重连后 onopen 重新附着它们。
        for (const [, att] of this.attachments) att.channel._deliverClose(message)
        if (this.attachments.size > 0) {
            if (this.reconnectSeconds > 0) this.scheduleReconnect()
        } else if (this.keepAliveEnabled) {
            this.scheduleReconnect()
        }
    }

    // markDead:连续 PONG_MISS_LIMIT 个心跳没有回应 → 判定连接已死
    // (半开/黑洞路由)。不主动断开的话,界面会一直显示已连接、重连也不会
    // 发生,而服务端会话会停在 StateRunning,--timeout 的空闲淘汰对它永远
    // 不生效。
    private markDead(): void {
        const ws = this.ws
        logger.warn('mux', 'heartbeat lost (%d pings without pong), dropping connection', this.pingsSincePong)
        this.teardown(disconnectMessage(1006, ''), 1006)
        try {
            // 尽力关闭底层连接(半开时可能只走到 CLOSING/CLOSED),让服务端
            // 读循环报错并释放这条连接上的逻辑通道。
            ws?.close()
        } catch {
            // 已经 CLOSING/CLOSED:忽略
        }
    }

    private dispatch(data: Uint8Array): void {
        const f = decodeRouted(data)
        if (!f) {
            logger.warn('mux', 'drop malformed routed frame (%d bytes)', data.length)
            return
        }

        if (f.connLevel) {
            // 连接级 '2' 两个方向共用同一字节:服务端只会发 Pong(它从不
            // 主动 Ping),所以这里一律按 Pong 处理、绝不回包 —— 回包会与
            // 服务端"任何连接级 '2' 都回 Pong"构成无限反射环。
            if (f.type !== MSG_PONG) {
                logger.warn('mux', 'unexpected connection-level frame 0x%s', f.type.toString(16))
                return
            }
            this.onPong()
            return
        }

        const att = this.attachments.get(f.sid)
        if (!att) {
            logger.debug('mux', 'frame for unknown session %s, dropped', f.sid)
            return
        }

        switch (f.type) {
            case MSG_ATTACH_OK:
                att.channel._deliverOpen()
                break
            case MSG_ATTACH_FAIL:
                att.channel._deliverFail(decoder.decode(f.payload))
                break
            case MSG_SESSION_EVENT:
                att.channel._deliverEvent(f.payload.length > 0 ? f.payload[0] : 0)
                break
            default:
                att.channel._deliverFrame(f.type, f.payload)
        }
    }

    private sendRouted(sid: string, type: number, payload: Uint8Array = EMPTY): void {
        const ws = this.ws
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            logger.warn('mux', 'drop frame 0x%s for %s: socket not open', type.toString(16), sid)
            return
        }
        this.sendFrame(encodeRouted(sid, type, payload))
    }

    // sendFrame 是所有出站帧的唯一出口:累计应用层发送字节,并把发送
    // 异常留在这一层,不让它冒泡进会话桥。
    private sendFrame(frame: Uint8Array): boolean {
        const ws = this.ws
        if (!ws || ws.readyState !== WebSocket.OPEN) return false
        try {
            ws.send(frame)
            this.stats.addBytesOut(frame.byteLength)
            return true
        } catch (err) {
            logger.warn('mux', 'send failed: %s', err)
            return false
        }
    }

    // ---- 心跳与延迟 ----

    private startPing(): void {
        this.stopPing()
        // 立即测一次延迟(不等首个周期),之后每 probeIntervalMs 心跳保活 + 刷新 RTT。
        this.pingsSincePong = 1
        this.pendingPingAt = performance.now()
        this.sendFrame(encodeConnLevel(MSG_PING))
        this.startPingTimer()
    }

    // startPingTimer 只负责周期定时器:切换采样周期和首次建连共用。
    private startPingTimer(): void {
        if (this.pingTimer) {
            clearInterval(this.pingTimer)
            this.pingTimer = null
        }
        this.pingTimer = setInterval(() => {
            // 存活判定放在发新包之前:连续没回应就直接断开,不再往黑洞里灌帧。
            if (this.pingsSincePong >= PONG_MISS_LIMIT) {
                this.markDead()
                return
            }
            this.pingsSincePong++
            this.pendingPingAt = performance.now()
            this.sendFrame(encodeConnLevel(MSG_PING))
        }, this.probeIntervalMs)
    }

    private stopPing(): void {
        if (this.pingTimer) {
            clearInterval(this.pingTimer)
            this.pingTimer = null
        }
        this.pendingPingAt = null
        this.pingsSincePong = 0
    }

    private onPong(): void {
        // 收到回应 = 连接活着:清零未回应计数。
        this.pingsSincePong = 0
        if (this.pendingPingAt === null) return
        const rtt = Math.round(performance.now() - this.pendingPingAt)
        this.pendingPingAt = null
        this.stats.addRtt(rtt)
        this.setWsLatency(rtt)
    }

    private setWsLatency(ms: number | null): void {
        this.wsLatency = ms
        for (const cb of this.wsLatencyListeners) cb(ms)
    }

    // ── 网络信息(给网络信息弹窗)─────────────────────────────────────

    // networkSnapshot 返回当前连接的网络统计快照。latency/jitter 只在
    // 连接 OPEN 时给值:断开后展示"上次的延迟"会误导。
    networkSnapshot(): NetworkSnapshot {
        return this.stats.snapshot(this.connected)
    }

    // setProbeInterval 调整 RTT 采样周期(毫秒,null 恢复默认)。弹窗打开时
    // 调到 1s 让抖动有足够样本;关闭时恢复 5s,不额外占用带宽。
    setProbeInterval(ms: number | null): void {
        const next = ms == null ? PING_INTERVAL_MS : ms
        if (next === this.probeIntervalMs) return
        this.probeIntervalMs = next
        // 只重建周期定时器:保留在途 Ping 的 pendingPingAt 与未回应计数,
        // 否则切换采样周期时会把旧 Pong 按新发送时刻算出一个偏小的 RTT,
        // 并短暂放宽半开判定。
        if (this.connected) this.startPingTimer()
    }

    // ---- 重连 ----

    private scheduleReconnect(): void {
        if (this.reconnectTimer) return
        // 退避:1s 起、翻倍、上限 RETRY_MAX_MS。探测不到服务端时不判死,
        // 按这个节奏继续试;成功建连后 reconnectAttempt 在 onopen 清零。
        // 无会话附着时按 1s 起步;有会话时沿用服务端下发的重连秒数。
        const base = Math.max(1, this.attachments.size > 0 ? this.reconnectSeconds : 1) * 1000
        const exp = Math.min(this.reconnectAttempt, 5)
        const delay = Math.min(base * 2 ** exp, RETRY_MAX_MS)
        this.reconnectAttempt++
        logger.info('mux', 'reconnect in %dms (attempt %d)', delay, this.reconnectAttempt)
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            void this.reconnectAttachments()
        }, delay)
    }

    private async reconnectAttachments(): Promise<void> {
        // 先逐个确认会话是否还在。只有服务端明确答复"不存在"才判 gone;
        // 探测本身失败(断网/重启中/5xx)说明会话状态未知,不能判死 —— 否则
        // 一次服务重启就会把可恢复的断线变成"会话已销毁"的终态。
        for (const [sid, att] of [...this.attachments]) {
            if (!att.handlers.resolve) continue
            const res = await att.handlers.resolve()
            if (!res) continue
            if (res.kind === 'unreachable') {
                logger.warn('mux', 'session probe unreachable, retrying (session=%s)', sid)
                this.scheduleReconnect()
                return
            }
            if (res.kind === 'gone') {
                this.attachments.delete(sid)
                att.channel._deliverGone()
            }
        }
        if (this.attachments.size === 0) {
            if (this.keepAliveEnabled) {
                logger.info('mux', 'reconnecting keep-alive connection (no sessions attached)')
                this.dropSocket()
                this.open()
                return
            }
            logger.warn('mux', 'no live sessions left, stop reconnecting')
            return
        }
        for (const [, att] of this.attachments) att.channel._reopen()
        this.dropSocket()
        this.open()
    }

    /** 摘掉 socket 的回调再关,避免 close 事件又触发一轮重连。 */
    private dropSocket(): void {
        const ws = this.ws
        if (!ws) return
        this.ws = null
        this.stats.clearRtt()
        this.setWsLatency(null)
        ws.onopen = null
        ws.onmessage = null
        ws.onclose = null
        try {
            ws.close()
        } catch {
            /* 已关闭的忽略 */
        }
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) return
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
    }

}

let global: Multiplexer | null = null

/** 整页共享的那一个 Multiplexer。 */
export function getMultiplexer(): Multiplexer {
    if (!global) global = new Multiplexer()
    return global
}
