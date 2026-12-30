<template>
  <!-- 分享观看页(/share#code=...):只看一路视频,没有访问令牌,
       也不调用任何 /api 接口。信令走 /share/watch?code=...,媒体是
       两个浏览器之间的 P2P 直连(只有主机候选,同机/局域网可用)。 -->
  <div class="viewer">
    <div class="viewer-bar">
      <span class="viewer-title">{{ t('share.viewerTitle') }}</span>
      <span class="viewer-state" :class="`state-${phase}`">
        <span class="viewer-dot" aria-hidden="true"></span>{{ stateText }}
      </span>
    </div>

    <div class="viewer-stage">
      <video ref="videoEl" class="viewer-video" :class="{ hidden: phase !== 'connected' }" muted autoplay playsinline></video>
      <div v-if="phase !== 'connected'" class="viewer-placeholder">
        {{ phase === 'error' ? errorText : t('share.viewerWaiting') }}
      </div>
    </div>

    <p class="viewer-hint">{{ t('share.viewerHint') }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { parseShareSignal, shareCodeFromHash, signalingURL } from '../utils/share'
import { SharePeer } from '../utils/share-peer'
import { logger } from '../utils/logger'
import { t } from '../utils/i18n'

type Phase = 'waiting' | 'connecting' | 'connected' | 'ended' | 'error'

const phase = ref<Phase>('waiting')
const errorText = ref('')
const videoEl = ref<HTMLVideoElement | null>(null)

let signal: WebSocket | null = null
let peer: SharePeer | null = null

const stateText = computed(() => {
    switch (phase.value) {
        case 'connected':
            return t('share.viewerConnected')
        case 'connecting':
            return t('share.viewerConnecting')
        case 'ended':
            return t('share.viewerEnded')
        case 'error':
            return t('share.viewerFailed')
        default:
            return t('share.viewerWaiting')
    }
})

function sendSignal(text: string) {
    if (signal && signal.readyState === WebSocket.OPEN) signal.send(text)
}

function handlePeerState(state: RTCPeerConnectionState) {
    if (state === 'connected') phase.value = 'connected'
    else if (state === 'failed') {
        phase.value = 'error'
        errorText.value = t('share.viewerFailed')
        // 连接失败是终态:收掉信令,让分享方也知道观看已结束。
        cleanup()
    }
}

function openSignal(code: string) {
    const url = signalingURL(window.location.protocol, window.location.host, 'watch', { code })
    const ws = new WebSocket(url)
    signal = ws
    ws.onmessage = async (ev) => {
        if (ws !== signal) return
        await onSignal(typeof ev.data === 'string' ? ev.data : '')
    }
    ws.onclose = () => {
        if (ws !== signal) return
        // 服务端关掉信令(分享结束/超时)或网络断了:结束观看。还没收到过
        // offer 就断了,多半是分享码已失效(过期/已被别人用掉),按"过期"
        // 提示;已经看过画面的,按"分享已结束"提示。
        const neverConnected = phase.value === 'waiting'
        cleanup()
        if (phase.value !== 'error') phase.value = 'ended'
        if (neverConnected) {
            phase.value = 'error'
            errorText.value = t('share.viewerExpired')
        }
    }
    ws.onerror = () => logger.warn('share', 'viewer signaling error')
}

async function onSignal(data: string) {
    if (!peer) return
    const msg = parseShareSignal(data)
    if (!msg) return
    if (msg.sdp?.type === 'offer') phase.value = 'connecting'
    try {
        // SharePeer 负责远端候选排队、设置远端描述,并在收到 offer 时回 answer。
        await peer.applyRemote(data)
    } catch (err) {
        logger.warn('share', 'viewer signal failed: %s', err)
        phase.value = 'error'
        errorText.value = t('share.viewerFailed')
        cleanup()
    }
}

function cleanup() {
    if (signal) {
        const ws = signal
        signal = null
        ws.close()
    }
    peer?.close()
    peer = null
    if (videoEl.value) videoEl.value.srcObject = null
}

onMounted(() => {
    const code = shareCodeFromHash(window.location.hash)
    if (!code) {
        phase.value = 'error'
        errorText.value = t('share.viewerExpired')
        return
    }
    const conn = new SharePeer(sendSignal, handlePeerState)
    conn.pc.ontrack = (ev) => {
        if (peer !== conn) return
        if (videoEl.value) {
            videoEl.value.srcObject = ev.streams[0] ?? new MediaStream([ev.track])
            void videoEl.value.play().catch(() => {})
        }
        phase.value = 'connected'
    }
    peer = conn
    openSignal(code)
})

onBeforeUnmount(cleanup)
</script>

<style scoped>
.viewer {
    display: flex;
    flex-direction: column;
    height: 100vh;
    background: var(--bg-app);
    color: var(--fg);
    font-family: inherit;
}

.viewer-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 14px;
    background: var(--bg-bar);
    border-bottom: 1px solid var(--bg-bar-border);
    font-size: 13px;
}

.viewer-title {
    color: var(--fg-bright);
    font-weight: 600;
}

.viewer-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--fg-dim);
}

.viewer-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--dot-idle);
}

.state-connected .viewer-dot {
    background: var(--net-good);
}

.state-error .viewer-dot {
    background: var(--net-bad);
}

.viewer-stage {
    position: relative;
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    background: var(--term-bg);
}

.viewer-video {
    max-width: 100%;
    max-height: 100%;
    width: 100%;
    height: 100%;
    object-fit: contain;
}

.viewer-video.hidden {
    display: none;
}

.viewer-placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    text-align: center;
    font-size: 13px;
    color: var(--fg-dim);
}

.viewer-hint {
    margin: 0;
    padding: 8px 14px;
    background: var(--bg-bar);
    border-top: 1px solid var(--bg-bar-border);
    font-size: 11px;
    color: var(--fg-muted);
}
</style>
