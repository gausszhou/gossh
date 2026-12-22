// 共享前端类型:跨组件传递的 UI 状态与 API 契约的 TS 描述。
// 与后端 REST 契约一一对应(字段名严格匹配 internal/api/*.go 的 JSON tag)。

// ── API 契约类型(对应后端 JSON 字段) ──

export type SessionState = 'idle' | 'running' | 'destroyed'

export interface ConnectSpec {
    host_id: string
    name: string
    addr?: string
    user?: string
}

// POST /api/sessions 的返回体(StateDescription)。
export interface StateDescription {
    id: string
    state: SessionState
    spec: ConnectSpec
    exited: boolean
    title?: string // 服务端持久化标题(空 = 未设置)
    locked?: boolean // 已锁定:豁免服务端空闲淘汰
    created_at: string // RFC3339
}

export type CredentialKind = 'default' | 'key' | 'agent' | 'password'

export interface Credential {
    kind: CredentialKind
    key_path?: string // kind === 'key'
}

export interface HostForward {
    kind: string // 'local' | 'remote' | 'dynamic'
    bind: string
    target?: string
    enabled?: boolean // 缺省视作 true(与后端 nil 语义一致)
}

// GET /api/hosts/{id}/forwards 的单条记录(配置 + 运行时状态)。
export interface HostForwardStatus {
    id?: string // 运行中的转发条目 id,其余状态为空
    kind: string
    bind: string
    target?: string
    status: 'running' | 'pending' | 'failed' | 'disabled'
    error?: string
}

// GET /api/hosts 的单条记录。
export interface Host {
    id: string
    name: string
    address: string
    port?: number
    user: string
    credential: Credential
    forwards?: HostForward[]
    created_at?: number
    updated_at?: number
    // 内置的本地服务器(本机终端):服务端合成的虚拟记录,不在主机清单里,
    // 只有「连接」可用(不能编辑/转发/删除)。
    builtin?: boolean
}



// GET /api/known-hosts 的单条记录。
export interface KnownHost {
    addr: string
    key_type: string
    fingerprint: string
    first_seen: number
}

// 会话级端口转发条目。
export interface ForwardEntry {
    id: string
    kind: 'local' | 'remote' | 'dynamic'
    bind: string
    target: string
}

// ── 前端页签模型 ──

export type TabKind = 'ssh'

export interface AppTab {
    id: string // 页签唯一 id:ssh → 会话 id
    kind: TabKind
    title: string
    // 会话绑定
    sessionId?: string
    hostId?: string
    hostName?: string
    hostLabel?: string // "user@addr:port" 展示用
    // 存活状态(status 轮询)与 WS 附着状态
    alive?: boolean
    connected?: boolean
    locked?: boolean // 已锁定:豁免服务端空闲淘汰
    hostLatency?: number // 第二段延时:服务端 ↔ 主机 RTT(ms)
    command?: string
    createdAt: number
}

// 凭据弹窗提交载荷(会话连接的重试参数)。
export interface CredentialPayload {
    password?: string
    passphrase?: string
    savePassword: boolean
    savePassphrase: boolean
}
