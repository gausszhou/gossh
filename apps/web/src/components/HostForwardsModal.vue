<template>
  <Teleport to="body">
    <div
      class="hf-overlay"
      :inert="readOnly || undefined"
      role="dialog"
      aria-modal="true"
      @mousedown.self="close"
      @keydown.esc.window="close"
    >
      <div class="hf-dialog">
        <div class="hf-header">
          <span class="hf-title">{{ t('hostForwards.title') }}</span>
          <button class="hf-close" :title="t('common.close')" @click="close">✕</button>
        </div>

        <div class="hf-body">
          <!-- 新增表单 -->
          <div class="hf-form">
            <div class="hf-row">
              <label class="hf-field hf-kind-field">
                <span class="hf-label">{{ t('fwd.kind') }}</span>
                <select v-model="displayKind" class="hf-input">
                  <option value="local">{{ t('fwd.local') }}</option>
                  <option value="remote">{{ t('fwd.remote') }}</option>
                  <option value="dynamic">{{ t('fwd.dynamic') }}</option>
                </select>
              </label>
              <label class="hf-field">
                <span class="hf-label">{{ t('fwd.bind') }}</span>
                <input
                  v-model="displayBind"
                  class="hf-input"
                  type="text"
                  :placeholder="t('fwd.bindPlaceholder')"
                  spellcheck="false"
                  @keydown.enter="add"
                />
              </label>
              <label class="hf-field">
                <span class="hf-label">{{ t('fwd.target') }}</span>
                <input
                  v-model="displayTarget"
                  class="hf-input"
                  type="text"
                  :placeholder="t('fwd.targetPlaceholder')"
                  spellcheck="false"
                  :disabled="displayKind === 'dynamic'"
                  @keydown.enter="add"
                />
              </label>
            </div>
            <div class="hf-add-row">
              <button class="btn-primary" :disabled="displayBusy" @click="add">{{ t('fwd.add') }}</button>
            </div>
          </div>

          <div v-if="displayError" class="hf-error">{{ displayError }}</div>

          <!-- 现有转发列表 -->
          <div class="hf-list-title">
            {{ t('hostForwards.listTitle') }}
            <span class="hf-list-hint">{{ t('hostForwards.hint') }}</span>
          </div>
          <div v-if="displayForwards.length === 0" class="hf-empty">{{ t('fwd.empty') }}</div>
          <div v-else class="hf-list">
            <div v-for="f in displayForwards" :key="f._k" class="hf-item">
              <span class="hf-item-kind" :class="'kind-' + f.kind">{{ f.kind }}</span>
              <span class="hf-item-spec">{{ f.bind }}<template v-if="f.target"> → {{ f.target }}</template></span>
              <span
                class="hf-item-status"
                :class="'st-' + statusOf(f)"
                :title="statusOf(f) === 'failed' ? (errorOf(f) || t('hostForwards.status.failed')) : ''"
              >{{ t('hostForwards.status.' + statusOf(f)) }}</span>
              <label class="hf-item-toggle" :title="f.enabled === false ? t('hostForwards.enable') : t('hostForwards.disable')">
                <input
                  type="checkbox"
                  :checked="f.enabled !== false"
                  :disabled="displayBusy"
                  @change="toggle(f)"
                />
                <span class="hf-toggle-track"><span class="hf-toggle-thumb"></span></span>
              </label>
              <button class="hf-item-del" :title="t('common.delete')" @click="remove(f._k)">✕</button>
            </div>
          </div>
        </div>

        <div class="hf-footer">
          <button class="btn-ghost" :disabled="displayBusy" @click="close">{{ t('common.cancel') }}</button>
          <button class="btn-primary" :disabled="displayBusy" @click="save">{{ t('common.save') }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { listHostForwardStatus, updateHost } from '../utils/api'
import { t } from '../utils/i18n'
import { logger } from '../utils/logger'
import type { Host, HostForward, HostForwardStatus } from '../utils/types'
import type { SharedForwardsDialog } from '../utils/share-ui'

const props = defineProps<{
    host: Host
    readOnly?: boolean
    sharedState?: SharedForwardsDialog | null
}>()

const emit = defineEmits<{
    (e: 'close'): void
    (e: 'saved'): void
    (e: 'share-state', state: SharedForwardsDialog): void
}>()

// 本地行模型:HostForward + 临时 key(仅用于 v-for 与删除定位,保存时剔除)
interface ForwardRow extends HostForward {
    _k: number
}

let seq = 0

const forwards = ref<ForwardRow[]>(
    (props.host.forwards || []).map((f) => ({ ...f, _k: ++seq })),
)
const kind = ref<'local' | 'remote' | 'dynamic'>('local')
const bind = ref('')
const target = ref('')
const busy = ref(false)
const formError = ref('')
const displayKind = computed({
    get: () => props.readOnly ? (props.sharedState?.kind ?? 'local') : kind.value,
    set: (value: string) => {
        if (!props.readOnly && (value === 'local' || value === 'remote' || value === 'dynamic')) kind.value = value
    },
})
const displayBind = computed({
    get: () => props.readOnly ? (props.sharedState?.bind ?? '') : bind.value,
    set: (value: string) => { if (!props.readOnly) bind.value = value },
})
const displayTarget = computed({
    get: () => props.readOnly ? (props.sharedState?.target ?? '') : target.value,
    set: (value: string) => { if (!props.readOnly) target.value = value },
})
const displayBusy = computed(() => props.readOnly ? !!props.sharedState?.busy : busy.value)
const displayError = computed(() => props.readOnly ? (props.sharedState?.hasError ? t('common.error') : '') : formError.value)
const displayForwards = computed<ForwardRow[]>(() => props.readOnly
    ? (props.sharedState?.rows ?? []).map((row, index) => ({
        _k: index, kind: row.kind, bind: row.bind, target: row.target, enabled: row.enabled,
    }))
    : forwards.value)

// 运行时状态:打开期间轮询(常驻转发由服务端独立连接承载,ADR-0007 Step B)
const statuses = ref<HostForwardStatus[]>([])
let pollTimer: ReturnType<typeof setInterval> | null = null

function rowKey(kindV: string, bindV: string, targetV?: string): string {
    return `${kindV}|${bindV}|${targetV || ''}`
}

function statusOf(f: ForwardRow): string {
    if (props.readOnly) return props.sharedState?.rows[f._k]?.status ?? 'pending'
    if (f.enabled === false) return 'disabled'
    const st = statuses.value.find((s) => rowKey(s.kind, s.bind, s.target) === rowKey(f.kind, f.bind, f.target))
    return st?.status || 'pending'
}

function errorOf(f: ForwardRow): string {
    if (props.readOnly) return ''
    const st = statuses.value.find((s) => rowKey(s.kind, s.bind, s.target) === rowKey(f.kind, f.bind, f.target))
    return st?.error || ''
}

watch([kind, bind, target, forwards, statuses, busy, formError], () => {
    if (props.readOnly) return
    emit('share-state', {
        kind: kind.value, bind: bind.value, target: target.value,
        rows: forwards.value.map((f) => ({
            kind: f.kind, bind: f.bind, target: f.target || '',
            enabled: f.enabled !== false, status: statusOf(f),
        })),
        busy: busy.value, hasError: !!formError.value,
    })
}, { immediate: true, deep: true })

async function pollStatus() {
    if (props.readOnly) return
    try {
        statuses.value = await listHostForwardStatus(props.host.id)
    } catch {
        // 状态拉取失败不打扰用户,下一轮再试
    }
}

onMounted(() => {
    if (props.readOnly) return
    pollStatus()
    pollTimer = setInterval(pollStatus, 5000)
})

onUnmounted(() => {
    if (pollTimer !== null) clearInterval(pollTimer)
})

function toggle(f: ForwardRow) {
    if (props.readOnly) return
    f.enabled = f.enabled === false // 当前停用 → 启用
}

function add() {
    if (props.readOnly) return
    const b = bind.value.trim()
    const tgt = target.value.trim()
    if (!b || (kind.value !== 'dynamic' && !tgt)) {
        formError.value = t('fwd.required')
        return
    }
    forwards.value.push({
        _k: ++seq,
        kind: kind.value,
        bind: b,
        ...(kind.value === 'dynamic' ? {} : { target: tgt }),
        enabled: true,
    })
    bind.value = ''
    target.value = ''
    kind.value = 'local'
    formError.value = ''
}

function remove(k: number) {
    if (props.readOnly) return
    forwards.value = forwards.value.filter((f) => f._k !== k)
}

// 保存:整字段替换 PUT /api/hosts/{id}(与 HostFormModal 同一契约)
async function save() {
    if (props.readOnly || busy.value) return
    busy.value = true
    formError.value = ''
    try {
        const clean: HostForward[] = forwards.value.map((f) => ({
            kind: f.kind,
            bind: f.bind,
            ...(f.target ? { target: f.target } : {}),
            enabled: f.enabled !== false,
        }))
        await updateHost({ ...props.host, forwards: clean })
        logger.info('host', 'saved host forwards host=%s count=%d', props.host.id, clean.length)
        emit('saved')
    } catch (err) {
        logger.warn('host', 'failed to save forwards host=%s: %s', props.host.id, err)
        formError.value = err instanceof Error ? err.message : String(err) || t('hostForwards.saveFailed')
    } finally {
        busy.value = false
    }
}

function close() {
    if (!props.readOnly) emit('close')
}
</script>

<style scoped>
.hf-overlay {
    position: fixed;
    inset: 0;
    z-index: 1000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay);
}

.hf-dialog {
    width: 500px;
    max-width: calc(100vw - 32px);
    background: var(--bg-dialog);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-dialog);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    max-height: calc(100vh - 48px);
}

.hf-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 14px;
    border-bottom: 1px solid var(--bg-bar-border);
}

.hf-title {
    font-size: 14px;
    font-weight: 600;
    line-height: 1.4;
    color: var(--fg-bright);
}

.hf-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    background: none;
    border: none;
    color: var(--fg-dim);
    font-size: 13px;
    line-height: 1;
    padding: 0;
    border-radius: var(--radius-md);
    cursor: pointer;
}

.hf-close:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.hf-body {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
}

.hf-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.hf-row {
    display: flex;
    gap: 8px;
}

.hf-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1 1 0;
    min-width: 0;
}

.hf-kind-field {
    flex: 0 0 120px;
}

.hf-label {
    font-size: 12px;
    color: var(--fg-muted);
}

.hf-input {
    height: 26px;
    padding: 0 8px;
    background: var(--bg-input);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: 12px;
    font-family: inherit;
    outline: none;
    width: 100%;
    min-width: 0;
}

.hf-input::placeholder {
    color: var(--fg-hint);
}

.hf-input:focus {
    border-color: var(--focus-border);
}

.hf-input:disabled {
    opacity: 0.5;
}

.hf-add-row {
    display: flex;
    justify-content: flex-end;
}

.hf-error {
    font-size: 12px;
    line-height: 1.5;
    color: var(--net-bad);
    word-break: break-word;
}

.hf-list-title {
    font-size: 12px;
    color: var(--fg-muted);
    padding-top: 4px;
    border-top: 1px solid var(--bg-bar-border);
    display: flex;
    align-items: baseline;
    gap: 8px;
}

.hf-list-hint {
    font-size: 11px;
    color: var(--fg-hint);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.hf-empty {
    font-size: 12px;
    color: var(--fg-hint);
    padding: 8px 0;
}

.hf-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.hf-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    background: none;
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
}

.hf-item-kind {
    flex: 0 0 auto;
    font-size: 10px;
    line-height: 1;
    padding: 2px 5px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-input);
    color: var(--fg-muted);
    text-transform: uppercase;
}

.kind-local {
    color: var(--net-good);
}

.kind-remote {
    color: var(--net-fair);
}

.kind-dynamic {
    color: var(--cred-agent);
}

.hf-item-spec {
    flex: 1 1 auto;
    min-width: 0;
    font-family: 'SF Mono', Consolas, 'DejaVu Sans Mono', monospace;
    font-size: 12px;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.hf-item-del {
    flex: 0 0 auto;
    background: none;
    border: none;
    color: var(--fg-dim);
    font-size: 11px;
    cursor: pointer;
    padding: 2px 5px;
    border-radius: var(--radius-md);
}

.hf-item-status {
    flex: 0 0 auto;
    font-size: 10px;
    line-height: 1;
    padding: 2px 6px;
    border-radius: 999px;
    border: 1px solid var(--border-input);
    color: var(--fg-muted);
}

.st-running {
    color: var(--net-good);
    border-color: var(--net-good);
}

.st-pending {
    color: var(--fg-muted);
}

.st-failed {
    color: var(--net-bad);
    border-color: var(--net-bad);
    cursor: help;
}

.st-disabled {
    color: var(--fg-hint);
    opacity: 0.8;
}

.hf-item-toggle {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    cursor: pointer;
}

.hf-item-toggle input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
}

.hf-toggle-track {
    display: inline-block;
    width: 26px;
    height: 14px;
    border-radius: 999px;
    background: var(--bg-input);
    border: 1px solid var(--border-input);
    position: relative;
    transition: background 0.15s ease;
}

.hf-toggle-thumb {
    position: absolute;
    top: 1px;
    left: 1px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--fg-dim);
    transition: transform 0.15s ease, background 0.15s ease;
}

.hf-item-toggle input:checked + .hf-toggle-track {
    background: var(--net-good, var(--bg-input));
    border-color: var(--net-good);
}

.hf-item-toggle input:checked + .hf-toggle-track .hf-toggle-thumb {
    transform: translateX(12px);
    background: var(--bg-dialog);
}

.hf-item-toggle input:disabled + .hf-toggle-track {
    opacity: 0.5;
    cursor: not-allowed;
}

.hf-item-del:hover {
    background: var(--bg-tab-hover);
    color: var(--net-bad);
}

.hf-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 10px 14px;
    border-top: 1px solid var(--bg-bar-border);
    flex: 0 0 auto;
}
</style>
