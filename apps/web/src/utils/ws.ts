import { logger } from './logger'
import { getMultiplexer } from './multiplexer'
import { EVENT_PREEMPTED, EVENT_DESTROYED, EVENT_EXITED, type SessionResolution } from './session-channel'
import { decodeLatencyPayload } from './latency'

// 终端收发层:一个会话一条逻辑通道,通道跑在全局共享的那条 WebSocket 上
// (多路复用,见 utils/multiplexer.ts 与 docs/design/ws-multiplex.md)。
// 帧格式与服务端 internal/terminal/protocol.go 一致;路由头由 Multiplexer
// 加解,这里看到的仍是老协议那套 [type byte][payload]。

export const WS_PROTOCOLS = ['webtty']

// 客户端(→服务端):输入 / 终端尺寸
const MSG_INPUT = 0x31 // '1'
const MSG_RESIZE = 0x33 // '3'

// 服务端(→客户端):输出 / 窗口标题 / 偏好 / 重连秒数 / 握手完成
const MSG_OUTPUT = 0x31
const MSG_WINDOW_TITLE = 0x33
const MSG_PREFERENCES = 0x34
const MSG_RECONNECT = 0x35
const MSG_REPLAY_DONE = 0x36 // 历史重放已移除;该帧仍是"输入可上行"握手标记
// 服务端→客户端:gossh 服务端 ↔ 主机的 SSH 往返延时(第二段),payload 是
// JSON 数字毫秒;空 payload 表示未知(未测得/探测超时)。
const MSG_HOST_LATENCY = 0x37 // '7' SetHostLatency

const decoder = new TextDecoder()

// 被抢占:服务端通过会话事件 'E' 告知,不再用 1013 关闭整条连接 ——
// 一条连接上还有别的会话,不能因为一个被接管就全断。
const PREEMPTED_MESSAGE = 'Session is already attached by another client'
const DESTROYED_MESSAGE = 'Session was destroyed'

// TermHandle:xterm 组件只需暴露这几个能力,其余由本模块直接处理。
export interface TermHandle {
    info(): { columns: number, rows: number }
    write(data: Uint8Array): void
    setWindowTitle(title: string): void
    reset(): void
    deactivate(): void
    onInput(callback: (input: string) => void): void
    onResize(callback: (columns: number, rows: number) => void): void
    // 解析完成事件(返回退订函数):输入上行等待重放解析完再开启。
    onWriteParsed(callback: () => void): (() => void) | undefined
}

export interface WSHooks {
    onConnect?: () => void
    onDisconnect?: (message: string) => void
    onGone?: () => void
    // 第二段实测 RTT(毫秒):gossh 服务端 ↔ 该会话所连主机。由上层展示
    // 在会话工具条;null 表示未知(未测得、探测超时或通道断开)。
    onHostLatency?: (ms: number | null) => void
    // 渲染就绪:收到服务端握手标记(MSG_REPLAY_DONE)。CaptureView 据此
    // 置 window.__gottyCaptureReady,供无头浏览器(capture browser 引擎)
    // 轮询后截图。
    onReady?: () => void
    // 重连前确认会话是否仍在,三态见 SessionResolution。
    resolveSession?: () => Promise<SessionResolution>
}

// columns/rows 太小即视为"容器尚未就绪"的探测值(FitAddon 在隐藏
// 容器上会把 rows 钳到 1):发出去会把 PTY 缩成 1 行,画面只剩一行、
// 无法向下。过滤,等真实尺寸(激活后的 fit)再发。
function saneSize(columns: number, rows: number): boolean {
    return columns >= 2 && rows >= 2
}

export interface WSWrapper {
    close(): void
    reconnect(): void
}

// openTerminalWS 在一个会话的逻辑通道上完成收发桥接。
// 返回 { close, reconnect } 供组件在卸载/断开弹窗时调用。
export function openTerminalWS(term: TermHandle, sessionId: string, hooks: WSHooks = {}): WSWrapper {
    let closed = false
    // xterm 的 onData/onResize 是累加事件:每次 attach 若重新注册,
    // 重连后一次按键会发送多次输入 → 输入输出重复。只注册一次。
    let inputBound = false
    // 输入上行开关:attach 握手完成前关闭。xterm 会对流中出现的终端
    // 查询(DSR/DECRQM/OSC)自动生成应答并经 onData 上行;若在握手完成前
    // 写回 PTY,等于向并不等待的程序注入陈旧应答。收到服务端
    // MSG_REPLAY_DONE 后仍不立即开启 —— xterm 对重放字节流的解析是
    // 异步的,解析中生成的应答会在开启后才到达;这些陈旧应答写回 PTY
    // 后,前台 shell 会把转义载荷显示成乱码(退出 opencode 后刷新所见
    // 的 "10;rgb:..." "$y" 文本)。等重放解析完成(onWriteParsed)再
    // 开启,REPLAY_GATE_MAX_MS 封顶兜底,避免长时间无法输入。
    let inputEnabled = false
    const REPLAY_GATE_MAX_MS = 2000
    let gateTimer: ReturnType<typeof setTimeout> | null = null
    // 解析完成回调的退订;关闭时清理,防跨连接残留。
    let parsedUnsub: (() => void) | null = null

    const clearTimers = () => {
        if (gateTimer) {
            clearTimeout(gateTimer)
            gateTimer = null
        }
        if (parsedUnsub) {
            parsedUnsub()
            parsedUnsub = null
        }
    }

    const mux = getMultiplexer()

    const channel = mux.attach(sessionId, {
        resolve: hooks.resolveSession,

        onOpen: () => {
            logger.info('ws', 'attached session=%s', sessionId)
            hooks.onConnect?.()
            // 附着(含重连)后补报一次当前尺寸,让 PTY 与会话恢复后的
            // 前端几何一致(服务端默认尺寸可能不同)。
            const { columns, rows } = term.info()
            if (saneSize(columns, rows)) {
                channel.send(MSG_RESIZE, JSON.stringify({ columns, rows }))
            }
        },

        onFrame: (type, payload) => {
            logger.debug('ws', '<<< frame 0x%s len=%d (session=%s)', type.toString(16), payload.length, sessionId)
            switch (type) {
                case MSG_OUTPUT:
                    term.write(payload)
                    break
                case MSG_WINDOW_TITLE:
                    term.setWindowTitle(decoder.decode(payload))
                    break
                case MSG_PREFERENCES:
                    break // xterm 构造参数已配置,无需动态应用
                case MSG_RECONNECT: {
                    // 兼容旧服务端的 SetReconnect 帧;弱网 P0 后自动重连不再
                    // 由 --reconnect 授权,固定按 0.5s 退避重试。
                    mux.setReconnectSeconds(Number(decoder.decode(payload)) || 0)
                    break
                }
                case MSG_HOST_LATENCY: {
                    hooks.onHostLatency?.(decodeLatencyPayload(payload))
                    break
                }
                case MSG_REPLAY_DONE:
                    // 重放字节已全部交给 xterm,但解析是异步的;解析过程中
                    // xterm 对重放里的查询生成自动应答 —— 若此刻开启上行,
                    // 这些陈旧应答会写回 PTY,前台 shell 把它们显示成乱码。
                    // 等 onWriteParsed(重放解析完成)再开启;600ms 兜底防卡。
                    hooks.onReady?.() // 握手已到:渲染就绪(供 capture 截图驱动)
                    if (gateTimer) {
                        clearTimeout(gateTimer)
                        gateTimer = null
                    }
                    parsedUnsub?.()
                    let opened = false
                    const open = () => {
                        if (opened) return
                        opened = true
                        inputEnabled = true
                        parsedUnsub?.()
                        parsedUnsub = null
                    }
                    parsedUnsub = term.onWriteParsed(open) ?? null
                    gateTimer = setTimeout(() => {
                        if (!opened) {
                            inputEnabled = true
                            opened = true
                            parsedUnsub?.()
                            parsedUnsub = null
                        }
                    }, 600)
                    break
            }
        },

        onEvent: (status) => {
            if (status === EVENT_DESTROYED || status === EVENT_EXITED) {
                logger.warn('ws', 'session ended (status=0x%s session=%s)', status.toString(16), sessionId)
                clearTimers()
                inputEnabled = false
                term.deactivate()
                hooks.onGone?.()
                hooks.onHostLatency?.(null)
                return
            }
            if (status === EVENT_PREEMPTED) {
                // 别的客户端接管了这个会话:告知用户;自动重连由
                // Multiplexer 抑制,但保留弹窗里的手动"重新连接"入口。
                logger.warn('ws', 'preempted (session=%s)', sessionId)
                clearTimers()
                inputEnabled = false
                term.deactivate()
                hooks.onDisconnect?.(PREEMPTED_MESSAGE)
                hooks.onHostLatency?.(null)
            }
        },

        onClose: (message) => {
            clearTimers()
            inputEnabled = false
            term.deactivate()
            logger.info('ws', 'closed session=%s msg=%s', sessionId, message)
            hooks.onDisconnect?.(message)
            hooks.onHostLatency?.(null)
        },

        onGone: () => {
            logger.warn('ws', 'session gone (session=%s)', sessionId)
            hooks.onGone?.()
        },

        onFail: (reason) => {
            logger.warn('ws', 'attach rejected (session=%s): %s', sessionId, reason)
            clearTimers()
            inputEnabled = false
            term.deactivate()
            hooks.onGone?.()
            hooks.onHostLatency?.(null)
        },
    })

    // 回调只绑定一次;闭包引用的是最新 channel,始终发往当前附着。
    if (!inputBound) {
        inputBound = true
        term.onInput((input) => {
            if (inputEnabled && !closed) channel.send(MSG_INPUT, input)
        })
        term.onResize((columns, rows) => {
            if (saneSize(columns, rows) && !closed) {
                channel.send(MSG_RESIZE, JSON.stringify({ columns, rows }))
            }
        })
    }

    return {
        close() {
            closed = true
            clearTimers()
            channel.close()
        },
        reconnect() {
            // 手动重连:允许从被抢占抑制态恢复;自动重连由 Multiplexer
            // 按退避调度,首次手动重连复位计数并立即探测。
            clearTimers()
            term.reset()
            inputEnabled = false
            mux.reconnectSession(sessionId)
        },
    }
}
