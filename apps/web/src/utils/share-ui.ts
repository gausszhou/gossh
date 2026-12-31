import type { AppTab, Host } from './types'

// 明确允许跨分享边界的数据。不得把 Host、表单草稿或组件响应对象直接
// 序列化：它们可能携带令牌、凭据、私钥路径或以后新增的敏感字段。
export interface SharedHostForm {
    edit: boolean
    name: string
    address: string
    port: number | null
    user: string
    credentialKind: string
    keyPresent: boolean
    passwordPresent: boolean
    savePassword: boolean
    saving: boolean
    errorKey: '' | 'hostForm.required' | 'hostForm.portInvalid' | 'common.error'
}

export interface SharedCredentialDialog {
    message: string
    passwordPresent: boolean
    passphrasePresent: boolean
    savePassword: boolean
    busy: boolean
    hasError: boolean
}

export interface SharedSettingsDialog {
    tokenPresent: boolean
    knownHosts: { addr: string; keyType: string; fingerprint: string }[]
    knownHostsLoading: boolean
    knownHostsError: boolean
    theme: 'system' | 'dark' | 'light'
    language: 'zh' | 'en'
    systemTheme: 'dark' | 'light'
    title: string
    saving: boolean
    titleStatus: string
    titleStatusOk: boolean
}

export interface SharedNetworkDialog {
    connected: boolean
    latency: string
    jitter: string
    upSpeed: string
    downSpeed: string
    upTraffic: string
    downTraffic: string
}

export interface SharedForwardsDialog {
    kind: string
    bind: string
    target: string
    rows: { kind: string; bind: string; target: string; enabled: boolean; status: string }[]
    busy: boolean
    hasError: boolean
}

export interface SharedHostList {
    menuHostId: string
    confirmingDeleteId: string
    scrollTop: number
    deleteFailed: boolean
}

export interface SharedUI {
    hosts: Host[]
    tabs: AppTab[]
    activeId: string
    sidebarCollapsed: boolean
    sidebarWidth: number
    theme: 'light' | 'dark'
    language: 'zh' | 'en'
    hostForm: SharedHostForm | null
    credentialOpen: boolean
    settingsOpen: boolean
    networkOpen: boolean
    forwardsOpen: boolean
    credentialDialog: SharedCredentialDialog | null
    settingsDialog: SharedSettingsDialog | null
    networkDialog: SharedNetworkDialog | null
    forwardsDialog: SharedForwardsDialog | null
    hostList: SharedHostList
}

export function sanitizeShareUI(ui: SharedUI): SharedUI {
    const text = (v: unknown): string => typeof v === 'string' ? v.slice(0, 4096) : ''
    const hosts = Array.isArray(ui.hosts) ? ui.hosts.slice(0, 1000).map((h) => ({
        id: text(h.id), name: text(h.name), address: text(h.address), user: text(h.user),
        port: Number.isInteger(h.port) ? h.port : undefined, builtin: h.builtin === true,
        // HostList 需要该字段，但真实的 credential 和 key_path 不跨边界。
        credential: { kind: 'default' as const },
    })) : []
    const tabs = Array.isArray(ui.tabs) ? ui.tabs.slice(0, 1000).map((tab) => ({
        id: text(tab.id), kind: 'ssh' as const, title: text(tab.title),
        sessionId: text(tab.sessionId), hostId: text(tab.hostId),
        hostName: text(tab.hostName), hostLabel: text(tab.hostLabel),
        alive: tab.alive === true, connected: tab.connected === true, locked: tab.locked === true,
        hostLatency: typeof tab.hostLatency === 'number' && Number.isFinite(tab.hostLatency) ? tab.hostLatency : undefined,
        createdAt: 0,
    })) : []
    const f = ui.hostForm
    const c = ui.credentialDialog
    const s = ui.settingsDialog
    const n = ui.networkDialog
    const p = ui.forwardsDialog
    const list = ui.hostList
    return {
        hosts, tabs, activeId: text(ui.activeId),
        sidebarCollapsed: ui.sidebarCollapsed === true,
        sidebarWidth: typeof ui.sidebarWidth === 'number' && Number.isFinite(ui.sidebarWidth)
            ? Math.max(200, Math.min(560, ui.sidebarWidth)) : 264,
        theme: ui.theme === 'light' ? 'light' : 'dark',
        language: ui.language === 'zh' ? 'zh' : 'en',
        hostForm: f ? {
            edit: f.edit === true, name: text(f.name), address: text(f.address),
            port: Number.isInteger(f.port) ? f.port : null, user: text(f.user),
            credentialKind: text(f.credentialKind),
            keyPresent: f.keyPresent === true, passwordPresent: f.passwordPresent === true,
            savePassword: f.savePassword === true,
            saving: f.saving === true,
            errorKey: f.errorKey === 'hostForm.required' || f.errorKey === 'hostForm.portInvalid'
                ? f.errorKey : f.errorKey ? 'common.error' : '',
        } : null,
        credentialOpen: ui.credentialOpen === true, settingsOpen: ui.settingsOpen === true,
        networkOpen: ui.networkOpen === true, forwardsOpen: ui.forwardsOpen === true,
        credentialDialog: c ? {
            message: text(c.message), passwordPresent: c.passwordPresent === true,
            passphrasePresent: c.passphrasePresent === true, savePassword: c.savePassword === true,
            busy: c.busy === true, hasError: c.hasError === true,
        } : null,
        settingsDialog: s ? {
            tokenPresent: s.tokenPresent === true,
            knownHosts: Array.isArray(s.knownHosts) ? s.knownHosts.slice(0, 1000).map((h) => ({
                addr: text(h.addr), keyType: text(h.keyType), fingerprint: text(h.fingerprint),
            })) : [],
            knownHostsLoading: s.knownHostsLoading === true, knownHostsError: s.knownHostsError === true,
            theme: s.theme === 'system' || s.theme === 'light' ? s.theme : 'dark',
            language: s.language === 'zh' ? 'zh' : 'en',
            systemTheme: s.systemTheme === 'light' ? 'light' : 'dark',
            title: text(s.title), saving: s.saving === true, titleStatus: text(s.titleStatus),
            titleStatusOk: s.titleStatusOk === true,
        } : null,
        networkDialog: n ? {
            connected: n.connected === true, latency: text(n.latency), jitter: text(n.jitter),
            upSpeed: text(n.upSpeed), downSpeed: text(n.downSpeed),
            upTraffic: text(n.upTraffic), downTraffic: text(n.downTraffic),
        } : null,
        forwardsDialog: p ? {
            kind: text(p.kind), bind: text(p.bind), target: text(p.target),
            rows: Array.isArray(p.rows) ? p.rows.slice(0, 1000).map((row) => ({
                kind: text(row.kind), bind: text(row.bind), target: text(row.target),
                enabled: row.enabled === true, status: text(row.status),
            })) : [],
            busy: p.busy === true, hasError: p.hasError === true,
        } : null,
        hostList: {
            menuHostId: text(list?.menuHostId), confirmingDeleteId: text(list?.confirmingDeleteId),
            scrollTop: typeof list?.scrollTop === 'number' && Number.isFinite(list.scrollTop)
                ? Math.max(0, Math.min(10_000_000, list.scrollTop)) : 0,
            deleteFailed: list?.deleteFailed === true,
        },
    }
}
