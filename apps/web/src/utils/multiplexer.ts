import { logger } from './logger'
import { getToken } from './api'
import {
    SessionChannel,
    type ChannelHandlers,
    type ChannelWire,
    type SessionResolution,
    encodeRouted,
    encodeConnLevel,
    decodeRouted,
    MSG_ATTACH,
    MSG_DETACH,
    MSG_ATTACH_OK,
    MSG_ATTACH_FAIL,
    MSG_SESSION_EVENT,
    EVENT_PREEMPTED,
    EVENT_DESTROYED,
    EVENT_EXITED,
    SERVER_UNREACHABLE,
} from './session-channel'
import { NetworkStats, type NetworkSnapshot } from './network'
import { backoffDelay } from './backoff'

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
// 自动重连退避:即使服务端未开 --reconnect 也自动重试,首轮约 0.5s,
// 翻倍增长,上限 30s,带抖动(防止多通道同时醒来打满刚恢复的服务端)。
const RECONNECT_BASE_MS = 500
const RETRY_MAX_MS = 30_000
// WS 握手/重连建连的上界:浏览器 WebSocket 在黑洞网络下可能长时间停在
// CONNECTING,没有超时会让共享连接永远挂着且不会重试。
const WS_OPEN_TIMEOUT_MS = 10_000
// Attach 等待服务端 AttachOK/AttachFail 的上界:超过就按断开处理并退避重试,
// 否则半开/服务端卡住时面板会永久停在 connecting。
const ATTACH_TIMEOUT_MS = 10_000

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
        case 1013:
            return 'Session is already attached by another client'
        default:
            return 'Connection closed'
    }
}

interface Attachment {
    channel: SessionChannel
    handlers: ChannelHandlers
    /** 等待 AttachOK/AttachFail 的定时器。 */
    attachTimer: ReturnType<typeof setTimeout> | null
    /** 单通道探测失败后的重试定时器(服务端不可达/attach 超时)。 */
    retryTimer: ReturnType<typeof setTimeout> | null
    /** 单通道重连退避计数;AttachOK 成功后清零。 */
    retryAttempt: number
    /** 最近一次 AttachOK 后为 true;断开/超时/抢占时清零。 */
    attached: boolean
    /**
     * 被抢占后置位:整条 WS 重开与自动重试都必须跳过,避免两客户端互相
     * 抢占死循环;只有用户手动点"重新连接"才清除。
     */
    suppressAuto: boolean
}

export class Multiplexer implements ChannelWire {
    private ws: WebSocket | null = null
    private attachments = new Map<string, Attachment>()
    private pingTimer: ReturnType<typeof setInterval> | null = null
    private connectTimer: ReturnType<typeof setTimeout> | null = null
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null
    private reconnectingAll = false
    private pendingPingAt: number | null = null
    // 自上次收到 Pong 以来已发出、尚未被回应的心跳数(存活判定)。
    private pingsSincePong = 0
    // 连续"探测不到服务端"的次数,用于整条连接重连退避;建连成功后清零。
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

    constructor() {
        if (typeof window !== 'undefined') {
            window.addEventListener('online', this.onWindowOnline)
        }
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', this.onVisibilityChange)
        }
    }

    // ---- 对外 API ----

    /** 附着一个会话,返回它的逻辑通道。重复 attach 同一 sid 会复用同一条通道。 */
    attach(sid: string, handlers: ChannelHandlers = {}): SessionChannel {
        const existing = this.attachments.get(sid)
        if (existing) {
            existing.handlers = handlers
            existing.channel._setHandlers(handlers)
            existing.suppressAuto = false
            existing.retryAttempt = 0
            this.clearAttachmentTimers(existing)
            logger.debug('mux', 'reusing channel for session=%s', sid)
            if (this.connected) this.sendAttach(existing)
            else {
                existing.channel._reopen()
                this.open()
            }
            return existing.channel
        }

        const channel = new SessionChannel(sid, this, handlers)
        const att: Attachment = {
            channel,
            handlers,
            attachTimer: null,
            retryTimer: null,
            retryAttempt: 0,
            attached: false,
            suppressAuto: false,
        }
        this.attachments.set(sid, att)
        logger.info('mux', 'attach session=%s (%d on this connection)', sid, this.attachments.size)

        if (this.connected) {
            this.sendAttach(att)
        } else {
            channel._reopen()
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
        this.clearAttachmentTimers(att)
        att.channel._retire()
        if (this.connected) this.sendFrame(encodeRouted(sid, MSG_DETACH, EMPTY))
        logger.info('mux', 'detach session=%s (%d left)', sid, this.attachments.size)
        if (this.reconnectTimer && !this.hasReconnectWork()) this.clearReconnectTimer()
    }

    /** 服务端下发的重连秒数(SetReconnect 帧):兼容旧服务端,弱网自动重连不再依赖它。 */
    setReconnectSeconds(_seconds: number): void {
        // 自动 reconnect 已改为固定 0.5s 起、上限 30s 的指数退避(带抖动),
        // 即使服务端未开 --reconnect 也无需人工重连;保留方法避免旧帧报错。
    }

    /** 手动重连某会话来(断开弹窗里点"重新连接")。允许从被抢占抑制态恢复。 */
    reconnectSession(sid: string): void {
        const att = this.attachments.get(sid)
        if (!att) {
            logger.warn('mux', 'manual reconnect for unknown session=%s', sid)
            this.open()
            return
        }
        att.suppressAuto = false
        att.retryAttempt = 0
        this.clearAttachmentTimers(att)
        if (this.connected) {
            void this.reconnectAttachment(att)
            return
        }
        // 整条连接不在:复位总退避并立即探测重建(不再等下一次定时器)。
        this.clearReconnectTimer()
        this.reconnectAttempt = 0
        if (this.ws) this.dropSocket()
        void this.reconnectAll()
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

        let ws: WebSocket
        try {
            ws = new WebSocket(url, WS_PROTOCOLS)
        } catch (err) {
            logger.warn('mux', 'websocket constructor failed: %s', err)
            this.teardown('Connection failed', 1006)
            return
        }
        ws.binaryType = 'arraybuffer'
        this.ws = ws

        let opened = false
        this.clearConnectTimer()
        this.connectTimer = setTimeout(() => {
            if (this.ws !== ws) return
            logger.warn('mux', 'websocket open timed out after %dms', WS_OPEN_TIMEOUT_MS)
            this.teardown('Connection timed out', 1006)
            try {
                ws.close()
            } catch {
                // 已关闭:忽略
            }
        }, WS_OPEN_TIMEOUT_MS)

        ws.onopen = () => {
            // 旧 socket 迟到的事件:它已被更早的 error/重连替换,整段忽略,
            // 否则会用旧连接的状态清掉新连接的心跳。
            if (this.ws !== ws) return
            opened = true
            this.clearConnectTimer()
            logger.info('mux', 'connected, attaching %d session(s)', this.attachments.size)
            this.reconnectAttempt = 0
            this.startPing()
            for (const att of [...this.attachments.values()]) {
                if (!att.suppressAuto) this.sendAttach(att)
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

        ws.onerror = () => {
            if (this.ws !== ws) return
            // error 后 onclose 通常紧跟;这里直接走统一失败路径,避免只有
            // error 没有 close 时干等 10s 超时才触发重连。
            logger.warn('mux', 'websocket error (opened=%s)', opened)
            this.teardown(disconnectMessage(1006, ''), 1006)
            try {
                ws.close()
            } catch {
                // 已关闭:忽略
            }
        }
    }

    // teardown 是连接失效的统一收敛点(真实 close、握手超时/失败、心跳超时共用)。
    // 必须把 this.ws 摘成 null:浏览器 WebSocket 没有 terminate(),close()
    // 在半开连接上可能迟迟不回调 onclose;先摘引用并自己收尾,才能保证
    // "界面立刻显示断开、重连立刻能建新连接",旧 socket 迟到的事件会被
    // open() 里的 `this.ws !== ws` 守卫丢弃。
    private teardown(message: string, code: number): void {
        this.stopPing()
        this.clearConnectTimer()
        // 旧连接的 RTT 采样不再代表"当前网络":清空,重连后重新积累。
        // 累计字节数保留(页面级流量),断线重连不清零。
        this.stats.clearRtt()
        this.ws = null
        this.setWsLatency(null)
        logger.info('mux', 'connection down code=%d msg=%s', code, message)
        const retryable = code !== 1013
        // 连接整体断开:所有非抑制通道收 onDisconnect,随后统一按退避重连。
        // 被抢占抑制/已销毁的通道保持摘除或抑制,不随整条 WS 重开复活。
        for (const att of [...this.attachments.values()]) {
            if (att.suppressAuto) continue
            this.clearAttachmentTimers(att)
            att.attached = false
            if (!retryable) att.suppressAuto = true
            att.channel._deliverClose(message)
        }
        if (retryable && this.hasReconnectWork()) this.scheduleReconnect()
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
                this.clearAttachTimer(att)
                att.attached = true
                att.retryAttempt = 0
                att.channel._deliverOpen()
                break
            case MSG_ATTACH_FAIL: {
                this.clearAttachmentTimers(att)
                this.attachments.delete(f.sid)
                const reason = decoder.decode(f.payload)
                att.channel._deliverFail(reason)
                att.channel._retire()
                break
            }
            case MSG_SESSION_EVENT: {
                const status = f.payload.length > 0 ? f.payload[0] : 0
                if (status === EVENT_PREEMPTED) {
                    // 被抢占:禁止自动重连与 WS 重开时的 reattach(避免两
                    // 客户端互相抢占死循环),但保留手动"重新连接"入口。
                    this.clearAttachmentTimers(att)
                    att.attached = false
                    att.suppressAuto = true
                    att.channel._deliverEvent(status)
                    att.channel._suspend()
                    break
                }
                if (status === EVENT_DESTROYED || status === EVENT_EXITED) {
                    // 销毁/进程自行退出是终态:从路由表摘除,未来整条 WS
                    // 重开也不会再走到它,杜绝被 reattach 复活。
                    this.clearAttachmentTimers(att)
                    this.attachments.delete(f.sid)
                    att.channel._deliverEvent(status)
                    att.channel._retire()
                    if (this.reconnectTimer && !this.hasReconnectWork()) this.clearReconnectTimer()
                    break
                }
                att.channel._deliverEvent(status)
                break
            }
            default:
                att.channel._deliverFrame(f.type, f.payload)
        }
    }

    private sendRouted(sid: string, type: number, payload: Uint8Array = EMPTY): boolean {
        const ws = this.ws
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            logger.warn('mux', 'drop frame 0x%s for %s: socket not open', type.toString(16), sid)
            return false
        }
        return this.sendFrame(encodeRouted(sid, type, payload))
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

    // ---- 会话级附着与重连 ----

    /** 发 Attach 帧并启动 ack 超时(调用方确保底层 WS 已 OPEN)。 */
    private sendAttach(att: Attachment): void {
        const sid = att.channel.sid
        this.clearAttachmentTimers(att)
        att.channel._reopen()
        att.attached = false
        if (!this.sendRouted(sid, MSG_ATTACH)) return
        att.attachTimer = setTimeout(() => {
            att.attachTimer = null
            this.onAttachTimeout(att)
        }, ATTACH_TIMEOUT_MS)
    }

    private onAttachTimeout(att: Attachment): void {
        const sid = att.channel.sid
        if (this.attachments.get(sid) !== att) return
        if (att.suppressAuto) return
        logger.warn('mux', 'attach timeout (session=%s)', sid)
        att.attached = false
        att.channel._deliverClose(SERVER_UNREACHABLE)
        this.scheduleAttachmentRetry(att)
    }

    private scheduleAttachmentRetry(att: Attachment): void {
        const sid = att.channel.sid
        if (this.attachments.get(sid) !== att || att.suppressAuto) return
        this.clearRetryTimer(att)
        att.retryAttempt++
        const delay = backoffDelay(att.retryAttempt, RECONNECT_BASE_MS, RETRY_MAX_MS)
        logger.info('mux', 'session retry scheduled (session=%s) attempt #%d in %dms', sid, att.retryAttempt, delay)
        att.retryTimer = setTimeout(() => {
            att.retryTimer = null
            void this.reconnectAttachment(att)
        }, delay)
    }

    /**
     * 单通道重连:第一步永远先探测会话(三态),alive 才重附着;unreachable
     * 保持"已断开"并退避重试,绝不能判成 gone(否则一次服务重启就把可恢复
     * 断线变成不可恢复的终态)。
     */
    private async reconnectAttachment(att: Attachment): Promise<void> {
        const sid = att.channel.sid
        if (this.attachments.get(sid) !== att || att.suppressAuto) return
        if (!this.connected) {
            // 整条连接不在:按全局重连流程走(会先探测所有存活会话)。
            this.clearReconnectTimer()
            this.reconnectAttempt = 0
            if (this.ws) this.dropSocket()
            void this.reconnectAll()
            return
        }
        const resolve = att.handlers.resolve
        if (resolve) {
            let res: SessionResolution | undefined
            try {
                res = await resolve()
            } catch (err) {
                logger.warn('mux', 'session probe failed (session=%s): %s', sid, err)
                res = { kind: 'unreachable' }
            }
            if (this.attachments.get(sid) !== att || att.suppressAuto) return
            if (res?.kind === 'gone') {
                this.attachments.delete(sid)
                this.clearAttachmentTimers(att)
                att.channel._deliverGone()
                if (this.reconnectTimer && !this.hasReconnectWork()) this.clearReconnectTimer()
                return
            }
            if (res?.kind === 'unreachable') {
                logger.warn('mux', 'session probe unreachable, retrying (session=%s)', sid)
                att.channel._deliverClose(SERVER_UNREACHABLE)
                this.scheduleAttachmentRetry(att)
                return
            }
        }
        this.sendAttach(att)
    }

    private hasReconnectWork(): boolean {
        if (this.keepAliveEnabled) return true
        for (const att of this.attachments.values()) {
            if (!att.suppressAuto) return true
        }
        return false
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

    // ---- 连接级自动重连 ----

    private scheduleReconnect(): void {
        if (this.reconnectTimer || !this.hasReconnectWork()) return
        this.reconnectAttempt++
        const delay = backoffDelay(this.reconnectAttempt, RECONNECT_BASE_MS, RETRY_MAX_MS)
        logger.info('mux', 'reconnect in %dms (attempt %d)', delay, this.reconnectAttempt)
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            void this.reconnectAll()
        }, delay)
    }

    private async reconnectAll(): Promise<void> {
        if (this.connected || this.reconnectingAll) return
        if (!this.hasReconnectWork()) {
            logger.warn('mux', 'no live sessions left, stop reconnecting')
            return
        }
        this.reconnectingAll = true
        try {
            // 先逐个确认会话是否还在。只有服务端明确答复"不存在"才判 gone;
            // 探测本身失败(断网/重启中/5xx)说明会话状态未知,不能判死 ——
            // 否则一次服务重启就会把可恢复的断线变成"会话已销毁"的终态。
            for (const att of [...this.attachments.values()]) {
                if (att.suppressAuto) continue
                const sid = att.channel.sid
                const resolve = att.handlers.resolve
                if (!resolve) continue
                let res: SessionResolution | undefined
                try {
                    res = await resolve()
                } catch (err) {
                    logger.warn('mux', 'session probe failed (session=%s): %s', sid, err)
                    res = { kind: 'unreachable' }
                }
                if (this.attachments.get(sid) !== att) continue
                if (res?.kind === 'unreachable') {
                    logger.warn('mux', 'session probe unreachable, retrying (session=%s)', sid)
                    this.scheduleReconnect()
                    return
                }
                if (res?.kind === 'gone') {
                    this.attachments.delete(sid)
                    this.clearAttachmentTimers(att)
                    att.channel._deliverGone()
                }
            }
            if (!this.hasReconnectWork()) {
                logger.warn('mux', 'no live sessions left, stop reconnecting')
                return
            }
            this.dropSocket()
            this.open()
        } finally {
            this.reconnectingAll = false
        }
    }

    /** online / 页面回到可见:立即触发退避中的重试并复位计数。 */
    private wakeRetries(): void {
        if (typeof document !== 'undefined' && document.hidden) return
        if (!this.connected) {
            if (this.reconnectTimer || this.hasReconnectWork()) {
                this.clearReconnectTimer()
                this.reconnectAttempt = 0
                if (this.ws && this.ws.readyState !== WebSocket.OPEN) this.dropSocket()
                if (this.attachments.size > 0) void this.reconnectAll()
                else this.open()
            }
        }
        for (const att of [...this.attachments.values()]) {
            if (!att.retryTimer) continue
            if (att.suppressAuto) continue
            this.clearRetryTimer(att)
            att.retryAttempt = 0
            void this.reconnectAttachment(att)
        }
    }

    private readonly onWindowOnline = () => {
        this.wakeRetries()
    }

    private readonly onVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.hidden) return
        this.wakeRetries()
    }

    /** 摘掉 socket 的回调再关,避免 close 事件又触发一轮重连。 */
    private dropSocket(): void {
        const ws = this.ws
        if (!ws) return
        this.ws = null
        this.clearConnectTimer()
        this.stats.clearRtt()
        this.setWsLatency(null)
        ws.onopen = null
        ws.onmessage = null
        ws.onclose = null
        ws.onerror = null
        try {
            ws.close()
        } catch {
            /* 已关闭的忽略 */
        }
    }

    private clearConnectTimer(): void {
        if (!this.connectTimer) return
        clearTimeout(this.connectTimer)
        this.connectTimer = null
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) return
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
    }

    private clearAttachTimer(att: Attachment): void {
        if (!att.attachTimer) return
        clearTimeout(att.attachTimer)
        att.attachTimer = null
    }

    private clearRetryTimer(att: Attachment): void {
        if (!att.retryTimer) return
        clearTimeout(att.retryTimer)
        att.retryTimer = null
    }

    private clearAttachmentTimers(att: Attachment): void {
        this.clearAttachTimer(att)
        this.clearRetryTimer(att)
    }
}

let global: Multiplexer | null = null

/** 整页共享的那一个 Multiplexer。 */
export function getMultiplexer(): Multiplexer {
    if (!global) global = new Multiplexer()
    return global
}
