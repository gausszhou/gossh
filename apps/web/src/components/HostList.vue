<template>
  <div ref="rootEl" class="host-list" :inert="readOnly || undefined">
    <!-- 侧栏头部:分组标题 + 新建主机(+/图标按钮)
         (展开/收起按钮在页签栏最左侧,见 TabBar) -->
    <div class="host-header">
      <span class="host-header-title">{{ t('host.title') }}</span>
      <button class="new-host-btn" :title="t('tab.newHost')" @click="emit('new-host')">
        <Plus :size="15" />
      </button>
    </div>

    <div ref="scrollEl" class="host-scroll" @scroll="onListScroll">
      <div
        v-for="h in hosts"
        :key="h.id"
        class="host-row"
        :data-host-id="h.id"
        :class="{ 'menu-open': displayedMenuHost?.id === h.id, builtin: h.builtin, 'share-confirm': readOnly && displayedConfirm === h.id }"
        :title="h.builtin ? t('host.localTip') : t('host.rowHint')"
        @contextmenu.prevent.stop="onRowContextMenu($event, h)"
      >
        <!-- 两行布局:第一行名称,第二行 user@addr:port(悬停时让位给操作按钮) -->
        <div class="host-line1">
          <span class="host-name">{{ hostName(h) }}</span>
          <!-- 本地服务器是内置条目而非清单主机:给一个常驻徽标,避免与用户
               自建的 127.0.0.1 主机混淆(它没有编辑/转发/删除入口) -->
          <span v-if="h.builtin" class="host-badge">{{ t('host.localBadge') }}</span>
        </div>
        <div class="host-line2">
          <span class="host-addr">{{ h.user }}@{{ h.address }}<template v-if="h.port && h.port !== 22">:{{ h.port }}</template></span>
        </div>

        <!-- 行内操作(第二行右侧):悬停/聚焦时出现;两段式删除确认 -->
        <span class="row-actions">
          <!-- 内置本地服务器:只有连接(没有凭据可编辑、没有 SSH 连接可转发、
               也不是清单记录可删除) -->
          <template v-if="h.builtin">
            <button class="row-btn connect" :title="t('host.act.connect')" @click.stop="emit('connect', h)">
              <Play :size="14" />
            </button>
          </template>
          <template v-else-if="displayedConfirm === h.id">
            <button class="row-btn danger" :title="t('host.act.confirmDelete')" @click.stop="doDelete(h)">
              <Check :size="13" />
            </button>
            <button class="row-btn" :title="t('common.cancel')" @click.stop="confirmingDelete = null">
              <X :size="13" />
            </button>
          </template>
          <template v-else>
            <!-- 连接:唯一的建会话入口(点击行本身不建连,避免误触) -->
            <button class="row-btn connect" :title="t('host.act.connect')" @click.stop="emit('connect', h)">
              <Play :size="14" />
            </button>
            <button class="row-btn" :title="t('host.act.forwards')" @click.stop="emit('forwards', h)">
              <ArrowLeftRight :size="13" />
            </button>
            <button class="row-btn" :title="t('host.act.edit')" @click.stop="emit('edit', h)">
              <Pencil :size="13" />
            </button>
            <button class="row-btn danger" :title="t('host.act.delete')" @click.stop="armDelete(h)">
              <Trash2 :size="13" />
            </button>
            <button class="row-btn" :title="t('host.act.more')" @click.stop="openMenu($event, h)">
              <EllipsisVertical :size="14" />
            </button>
          </template>
        </span>
      </div>

    </div>

    <div v-if="displayedDeleteError" class="host-list-error">{{ displayedDeleteError }}</div>

    <!-- 右键状态菜单(Teleport 到 body:不受侧栏 overflow 裁剪) -->
    <Teleport to="body">
      <div v-if="displayedMenuHost" class="host-menu-layer" :inert="readOnly || undefined" @mousedown.self="closeMenu" @contextmenu.prevent>
        <div class="host-menu" :style="{ left: displayedMenuX + 'px', top: displayedMenuY + 'px' }">
          <div class="host-menu-head">{{ displayedMenuHost.name }}</div>
          <button class="host-menu-item" @click="menuAction('connect')">
            <TerminalIcon :size="14" /><span>{{ t('host.act.connect') }}</span>
          </button>
          <button class="host-menu-item" @click="menuAction('forwards')">
            <ArrowLeftRight :size="14" /><span>{{ t('host.act.forwards') }}</span>
          </button>
          <button class="host-menu-item" @click="menuAction('edit')">
            <Pencil :size="14" /><span>{{ t('host.act.edit') }}</span>
          </button>
          <div class="host-menu-sep"></div>
          <button class="host-menu-item danger" @click="menuAction('delete')">
            <Trash2 :size="14" /><span>{{ t('host.act.delete') }}</span>
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
    ArrowLeftRight, Check, EllipsisVertical, Pencil, Play, Plus,
    Terminal as TerminalIcon, Trash2, X,
} from 'lucide-vue-next'
import { deleteHost } from '../utils/api'
import { t } from '../utils/i18n'
import { logger } from '../utils/logger'
import type { Host } from '../utils/types'
import type { SharedHostList } from '../utils/share-ui'

const props = defineProps<{
    hosts: Host[]
    readOnly?: boolean
    sharedState?: SharedHostList
}>()

const emit = defineEmits<{
    (e: 'connect', host: Host): void
    (e: 'forwards', host: Host): void
    (e: 'edit', host: Host): void
    // 已确认删除(列表内两段式确认);App 调 API 后刷新
    (e: 'delete', host: Host): void
    // 新建主机(打开 HostFormModal,App 侧 openHostForm(null))
    (e: 'new-host'): void
    (e: 'share-state', state: SharedHostList): void
}>()

const confirmingDelete = ref<string | null>(null)
const rootEl = ref<HTMLElement | null>(null)
const scrollEl = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const sharedMenuX = ref(0)
const sharedMenuY = ref(0)
const displayedConfirm = computed(() => props.readOnly ? props.sharedState?.confirmingDeleteId : confirmingDelete.value)


// hostName 渲染主机显示名:内置本地服务器的名字来自 i18n(服务端只给
// 一个语言无关的 fallback,见 internal/host.Local)。
function hostName(h: Host) {
    return h.builtin ? t('host.local') : h.name
}

// onRowContextMenu 打开右键菜单。内置条目没有可执行的主机操作
// (菜单项全是连接/转发/编辑/删除),因此不弹菜单。
function onRowContextMenu(e: MouseEvent, h: Host) {
    if (h.builtin) return
    openMenu(e, h)
}

// 主机列表刷新后清除待确认状态(对象已变)
watch(
    () => props.hosts,
    () => {
        confirmingDelete.value = null
    },
)

function armDelete(h: Host) {
    confirmingDelete.value = h.id
}

// 删除:两段式确认后直接调 API(App 收到事件后刷新列表)
async function doDelete(h: Host) {
    if (props.readOnly) return
    confirmingDelete.value = null
    try {
        await deleteHost(h.id)
        logger.info('host', 'deleted host=%s (%s)', h.id, h.name)
        emit('delete', h)
    } catch (err) {
        logger.warn('host', 'failed to delete host=%s: %s', h.id, err)
        deleteError.value = err instanceof Error ? err.message : String(err)
        showDeleteError()
    }
}

// 删除失败的轻提示(内联于列表底部,3s 后消失)
const deleteError = ref('')
const displayedDeleteError = computed(() =>
    props.readOnly ? (props.sharedState?.deleteFailed ? t('common.error') : '') : deleteError.value,
)
let deleteErrorTimer: ReturnType<typeof setTimeout> | null = null
function showDeleteError() {
    if (deleteErrorTimer) clearTimeout(deleteErrorTimer)
    deleteErrorTimer = setTimeout(() => {
        deleteError.value = ''
    }, 3000)
}

// ── 右键 / ⋮ 菜单(与 VS Code 资源管理器右键菜单同款) ──
const menuHost = ref<Host | null>(null)
const menuX = ref(0)
const menuY = ref(0)
const displayedMenuHost = computed(() => props.readOnly
    ? props.hosts.find((host) => host.id === props.sharedState?.menuHostId) ?? null
    : menuHost.value)
const displayedMenuX = computed(() => props.readOnly ? sharedMenuX.value : menuX.value)
const displayedMenuY = computed(() => props.readOnly ? sharedMenuY.value : menuY.value)

function positionSharedMenu() {
    if (!props.readOnly || !displayedMenuHost.value) return
    const row = [...(rootEl.value?.querySelectorAll<HTMLElement>('.host-row') ?? [])]
        .find((element) => element.dataset.hostId === displayedMenuHost.value?.id)
    if (!row) return
    const bounds = row.getBoundingClientRect()
    sharedMenuX.value = Math.max(0, Math.min(bounds.right - 20, window.innerWidth - 200))
    sharedMenuY.value = Math.max(0, Math.min(bounds.top, window.innerHeight - 180))
}

function onListScroll() {
    if (!scrollEl.value) return
    if (props.readOnly) {
        positionSharedMenu()
    } else {
        scrollTop.value = scrollEl.value.scrollTop
    }
}

watch([menuHost, confirmingDelete, deleteError, scrollTop], () => {
    if (props.readOnly) return
    emit('share-state', {
        menuHostId: menuHost.value?.id ?? '', confirmingDeleteId: confirmingDelete.value ?? '',
        scrollTop: scrollTop.value, deleteFailed: !!deleteError.value,
    })
}, { immediate: true })

watch(() => [props.sharedState?.menuHostId, props.sharedState?.scrollTop, props.hosts] as const, () => {
    if (!props.readOnly) return
    void nextTick(() => {
        if (scrollEl.value) scrollEl.value.scrollTop = props.sharedState?.scrollTop ?? 0
        positionSharedMenu()
    })
}, { immediate: true })

onMounted(() => {
    if (props.readOnly) window.addEventListener('resize', positionSharedMenu)
})

function openMenu(e: MouseEvent, h: Host) {
    if (props.readOnly) return
    menuHost.value = h
    // 贴边时向左/向上收,避免菜单溢出视口
    menuX.value = Math.min(e.clientX, window.innerWidth - 200)
    menuY.value = Math.min(e.clientY, window.innerHeight - 180)
    logger.info('host', 'open host menu host=%s', h.id)
}

function closeMenu() {
    menuHost.value = null
}

function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') closeMenu()
}

watch(menuHost, (v) => {
    if (!v) {
        window.removeEventListener('keydown', onKeydown)
        return
    }
    // 下一帧再挂全局监听:避免触发本次打开的同一事件立刻关闭菜单
    void nextTick(() => window.addEventListener('keydown', onKeydown))
})

function menuAction(kind: 'connect' | 'forwards' | 'edit' | 'delete') {
    if (props.readOnly) return
    const h = menuHost.value
    closeMenu()
    if (!h) return
    // 逐个分支 emit:重载签名需要字面量事件名,不能用联合类型直接透传
    if (kind === 'delete') {
        armDelete(h)
    } else if (kind === 'connect') {
        emit('connect', h)
    } else if (kind === 'forwards') {
        emit('forwards', h)
    } else {
        emit('edit', h)
    }
}

onBeforeUnmount(() => {
    window.removeEventListener('resize', positionSharedMenu)
    window.removeEventListener('keydown', onKeydown)
    if (deleteErrorTimer) clearTimeout(deleteErrorTimer)
})
</script>

<style scoped>
.host-list {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    background: var(--bg-bar);
}

/* ── 侧栏头部(分组标题 + 新建主机图标按钮) ── */
.host-header {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    height: var(--bar-height);
    padding: 0 6px 0 10px;
    user-select: none;
}

.host-header-title {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 11px;
    font-weight: 400;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fg-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 新建主机:图标按钮(VSCode 视图标题右侧的 + 号) */
.new-host-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    width: 24px;
    height: 24px;
    padding: 0;
    background: none;
    border: none;
    border-radius: var(--radius-md);
    color: var(--fg-dim);
    cursor: pointer;
}

.new-host-btn:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

/* ── 列表(主机行两行布局:名称+凭据 / 地址) ── */
.host-scroll {
    flex: 1 1 auto;
    overflow-y: auto;
    overflow-x: hidden;
    min-height: 0;
    padding: 2px 0;
}

.host-row {
    position: relative;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 1px;
    padding: 4px 6px 4px 8px;
    cursor: default;
    color: var(--fg-dim);
    font-size: 13px;
    white-space: nowrap;
    border-radius: var(--radius-sm);
}

.host-row:hover,
.host-row.menu-open {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.host-row:hover .host-name,
.host-row.menu-open .host-name {
    color: var(--fg-bright);
}

/* 第一行:名称 */
.host-line1 {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

/* 第二行:user@addr:port(悬停时隐藏,让位给右侧操作按钮) */
.host-line2 {
    display: flex;
    align-items: center;
    min-width: 0;
    padding-right: 2px;
}

.host-name {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--fg);
}

.host-addr {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-family: 'SF Mono', Consolas, 'DejaVu Sans Mono', monospace;
    font-size: 11px;
    color: var(--fg-hint);
}

/* 内置条目徽标(本地服务器):与用户自建主机区分,不参与文本省略 */
.host-badge {
    flex: 0 0 auto;
    padding: 0 4px;
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    font-size: 10px;
    line-height: 14px;
    color: var(--fg-muted);
}

.host-row:hover .host-addr {
    visibility: hidden;
}

/* ── 行内操作(第二行右侧,悬停 / 键盘聚焦时出现) ── */
.row-actions {
    position: absolute;
    right: 4px;
    bottom: 4px;
    display: none;
    align-items: center;
    gap: 1px;
}

.host-row:hover .row-actions,
.host-row:focus-within .row-actions,
.host-row.share-confirm .row-actions {
    display: flex;
}

.row-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    padding: 0;
    background: none;
    border: none;
    border-radius: var(--radius-md);
    color: var(--fg-dim);
    cursor: pointer;
}

.row-btn:hover {
    background: var(--list-active);
    color: var(--fg-bright);
}

.row-btn.danger:hover {
    background: color-mix(in srgb, var(--net-bad) 30%, transparent);
    color: var(--fg-bright);
}

/* 连接:唯一建会话入口,用绿色实心图标凸显(VSCode 运行按钮观感) */
.row-btn.connect {
    color: var(--net-good);
    margin-right: 2px;
}

.row-btn.connect:hover {
    background: color-mix(in srgb, var(--net-good) 28%, transparent);
    color: var(--fg-bright);
}

.host-list-error {
    flex: 0 0 auto;
    padding: 6px 10px;
    color: var(--net-bad);
    font-size: 12px;
}

/* ── 右键菜单 ── */
.host-menu-layer {
    position: fixed;
    inset: 0;
    z-index: 1500;
}

.host-menu {
    position: fixed;
    min-width: 168px;
    padding: 4px;
    background: var(--bg-dialog);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-widget);
    display: flex;
    flex-direction: column;
    gap: 1px;
}

.host-menu-head {
    padding: 3px 8px 5px;
    font-size: 11px;
    color: var(--fg-hint);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.host-menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 24px;
    padding: 0 8px;
    background: none;
    border: none;
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: 13px;
    font-family: inherit;
    text-align: left;
    cursor: pointer;
}

.host-menu-item:hover {
    background: var(--list-active);
    color: var(--fg-bright);
}

.host-menu-item.danger:hover {
    background: color-mix(in srgb, var(--net-bad) 35%, transparent);
}

.host-menu-sep {
    height: 1px;
    margin: 3px 6px;
    background: var(--border-dialog);
}
</style>
