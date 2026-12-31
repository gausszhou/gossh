// 屏幕分享的链接与地址辅助函数。状态同步协议见 share-sync.ts。
//
// 这里的纯函数(信令 URL 拼装、控制消息判定、下行帧解析)在 Node 单测里
// 直接验证。

// 服务端在观看方就位后发给发布方的控制消息(JSON 文本)。
export interface ViewerJoinedMessage {
    type: 'viewer-joined'
}

// /share/watch 下行二进制帧:1 字节类型 + 负载。
export const SHARE_FRAME_OUTPUT = 0x31 // '1' 原始终端输出
export const SHARE_FRAME_SIZE = 0x73 // 's' 终端尺寸 JSON

export interface ShareFrame {
    type: number
    payload: Uint8Array
}

export interface ShareSize {
    columns: number
    rows: number
}

// isViewerJoined 判断一条文本消息是不是"观看方已就位"控制消息。
export function isViewerJoined(data: string): boolean {
    try {
        const msg = JSON.parse(data)
        return msg && msg.type === 'viewer-joined'
    } catch {
        return false
    }
}

// decodeShareFrame 解析一条下行二进制帧;空帧返回 null。
export function decodeShareFrame(data: ArrayBuffer | Uint8Array): ShareFrame | null {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    if (bytes.length === 0) return null
    return { type: bytes[0], payload: bytes.subarray(1) }
}

// parseShareSize 解析尺寸帧负载;字段不合法返回 null。
export function parseShareSize(payload: Uint8Array): ShareSize | null {
    try {
        const text = new TextDecoder().decode(payload)
        const msg = JSON.parse(text)
        if (
            msg &&
            Number.isInteger(msg.columns) &&
            Number.isInteger(msg.rows) &&
            msg.columns >= 2 &&
            msg.rows >= 2
        ) {
            return { columns: msg.columns, rows: msg.rows }
        }
    } catch {
        // 非 JSON 或损坏的尺寸帧:忽略
    }
    return null
}

// 分享链接把一次性分享码放在片段里(#code=...):片段不会随请求发到
// 服务端,也不会进访问日志;观看页的 main.js 从 location.hash 读取。
export function shareLink(origin: string, code: string): string {
    return `${origin.replace(/\/+$/, '')}/share#code=${encodeURIComponent(code)}`
}

// shareCodeFromHash 从 location.hash 里取分享码;没有或不合法返回空串。
// 只接受十六进制分享码(服务端生成的是 32 位小写 hex)。
export function shareCodeFromHash(hash: string): string {
    const m = /(?:^#|&)code=([0-9a-fA-F]+)(?:&|$)/.exec(hash)
    return m ? m[1].toLowerCase() : ''
}

// signalingURL 拼出分享通道 WebSocket 地址。参数用 URLSearchParams 编码,
// 观看方的分享码与发布方的 id 都只出现在查询串里。
export function signalingURL(
    protocol: string,
    host: string,
    role: 'publish' | 'watch',
    param: { id?: string; code?: string; token?: string; resume?: string },
): string {
    const scheme = protocol === 'https:' ? 'wss:' : 'ws:'
    const q = new URLSearchParams()
    if (param.id) q.set('id', param.id)
    if (param.code) q.set('code', param.code)
    if (param.resume) q.set('resume', param.resume)
    if (param.token) q.set('token', param.token)
    return `${scheme}//${host}/share/${role}?${q.toString()}`
}
