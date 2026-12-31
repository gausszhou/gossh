<template>
  <!-- 非模态面板:向一位观看者分享经筛选的应用与终端状态。 -->
  <Teleport to="body">
    <div class="share-panel" role="dialog" :aria-label="t('share.title')">
      <div class="share-header">
        <ScreenShare :size="15" aria-hidden="true" />
        <span class="share-title">{{ t('share.title') }}</span>
        <span class="share-spacer"></span>
        <button class="share-close" type="button" :title="t('common.close')" @click="close">
          <X :size="14" aria-hidden="true" />
        </button>
      </div>

      <div class="share-body">
        <!-- 起始:确认开始分享 -->
        <template v-if="phase === 'idle'">
          <p class="share-text">{{ t('share.syncHint') }}</p>
          <p v-if="error" class="share-error">{{ error }}</p>
          <div class="share-actions">
            <button class="btn-primary" type="button" :disabled="busy" @click="start">
              {{ t('share.start') }}
            </button>
          </div>
        </template>

        <!-- 已创建分享:等待观看者 / 已连接 -->
        <template v-else>
          <div class="share-state" :class="phase === 'connected' ? 'state-live' : 'state-wait'">
            <span class="share-dot" aria-hidden="true"></span>
            {{ phase === 'connected' ? t('share.connected') : t('share.waiting') }}
          </div>

          <div v-if="link" class="share-link-row">
            <input class="share-link" type="text" readonly :value="link" @focus="selectLink" />
            <button class="btn-secondary" type="button" @click="copyLink">{{ t('share.copyLink') }}</button>
          </div>

          <p class="share-hint">
            {{ phase === 'connected' ? t('share.connectedHint') : t('share.waitingHint').replace('%s', ttlText) }}
          </p>
          <p v-if="error" class="share-error">{{ error }}</p>

          <div class="share-actions">
            <button class="btn-secondary" type="button" @click="stop">{{ t('share.stop') }}</button>
          </div>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { ScreenShare, X } from 'lucide-vue-next'
import { createShare, deleteShare, getToken } from '../utils/api'
import { copyToClipboard } from '../utils/clipboard'
import { logger } from '../utils/logger'
import { shareLink, signalingURL } from '../utils/share'
import { sharedTerminals } from '../utils/share-terminals'
import { TerminalPublisher } from '../utils/share-sync'
import type { SharedUI } from '../utils/share-ui'
import { t } from '../utils/i18n'

const props = defineProps<{ uiState: SharedUI }>()
const emit = defineEmits<{
    (e: 'close'): void
}>()

type Phase = 'idle' | 'waiting' | 'connected'

const phase = ref<Phase>('idle')
const busy = ref(false)
const error = ref('')
const link = ref('')
const ttlText = ref('')

let shareID = ''
let signal: WebSocket | null = null
let publisher: TerminalPublisher | null = null
let ttlTimer: number | null = null
// generation 用于让被关闭/停止打断的 start() 在 await 之后安静退出,
// 不再创建分享或改状态。
let generation = 0

function selectLink(e: Event) {
    ;(e.target as HTMLInputElement).select()
}

async function copyLink() {
    const ok = await copyToClipboard(link.value)
    if (ok) error.value = ''
    else error.value = t('share.copyFailed')
}

// 顺序:创建分享 → 连接发布通道 → 观看者就绪后发送快照和更新。
async function start() {
    busy.value = true
    error.value = ''
    const gen = ++generation
    try {
        const created = await createShare()
        if (gen !== generation) {
            void deleteShare(created.id).catch(() => {})
            return
        }
        shareID = created.id
        link.value = shareLink(window.location.origin, created.code)
        const expiry = new Date(created.expires_at)
        const updateTTL = () => {
            const left = Math.max(0, Math.ceil((expiry.getTime() - Date.now()) / 1000))
            ttlText.value = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
        }
        updateTTL()
        ttlTimer = window.setInterval(updateTTL, 1000)
        phase.value = 'waiting'
        openSignal(created.id)
    } catch (err) {
        if (gen !== generation) return
        error.value = t('share.startFailed')
        logger.warn('share', 'start failed: %s', err)
        void stop()
    } finally {
        busy.value = false
    }
}

function openSignal(id: string) {
    const token = getToken()
    const url = signalingURL(window.location.protocol, window.location.host, 'publish', { id, token })
    const ws = new WebSocket(url)
    signal = ws

    ws.onmessage = (ev) => {
        if (ws !== signal) return
        try {
            const data = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
            if (data.v !== 1 || data.type !== 'viewer-ready' ||
                !Number.isSafeInteger(data.generation) || data.generation < 1) throw new Error('invalid viewer-ready')
            publisher?.stop()
            const next = new TerminalPublisher(sharedTerminals, ws, data.generation, (err) => {
                logger.warn('share', 'terminal sync failed: %s', err)
                error.value = t('share.connectionFailed')
                void stop()
            })
            publisher = next
            next.setUI(props.uiState)
            phase.value = 'connected'
            void next.start()
        } catch (err) {
            logger.warn('share', 'invalid publisher message: %s', err)
            void stop()
        }
    }
    ws.onclose = () => {
        if (ws !== signal) return
        // 分享被结束(服务端超时 / 观看方断开 / 网络断开):提示原因并收尾。
        // stop() 会先清掉 signal,因此自己停止不会再回到这里。
        if (!error.value) error.value = t('share.signalClosed')
        void stop()
    }
    ws.onerror = () => {
        logger.warn('share', 'publish socket error')
    }
}

watch(() => props.uiState, (state) => publisher?.setUI(state), { deep: true })

// ── 收尾 ──
let stopping = false
async function stop() {
    // 幂等:用户点"停止分享"、信令断开都会走到这里,而 stop() 自己又会
    // close 信令 —— 不加保护会重入。
    if (stopping) return
    stopping = true
    try {
        await stopInternal()
    } finally {
        stopping = false
    }
}

async function stopInternal() {
    // 让所有仍在等待中的 start() 在下一个 await 点退出。
    generation++
    publisher?.stop()
    publisher = null
    if (ttlTimer != null) {
        window.clearInterval(ttlTimer)
        ttlTimer = null
    }
    if (signal) {
        const ws = signal
        signal = null
        ws.close()
    }
    if (shareID) {
        const id = shareID
        shareID = ''
        void deleteShare(id).catch(() => {})
    }
    phase.value = 'idle'
    link.value = ''
}

function close() {
    void stop()
    emit('close')
}

onBeforeUnmount(() => {
    void stop()
})
</script>

<style scoped>
/* 非模态浮动面板:只占右上角一小块,不盖遮罩,分享期间主界面仍可操作。 */
.share-panel {
    position: fixed;
    top: 52px;
    right: 16px;
    z-index: 1000;
    width: 360px;
    max-width: calc(100vw - 32px);
    max-height: calc(100vh - 70px);
    overflow: auto;
    background: var(--bg-dialog);
    color: var(--fg);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-dialog);
    display: flex;
    flex-direction: column;
}

.share-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-dialog);
    color: var(--fg-bright);
}

.share-title {
    font-size: 13px;
    font-weight: 600;
}

.share-spacer {
    flex: 1;
}

.share-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    background: transparent;
    color: var(--fg-dim);
    cursor: pointer;
    padding: 2px 6px;
    border-radius: var(--radius-sm);
}

.share-close:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.share-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
}

.share-text,
.share-hint {
    margin: 0;
    font-size: 12px;
    line-height: 1.6;
    color: var(--fg-dim);
}

.share-error {
    margin: 0;
    font-size: 12px;
    color: var(--dot-dead);
}

.share-state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--fg-bright);
}

.share-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--fg-muted);
}

.state-live .share-dot {
    background: var(--net-good);
}

.share-link-row {
    display: flex;
    gap: 6px;
}

.share-link {
    flex: 1;
    min-width: 0;
    height: 26px;
    padding: 0 8px;
    background: var(--bg-input);
    color: var(--fg);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    font-family: var(--font-mono, monospace);
    font-size: 11px;
}

.share-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
}
</style>
