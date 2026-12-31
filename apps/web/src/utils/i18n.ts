// 轻量国际化:跟随浏览器语言(zh/en),设置抽屉内可手动切换并持久化。
// 不引入 vue-i18n 依赖:一个 reactive lang ref + 字典即可满足界面文案。
// 找不到翻译键时 t() 原样返回 key —— 界面文案因此始终可读。
import { ref } from 'vue'

export type Lang = 'zh' | 'en'

const LANG_KEY = 'gossh.lang'

const messages: Record<Lang, Record<string, string>> = {
    zh: {
        // ── 通用 ──
        'common.cancel': '取消',
        'common.close': '关闭',
        'common.save': '保存',
        'common.delete': '删除',
        'common.confirm': '确认',
        'common.loading': '加载中…',
        'common.error': '错误',
        'common.refresh': '刷新',
        // ── 页签栏 ──
        'tab.close': '关闭页签',
        'tab.lock': '锁定会话(禁止空闲淘汰)',
        'tab.unlock': '解锁会话(允许空闲淘汰)',
        'tab.locked': '已锁定,不会被空闲淘汰',
        'tab.settings': '打开设置',
        'tab.wsLatency': '浏览器 ↔ gossh 服务端往返延时(RTT),每 5 秒刷新;点击查看网络详情',
        'tab.wsLatencyUnknown': '浏览器 ↔ gossh 服务端往返延时(RTT) — 尚未测得或探测超时(每 5 秒重试);点击查看网络详情',
        'tab.hostLatency': 'gossh 服务端 ↔ 主机往返延时(RTT),每 5 秒刷新',
        'tab.hostLatencyUnknown': 'gossh 服务端 ↔ 主机往返延时(RTT) — 尚未测得或探测超时(每 5 秒重试)',
        'tab.wsBadge': 'WS %dms',
        'tab.wsBadgeUnknown': 'WS —',
        'tab.hostBadge': 'SSH %dms',
        'tab.hostBadgeUnknown': 'SSH —',
        'net.title': '网络信息',
        'net.connected': '已连接',
        'net.disconnected': '未连接',
        'net.latency': '延迟',
        'net.jitter': '抖动',
        'net.upSpeed': '上行速度',
        'net.downSpeed': '下行速度',
        'net.upTraffic': '上行流量',
        'net.downTraffic': '下行流量',
        'net.noValue': '—',
        'net.hint': '统计本页与 gossh 服务端之间的 WebSocket 连接:流量只含应用层字节(不含 TCP/IP 头),速度取最近约 2 秒,抖动为相邻 RTT 差值的平均。',
        'tab.newHost': '新建主机',
        'tab.dragHint': '按住拖拽调整页签顺序',
        // ── 访问令牌门禁 ──
        'token.title': '需要访问令牌',
        'token.hint': 'gossh app 会自动完成登录;若使用 gossh serve,访问令牌保存在 ~/.gossh/token,把内容粘贴到这里。手动粘贴的令牌只保存在本会话的 sessionStorage。',
        'token.placeholder': '粘贴访问令牌…',
        'token.submit': '进入',
        'token.invalid': '令牌不能为空或被拒绝,请核对服务端打印的 URL。',
        // ── 终端内粘贴 ──
        'paste.failed': '粘贴图片失败:%s',
        'link.copied': '已复制链接',
        'link.copyFailed': '复制链接失败',
        // ── 主机列表 ──
        'host.title': '主机',
        'host.collapse': '折叠主机列表',
        'host.expand': '展开主机列表',
        'host.resize': '拖拽调整宽度(双击恢复默认)',
        // 内置的本地服务器:在运行 gossh 的这台机器上直接开终端(不走 SSH),
        // 因此只有「连接」——没有凭据可编辑、没有 SSH 连接可转发、也不是
        // 清单记录可删除。
        'host.local': '本地服务器',
        'host.localBadge': '本机',
        'host.localTip': '在本机打开终端(不经过 SSH);本地服务器不支持编辑、转发与删除',
        'host.act.connect': '连接',
        'host.act.forwards': '转发',
        'host.act.edit': '编辑',
        'host.act.delete': '删除',
        'host.act.more': '更多操作',
        // 原生 tooltip 只能渲染纯文本,这里用「连接」按钮名指代那个图标
        'host.rowHint': '点行内「连接」按钮开会话;右键查看更多操作',
        'host.act.confirmDelete': '确认删除?',
        'host.deleteFailed': '删除失败',
        'host.credDefault': 'default',
        'host.credKey': 'key',
        'host.credAgent': 'agent',
        'host.credPassword': 'password',
        // ── 主机表单 ──
        'hostForm.create': '新建主机',
        'hostForm.edit': '编辑主机',
        'hostForm.name': '名称',
        'hostForm.address': '地址',
        'hostForm.port': '端口',
        'hostForm.user': '用户名',
        'hostForm.credentialKind': '认证方式',
        'hostForm.credentialKeyPath': '私钥路径',
        'hostForm.password': '密码',
        'hostForm.passwordPlaceholder': '连接用密码(不写入主机清单)',
        'hostForm.savePassword': '保存到系统钥匙串',
        'hostForm.required': '名称、地址与用户名必填',
        'hostForm.portInvalid': '端口需为 1–65535 的整数',
        'hostForm.saveFailed': '保存失败',
        // ── 凭据弹窗 ──
        'cred.title': '需要凭据',
        'cred.message': '连接 %s 需要密码或私钥口令',
        'cred.retryMessage': '凭据无效,重新输入密码或私钥口令?',
        'cred.password': '密码',
        'cred.passphrase': '私钥口令',
        'cred.saveToKeyring': '保存到系统钥匙串',
        'cred.submit': '连接',
        'cred.failed': '连接失败',
        'cred.busy': '正在连接…',
        // ── 页签内容 ──
        'empty.title': '打开一个主机会话',
        // 提示拆成前后两段,中间由模板插入「图标 + 连接」的行内迷你按钮
        'empty.hintPre': '把鼠标移到左侧主机上,点',
        'empty.hintPost': '打开会话',
        'empty.loading': '正在连接…',
        'dialog.gone': '会话已销毁',
        'dialog.lost': '连接已断开',
        'dialog.goneMsg': '该会话已被销毁或不存在',
        'dialog.unreachable': '无法连接服务端,正在自动重试…',
        'dialog.reconnect': '重新连接',
        'dialog.close': '关闭',
        'ssh.forward': '端口转发',
        // ── 端口转发 ──
        'fwd.title': '端口转发',
        'fwd.kind': '类型',
        'fwd.local': '本地 (-L)',
        'fwd.remote': '远程 (-R)',
        'fwd.dynamic': '动态 (-D)',
        'fwd.bind': '绑定',
        'fwd.bindPlaceholder': '如 127.0.0.1:8080 或 8080',
        'fwd.target': '目标',
        'fwd.targetPlaceholder': '如 localhost:80(dynamic 可空)',
        'fwd.add': '添加',
        'fwd.empty': '暂无转发',
        'fwd.listTitle': '当前转发',
        'fwd.addFailed': '添加失败',
        'fwd.required': '填写绑定地址(以及目标)',
        // ── 主机级端口转发(常驻,独立连接承载,断线自愈) ──
        'hostForwards.title': '主机端口转发',
        'hostForwards.listTitle': '常驻转发',
        'hostForwards.hint': '由服务端独立连接承载,不随终端页签关闭;断线自动重连,服务重启自动恢复。',
        'hostForwards.saveFailed': '保存失败',
        'hostForwards.status.running': '运行中',
        'hostForwards.status.pending': '待建立',
        'hostForwards.status.failed': '失败',
        'hostForwards.status.disabled': '已停用',
        'hostForwards.enable': '启用这条转发',
        'hostForwards.disable': '停用这条转发',
        // ── 设置 ──
        'settings.open': '打开设置',
        'settings.close': '关闭',
        'settings.title': '设置',
        'settings.theme': '主题',
        'settings.system': '跟随系统',
        'settings.dark': '深色',
        'settings.light': '浅色',
        'settings.language': '语言',
        'settings.token': '访问令牌',
        'settings.tokenHint': '由 gossh app 的 HttpOnly Cookie 自动登录;手动输入的令牌存入本会话的 sessionStorage',
        'settings.knownHosts': '已知主机密钥',
        'settings.knownHostsEmpty': '暂无记录(首次连接时自动信任)',
        'settings.forget': '删除',
        'settings.forgetConfirm': '删除该主机的密钥信任?',
        'settings.forgetFailed': '删除失败',
        'settings.pageTitle': '页面标题',
        'settings.pageTitlePlaceholder': '浏览器标签页标题,留空恢复默认',
        'settings.confirm': '确定',
        'settings.cancel': '取消',
        'settings.saveFailed': '保存失败',

        // ── 屏幕分享(WebRTC) ──
        'share.title': '分享终端画面',
        'share.start': '开始分享',
        'share.syncHint': '分享将发送所有打开的终端内容和普通输入内容，请先检查敏感信息。密码和密钥字段会遮盖。',
        'share.stop': '停止分享',
        'share.copyLink': '复制链接',
        'share.copyFailed': '复制失败',
        'share.waiting': '等待观看者打开链接…',
        'share.waitingHint': '链接 %s 内有效;观看者打开后开始推送画面',
        'share.connected': '观看者已连接',
        'share.connectedHint': '正在向对方同步界面与所有打开的终端；终端图片不会共享',
        'share.signalClosed': '分享已结束或连接已断开',
        'share.connectionFailed': '与观看者的连接已断开',
        'share.startFailed': '开始分享失败',
        'share.offerFailed': '建立连接失败',
        'share.captureFailed': '无法捕获当前标签页',
        'share.captureWarning': '浏览器捕获选择器允许改选其他标签页或整个屏幕,请以实际捕获的预览为准',
        'share.localOnly': '仅在局域网内可用(不支持跨 NAT 穿透)',
        'share.viewerTitle': 'GoSSH 终端画面',
        'share.viewerWaiting': '正在等待分享者…',
        'share.viewerConnecting': '正在连接…',
        'share.viewerConnected': '已连接',
        'share.viewerEnded': '分享已结束',
        'share.viewerExpired': '分享已过期或不存在',
        'share.viewerFailed': '连接失败',
        'share.viewerHint': '只读观看:跟随分享者的界面和活动页签；终端图片不会显示',
    },
    en: {
        // ── Generic ──
        'common.cancel': 'Cancel',
        'common.close': 'Close',
        'common.save': 'Save',
        'common.delete': 'Delete',
        'common.confirm': 'Confirm',
        'common.loading': 'Loading…',
        'common.error': 'Error',
        'common.refresh': 'Refresh',
        // ── Tab bar ──
        'tab.close': 'Close tab',
        'tab.lock': 'Lock session (keep alive when idle)',
        'tab.unlock': 'Unlock session (allow idle cleanup)',
        'tab.locked': 'Locked: exempt from idle eviction',
        'tab.settings': 'Open settings',
        'tab.wsLatency': 'Browser ↔ gossh server round-trip latency (RTT), refreshed every 5s; click for network details',
        'tab.wsLatencyUnknown': 'Browser ↔ gossh server round-trip latency (RTT) — not measured yet or probe timed out (retrying every 5s); click for network details',
        'tab.hostLatency': 'gossh server ↔ host round-trip latency (RTT), refreshed every 5s',
        'tab.hostLatencyUnknown': 'gossh server ↔ host round-trip latency (RTT) — not measured yet or probe timed out (retrying every 5s)',
        'tab.wsBadge': 'WS %dms',
        'tab.wsBadgeUnknown': 'WS —',
        'tab.hostBadge': 'SSH %dms',
        'tab.hostBadgeUnknown': 'SSH —',
        'net.title': 'Network',
        'net.connected': 'Connected',
        'net.disconnected': 'Disconnected',
        'net.latency': 'Latency',
        'net.jitter': 'Jitter',
        'net.upSpeed': 'Upload',
        'net.downSpeed': 'Download',
        'net.upTraffic': 'Uploaded',
        'net.downTraffic': 'Downloaded',
        'net.noValue': '—',
        'net.hint': 'Stats cover this page\'s WebSocket connection to the gossh server: traffic counts application bytes only (no TCP/IP headers), speed is averaged over the last ~2s, and jitter is the mean absolute RTT delta.',
        'tab.newHost': 'New host',
        'tab.dragHint': 'Drag to reorder tabs',
        // ── Access token gate ──
        'token.title': 'Access token required',
        'token.hint': 'gossh app signs in automatically. With gossh serve, the access token is stored in ~/.gossh/token; paste it here. A pasted token lives only in this session\'s sessionStorage.',
        'token.placeholder': 'Paste the access token…',
        'token.submit': 'Enter',
        'token.invalid': 'Token cannot be empty or was rejected; check the URL printed by the server.',
        // ── Terminal paste ──
        'paste.failed': 'Image paste failed: %s',
        'link.copied': 'Link copied',
        'link.copyFailed': 'Failed to copy link',
        // ── Host list ──
        'host.title': 'Hosts',
        'host.collapse': 'Collapse host list',
        'host.expand': 'Expand host list',
        'host.resize': 'Drag to resize (double-click to reset)',
        // Built-in local server: opens a terminal on the machine running
        // gossh (no SSH), hence connect-only — no credentials to edit, no
        // SSH connection to forward over, and not an inventory record.
        'host.local': 'Local server',
        'host.localBadge': 'local',
        'host.localTip': 'Open a terminal on this machine (no SSH); the local server cannot be edited, forwarded or deleted',
        'host.act.connect': 'Connect',
        'host.act.forwards': 'Forwards',
        'host.act.edit': 'Edit',
        'host.act.delete': 'Delete',
        'host.act.more': 'More actions',
        // Native tooltips are plain text only, so refer to the button by name.
        'host.rowHint': 'Click the row\'s Connect button to open a session; right-click for more',
        'host.act.confirmDelete': 'Confirm?',
        'host.deleteFailed': 'Failed to delete',
        'host.credDefault': 'default',
        'host.credKey': 'key',
        'host.credAgent': 'agent',
        'host.credPassword': 'password',
        // ── Host form ──
        'hostForm.create': 'New host',
        'hostForm.edit': 'Edit host',
        'hostForm.name': 'Name',
        'hostForm.address': 'Address',
        'hostForm.port': 'Port',
        'hostForm.user': 'User',
        'hostForm.credentialKind': 'Credential',
        'hostForm.credentialKeyPath': 'Key path',
        'hostForm.password': 'Password',
        'hostForm.passwordPlaceholder': 'Password for connecting (not stored in the inventory)',
        'hostForm.savePassword': 'Save to system keyring',
        'hostForm.required': 'Name, address and user are required',
        'hostForm.portInvalid': 'Port must be an integer 1–65535',
        'hostForm.saveFailed': 'Failed to save',
        // ── Credentials modal ──
        'cred.title': 'Credentials required',
        'cred.message': 'Connecting to %s requires a password or key passphrase',
        'cred.retryMessage': 'Invalid credentials — enter the password or key passphrase again?',
        'cred.password': 'Password',
        'cred.passphrase': 'Key passphrase',
        'cred.saveToKeyring': 'Save to system keyring',
        'cred.submit': 'Connect',
        'cred.failed': 'Connection failed',
        'cred.busy': 'Connecting…',
        // ── Tab content ──
        'empty.title': 'Open a host session',
        // Hint is split around an inline mini button (icon + "Connect") that the
        // template renders, so the demo icon always matches the real button.
        'empty.hintPre': 'Hover a host on the left and click',
        'empty.hintPost': 'to open a session',
        'empty.loading': 'Connecting…',
        'dialog.gone': 'Session closed',
        'dialog.lost': 'Connection lost',
        'dialog.goneMsg': 'This session has been destroyed or does not exist',
        'dialog.unreachable': 'Cannot reach the server, retrying automatically…',
        'dialog.reconnect': 'Reconnect',
        'dialog.close': 'Close',
        'ssh.forward': 'Port forwards',
        // ── Port forwards ──
        'fwd.title': 'Port forwards',
        'fwd.kind': 'Type',
        'fwd.local': 'Local (-L)',
        'fwd.remote': 'Remote (-R)',
        'fwd.dynamic': 'Dynamic (-D)',
        'fwd.bind': 'Bind',
        'fwd.bindPlaceholder': 'e.g. 127.0.0.1:8080 or 8080',
        'fwd.target': 'Target',
        'fwd.targetPlaceholder': 'e.g. localhost:80 (blank for dynamic)',
        'fwd.add': 'Add',
        'fwd.empty': 'No forwards',
        'fwd.listTitle': 'Active forwards',
        'fwd.addFailed': 'Failed to add',
        'fwd.required': 'Fill in the bind address (and target)',
        // ── Host-level port forwards (resident on a dedicated connection) ──
        'hostForwards.title': 'Host port forwards',
        'hostForwards.listTitle': 'Resident forwards',
        'hostForwards.hint': 'Carried by a dedicated server-side connection: they survive tab close, reconnect automatically, and recover when the server restarts.',
        'hostForwards.saveFailed': 'Failed to save',
        'hostForwards.status.running': 'Running',
        'hostForwards.status.pending': 'Pending',
        'hostForwards.status.failed': 'Failed',
        'hostForwards.status.disabled': 'Disabled',
        'hostForwards.enable': 'Enable this forward',
        'hostForwards.disable': 'Disable this forward',
        // ── Settings ──
        'settings.open': 'Open settings',
        'settings.close': 'Close',
        'settings.title': 'Settings',
        'settings.theme': 'Theme',
        'settings.system': 'System',
        'settings.dark': 'Dark',
        'settings.light': 'Light',
        'settings.language': 'Language',
        'settings.token': 'Access token',
        'settings.tokenHint': 'Signed in automatically by gossh app\'s HttpOnly Cookie; a manually entered token is stored in this session\'s sessionStorage',
        'settings.knownHosts': 'Known host keys',
        'settings.knownHostsEmpty': 'No records yet (auto-trusted on first connect)',
        'settings.forget': 'Delete',
        'settings.forgetConfirm': 'Forget this host\'s key trust?',
        'settings.forgetFailed': 'Failed to delete',
        'settings.pageTitle': 'Page title',
        'settings.pageTitlePlaceholder': 'Browser tab title; empty restores default',
        'settings.confirm': 'OK',
        'settings.cancel': 'Cancel',
        'settings.saveFailed': 'Failed to save',

        // ── Screen share (WebRTC) ──
        'share.title': 'Share terminal view',
        'share.start': 'Start sharing',
        'share.syncHint': 'Sharing sends all open terminal contents and ordinary input fields. Check for sensitive information first. Password and key fields are masked.',
        'share.stop': 'Stop sharing',
        'share.copyLink': 'Copy link',
        'share.copyFailed': 'Copy failed',
        'share.waiting': 'Waiting for the viewer to open the link…',
        'share.waitingHint': 'The link is valid for %s; the stream starts once the viewer joins',
        'share.connected': 'Viewer connected',
        'share.connectedHint': 'Sharing the interface and all open terminals; terminal images are not shared',
        'share.signalClosed': 'Sharing ended or the connection was lost',
        'share.connectionFailed': 'The connection to the viewer was lost',
        'share.startFailed': 'Failed to start sharing',
        'share.offerFailed': 'Failed to establish the connection',
        'share.captureFailed': 'Failed to capture the current tab',
        'share.captureWarning': 'The browser picker allows another tab or the entire screen; check the capture preview to confirm what is shared',
        'share.localOnly': 'Works on the local network only (no NAT traversal)',
        'share.viewerTitle': 'GoSSH terminal view',
        'share.viewerWaiting': 'Waiting for the sharer…',
        'share.viewerConnecting': 'Connecting…',
        'share.viewerConnected': 'Connected',
        'share.viewerEnded': 'Sharing ended',
        'share.viewerExpired': 'This share has expired or does not exist',
        'share.viewerFailed': 'Connection failed',
        'share.viewerHint': 'Read-only view: follows the sharer\'s interface and active tab; terminal images are not shown',
    },
}

function detectLang(): Lang {
    return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function loadLang(): Lang {
    try {
        const v = localStorage.getItem(LANG_KEY)
        if (v === 'zh' || v === 'en') return v
    } catch {
        // localStorage 不可用时静默降级
    }
    return detectLang()
}

// lang 为全局响应式状态:切换后所有使用 t() 的模板自动重渲染。
export const lang = ref<Lang>(loadLang())

// 初始化同步 <html lang>。
document.documentElement.lang = lang.value

// t 返回当前语言文案;未知 key 原样返回(便于发现遗漏)。
export function t(key: string): string {
    return messages[lang.value][key] ?? key
}

// setLang 切换语言并持久化。
export function setLang(l: Lang) {
    lang.value = l
    document.documentElement.lang = l
    try {
        localStorage.setItem(LANG_KEY, l)
    } catch {
        // 忽略持久化失败
    }
}

// toggleLang 中/英互切,返回切换后的语言。
export function toggleLang(): Lang {
    setLang(lang.value === 'zh' ? 'en' : 'zh')
    return lang.value
}
