<template>
  <div class="app">
    <!-- 访问令牌门禁:URL 无 ?token= 或令牌无效时弹出(Jupyter 式) -->
    <div v-if="tokenPromptOpen" class="token-gate">
      <div class="token-gate-card">
        <div class="token-gate-title">🔑 {{ t('token.title') }}</div>
        <div class="token-gate-hint">{{ t('token.hint') }}</div>
        <input
          v-model="tokenInput"
          class="token-gate-input"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          :placeholder="t('token.placeholder')"
          @keyup.enter="submitToken"
        />
        <div v-if="tokenError" class="token-gate-error">{{ tokenError }}</div>
        <button class="token-gate-btn" @click="submitToken">{{ t('token.submit') }}</button>
      </div>
    </div>

    <!-- 左侧:主机列表栏(可折叠;展开/收起按钮在页签栏最左侧;右缘可拖拽调宽) -->
    <aside
      class="sidebar"
      :class="{ collapsed: sidebarCollapsed, resizing: resizingSidebar }"
      :style="sidebarStyle"
    >
      <div class="sidebar-inner" :style="sidebarInnerStyle">
        <HostList
          :hosts="hosts"
          @connect="connectHost"
          @forwards="openHostForwards"
          @edit="editHost"
          @delete="refreshHosts"
          @new-host="openHostForm(null)"
          @share-state="hostListShareState = $event"
        />
      </div>
      <span
        v-if="!sidebarCollapsed"
        class="sidebar-resizer"
        :title="t('host.resize')"
        @pointerdown="startSidebarResize"
        @dblclick="resetSidebarWidth"
      ></span>
    </aside>

    <!-- 右侧:页签区 + 工具体栏 -->
    <div class="main">
      <TabBar
        :tabs="tabs"
        :active-id="activeTabId"
        :collapsed="sidebarCollapsed"
        :ws-latency="wsLatency"
        @open="(id) => (activeTabId = id)"
        @close="closeTab"
        @reorder="onReorder"
        @settings="settingsOpen = true"
        @network="networkOpen = true"
        @toggle-sidebar="sidebarCollapsed = !sidebarCollapsed"
        @toggle-lock="toggleSessionLock"
        @share="shareOpen = true"
      />

      <div class="content">
        <template v-for="tab in tabs" :key="tab.id">
          <SshView
            v-if="tab.kind === 'ssh'"
            v-show="tab.id === activeTabId"
            :ref="(el) => setViewRef(tab.id, el)"
            :session-id="tab.sessionId!"
            :host-id="tab.hostId!"
            :host-label="tab.hostLabel || tab.title"
            :active="tab.id === activeTabId"
            :host-latency="tab.hostLatency ?? null"
            @close="closeTab(tab)"
            @host-latency="onHostLatency(tab, $event)"
            @conn="onConn(tab, $event)"
            @tab-title="(ti) => onTabTitle(tab, ti)"
            @credential-required="(msg) => onPaneCredentialRequired(tab, msg)"
            @paste-error="(msg) => showToast(t('paste.failed').replace('%s', msg))"
            @link-copied="(status) => showToast(status === 'copied' ? t('link.copied') : t('link.copyFailed'))"
            @gone="onPaneGone(tab)"
            @session-locked="onTabLocked(tab, $event)"
          />
        </template>

        <!-- 空态 -->
        <div v-if="!tabs.length" class="content-empty">
          <div v-if="bootError" class="empty-error">{{ bootError }}</div>
          <div v-else-if="booting" class="empty-loading">
            <span class="spinner" aria-hidden="true"></span>
            <span class="empty-loading-text">{{ t('empty.loading') }}</span>
          </div>
          <div v-else class="empty-card">
            <Terminal :size="42" class="empty-card-icon" />
            <span class="empty-card-title">{{ t('empty.title') }}</span>
            <!-- 提示里内联一个"迷你按钮":图标用与行内按钮同源的 lucide 组件
                 (字体字形 ▶ 跨平台形态/基线不一致),文字用按钮名,便于对照识别 -->
            <span class="empty-card-hint">
              {{ t('empty.hintPre') }}<span class="empty-hint-btn"><Play :size="12" aria-hidden="true" />{{ t('host.act.connect') }}</span>{{ t('empty.hintPost') }}
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- 轻提示 -->
    <Transition name="toast">
      <div v-if="toast" class="toast">{{ toast }}</div>
    </Transition>

    <!-- 弹窗 -->
    <HostFormModal
      :open="hostFormOpen"
      :host="hostFormHost"
      :hosts="hosts"
      @close="hostFormOpen = false"
      @saved="onHostSaved"
      @share-state="hostFormShareState = $event"
    />
    <CredentialsModal
      :open="credOpen"
      :message="credMessage"
      :busy="credBusy"
      :error="credError"
      @submit="onCredSubmit"
      @close="credOpen = false"
      @share-state="credentialShareState = $event"
    />
    <!-- 设置抽屉(收纳访问令牌、已知主机密钥、主题、语言与页面标题)。
         抽屉在挂载时拉取标题/已知主机,卸载时丢弃草稿,所以用 v-if 而不是传 open。 -->
    <SettingsDrawer
      v-if="settingsOpen"
      :theme="themePref"
      :resolved-theme="theme"
      :system-theme="systemDark ? 'dark' : 'light'"
      @close="settingsOpen = false"
      @theme="onThemeSelect"
      @title-saved="onPageTitleSaved"
      @share-state="settingsShareState = $event"
    />

    <!-- 网络信息弹窗:点击顶部延迟徽标打开(延迟/抖动/上下行速度/流量) -->
    <NetworkInfoModal v-if="networkOpen" @close="networkOpen = false" @share-state="networkShareState = $event" />

    <!-- 屏幕分享:把应用状态发给一位只读观看者 -->
    <ShareModal v-if="shareOpen" :ui-state="sharedUi" @close="shareOpen = false" />

    <!-- 主机级端口转发管理(持久定义,连上即生效) -->
    <HostForwardsModal
      v-if="hostForwardsHost"
      :host="hostForwardsHost"
      @close="hostForwardsHost = null"
      @saved="onHostForwardsSaved"
      @share-state="forwardsShareState = $event"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { Play, Terminal } from 'lucide-vue-next'
import TabBar from './components/TabBar.vue'
import HostList from './components/HostList.vue'
import HostFormModal from './components/HostFormModal.vue'
import CredentialsModal from './components/CredentialsModal.vue'
import HostForwardsModal from './components/HostForwardsModal.vue'
import SettingsDrawer from './components/SettingsDrawer.vue'
import NetworkInfoModal from './components/NetworkInfoModal.vue'
import ShareModal from './components/ShareModal.vue'
import SshView from './components/SshView.vue'
import {
    listHosts, createSession, checkSessions, destroySession, updateSessionTitle,
    setSessionLocked, isCredentialError, getPageTitle, APIError,
} from './utils/api'
import {
    applyTheme, currentPreference, onSystemThemeChange, systemDarkQueryMatches,
    notifyThemeChange, type Theme, type ThemePreference,
} from './utils/theme'
import { t, lang } from './utils/i18n'
import {
    sanitizeShareUI, type SharedHostForm, type SharedCredentialDialog,
    type SharedSettingsDialog, type SharedNetworkDialog, type SharedForwardsDialog, type SharedHostList,
} from './utils/share-ui'
import {
    loadManifest, upsertManifest, removeFromManifest, generateSessionID,
} from './utils/manifest'
import { logger } from './utils/logger'
import { loadTabOrder, saveTabOrder } from './utils/tabOrder'
import { getMultiplexer } from './utils/multiplexer'
import { jitterDelay } from './utils/backoff'
import { onNetworkWake } from './utils/wake'
import type { AppTab, CredentialPayload, Host, StateDescription } from './utils/types'

// ── 主题 / 设置 ──
// themePref 是用户选择(可能为 system);systemDark 是系统配色偏好的实时快照;
// theme 是解析后实际生效的亮/暗外观,由前两者派生——这样系统偏好变化时,
// 设置抽屉里的"当前生效"提示也会跟着变。
const themePref = ref<ThemePreference>(currentPreference())
const systemDark = ref(systemDarkQueryMatches())
const theme = computed<Theme>(() =>
    themePref.value === 'system' ? (systemDark.value ? 'dark' : 'light') : themePref.value,
)
const settingsOpen = ref(false)
// 网络信息弹窗可见性(点击顶部延迟徽标打开,数据来自连接级统计)
const networkOpen = ref(false)
// 屏幕分享弹窗可见性(顶部工具栏的分享按钮打开)
const shareOpen = ref(false)
// 系统配色偏好监听(挂载时建立,卸载时拆除)
let unsubscribeSystemTheme: (() => void) | null = null

// 主题变化统一出口:写 data-theme + 持久化偏好 + 广播给 xterm。
// 同时观察偏好与解析后的主题:偏好变了但解析结果没变(如 system→dark,
// 系统本来就是暗色)也必须落盘,否则偏好会在下次启动时丢失。
watch([themePref, theme], ([pref, resolved], [prevPref, prevResolved]) => {
    if (pref === prevPref && resolved === prevResolved) return
    applyTheme(pref)
    if (resolved !== prevResolved) notifyThemeChange(resolved)
    logger.info('app', 'theme -> %s (preference=%s)', resolved, pref)
})

// 手动选择偏好:watch 立即把新主题应用出去(含 system 的即时解析)。
function onThemeSelect(next: ThemePreference) {
    themePref.value = next
}

function onPageTitleSaved(title: string) {
    document.title = title || 'GoSSH'
}

// ── 主机清单 ──
const hosts = ref<Host[]>([])
const hostListShareState = ref<SharedHostList>({
    menuHostId: '', confirmingDeleteId: '', scrollTop: 0, deleteFailed: false,
})

// ── 侧栏折叠(展开/收起,localStorage 持久化) ──
const SIDEBAR_COLLAPSED_KEY = 'gossh.sidebarCollapsed'

function loadSidebarCollapsed(): boolean {
    try {
        return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
    } catch {
        // localStorage 不可用时默认展开
        return false
    }
}

const sideCollapsed = ref(loadSidebarCollapsed())
const sidebarCollapsed = computed({
    get: () => sideCollapsed.value,
    set: (v: boolean) => {
        sideCollapsed.value = v
        saveSidebarCollapsed()
    },
})

function saveSidebarCollapsed() {
    try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sideCollapsed.value ? '1' : '0')
    } catch {
        // 忽略持久化失败
    }
}

// ── 侧栏宽度(可拖拽调整,localStorage 持久化) ──
const SIDEBAR_KEY = 'gossh.sidebarWidth'
const SIDEBAR_DEFAULT = 264
const SIDEBAR_MIN = 200
const SIDEBAR_MAX = 560
// 注意:200 是最小宽度而非上限;vmin 让窄屏(如侧栏占满半屏)也能用
const sidebarMax = () => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(window.innerWidth * 0.6)))

function loadSidebarWidth(): number {
    try {
        const v = Number(localStorage.getItem(SIDEBAR_KEY))
        if (Number.isFinite(v) && v >= SIDEBAR_MIN && v <= SIDEBAR_MAX) return Math.round(v)
    } catch {
        // localStorage 不可用时用默认值
    }
    return SIDEBAR_DEFAULT
}

const sidebarWidth = ref(loadSidebarWidth())
const resizingSidebar = ref(false)
const sidebarStyle = computed(() =>
    sidebarCollapsed.value ? undefined : { width: `${sidebarWidth.value}px` },
)
// 内层固定同宽,折叠动画时内容不被压缩换行
const sidebarInnerStyle = { width: '100%' }

function saveSidebarWidth() {
    try {
        localStorage.setItem(SIDEBAR_KEY, String(sidebarWidth.value))
    } catch {
        // 忽略持久化失败
    }
}

// 拖拽调宽:pointermove 里按指针 X 与侧栏左边界求差,并夹在 [MIN, sidebarMax] 内
function startSidebarResize(e: PointerEvent) {
    if (sidebarCollapsed.value) return
    const aside = (e.currentTarget as HTMLElement).parentElement
    if (!aside) return
    const left = aside.getBoundingClientRect().left
    resizingSidebar.value = true
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture?.(e.pointerId)

    const onMove = (ev: PointerEvent) => {
        const next = Math.round(ev.clientX - left)
        sidebarWidth.value = Math.min(sidebarMax(), Math.max(SIDEBAR_MIN, next))
    }
    const onUp = () => {
        resizingSidebar.value = false
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        saveSidebarWidth()
        logger.info('app', 'sidebar width set to %d', sidebarWidth.value)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    e.preventDefault()
}

// 双击分隔条:恢复默认宽度
function resetSidebarWidth() {
    sidebarWidth.value = SIDEBAR_DEFAULT
    saveSidebarWidth()
}

function hostLabel(h: Host): string {
    const port = h.port && h.port !== 22 ? `:${h.port}` : ''
    return `${h.user}@${h.address}${port}`
}

// hostName 渲染主机显示名:内置本地服务器的名字由 i18n 决定(服务端只给
// 语言无关的 fallback,见 internal/host.Local),用户主机用记录里的名字。
function hostName(h: Host): string {
    return h.builtin ? t('host.local') : h.name
}

async function refreshHosts() {
    try {
        hosts.value = await listHosts()
    } catch (err) {
        logger.warn('app', 'failed to list hosts: %s', err)
        showToast(err instanceof Error ? err.message : String(err))
    }
}

// ── 页签 ──
const tabs = ref<AppTab[]>([])
const activeTabId = ref('')
// 常驻视图实例(按页签 id;SSH 页签暴露 reattach 供凭据重建后重连)
const viewRefs = ref<Record<string, unknown>>({})
let tabSeq = 0

function setViewRef(id: string, el: unknown) {
    if (el) viewRefs.value[id] = el
    else delete viewRefs.value[id]
}

function pushTab(tab: AppTab, activate = true) {
    tabs.value.push(tab)
    applyTabOrder()
    if (activate) activeTabId.value = tab.id
}

// ── 页签顺序(拖拽排序,localStorage 持久化) ──
// gotty 同款语义:已知顺序的页签按 gossh.tabOrder 排列,
// 未记录顺序的新页签按创建序追加在末尾。
const tabOrder = ref<string[]>(loadTabOrder())

// pushTab / 外部恢复页签后按持久化顺序重排;unknown 保持相对创建序
function applyTabOrder() {
    if (!tabOrder.value.length) return
    const known = tabs.value
        .filter((t) => tabOrder.value.includes(t.id))
        .sort((a, b) => tabOrder.value.indexOf(a.id) - tabOrder.value.indexOf(b.id))
    const unknown = tabs.value.filter((t) => !tabOrder.value.includes(t.id))
    tabs.value = [...known, ...unknown]
}

// TabBar emit('reorder', from, to):与 gotty onDrop 相同的移动公式
function onReorder(from: number, to: number) {
    if (from === -1 || from === to || from >= tabs.value.length) return
    const next = [...tabs.value]
    const [moved] = next.splice(from, 1)
    next.splice(from < to ? to - 1 : to, 0, moved)
    tabs.value = next
    tabOrder.value = next.map((t) => t.id)
    saveTabOrder(tabOrder.value)
    logger.info('app', 'tabs reordered, saved %d entries', tabOrder.value.length)
}

// ── SSH 页签 ──
function addSshTab(s: StateDescription, host: Host, label: string, activate = true, title?: string) {
    const tab: AppTab = {
        id: s.id,
        kind: 'ssh',
        title: title || hostName(host),
        sessionId: s.id,
        hostId: host.id,
        hostName: hostName(host),
        hostLabel: label,
        alive: true,
        connected: false,
        locked: sessionLocked(s),
        createdAt: Date.now(),
    }
    upsertManifest({
        id: s.id,
        hostId: host.id,
        createdAt: tab.createdAt,
        lastSeen: Date.now(),
        ...(tab.title ? { title: tab.title } : {}),
    })
    pushTab(tab, activate)
}

// ── 连接流程:生成 16 位 base36 id → 创建会话 → 开页签 ──
async function connectHost(host: Host) {
    logger.info('app', 'connect host=%s (%s)', host.id, host.name)
    const id = generateSessionID()
    const label = hostLabel(host)
    try {
        const s = await createSession({ host_id: host.id, id })
        addSshTab(s, host, label)
    } catch (err) {
        if (isCredentialError(err)) {
            openCredPrompt('connect', host.id, id, host.name, (s) => addSshTab(s, host, label))
            return
        }
        showToast(err instanceof Error ? err.message : String(err))
    }
}

// ── 凭据弹窗 ──
interface PendingConnectCred {
    mode: 'connect'
    hostId: string
    sessionId: string
    message: string
    then: (s: StateDescription) => void
}

interface PendingRebuildCred {
    mode: 'rebuild'
    hostId: string
    sessionId: string
    message: string
}

type PendingCred = PendingConnectCred | PendingRebuildCred

const credOpen = ref(false)
const credBusy = ref(false)
const credError = ref('')
const pendingCred = ref<PendingCred | null>(null)
const credMessage = computed(() => pendingCred.value?.message || '')

function openCredPrompt(
    mode: 'connect',
    hostId: string,
    sessionId: string,
    hostName: string,
    then: (s: StateDescription) => void,
) {
    pendingCred.value = {
        mode,
        hostId,
        sessionId,
        message: t('cred.message').replace('%s', hostName),
        then,
    }
    credError.value = ''
    credBusy.value = false
    credOpen.value = true
}

// TerminalPane 重建会话缺凭据(会话消失后重连)
function onPaneCredentialRequired(tab: AppTab, message: string) {
    if (!tab.sessionId || !tab.hostId) return
    pendingCred.value = {
        mode: 'rebuild',
        hostId: tab.hostId,
        sessionId: tab.sessionId,
        message: t('cred.retryMessage'),
    }
    credError.value = ''
    credBusy.value = false
    credOpen.value = true
}

// 凭据提交:用 {password, passphrase, save_*} 重试创建会话
function onCredSubmit(payload: CredentialPayload) {
    const pending = pendingCred.value
    if (!pending) return
    credBusy.value = true
    credError.value = ''
    void (async () => {
        try {
            const s = await createSession({
                host_id: pending.hostId,
                id: pending.sessionId,
                password: payload.password,
                passphrase: payload.passphrase,
                save_password: payload.savePassword,
                save_passphrase: payload.savePassphrase,
            })
            if (pending.mode === 'connect') {
                pending.then(s)
            } else {
                // 重建成功:同步复活后的锁定状态并重新附着对应 SSH 视图
                lockOps.delete(pending.sessionId)
                applyAuthoritativeLock(pending.sessionId, sessionLocked(s))
                const v = viewRefs.value[pending.sessionId] as { reattach?: () => void } | undefined
                v?.reattach?.()
            }
            credOpen.value = false
            pendingCred.value = null
        } catch (err) {
            logger.warn('app', 'credential retry failed: %s', err)
            if (isCredentialError(err)) {
                credError.value = err instanceof Error ? err.message : String(err) || t('cred.failed')
                // 保持弹窗打开,允许重试
            } else {
                credOpen.value = false
                pendingCred.value = null
                showToast(err instanceof Error ? err.message : String(err))
            }
        } finally {
            credBusy.value = false
        }
    })()
}

// ── 页签关闭 / 销毁 ──
function closeTab(tab: AppTab) {
    if (tab.kind === 'ssh' && tab.sessionId) {
        // 页签关闭 = 销毁会话(后端语义)
        logger.info('app', 'close ssh tab -> destroy session=%s', tab.sessionId)
        void destroySession(tab.sessionId)
        removeFromManifest(tab.sessionId)
        dropTabsBySession(tab.sessionId)
    } else {
        dropTab(tab.id)
    }
}

function dropTabsBySession(sessionId: string) {
    const doomed = tabs.value.filter((tb) => tb.sessionId === sessionId).map((tb) => tb.id)
    for (const id of doomed) dropTab(id)
    reschedulePoll()
}

function dropTab(id: string) {
    tabs.value = tabs.value.filter((tb) => tb.id !== id)
    delete viewRefs.value[id]
    if (activeTabId.value === id) {
        activeTabId.value = tabs.value.length ? tabs.value[tabs.value.length - 1].id : ''
    }
    reschedulePoll()
}

// ── 会话状态轮询(manifest 清单 → status 批量查) ──
const POLL_PERIOD_MS = 2000
// 所有清单会话都有已连接的常驻页签视图时放慢轮询:进程退出会由 WS
// 'E' EventExited 立即通知,空闲淘汰只作用于未附着会话,不再需要 2s 兜底。
const POLL_PERIOD_ALL_ATTACHED_MS = 15_000
// 单次 status 请求的最长等待:弱网下不设上界会让 single-flight 永远卡在
// in-flight,后续轮询/手动刷新全部被吞掉。
const STATUS_TIMEOUT_MS = 8000
// 连续失败时的退避档位(约 2s → 4s → 8s → 15s → 30s),实际延迟再叠加 ±20% 抖动。
const STATUS_BACKOFF_MS = [2000, 4000, 8000, 15000, 30000]
// focus 只在数据明显过期时补一次刷新,避免鼠标来回切窗口刷请求。
const FOCUS_STATUS_STALE_MS = 10_000

let pollStarted = false
let pollDisposed = false
let pollTimer: ReturnType<typeof setTimeout> | null = null
let statusRunning = false
let statusQueuedManual = false
let statusAbort: AbortController | null = null
let statusManualWaiters: Array<(result: Map<string, StateDescription> | null) => void> = []
let statusFailures = 0
let lastStatusOkAt = 0
let lastStatusResult: Map<string, StateDescription> | null = null

function clearPollTimer() {
    if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
    }
}

function resolveStatusWaiters() {
    const waiters = statusManualWaiters
    statusManualWaiters = []
    for (const resolve of waiters) resolve(lastStatusResult)
}

// allManifestViewsAttached 判断是否每个清单条目都有已连接的常驻页签。
// 满足时退出事件由 WS 即时送达,status 只需低频核验(防服务端重启等漏网)。
function allManifestViewsAttached(): boolean {
    const entries = loadManifest()
    if (entries.length === 0) return false
    return entries.every((e) => {
        const tab = tabs.value.find((tb) => tb.kind === 'ssh' && tb.sessionId === e.id && tb.alive)
        return !!tab && tab.connected === true
    })
}

function nextPollDelay(): number {
    if (statusFailures === 0) {
        return allManifestViewsAttached() ? POLL_PERIOD_ALL_ATTACHED_MS : POLL_PERIOD_MS
    }
    const slot = STATUS_BACKOFF_MS[Math.min(statusFailures - 1, STATUS_BACKOFF_MS.length - 1)]
    return jitterDelay(slot)
}

// reschedulePoll 在页签集合/连接状态改变后按当前节奏重排下一次轮询。
function reschedulePoll() {
    if (!pollStarted || pollDisposed || document.hidden || statusRunning) return
    scheduleNextPoll(nextPollDelay())
}

// scheduleNextPoll 用自恢复的 setTimeout 代替 setInterval:失败退避时只排下一次,
// 页面隐藏时干脆不排;每次请求结束再排下一次,天然不会重叠。
function scheduleNextPoll(delay: number) {
    clearPollTimer()
    if (pollDisposed || !pollStarted || document.hidden) return
    pollTimer = setTimeout(() => {
        pollTimer = null
        if (pollDisposed || !pollStarted || document.hidden) return
        if (!statusRunning) startStatusCycle()
    }, delay)
}

// fetchStatusOnce 执行一轮真正的 status 查询。成功时返回 id → 会话快照,
// 失败返回 null;不向调用方抛异常,失败时保留既有页签与清单,不清理。
async function fetchStatusOnce(): Promise<Map<string, StateDescription> | null> {
    const entries = loadManifest()
    const ids = entries.map((e) => e.id)
    if (ids.length === 0) return new Map()
    const controller = new AbortController()
    statusAbort = controller
    const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS)
    const lockSeqAtStart = lockSeq
    try {
        const alive = await checkSessions(ids, controller.signal)
        if (pollDisposed) return null
        const aliveMap = new Map(alive.map((s) => [s.id, s]))

        // 更新页签存活/锁定标记 + 清理服务端已死的会话页签。
        // 本地锁定写请求未收敛、或请求期间锁定状态已变化时,不覆盖
        // 乐观/最新状态;收敛后由写请求结果或下一轮 status 落地。
        const deadIds = new Set<string>()
        for (const tab of tabs.value) {
            if (tab.kind === 'ssh' && tab.sessionId) {
                const session = aliveMap.get(tab.sessionId)
                tab.alive = !!session
                const lockEpochAt = lockEpoch.get(tab.sessionId) ?? 0
                if (session && !lockOps.has(tab.sessionId) && lockEpochAt <= lockSeqAtStart) {
                    tab.locked = sessionLocked(session)
                }
                if (!tab.alive) deadIds.add(tab.sessionId)
            }
        }
        for (const dead of deadIds) {
            logger.info('app', 'session died server-side, closing tabs bound to %s', dead)
            removeFromManifest(dead)
            dropTabsBySession(dead)
        }

        // 清单同步(仅剩存活条目)
        const stale = entries.filter((e) => !aliveMap.has(e.id))
        for (const e of stale) removeFromManifest(e.id)
        return aliveMap
    } catch (err) {
        // 服务端不可用/超时:保留现状,退避由调用方排期
        if (!pollDisposed) logger.warn('app', 'status poll failed: %s', err)
        return null
    } finally {
        clearTimeout(timer)
        if (statusAbort === controller) statusAbort = null
    }
}

// startStatusCycle 是 single-flight 的唯一入口:同一时刻最多一个 status 请求。
// 期间再次手动触发只置一个"补跑一次"标志,当前请求结束后立刻再跑一轮 ——
// 新建/销毁后即使刚好撞上在途轮询,状态也会及时收敛;多次手动合并成一次。
function startStatusCycle() {
    if (pollDisposed || statusRunning) return
    if (pollStarted && document.hidden) {
        // 隐藏页面不发 status;等待 visibilitychange 可见时再刷新
        resolveStatusWaiters()
        return
    }
    statusRunning = true
    clearPollTimer()
    void (async () => {
        try {
            while (!pollDisposed) {
                statusQueuedManual = false
                const result = await fetchStatusOnce()
                if (pollDisposed) break
                lastStatusResult = result
                if (result) {
                    statusFailures = 0
                    lastStatusOkAt = Date.now()
                } else {
                    statusFailures = Math.min(statusFailures + 1, STATUS_BACKOFF_MS.length)
                    logger.warn('app', 'status poll failure #%d, retry in ~%dms', statusFailures, nextPollDelay())
                }
                if (!statusQueuedManual) break
                if (pollStarted && document.hidden) {
                    statusQueuedManual = false
                    break
                }
            }
        } finally {
            statusRunning = false
            resolveStatusWaiters()
            if (!pollDisposed && pollStarted && !document.hidden) {
                scheduleNextPoll(nextPollDelay())
            }
        }
    })()
}

// refreshStatus 从清单 + 服务端 status 拉取最新状态(页签变更后/启动/轮询)。
// 所有调用都走 single-flight;返回的 Promise 在包含本次请求的结果落地后
// resolve 为该轮 id → 会话快照(失败为 null)。
function refreshStatus(): Promise<Map<string, StateDescription> | null> {
    if (pollDisposed) return Promise.resolve(null)
    return new Promise<Map<string, StateDescription> | null>((resolve) => {
        statusManualWaiters.push(resolve)
        statusQueuedManual = true
        if (!statusRunning) startStatusCycle()
    })
}

function startPolling() {
    if (pollStarted || pollDisposed) return
    pollStarted = true
    scheduleNextPoll(nextPollDelay())
}

// 页面隐藏暂停轮询;回到前台/网络恢复立即刷新并复位退避。
// focus 只在数据已过期时补一次,避免频繁切窗口造成请求风暴。
function onNetworkResume() {
    if (!pollStarted || pollDisposed) return
    statusFailures = 0
    clearPollTimer()
    void refreshStatus()
}

function onNetworkHidden() {
    if (!pollStarted || pollDisposed) return
    clearPollTimer()
}

function onWindowFocus() {
    if (!pollStarted || pollDisposed || document.hidden || statusRunning) return
    if (Date.now() - lastStatusOkAt < FOCUS_STATUS_STALE_MS) return
    void refreshStatus()
}

// ── 页签事件(SSH 视图上报) ──
function onHostLatency(tab: AppTab, ms: number | null) {
    tab.hostLatency = ms ?? undefined
}

function onConn(tab: AppTab, connected: boolean) {
    if (tab.connected === connected) return
    tab.connected = connected
    reschedulePoll()
}

// 会话已确定结束(进程退出/被销毁/重建失败):立即摘除清单与页签,
// 不等待下一次 status 轮询(常驻页签全部已附着时轮询会被拉长)。
function onPaneGone(tab: AppTab) {
    if (!tab.sessionId) return
    const id = tab.sessionId
    logger.info('app', 'session gone session=%s (removed from manifest/view)', id)
    removeFromManifest(id)
    dropTabsBySession(id)
    reschedulePoll()
}

// ── 会话锁定 ──
function sessionLocked(session?: { locked?: boolean }): boolean {
    return session?.locked === true
}

function applyTabLock(id: string, locked: boolean) {
    for (const tab of tabs.value) {
        if (tab.id === id || tab.sessionId === id) tab.locked = locked
    }
}

// 每个会话的锁定写请求串行执行:快速连点只保留最新期望值,等当前请求
// 返回后再发最终值;status 轮询在 op 存在期间不覆盖乐观状态。
interface LockOp {
    desired: boolean
    confirmed: boolean
    running: boolean
}
const lockOps = new Map<string, LockOp>()
let lockSeq = 0
const lockEpoch = new Map<string, number>()

function bumpLockEpoch(id: string) {
    lockSeq++
    lockEpoch.set(id, lockSeq)
}

function applyAuthoritativeLock(id: string, locked: boolean) {
    if (lockOps.has(id)) return
    bumpLockEpoch(id)
    applyTabLock(id, locked)
}

async function syncSessionLock(id: string) {
    const op = lockOps.get(id)
    if (!op || op.running) return
    op.running = true
    try {
        for (;;) {
            const target = op.desired
            try {
                const locked = await setSessionLocked(id, target)
                op.confirmed = locked
                if (op.desired !== target) continue
                applyTabLock(id, locked)
                break
            } catch (err) {
                logger.warn('app', 'toggle session lock failed session=%s: %s', id, err)
                if (op.desired !== target) {
                    if (op.desired === op.confirmed) {
                        applyTabLock(id, op.confirmed)
                        break
                    }
                    continue
                }
                op.desired = op.confirmed
                applyTabLock(id, op.confirmed)
                break
            }
        }
    } finally {
        op.running = false
        if (op.desired === op.confirmed) {
            bumpLockEpoch(id)
            lockOps.delete(id)
        }
    }
}

// toggleSessionLock 乐观更新本地状态并写服务端;失败回滚到服务端确认值。
// 锁定只豁免空闲淘汰,不影响手动销毁与进程自然退出。
function toggleSessionLock(tab: AppTab) {
    const id = tab.sessionId || tab.id
    let op = lockOps.get(id)
    if (!op) {
        const current = sessionLocked(tab)
        op = { desired: current, confirmed: current, running: false }
        lockOps.set(id, op)
    }
    const next = !sessionLocked(tab)
    op.desired = next
    applyTabLock(id, next)
    logger.info('app', 'toggle session lock session=%s locked=%s', id, next)
    void syncSessionLock(id)
}

// 服务端重建/重连探测带回的权威锁定状态;本地切换未收敛时不覆盖。
function onTabLocked(tab: AppTab, locked: boolean) {
    applyAuthoritativeLock(tab.sessionId || tab.id, locked)
}

// 程序标题(OSC 0/2):更新页签标题 + 清单 + 服务端持久化
function onTabTitle(tab: AppTab, title: string) {
    if (!title || !tab.sessionId) return
    tab.title = title
    const entry = loadManifest().find((e) => e.id === tab.sessionId)
    if (entry) {
        upsertManifest({ ...entry, title })
    }
    void updateSessionTitle(tab.sessionId, title)
}

// ── 主机表单 ──
const hostFormOpen = ref(false)
const hostFormHost = ref<Host | null>(null)
const hostFormShareState = ref<SharedHostForm | null>(null)

function openHostForm(host: Host | null) {
    hostFormHost.value = host
    hostFormOpen.value = true
}

function editHost(host: Host) {
    openHostForm(host)
}

async function onHostSaved() {
    hostFormOpen.value = false
    await refreshHosts()
}

// ── 轻提示 ──
const toast = ref('')
let toastTimer: ReturnType<typeof setTimeout> | null = null

function showToast(message: string) {
    toast.value = message
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
        toast.value = ''
    }, 4000)
}

// ── 主机级端口转发(持久定义,会话连接时自动应用) ──
const hostForwardsHost = ref<Host | null>(null)
const credentialShareState = ref<SharedCredentialDialog | null>(null)
const settingsShareState = ref<SharedSettingsDialog | null>(null)
const networkShareState = ref<SharedNetworkDialog | null>(null)
const forwardsShareState = ref<SharedForwardsDialog | null>(null)
watch(settingsOpen, (open) => { if (!open) settingsShareState.value = null })
watch(networkOpen, (open) => { if (!open) networkShareState.value = null })
watch(hostForwardsHost, (host) => { if (!host) forwardsShareState.value = null })

const sharedUi = computed(() => sanitizeShareUI({
    hosts: hosts.value,
    tabs: tabs.value,
    activeId: activeTabId.value,
    sidebarCollapsed: sidebarCollapsed.value,
    sidebarWidth: sidebarWidth.value,
    theme: theme.value,
    language: lang.value,
    hostForm: hostFormOpen.value ? hostFormShareState.value : null,
    credentialOpen: credOpen.value,
    settingsOpen: settingsOpen.value,
    networkOpen: networkOpen.value,
    forwardsOpen: hostForwardsHost.value !== null,
    credentialDialog: credOpen.value ? credentialShareState.value : null,
    settingsDialog: settingsOpen.value ? settingsShareState.value : null,
    networkDialog: networkOpen.value ? networkShareState.value : null,
    forwardsDialog: hostForwardsHost.value ? forwardsShareState.value : null,
    hostList: hostListShareState.value,
}))

function openHostForwards(host: Host) {
    hostForwardsHost.value = host
}

async function onHostForwardsSaved() {
    hostForwardsHost.value = null
    await refreshHosts()
}

// ── 访问令牌门禁 ──
// 无 ?token=(或令牌失效 401)时弹出输入框;保存后重载页面。
const tokenPromptOpen = ref(false)
const tokenInput = ref('')
const tokenError = ref('')

function openTokenPrompt(message = '') {
    tokenError.value = message
    tokenPromptOpen.value = true
}

function submitToken() {
    const tk = tokenInput.value.trim()
    if (!tk) {
        tokenError.value = t('token.invalid')
        return
    }
    try {
        sessionStorage.setItem('gossh.token', tk)
    } catch {
        // 忽略持久化失败
    }
    location.reload()
}

// ── 第一段延时:共享 WS 的连接级 RTT(全局唯一,顶部 WS 徽标展示) ──
const wsLatency = ref<number | null>(null)
let latencyUnsub: (() => void) | null = null
let unsubscribeWake: (() => void) | null = null

// ── 启动 ──
const booting = ref(true)
const bootError = ref('')

onMounted(async () => {
    document.title = 'GoSSH'

    // 监听器在 boot 最前面注册:空清单分支会直接 return、以及 await 期间
    // online/可见性事件不能漏掉;是否触发刷新由 pollStarted 门控。
    unsubscribeWake = onNetworkWake(onNetworkResume, onNetworkHidden)
    window.addEventListener('focus', onWindowFocus)

    // 先订阅共享 WS 的全局延时;连接在认证成功后再保活建立。
    latencyUnsub = getMultiplexer().onWsLatency((ms) => {
        wsLatency.value = ms
    })

    // 跟随系统:仅当用户选择为 system 时,系统配色变化才实时生效
    // (选了亮/暗即视为固定,用户的手动选择优先于系统)。这里只更新
    // 系统快照,应用/广播统一由 theme 的 watch 完成。
    unsubscribeSystemTheme = onSystemThemeChange((resolved) => {
        systemDark.value = resolved === 'dark'
    })

    // 先试一次 API:HttpOnly Cookie 会话不需要页面持有令牌。
    // 401 才弹门禁;其他错误照常提示,避免把网络/服务故障误判成令牌问题。
    try {
        hosts.value = await listHosts()
    } catch (err) {
        if (err instanceof APIError && err.status === 401) {
            booting.value = false
            openTokenPrompt()
            return
        }
        logger.warn('app', 'failed to list hosts: %s', err)
        showToast(err instanceof Error ? err.message : String(err))
        booting.value = false
        return
    }

    // 令牌已确认:保持唯一的共享 WS 在线(没有页签时也测第一段延时)。
    getMultiplexer().keepAlive()

    // 应用服务端保存的部署级页面标题(浏览器标签页);与首轮 status 并行,
    // 不阻塞首屏恢复。失败静默(旧版本服务端无此接口或暂不可用)。
    void getPageTitle()
        .then((title) => {
            if (title && !pollDisposed) document.title = title
        })
        .catch(() => {
            // 忽略:标题不是首屏关键路径
        })

    try {
        const entries = loadManifest()
        if (entries.length > 0) {
            logger.info('app', 'boot: manifest entries=%d', entries.length)
            // 先轮询一次:清单清掉服务端已死的条目,再据存活条目重建页签
            const status = await refreshStatus()
            if (pollDisposed) return
            const cleaned = loadManifest()
            for (const e of cleaned) {
                const host = hosts.value.find((h) => h.id === e.hostId)
                pushTab(
                    {
                        id: e.id,
                        kind: 'ssh',
                        title: e.title || (host ? hostName(host) : e.hostId),
                        sessionId: e.id,
                        hostId: e.hostId,
                        hostName: host ? hostName(host) : e.hostId,
                        hostLabel: host ? hostLabel(host) : e.hostId,
                        alive: true,
                        connected: false,
                        locked: sessionLocked(status?.get(e.id)),
                        createdAt: e.createdAt,
                    },
                    false,
                )
            }
            // 打开最近存活会话(视图按需挂载)
            const recent = [...cleaned].sort((a, b) => b.lastSeen - a.lastSeen)[0]
            if (recent) activeTabId.value = recent.id
        }
    } catch (err) {
        logger.warn('app', 'boot error: %s', err)
        bootError.value = err instanceof Error ? err.message : String(err)
    } finally {
        booting.value = false
        startPolling()
    }
})

onBeforeUnmount(() => {
    pollDisposed = true
    clearPollTimer()
    unsubscribeWake?.()
    unsubscribeWake = null
    window.removeEventListener('focus', onWindowFocus)
    statusAbort?.abort()
    statusQueuedManual = false
    resolveStatusWaiters()
    unsubscribeSystemTheme?.()
    latencyUnsub?.()
})
</script>

<style>
html, body, #app {
    margin: 0;
    padding: 0;
    height: 100%;
    width: 100%;
    background: var(--bg-app);
}

body {
    /* VSCode 默认 UI 字体栈(Windows: Segoe UI, macOS: system-ui, Linux: Ubuntu/Sans) */
    font-family: 'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont,
        'Ubuntu', 'Droid Sans', sans-serif;
    font-size: 13px;
    color: var(--fg);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
}

* {
    box-sizing: border-box;
}

/* 轻提示过渡 */
.toast-enter-active,
.toast-leave-active {
    transition: opacity 0.2s, transform 0.2s;
}

.toast-enter-from,
.toast-leave-to {
    opacity: 0;
    transform: translateY(6px);
}
</style>

<style scoped>
.app {
    display: flex;
    height: 100vh;
    width: 100vw;
    background: var(--bg-app);
    overflow: hidden;
}

.sidebar {
    position: relative;
    flex: 0 0 auto;
    width: 264px; /* 默认宽度;实际宽度由内联 style 覆盖(可拖拽调整) */
    height: 100%;
    overflow: hidden;
    background: var(--bg-bar);
    border-right: 1px solid var(--bg-bar-border);
    transition: width 0.13s ease-out;
}

/* 拖拽调宽期间:关掉过渡,指针跟随才不粘手 */
.sidebar.resizing {
    transition: none;
    user-select: none;
}

.sidebar.collapsed {
    width: 0;
    border-right: none;
}

.sidebar-inner {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
}

/* ── 宽度拖拽分隔条(悬停高亮,双击复位默认宽度) ── */
.sidebar-resizer {
    position: absolute;
    top: 0;
    right: 0;
    width: 5px;
    height: 100%;
    z-index: 5;
    cursor: col-resize;
    background: transparent;
    touch-action: none;
    transition: background 0.12s ease-out;
}

.sidebar-resizer:hover,
.sidebar-resizer:active {
    background: var(--accent);
}

.main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    height: 100%;
}

.content {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    background: var(--bg-app);
}

.content > * {
    min-width: 0;
    min-height: 0;
}

/* ── 空态(VSCode 欢迎视图:无边框,居中图标 + 主副文案) ── */
.content-empty {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--fg-muted);
}

.empty-loading {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;
}

.empty-loading-text {
    color: var(--fg-hint);
}

.spinner {
    width: 14px;
    height: 14px;
    border: 1.5px solid var(--border-input);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex: 0 0 auto;
}

@keyframes spin {
    to {
        transform: rotate(360deg);
    }
}

.empty-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 24px 32px;
    max-width: 380px;
    color: var(--fg);
    font-family: inherit;
    text-align: center;
}

.empty-card-icon {
    color: var(--fg-hint);
    opacity: 0.55;
}

.empty-card-title {
    font-size: 16px;
    font-weight: 300;
    line-height: 1.4;
    color: var(--fg-bright);
}

.empty-card-hint {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--fg-hint);
}

/* 行内"迷你按钮":与主机行内的连接按钮同款(绿色图标 + 名称) */
.empty-hint-btn {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border: 1px solid color-mix(in srgb, var(--net-good) 45%, transparent);
    border-radius: var(--radius-md);
    color: var(--net-good);
    font-size: 12px;
    line-height: 1.5;
    white-space: nowrap;
}

.empty-error {
    max-width: 420px;
    padding: 10px 16px;
    color: var(--net-bad);
    font-size: 13px;
    text-align: center;
    line-height: 1.6;
}

/* ── 轻提示(VSCode notification toaster 观感) ── */
.toast {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 2000;
    max-width: 420px;
    padding: 10px 14px;
    background: var(--bg-dialog);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-widget);
    color: var(--fg);
    font-size: 13px;
    line-height: 1.5;
    word-break: break-word;
}

/* ── 访问令牌门禁 ── */
.token-gate {
    position: fixed;
    inset: 0;
    z-index: 1000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay);
}

.token-gate-card {
    width: 440px;
    max-width: calc(100vw - 40px);
    background: var(--bg-dialog);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-lg);
    padding: 22px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: var(--shadow-dialog);
}

.token-gate-title {
    font-size: 15px;
    font-weight: 500;
    color: var(--fg-bright);
}

.token-gate-hint {
    font-size: 12px;
    line-height: 1.6;
    color: var(--fg-muted);
}

.token-gate-input {
    width: 100%;
    box-sizing: border-box;
    height: 26px;
    padding: 0 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-input);
    background: var(--bg-input);
    color: var(--fg);
    font-family: 'SF Mono', Consolas, 'DejaVu Sans Mono', monospace;
    font-size: 13px;
    outline: none;
}

.token-gate-input:focus {
    border-color: var(--focus-border);
}

.token-gate-error {
    font-size: 12px;
    color: var(--net-bad);
}

.token-gate-btn {
    align-self: flex-end;
    height: 26px;
    padding: 0 16px;
    border-radius: var(--radius-sm);
    border: none;
    background: var(--accent);
    color: #ffffff;
    font-size: 13px;
    font-family: inherit;
    cursor: pointer;
}

.token-gate-btn:hover {
    background: var(--accent-hover);
}
</style>
