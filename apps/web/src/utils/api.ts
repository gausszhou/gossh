// 与 gossh REST API 通信的薄封装。
// 认证优先使用 gossh app 交换出的 HttpOnly Cookie（浏览器自动携带）；
// 也兼容手动令牌:从页面 URL ?token= 读取并存入 sessionStorage,
// 之后所有 /api/* 请求携带 X-Gossh-Token 头（服务端同时接受
// Authorization: Bearer 与 ?token=,见 internal/api/auth.go）。
// 会话页签由客户端 localStorage 清单(utils/manifest.ts)驱动,
// 服务端只按 id 提供:创建(幂等/复活)、详情、状态批量查询、销毁。
import { logger } from './logger'
import type {
    Host, KnownHost, StateDescription, ForwardEntry, HostForwardStatus,
} from './types'

const TOKEN_KEY = 'gossh.token'

// getToken 返回访问令牌:优先 sessionStorage,其次从 URL query 解析并缓存。
export function getToken(): string {
    try {
        const cached = sessionStorage.getItem(TOKEN_KEY)
        if (cached) return cached
    } catch {
        // sessionStorage 不可用时直接解析 URL
    }
    let token = ''
    try {
        const m = /[?&]token=([^&]+)/.exec(window.location.search)
        if (m) token = decodeURIComponent(m[1])
    } catch {
        // 忽略解析失败
    }
    if (token) {
        try {
            sessionStorage.setItem(TOKEN_KEY, token)
        } catch {
            // 忽略持久化失败
        }
    }
    return token
}

export class APIError extends Error {
    status: number

    constructor(status: number, message: string) {
        super(message)
        this.status = status
    }
}

// authHeaders 附加令牌头(不覆盖调用方显式指定的同名头)。
function authHeaders(extra?: HeadersInit): HeadersInit {
    const headers: Record<string, string> = {}
    const token = getToken()
    if (token) headers['X-Gossh-Token'] = token
    if (extra) {
        for (const [k, v] of Object.entries(extra)) {
            if (v !== undefined && v !== null) headers[k] = String(v)
        }
    }
    return headers
}

async function errorMessage(res: Response, fallback: string, signal?: AbortSignal): Promise<string> {
    try {
        const body = await res.json()
        if (body && typeof body.error === 'string') return body.error
    } catch (err) {
        // 读取错误体时被超时/取消打断:必须向上抛,不能误判成服务端明确响应。
        if (signal?.aborted) throw err
        // 非 JSON 错误体,用默认消息
    }
    return fallback
}

// REST 请求默认超时:弱网下请求可能一直占着连接,页面停在 loading / 重连
// 探测一直挂着,必须给一个上界。图片上传体积可达 20MB,单独给足 2 分钟。
const DEFAULT_FETCH_TIMEOUT_MS = 10_000
const DELETE_TIMEOUT_MS = 8_000
const UPLOAD_TIMEOUT_MS = 120_000

// timedRequest 给整个请求(含响应体读取)加超时,并兼容调用方自己的
// AbortSignal(例如 status 轮询的 8s 取消)。定时器只在 consume 完成或
// 抛错后清理,避免响应头到了但响应体在弱网下卡死时请求无限挂起。
// 超时抛普通 Error(name=TimeoutError):probeSession 等靠"是否是 APIError"
// 区分服务端明确拒绝与网络没问到,超时必须属于后者。
async function timedRequest<T>(
    url: string,
    init: RequestInit | undefined,
    timeoutMs: number,
    consume: (res: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const external = init?.signal ?? undefined
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const onExternalAbort = () => controller.abort()
    if (external) {
        if (external.aborted) controller.abort()
        else external.addEventListener('abort', onExternalAbort, { once: true })
    }
    if (timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true
            controller.abort()
        }, timeoutMs)
    }
    try {
        const res = await fetch(url, { ...init, signal: controller.signal })
        return await consume(res, controller.signal)
    } catch (err) {
        if (err instanceof APIError) throw err
        if (timedOut) {
            const timeoutErr = new Error(`request to ${url} timed out after ${timeoutMs}ms`)
            timeoutErr.name = 'TimeoutError'
            logger.warn('api', '%s timed out after %dms', url, timeoutMs)
            throw timeoutErr
        }
        throw err
    } finally {
        if (timer) clearTimeout(timer)
        external?.removeEventListener('abort', onExternalAbort)
    }
}

export async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
    const method = init?.method || 'GET'
    logger.debug('api', '%s %s', method, url)
    return timedRequest(
        url,
        { ...init, headers: authHeaders(init?.headers) },
        DEFAULT_FETCH_TIMEOUT_MS,
        async (res, signal) => {
            if (!res.ok) {
                const message = await errorMessage(res, `request to ${url} failed with status ${res.status}`, signal)
                logger.warn('api', '%s %s -> %d: %s', method, url, res.status, message)
                throw new APIError(res.status, message)
            }
            return (await res.json()) as T
        },
    )
}

// fetchRaw 用于不需要读取响应体的原始请求(如 DELETE)。超时覆盖到响应头
// 返回;需要读取 JSON 响应体的调用点走 timedRequest(如 fetchJSON /
// uploadSessionImage),让超时覆盖整个响应体读取。
async function fetchRaw(url: string, init?: RequestInit, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS): Promise<Response> {
    return timedRequest(url, { ...init, headers: authHeaders(init?.headers) }, timeoutMs, async (res, signal) => {
        if (!res.ok) {
            const message = await errorMessage(res, `request to ${url} failed with status ${res.status}`, signal)
            throw new APIError(res.status, message)
        }
        return res
    })
}

// ── 错误分类 ──

// isCredentialError 判断会话/运行创建失败是否与凭据有关(需要弹凭据框):
// 后端对无效请求返回 400;认证失败(密码/口令/keyring)经创建链路返回
// 500 且错误信息含 authentication/password 等字样。兜底:任何 400 都视为
// 需要用户提供凭据(符合"任何 400 都弹凭据模态框"的约定)。
export function isCredentialError(err: unknown): boolean {
    if (err instanceof APIError) {
        if (err.status === 400) return true
        if (err.status === 500 && /password|passphrase|authenticate|authentication|permission denied/i.test(err.message)) {
            return true
        }
    }
    return false
}

// ── 会话(session) ──

export interface SessionCreateOptions {
    id?: string // 前端生成的 16 位 base36 会话 id
    host_id: string
    password?: string
    passphrase?: string
    save_password?: boolean
    save_passphrase?: boolean
}

// createSession 新建会话(幂等/复活语义);返回 201(新建)或 200(已存在)。
export async function createSession(opts: SessionCreateOptions): Promise<StateDescription> {
    const body: Record<string, unknown> = { host_id: opts.host_id }
    if (opts.id) body.id = opts.id
    if (opts.password !== undefined && opts.password !== '') body.password = opts.password
    if (opts.passphrase !== undefined && opts.passphrase !== '') body.passphrase = opts.passphrase
    if (opts.save_password) body.save_password = true
    if (opts.save_passphrase) body.save_passphrase = true
    return fetchJSON<StateDescription>('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
}

// checkSessions 批量查询清单中 id 的存活状态(status 轮询):
// 返回存活的会话,未返回的 id 即服务端已无存活记录。
// signal 由 App 轮询传入(8s 超时),避免弱网下一次请求挂死整轮状态刷新。
export async function checkSessions(ids: string[], signal?: AbortSignal): Promise<StateDescription[]> {
    if (ids.length === 0) return []
    const data = await fetchJSON<{ sessions: Record<string, StateDescription> }>(
        '/api/sessions/status',
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids }),
            signal,
        },
    )
    return data.sessions ? Object.values(data.sessions) : []
}

// getSession 获取单个会话详情。
export async function getSession(id: string): Promise<StateDescription | null> {
    try {
        return await fetchJSON<StateDescription>(`/api/sessions/${encodeURIComponent(id)}`)
    } catch {
        return null
    }
}

// SessionProbe 是三态探测结果 —— 关键在于把"服务端说没有"与"没问到服务端"
// 分开:
//   alive       服务端明确回答会话存在且未销毁
//   gone        服务端明确回答不存在(404),或已销毁/进程已退出
//   unreachable 探测本身失败(断网、服务重启中、5xx),会话状态未知
//
// 混用这两种失败会让一次服务重启变成不可恢复的终态:重连时把"问不到"
// 当成"已消失",前端就切到"会话已销毁"弹窗(只剩关闭按钮,没有重连),
// 而那个会话其实还在服务端跑着。
export type SessionProbe =
    | { kind: 'alive'; session: StateDescription }
    | { kind: 'gone' }
    | { kind: 'unreachable'; error: unknown }

// probeSession 查询单个会话,保留失败原因而不是像 getSession 那样一律
// 回 null。404 是服务端唯一明确的"该会话不存在";其余错误只能说明这次
// 没问到,不能据此判死。
export async function probeSession(id: string): Promise<SessionProbe> {
    try {
        const session = await fetchJSON<StateDescription>(`/api/sessions/${encodeURIComponent(id)}`)
        if (session.state === 'destroyed' || session.exited) return { kind: 'gone' }
        return { kind: 'alive', session }
    } catch (err) {
        if (err instanceof APIError && err.status === 404) return { kind: 'gone' }
        return { kind: 'unreachable', error: err }
    }
}

export async function destroySession(id: string): Promise<void> {
    try {
        await fetchRaw(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }, DELETE_TIMEOUT_MS)
    } catch {
        // 会话可能已经不存在;超时也静默,避免页签销毁按钮一直挂着
    }
}

// updateSessionTitle 持久化会话标题(PUT /api/sessions/{id}/title)。
export async function updateSessionTitle(id: string, title: string): Promise<void> {
    try {
        await fetchJSON<{ title: string }>(`/api/sessions/${encodeURIComponent(id)}/title`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title }),
        })
    } catch {
        // 标题持久化失败不阻塞界面
    }
}

// setSessionLocked 锁定/解锁会话:锁定后服务端空闲淘汰跳过该会话。
export async function setSessionLocked(id: string, locked: boolean): Promise<boolean> {
    const res = await fetchJSON<{ locked: boolean }>(`/api/sessions/${encodeURIComponent(id)}/lock`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locked }),
    })
    return res.locked
}

// uploadSessionImage 把浏览器剪贴板里的图片暂存到会话运行的位置,返回
// 该位置上的绝对路径。调用方随后把路径粘进终端(opencode 等支持路径粘贴
// 的 TUI 会把它转成附件)。图片字节不能再走 WS 输入帧:多路复用帧只有
// 16 位长度(≤64KB),而且 PTY 本身没有图片语义。
export interface PastedImage {
    path: string
}

export async function uploadSessionImage(id: string, image: Blob): Promise<PastedImage> {
    const url = `/api/sessions/${encodeURIComponent(id)}/paste-image`
    return timedRequest(
        url,
        {
            method: 'POST',
            headers: image.type ? { 'Content-Type': image.type } : undefined,
            body: image,
        },
        UPLOAD_TIMEOUT_MS,
        async (res, signal) => {
            if (!res.ok) {
                const message = await errorMessage(res, `request to ${url} failed with status ${res.status}`, signal)
                throw new APIError(res.status, message)
            }
            return (await res.json()) as PastedImage
        },
    )
}

// ── 主机清单(host inventory) ──

export async function listHosts(): Promise<Host[]> {
    return fetchJSON<Host[]>('/api/hosts')
}

// createHost 新建主机;id 由服务端生成。
export async function createHost(host: Host): Promise<Host> {
    return fetchJSON<Host>('/api/hosts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(host),
    })
}

// updateHost 整字段替换 PUT /api/hosts/{id}。
export async function updateHost(host: Host): Promise<Host> {
    return fetchJSON<Host>(`/api/hosts/${encodeURIComponent(host.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(host),
    })
}

export async function deleteHost(id: string): Promise<void> {
    await fetchRaw(`/api/hosts/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// ── 已知主机密钥(TOFU trust store) ──

export async function listKnownHosts(): Promise<KnownHost[]> {
    return fetchJSON<KnownHost[]>('/api/known-hosts')
}

export async function forgetKnownHost(addr: string): Promise<void> {
    await fetchRaw(`/api/known-hosts/${encodeURIComponent(addr)}`, { method: 'DELETE' })
}

// ── 系统钥匙串秘密 ──

export interface SecretInput {
    kind: 'password' | 'passphrase'
    addr?: string
    user?: string
    key_path?: string
    secret: string
}

export async function setSecret(input: SecretInput): Promise<void> {
    await fetchJSON('/api/secrets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
    })
}

export async function deleteSecret(input: Omit<SecretInput, 'secret'>): Promise<void> {
    const q = new URLSearchParams()
    if (input.kind === 'password') {
        q.set('kind', 'password')
        if (input.addr) q.set('addr', input.addr)
        if (input.user) q.set('user', input.user)
    } else {
        q.set('kind', 'passphrase')
        if (input.key_path) q.set('key_path', input.key_path)
    }
    await fetchRaw(`/api/secrets?${q.toString()}`, { method: 'DELETE' })
}

// ── 端口转发(绑定会话) ──

export async function listForwards(sessionId: string): Promise<ForwardEntry[]> {
    return fetchJSON<ForwardEntry[]>(`/api/sessions/${encodeURIComponent(sessionId)}/forwards`)
}

export interface ForwardInput {
    kind: 'local' | 'remote' | 'dynamic'
    bind: string
    target?: string
}

export async function addForward(sessionId: string, input: ForwardInput): Promise<ForwardEntry> {
    return fetchJSON<ForwardEntry>(`/api/sessions/${encodeURIComponent(sessionId)}/forwards`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
    })
}

export async function deleteForward(sessionId: string, forwardId: string): Promise<void> {
    await fetchRaw(`/api/sessions/${encodeURIComponent(sessionId)}/forwards/${encodeURIComponent(forwardId)}`, {
        method: 'DELETE',
    })
}

// ── 端口转发(主机常驻,ADR-0007) ──

// listHostForwardStatus 拉取主机常驻转发的运行时状态(running/pending/failed/disabled)。
export async function listHostForwardStatus(hostId: string): Promise<HostForwardStatus[]> {
    return fetchJSON<HostForwardStatus[]>(`/api/hosts/${encodeURIComponent(hostId)}/forwards`)
}

// ── 部署级页面标题 ──

export async function getPageTitle(): Promise<string> {
    const data = await fetchJSON<{ title: string }>('/api/title')
    return data.title || ''
}

export async function setPageTitle(title: string): Promise<string> {
    const data = await fetchJSON<{ title: string }>('/api/title', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
    })
    return data.title || ''
}

// ── 屏幕分享(信令,见 internal/api/share.go) ──

export interface ShareCreated {
    // 发布方用内部 id 打开信令连接、取消分享
    id: string
    // 给观看者的一次性分享码(单次有效,过期作废)
    code: string
    // 分享码的等待截止时间(RFC3339)
    expires_at: string
}

// createShare 新建一次分享。发布方需要访问令牌(本模块的请求都会带上)。
export async function createShare(): Promise<ShareCreated> {
    return fetchJSON<ShareCreated>('/api/shares', { method: 'POST' })
}

// deleteShare 取消一次分享:观看方的信令连接随之关闭。
export async function deleteShare(id: string): Promise<void> {
    await fetchRaw(`/api/shares/${encodeURIComponent(id)}`, { method: 'DELETE' })
}
