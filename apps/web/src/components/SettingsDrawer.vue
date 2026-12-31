<template>
  <!-- 设置抽屉(右上角 ⚙ 按钮打开):
       收纳访问令牌、已知主机密钥、主题切换、界面语言与页面标题;
       模态机制(遮罩/焦点陷阱/Esc)在 SideDrawer -->
  <SideDrawer :label="t('settings.title')" width="440px" :read-only="readOnly" @close="close" @escape="close">
    <div class="settings-header">
      <span class="settings-title">{{ t('settings.title') }}</span>
      <button class="settings-close" :title="t('settings.close')" @click="close">✕</button>
    </div>

    <div class="settings-body">
      <!-- 访问令牌(只读,来自 URL) -->
      <div class="settings-section">
        <div class="settings-label">{{ t('settings.token') }}</div>
        <div class="token-row">
          <input
            class="token-input"
            type="text"
            :value="displayToken"
            readonly
            spellcheck="false"
            @focus="(e) => (e.target as HTMLInputElement).select()"
          />
        </div>
        <div class="token-hint">{{ t('settings.tokenHint') }}</div>
      </div>

      <!-- 已知主机密钥(TOFU 信任记录);刷新/删除即时生效 -->
      <div class="settings-section">
        <div class="settings-label">
          {{ t('settings.knownHosts') }}
          <button class="kh-refresh" :title="t('common.refresh')" @click="loadKnownHosts">⟳</button>
        </div>
        <div v-if="displayKnownHostsLoading" class="kh-empty">{{ t('common.loading') }}</div>
        <div v-else-if="displayKnownHosts.length === 0" class="kh-empty">{{ t('settings.knownHostsEmpty') }}</div>
        <div v-else class="kh-list">
          <div v-for="kh in displayKnownHosts" :key="kh.addr" class="kh-item">
            <div class="kh-main">
              <span class="kh-addr" :title="kh.addr">{{ kh.addr }}</span>
              <span class="kh-fp" :title="kh.key_type">{{ kh.fingerprint }}</span>
            </div>
            <button class="kh-del" :title="t('settings.forget')" @click="forget(kh.addr)">✕</button>
          </div>
        </div>
        <div v-if="displayKnownHostsError" class="kh-error">{{ displayKnownHostsError }}</div>
      </div>

      <!-- 主题:跟随系统(默认)/ 深色 / 浅色 -->
      <div class="settings-section">
        <div class="settings-label">{{ t('settings.theme') }}</div>
        <div class="settings-options">
          <button
            class="option-btn"
            :class="{ active: displayTheme === 'system' }"
            data-autofocus
            @click="selectTheme('system')"
          >
            <!-- 显示器图标(lucide monitor,内联以与 ☾/☀ 字形同色同尺寸) -->
            <svg
              class="option-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect width="20" height="14" x="2" y="3" rx="2" />
              <line x1="8" x2="16" y1="21" y2="21" />
              <line x1="12" x2="12" y1="17" y2="21" />
            </svg>
            {{ t('settings.system') }}
          </button>
          <button
            class="option-btn"
            :class="{ active: displayTheme === 'dark' }"
            @click="selectTheme('dark')"
          >☾ {{ t('settings.dark') }}</button>
          <button
            class="option-btn"
            :class="{ active: displayTheme === 'light' }"
            @click="selectTheme('light')"
          >☀ {{ t('settings.light') }}</button>
        </div>
        <!-- 选了"跟随系统"时点明当前系统外观(系统偏好可在系统设置里改) -->
        <div v-if="displayTheme === 'system'" class="theme-hint">
          {{ systemResolved === 'light' ? t('settings.light') : t('settings.dark') }}
        </div>
      </div>

      <!-- 语言:中文 / English -->
      <div class="settings-section">
        <div class="settings-label">{{ t('settings.language') }}</div>
        <div class="settings-options">
          <button
            class="option-btn"
            :class="{ active: displayLang === 'zh' }"
            @click="selectLang('zh')"
          >中文</button>
          <button
            class="option-btn"
            :class="{ active: displayLang === 'en' }"
            @click="selectLang('en')"
          >English</button>
        </div>
      </div>

      <!-- 页面标题:部署级设置,服务端持久化,显示在浏览器标签页 -->
      <div class="settings-section">
        <div class="settings-label">{{ t('settings.pageTitle') }}</div>
        <div class="title-row">
          <input
            v-model="displayTitle"
            class="title-input"
            type="text"
            maxlength="200"
            :placeholder="t('settings.pageTitlePlaceholder')"
            @keydown.enter="confirm"
          />
        </div>
        <div v-if="displayTitleStatus" class="title-status" :class="displayTitleStatusOk ? 'title-ok' : 'title-err'">
          {{ displayTitleStatus }}
        </div>
      </div>
    </div>

    <!-- 底部动作条:确定才提交(主题/语言/标题草稿),取消丢弃;已知主机操作即时生效 -->
    <div class="drawer-footer">
      <button class="btn-secondary" :disabled="displaySaving" @click="close">{{ t('settings.cancel') }}</button>
      <button class="btn-primary" :disabled="displaySaving" @click="confirm">{{ t('settings.confirm') }}</button>
    </div>
  </SideDrawer>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { lang, setLang, t, type Lang } from '../utils/i18n'
import { getPageTitle, setPageTitle, getToken, listKnownHosts, forgetKnownHost } from '../utils/api'
import { logger } from '../utils/logger'
import type { Theme, ThemePreference } from '../utils/theme'
import type { KnownHost } from '../utils/types'
import type { SharedSettingsDialog } from '../utils/share-ui'
import SideDrawer from './SideDrawer.vue'

const props = defineProps<{
    // 用户当前的偏好(可能是 system;驱动选项高亮;实际应用由 App 完成并回传)
    theme: ThemePreference
    // system 偏好下实际生效的外观,仅用于"当前生效"提示
    resolvedTheme?: Theme
    // 系统当前实际外观(用于草稿选了"跟随系统"时的提示)
    systemTheme?: Theme
    readOnly?: boolean
    sharedState?: SharedSettingsDialog | null
}>()

const emit = defineEmits<{
    (e: 'close'): void
    // 请求切换主题偏好(目标偏好),App 负责 applyTheme + notifyThemeChange
    (e: 'theme', theme: ThemePreference): void
    // 页面标题已保存(服务端规范化后的值),App 负责应用 document.title
    (e: 'title-saved', title: string): void
    (e: 'share-state', state: SharedSettingsDialog): void
}>()

function close() {
    if (!props.readOnly) emit('close')
}

// 主题/语言先在本地草稿里选,点"确定"才上报——这样"取消"能整体丢弃,
// 不会出现"主题已经变了但点了取消"的半提交状态。
const draftTheme = ref<ThemePreference>(props.theme)
const draftLang = ref<Lang>(lang.value)

function selectTheme(theme: ThemePreference) {
    if (!props.readOnly) draftTheme.value = theme
}

function selectLang(l: Lang) {
    if (!props.readOnly) draftLang.value = l
}

// 实际生效的外观;调用方未传(如独立使用组件)时按暗色说明
const resolvedTheme = computed<Theme>(() => props.resolvedTheme ?? 'dark')
const systemResolved = computed<Theme>(() => props.readOnly ? (props.sharedState?.systemTheme ?? 'dark') : (props.systemTheme ?? resolvedTheme.value))

const token = props.readOnly ? '' : getToken()
const displayToken = computed(() => props.readOnly ? (props.sharedState?.tokenPresent ? '••••••' : '') : token)
const displayTheme = computed(() => props.readOnly ? (props.sharedState?.theme ?? 'system') : draftTheme.value)
const displayLang = computed(() => props.readOnly ? (props.sharedState?.language ?? 'en') : draftLang.value)

// ── 已知主机密钥 ──
const knownHosts = ref<KnownHost[]>([])
const knownHostsLoading = ref(false)
const knownHostsError = ref('')

async function loadKnownHosts() {
    if (props.readOnly) return
    knownHostsLoading.value = true
    knownHostsError.value = ''
    try {
        knownHosts.value = await listKnownHosts()
    } catch (err) {
        knownHostsError.value = err instanceof Error ? err.message : String(err)
    } finally {
        knownHostsLoading.value = false
    }
}

async function forget(addr: string) {
    if (props.readOnly) return
    if (!window.confirm(t('settings.forgetConfirm'))) return
    try {
        await forgetKnownHost(addr)
        logger.info('settings', 'forgot known host %s', addr)
        await loadKnownHosts()
    } catch (err) {
        knownHostsError.value = err instanceof Error ? err.message : String(err) || t('settings.forgetFailed')
    }
}

// ── 页面标题 ──
const titleDraft = ref('')
// 服务端当前的标题(用于判断"有没有改过"):没改就不发 PUT,避免无谓写盘。
const initialTitle = ref('')
const saving = ref(false)
const titleStatus = ref('')
const titleStatusOk = ref(true)
const displayKnownHosts = computed<KnownHost[]>(() => props.readOnly
    ? (props.sharedState?.knownHosts ?? []).map((h) => ({ addr: h.addr, key_type: h.keyType, fingerprint: h.fingerprint, first_seen: 0 }))
    : knownHosts.value)
const displayKnownHostsLoading = computed(() => props.readOnly ? !!props.sharedState?.knownHostsLoading : knownHostsLoading.value)
const displayKnownHostsError = computed(() => props.readOnly ? (props.sharedState?.knownHostsError ? t('common.error') : '') : knownHostsError.value)
const displayTitle = computed({
    get: () => props.readOnly ? (props.sharedState?.title ?? '') : titleDraft.value,
    set: (value: string) => { if (!props.readOnly) titleDraft.value = value },
})
const displaySaving = computed(() => props.readOnly ? !!props.sharedState?.saving : saving.value)
const displayTitleStatus = computed(() => props.readOnly ? (props.sharedState?.titleStatus ?? '') : titleStatus.value)
const displayTitleStatusOk = computed(() => props.readOnly ? !!props.sharedState?.titleStatusOk : titleStatusOk.value)

watch([draftTheme, draftLang, systemResolved, titleDraft, saving, titleStatus, titleStatusOk,
    knownHosts, knownHostsLoading, knownHostsError], () => {
    if (props.readOnly) return
    emit('share-state', {
        tokenPresent: !!token,
        knownHosts: knownHosts.value.map((h) => ({ addr: h.addr, keyType: h.key_type, fingerprint: h.fingerprint })),
        knownHostsLoading: knownHostsLoading.value, knownHostsError: !!knownHostsError.value,
        theme: draftTheme.value, language: draftLang.value, systemTheme: systemResolved.value,
        title: titleDraft.value, saving: saving.value, titleStatus: titleStatus.value, titleStatusOk: titleStatusOk.value,
    })
}, { immediate: true, deep: true })

// 抽屉由 App 在打开时挂载、关闭即卸载,所以"每次打开"就是"每次挂载":
// 拉取服务端当前标题作为草稿,并加载已知主机密钥;标题拉取失败静默(按未设置处理)。
onMounted(async () => {
    if (props.readOnly) return
    titleDraft.value = ''
    initialTitle.value = ''
    titleStatus.value = ''
    void loadKnownHosts()
    try {
        const current = await getPageTitle()
        titleDraft.value = current
        initialTitle.value = current
    } catch {
        // 服务端不可用/旧版本:忽略
    }
})

// 确定:标题有改动才写服务端(失败留在抽屉里显示原因,不关闭),
// 主题/语言草稿有变化才上报,全部成功后再关闭。
async function confirm() {
    if (props.readOnly || saving.value) return
    const nextTitle = titleDraft.value.trim()
    if (nextTitle !== initialTitle.value) {
        saving.value = true
        titleStatus.value = ''
        try {
            const saved = await setPageTitle(nextTitle)
            emit('title-saved', saved)
        } catch {
            titleStatusOk.value = false
            titleStatus.value = t('settings.saveFailed')
            return
        } finally {
            saving.value = false
        }
    }
    if (draftTheme.value !== props.theme) emit('theme', draftTheme.value)
    if (draftLang.value !== lang.value) setLang(draftLang.value)
    close()
}
</script>

<style scoped>
/* 遮罩/定位/宽度/断点/动画在 SideDrawer;这里只有抽屉内部内容样式。 */

.settings-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border-dialog);
}

.settings-title {
    font-size: 14px;
    font-weight: 600;
    /* 固定行高:中文字体默认行高(normal)大于拉丁字体,
       不固定会导致切换中英文时标题高度跳动 */
    line-height: 1.4;
    color: var(--fg-bright);
}

.settings-close {
    background: none;
    border: none;
    color: var(--fg-dim);
    font-size: 13px;
    line-height: 1;
    padding: 3px 6px;
    border-radius: 3px;
    cursor: pointer;
}

.settings-close:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.settings-body {
    display: flex;
    flex-direction: column;
    gap: 18px;
    padding: 16px 16px 18px;
    /* 抽屉固定占满视口高度;窗口很矮时正文自己滚动,标题栏保持可见 */
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
}

.settings-label {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    /* 固定行高:避免中英文切换时行盒高度不同(同 .settings-title) */
    line-height: 1.4;
    color: var(--fg-muted);
    margin-bottom: 8px;
}

/* ── 分段选项(当前项高亮) ── */
.settings-options {
    display: flex;
    gap: 8px;
}

.option-btn {
    flex: 1 1 0;
    height: 26px;
    padding: 0 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    background: none;
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    color: var(--fg-dim);
    font-size: 13px;
    font-family: inherit;
    line-height: 1;
    cursor: pointer;
    transition: background 0.12s, border-color 0.12s, color 0.12s;
}

/* 内联图标与 ☾/☀ 字形视觉对齐(同色、随字号) */
.option-icon {
    width: 12px;
    height: 12px;
    flex: 0 0 auto;
}

/* "跟随系统"下的当前生效外观提示 */
.theme-hint {
    font-size: 11px;
    line-height: 1.5;
    color: var(--fg-hint);
    margin-top: 6px;
}

.option-btn:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.option-btn.active {
    background: var(--list-active);
    border-color: var(--accent);
    color: var(--fg-bright);
}

.option-btn:disabled {
    opacity: 0.6;
    cursor: default;
}

/* ── 访问令牌 ── */
.token-row {
    display: flex;
}

.token-input {
    flex: 1 1 auto;
    min-width: 0;
    height: 26px;
    padding: 0 8px;
    background: var(--bg-input);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: 12px;
    font-family: 'SF Mono', Consolas, 'DejaVu Sans Mono', monospace;
    outline: none;
}

.token-hint {
    font-size: 11px;
    line-height: 1.5;
    color: var(--fg-hint);
    margin-top: 6px;
    word-break: break-word;
}

/* ── 已知主机密钥 ── */
.kh-refresh {
    background: none;
    border: none;
    color: var(--fg-muted);
    font-size: 12px;
    cursor: pointer;
    padding: 0 4px;
}

.kh-refresh:hover {
    color: var(--fg-bright);
}

.kh-empty {
    font-size: 12px;
    color: var(--fg-hint);
    padding: 4px 0;
}

.kh-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 160px;
    overflow-y: auto;
}

.kh-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    background: none;
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
}

.kh-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.kh-addr {
    font-family: 'SF Mono', Consolas, monospace;
    font-size: 12px;
    color: var(--fg-bright);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.kh-fp {
    font-family: 'SF Mono', Consolas, monospace;
    font-size: 10.5px;
    color: var(--fg-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.kh-del {
    flex: 0 0 auto;
    background: none;
    border: none;
    color: var(--fg-dim);
    font-size: 11px;
    cursor: pointer;
    padding: 2px 5px;
    border-radius: 3px;
}

.kh-del:hover {
    background: var(--bg-tab-hover);
    color: var(--net-bad);
}

.kh-error {
    font-size: 12px;
    color: var(--net-bad);
    margin-top: 6px;
    word-break: break-word;
}

/* ── 页面标题:输入框 ── */
.title-row {
    display: flex;
    gap: 8px;
}

.title-input {
    flex: 1 1 auto;
    min-width: 0;
    height: 26px;
    padding: 0 8px;
    background: var(--bg-input);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: 13px;
    font-family: inherit;
    line-height: 1.4;
    outline: none;
}

.title-input::placeholder {
    color: var(--fg-hint);
}

.title-input:focus {
    border-color: var(--focus-border);
}

.title-status {
    font-size: 12px;
    /* 固定行高:避免中英文切换时内容高度跳动 */
    line-height: 1.4;
    margin-top: 6px;
}

.title-ok {
    color: var(--net-good);
}

.title-err {
    color: var(--net-bad);
}

/* ── 底部动作条:取消 / 确定 ── */
.drawer-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 10px 16px;
    border-top: 1px solid var(--border-dialog);
}
</style>
