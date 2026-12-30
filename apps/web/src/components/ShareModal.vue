<template>
  <!-- 分享弹窗:用 WebRTC 把当前标签页的画面单向发给一个观看者。
       媒体走两个浏览器之间的 P2P 直连,gossh 服务端只中继信令
       (internal/api/share.go)。观看方只需要一次性分享码,没有访问令牌。 -->
  <Teleport to="body">
    <div
      class="share-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="t('share.title')"
      @mousedown.self="close"
      @keydown.esc.window="close"
    >
      <div class="share-dialog">
        <div class="share-header">
          <ScreenShare :size="15" aria-hidden="true" />
          <span class="share-title">{{ t('share.title') }}</span>
          <span class="share-spacer"></span>
          <button class="share-close" type="button" :title="t('common.close')" @click="close">
            <X :size="14" aria-hidden="true" />
          </button>
        </div>

        <div class="share-body">
          <!-- 起始:选择分享 -->
          <template v-if="phase === 'idle'">
            <p class="share-text">{{ t('share.captureWarning') }}</p>
            <p class="share-text">{{ t('share.localOnly') }}</p>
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

            <p class="share-hint">{{ t('share.captureWarning') }}</p>
            <!-- 预览:分享者自己也能确认正在推送哪块画面 -->
            <video ref="previewEl" class="share-preview" muted autoplay playsinline></video>

            <div class="share-actions">
              <button class="btn-secondary" type="button" @click="stop">{{ t('share.stop') }}</button>
            </div>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue'
import { ScreenShare, X } from 'lucide-vue-next'
import { createShare, deleteShare, getToken } from '../utils/api'
import { copyToClipboard } from '../utils/clipboard'
import { logger } from '../utils/logger'
import { isViewerJoined, shareLink, signalingURL } from '../utils/share'
import { SharePeer } from '../utils/share-peer'
import { t } from '../utils/i18n'

const emit = defineEmits<{
    (e: 'close'): void
}>()

type Phase = 'idle' | 'waiting' | 'connected'

const phase = ref<Phase>('idle')
const busy = ref(false)
const error = ref('')
const link = ref('')
const ttlText = ref('')
const previewEl = ref<HTMLVideoElement | null>(null)

let shareID = ''
let signal: WebSocket | null = null
let peer: SharePeer | null = null
let stream: MediaStream | null = null
let ttlTimer: number | null = null
// generation 用于让被关闭/停止打断的 start() 在 await 之后安静退出,
// 不再创建分享或改状态(例如用户在浏览器捕获选择器打开期间关了弹窗)。
let generation = 0

function selectLink(e: Event) {
    ;(e.target as HTMLInputElement).select()
}

async function copyLink() {
    const ok = await copyToClipboard(link.value)
    if (ok) error.value = ''
    else error.value = t('share.copyFailed')
}

// ── WebRTC 发布端 ──
// 顺序:创建分享 → 捕获当前标签页 → 连信令 → 等观看者就位 → 发 offer →
// 收 answer → ICE 候选双向交换。只有主机候选(没有 STUN/TURN)。
async function start() {
    busy.value = true
    error.value = ''
    const gen = ++generation
    try {
        const media = await captureTab()
        if (!media) return
        if (gen !== generation) {
            for (const track of media.getTracks()) track.stop()
            return
        }
        stream = media
        // 用户点浏览器的"停止共享"会结束视频轨:那是分享者的意图,立即收尾。
        for (const track of media.getVideoTracks()) {
            track.addEventListener('ended', () => void stop())
        }

        const created = await createShare()
        if (gen !== generation) {
            void deleteShare(created.id).catch(() => {})
            for (const track of media.getTracks()) track.stop()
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
        // 预览 <video> 只在非 idle 阶段渲染:等它出现后再挂流。
        await nextTick()
        if (gen !== generation) return
        if (previewEl.value) {
            previewEl.value.srcObject = media
            await previewEl.value.play().catch(() => {})
        }
        if (gen !== generation) return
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

// captureTab 捕获当前标签页。preferCurrentTab 让浏览器默认选中这个页签;
// 用户在弹窗里仍可改选别的标签页/窗口。只取视频轨(终端没有音频)。
async function captureTab(): Promise<MediaStream | null> {
    if (!navigator.mediaDevices?.getDisplayMedia) {
        error.value = t('share.captureFailed')
        return null
    }
    try {
        return await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: 30 },
            audio: false,
            preferCurrentTab: true,
        } as DisplayMediaStreamOptions)
    } catch (err) {
        // 用户点了取消(NotAllowedError)不是故障,不报错。
        const name = (err as DOMException)?.name
        if (name !== 'NotAllowedError' && name !== 'AbortError') {
            error.value = t('share.captureFailed')
            logger.warn('share', 'getDisplayMedia failed: %s', err)
        }
        return null
    }
}

function openSignal(id: string) {
    const token = getToken()
    const url = signalingURL(window.location.protocol, window.location.host, 'publish', { id, token })
    const ws = new WebSocket(url)
    signal = ws

    ws.onmessage = async (ev) => {
        if (ws !== signal) return
        const data = typeof ev.data === 'string' ? ev.data : ''
        if (isViewerJoined(data)) {
            try {
                await sendOffer()
            } catch (err) {
                error.value = t('share.offerFailed')
                logger.warn('share', 'create offer failed: %s', err)
                void stop()
            }
            return
        }
        // 其余都是观看方发来的信令(answer / ICE 候选)
        await onRemoteSignal(data)
    }
    ws.onclose = () => {
        if (ws !== signal) return
        // 分享被结束(服务端超时 / 对方断开 / 网络断开):提示原因并收尾回到
        // 起始态。stop() 会先清掉 signal,因此自己停止不会再回到这里。
        if (!error.value) error.value = t('share.signalClosed')
        void stop()
    }
    ws.onerror = () => {
        logger.warn('share', 'signaling socket error')
    }
}

async function sendOffer() {
    if (!stream || peer) return
    const conn = new SharePeer(sendSignal, (state) => {
        if (peer !== conn) return
        if (state === 'connected') phase.value = 'connected'
        else if (state === 'failed') {
            error.value = t('share.connectionFailed')
            void stop()
        }
    })
    peer = conn
    for (const track of stream.getTracks()) conn.pc.addTrack(track, stream)
    await conn.createOffer()
}

async function onRemoteSignal(data: string) {
    if (!peer) return
    try {
        await peer.applyRemote(data)
    } catch (err) {
        logger.warn('share', 'bad remote signal: %s', err)
    }
}

function sendSignal(text: string) {
    if (signal && signal.readyState === WebSocket.OPEN) signal.send(text)
}

// ── 收尾 ──
let stopping = false
async function stop() {
    // 幂等:用户点"停止分享"、浏览器结束视频轨、信令断开都会走到这里,
    // 而 stop() 自己又会 close 信令 —— 不加保护会重入。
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
    if (ttlTimer != null) {
        window.clearInterval(ttlTimer)
        ttlTimer = null
    }
    peer?.close()
    peer = null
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
    for (const track of stream?.getTracks() ?? []) track.stop()
    stream = null
    if (previewEl.value) previewEl.value.srcObject = null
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
.share-overlay {
    position: fixed;
    inset: 0;
    z-index: 1000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay);
}

.share-dialog {
    width: 420px;
    max-width: calc(100vw - 32px);
    background: var(--bg-dialog);
    color: var(--fg);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-dialog);
    display: flex;
    flex-direction: column;
    overflow: hidden;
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

.share-preview {
    width: 100%;
    max-height: 180px;
    background: var(--term-bg);
    border-radius: var(--radius-sm);
    object-fit: contain;
}

.share-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
}
</style>
