// 屏幕分享(WebRTC):发布方用 getDisplayMedia 捕获当前标签页,把视频轨
// 单向发给观看方。媒体走两个浏览器之间的 P2P 直连(只有主机候选,
// 不配 STUN/TURN —— 同机与局域网可用,跨 NAT 连不上);gossh 服务端
// 只做信令中继,见 internal/api/share.go。
//
// 这里的纯函数(信令 URL 拼装、控制消息判定)在 Node 单测里直接验证。

// 服务端在观看方就位后发给发布方的控制消息(JSON 文本)。
export interface ViewerJoinedMessage {
    type: 'viewer-joined'
}

// 一条信令文本的形态(发布方的 offer/候选、观看方的 answer/候选)。
export interface ShareSignal {
    sdp?: RTCSessionDescriptionInit
    candidate?: RTCIceCandidateInit
}

// isViewerJoined 判断一条信令文本是不是"观看方已就位"控制消息。
export function isViewerJoined(data: string): boolean {
    try {
        const msg = JSON.parse(data)
        return msg && msg.type === 'viewer-joined'
    } catch {
        return false
    }
}

// parseShareSignal 解析一条信令文本;不是 JSON 对象时返回 null。
export function parseShareSignal(data: string): ShareSignal | null {
    try {
        const msg = JSON.parse(data)
        if (msg && typeof msg === 'object') return msg as ShareSignal
    } catch {
        // 非 JSON 文本:不是信令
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

// signalingURL 拼出信令 WebSocket 地址。参数用 URLSearchParams 编码,
// 观看方的分享码与发布方的 id 都只出现在查询串里。
export function signalingURL(
    protocol: string,
    host: string,
    role: 'publish' | 'watch',
    param: { id?: string; code?: string; token?: string },
): string {
    const scheme = protocol === 'https:' ? 'wss:' : 'ws:'
    const q = new URLSearchParams()
    if (param.id) q.set('id', param.id)
    if (param.code) q.set('code', param.code)
    if (param.token) q.set('token', param.token)
    return `${scheme}//${host}/share/${role}?${q.toString()}`
}
