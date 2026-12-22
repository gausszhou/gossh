import { logger } from './logger'

// 多路复用协议的帧编解码与逻辑通道。
// 帧格式(与服务端 internal/terminal/protocol.go 一致):
//
//	[session_id (16B)] [type (1B)] [len (2B BE)] [payload (len B)]
//
// session_id 全 0x00 表示"连接级"消息(Ping/Pong),否则是会话级。
// 会话级 payload 仍是老协议那一套 [type][payload] 帧,只是外面套了路由头,
// 因此 xterm 桥接逻辑(utils/ws.ts)一行都不用改。

export const SESSION_ID_LEN = 16
export const ROUTED_HEADER_LEN = SESSION_ID_LEN + 3
const MAX_PAYLOAD = 0xffff

// 连接级:16 个 0x00
const CONN_LEVEL_SID = '\0'.repeat(SESSION_ID_LEN)

// 多路复用控制消息
export const MSG_ATTACH = 0x41 // 'A' C→S 附着
export const MSG_DETACH = 0x44 // 'D' C→S 分离
export const MSG_ATTACH_OK = 0x61 // 'a' S→C 附着成功
export const MSG_ATTACH_FAIL = 0x62 // 'b' S→C 附着失败,payload 是原因
export const MSG_SESSION_EVENT = 0x45 // 'E' S→C 会话事件,payload 1 字节

// 会话事件状态
export const EVENT_PREEMPTED = 0x01 // 被其他客户端接管
export const EVENT_DESTROYED = 0x02 // 会话已销毁
export const EVENT_EXITED = 0x03 // 会话进程自行退出(非 REST 销毁)

// DisconnectNotice 是断开原因的离散表示,避免把内部标记("服务端暂时不可达")
// 与可直接展示的文案混在同一个字符串里;由上层决定是否翻译成用户文案。
export type DisconnectNotice =
    | { kind: 'message'; message: string }
    | { kind: 'unreachable' }

// 握手完成前上行帧缓存的上限(见 SessionChannel.pending)。
const PENDING_LIMIT = 64

export interface RoutedFrame {
    /** 会话 id;连接级帧为空串。 */
    sid: string
    /** 是否为连接级帧。 */
    connLevel: boolean
    type: number
    payload: Uint8Array
}

function writeSid(frame: Uint8Array, sid: string): void {
    for (let i = 0; i < SESSION_ID_LEN; i++) {
        frame[i] = i < sid.length ? sid.charCodeAt(i) & 0xff : 0
    }
}

/** 编码一条会话级路由帧。 */
export function encodeRouted(sid: string, type: number, payload: Uint8Array = EMPTY): Uint8Array {
    const frame = new Uint8Array(ROUTED_HEADER_LEN + payload.length)
    writeSid(frame, sid)
    frame[SESSION_ID_LEN] = type
    frame[SESSION_ID_LEN + 1] = (payload.length >> 8) & 0xff
    frame[SESSION_ID_LEN + 2] = payload.length & 0xff
    frame.set(payload, ROUTED_HEADER_LEN)
    return frame
}

const EMPTY = new Uint8Array(0)

/** 编码一条连接级路由帧(Ping)。 */
export function encodeConnLevel(type: number, payload: Uint8Array = EMPTY): Uint8Array {
    const frame = new Uint8Array(ROUTED_HEADER_LEN + payload.length)
    writeSid(frame, CONN_LEVEL_SID)
    frame[SESSION_ID_LEN] = type
    frame[SESSION_ID_LEN + 1] = (payload.length >> 8) & 0xff
    frame[SESSION_ID_LEN + 2] = payload.length & 0xff
    frame.set(payload, ROUTED_HEADER_LEN)
    return frame
}

/** 解码一条路由帧;格式不合法时返回 null(调用方丢弃即可)。 */
export function decodeRouted(data: Uint8Array): RoutedFrame | null {
    if (data.length < ROUTED_HEADER_LEN) return null
    const raw = new Array(SESSION_ID_LEN)
    for (let i = 0; i < SESSION_ID_LEN; i++) raw[i] = data[i]
    const sid = String.fromCharCode(...raw)
    const connLevel = sid === CONN_LEVEL_SID
    const type = data[SESSION_ID_LEN]
    const declared = (data[SESSION_ID_LEN + 1] << 8) | data[SESSION_ID_LEN + 2]
    const payload = data.subarray(ROUTED_HEADER_LEN)
    if (declared !== payload.length || declared > MAX_PAYLOAD) return null
    return { sid: connLevel ? '' : sid, connLevel, type, payload }
}

// ---------------------------------------------------------------------------
// 逻辑通道
// ---------------------------------------------------------------------------

/**
 * 通道的写出口。由 Multiplexer 实现:通道只管"我要发什么",
 * 往哪条 socket 上发、要不要先重连,都是 Multiplexer 的事。
 */
export interface ChannelWire {
    send(sid: string, type: number, payload: Uint8Array): void
    /** 主动分离:通知服务端释放通道,会话本身保留。 */
    detach(sid: string): void
}

// SessionResolution 是重连前的会话探测结果(由 api.probeSession 加上
// "凭清单重建"推导):
//
//   alive       直接(重)附着
//   gone        会话确实没了(不存在/已销毁/重建被拒)→ onGone
//   unreachable 探测失败,会话状态未知(服务端重启中/断网)→ 退避重试,
//               绝不能判成 gone,否则一次重启就把断线变成终态
export type SessionResolution =
    | { kind: 'alive'; id: string }
    | { kind: 'gone' }
    | { kind: 'unreachable' }

export interface ChannelHandlers {
    /** 附着成功(收到 'a'),此后才开始推输出。 */
    onOpen?: () => void
    /** 附着失败(收到 'b'),payload 是服务端给的原因。 */
    onFail?: (reason: string) => void
    /** 会话级数据帧。 */
    onFrame?: (type: number, payload: Uint8Array) => void
    /** 会话事件:'E' 帧的 status。 */
    onEvent?: (status: number) => void
    /** 通道关闭(连接断开或本地 close)。 */
    onClose?: (notice: DisconnectNotice) => void
    /** 重连前确认会话是否仍在,三态见 SessionResolution。 */
    resolve?: () => Promise<SessionResolution>
    /** 重连前发现会话已不存在(被销毁/淘汰)。 */
    onGone?: () => void
}

/**
 * SessionChannel 是一次 attach 的逻辑通道,等价于老协议里的一条 WebSocket:
 * 读写都带上自己的 sid,由 Multiplexer 在同一条 socket 上复用。
 */
export class SessionChannel {
    private opened = false
    private closed = false
    // 握手完成('a' 到达)前的上行帧缓存。客户端在发出 'A' 之后不等
    // 回执就继续发会话帧 —— ws.ts 附着后立刻上报终端尺寸 —— 这些帧
    // 若直接上线,要么撞上尚未建好的 socket,要么赶在服务端注册通道
    // 之前到达而被丢弃,首连的 resize 帧就是这么丢的(PTY 停在默认
    // 80x24)。缓存到 open 后按原序冲刷。有界:正常流程最多攒一条
    // resize,超限说明对端长时间不应答,丢新的保旧的。
    private pending: Array<{ type: number, payload: Uint8Array }> = []

    constructor(
        readonly sid: string,
        private wire: ChannelWire,
        private handlers: ChannelHandlers = {},
    ) {}

    /** 发送一条会话级帧(type + payload)。 */
    send(type: number, payload?: Uint8Array | string): void {
        if (this.closed) return
        const body =
            payload === undefined
                ? EMPTY
                : typeof payload === 'string'
                  ? new TextEncoder().encode(payload)
                  : payload
        if (!this.opened) {
            if (this.pending.length < PENDING_LIMIT) {
                this.pending.push({ type, payload: body })
            }
            return
        }
        this.wire.send(this.sid, type, body)
    }

    /** 主动分离并丢弃后续回调。 */
    close(): void {
        if (this.closed) return
        this.closed = true
        this.wire.detach(this.sid)
    }

    // ---- 以下由 Multiplexer 调用 ----

    /** 同一 sid 重新挂载(组件重建)时替换上层的回调集合。 */
    _setHandlers(handlers: ChannelHandlers): void {
        this.handlers = handlers
    }

    _deliverOpen(): void {
        if (this.opened || this.closed) return
        this.opened = true
        // 先冲刷缓存帧再回调 onOpen:上层在 onOpen 之后发的帧必须排在
        // 缓存之后,顺序不能乱。
        const buffered = this.pending
        this.pending = []
        for (const f of buffered) {
            this.wire.send(this.sid, f.type, f.payload)
        }
        this.handlers.onOpen?.()
    }

    _deliverFail(reason: string): void {
        if (this.closed) return
        logger.warn('channel', 'attach failed (session=%s): %s', this.sid, reason)
        this.handlers.onFail?.(reason)
    }

    _deliverFrame(type: number, payload: Uint8Array): void {
        if (this.closed) return
        this.handlers.onFrame?.(type, payload)
    }

    _deliverEvent(status: number): void {
        if (this.closed) return
        this.handlers.onEvent?.(status)
    }

    _deliverGone(): void {
        // 允许在断开(closed=true)后仍通知:断线重连的三态探测确认 gone 时,
        // 通道可能已因底层连接断开而关闭,但上层仍必须收到终态回调。
        this.closed = true
        this.opened = false
        this.pending = []
        this.handlers.onGone?.()
    }

    /** Multiplexer 在连接断开或自己移除通道时调用;notice 描述断开原因。 */
    _deliverClose(notice: DisconnectNotice): void {
        if (this.closed) return
        this.closed = true
        // 清掉 opened:重连复用这条通道(_reopen)后要重新走一遍
        // "缓存到 open 再冲刷",否则重连窗口期发的帧照样会被丢掉。
        this.opened = false
        this.handlers.onClose?.(notice)
    }

    /** 重连后复用:清掉"已关闭/已附着"标记,让这条通道继续收帧。 */
    _reopen(): void {
        this.closed = false
        this.opened = false
    }

    /** 静默摘除(抢占/销毁/AttachFail/终态释放):不再回调上层,不参与重连。 */
    _retire(): void {
        this.closed = true
        this.opened = false
        this.pending = []
    }

    get isClosed(): boolean {
        return this.closed
    }
}
