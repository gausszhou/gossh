<template>
  <!-- 网络信息弹窗(点击顶部延迟徽标打开):
       展示连接级网络质量——延迟 / 抖动 / 上下行速度 / 上下行流量。
       数据全部来自 utils/multiplexer.ts 的连接级统计,不按会话拆分:
       整个页面只有一条 WebSocket,按会话切分反而会把同一段链路算多次。 -->
  <Teleport to="body">
    <div
      class="net-overlay"
      :inert="readOnly || undefined"
      role="dialog"
      aria-modal="true"
      :aria-label="t('net.title')"
      @mousedown.self="close"
    >
      <div class="net-dialog">
        <div class="net-header">
          <span class="net-title">{{ t('net.title') }}</span>
          <span class="net-state" :class="display.connected ? 'state-live' : 'state-down'">
            <span class="net-dot" aria-hidden="true"></span>
            {{ display.connected ? t('net.connected') : t('net.disconnected') }}
          </span>
          <span class="net-spacer"></span>
          <button class="net-close" type="button" :title="t('settings.close')" @click="close">✕</button>
        </div>

        <dl class="net-grid">
          <div class="net-item">
            <dt>{{ t('net.latency') }}</dt>
            <dd class="net-value">{{ display.latency }}</dd>
          </div>
          <div class="net-item">
            <dt>{{ t('net.jitter') }}</dt>
            <dd class="net-value">{{ display.jitter }}</dd>
          </div>
          <div class="net-item">
            <dt>{{ t('net.upSpeed') }}</dt>
            <dd class="net-value">{{ display.upSpeed }}</dd>
          </div>
          <div class="net-item">
            <dt>{{ t('net.downSpeed') }}</dt>
            <dd class="net-value">{{ display.downSpeed }}</dd>
          </div>
          <div class="net-item">
            <dt>{{ t('net.upTraffic') }}</dt>
            <dd class="net-value">{{ display.upTraffic }}</dd>
          </div>
          <div class="net-item">
            <dt>{{ t('net.downTraffic') }}</dt>
            <dd class="net-value">{{ display.downTraffic }}</dd>
          </div>
        </dl>

        <p class="net-hint">{{ t('net.hint') }}</p>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { getMultiplexer } from '../utils/multiplexer'
import { RateMeter, formatBytes, formatMs, formatSpeed } from '../utils/network'
import { t } from '../utils/i18n'
import type { SharedNetworkDialog } from '../utils/share-ui'

// 挂载即打开:App 用 v-if 控制生命周期(与设置抽屉同一约定),
// 关闭时卸载组件,弹窗内部状态随之重置。
const emit = defineEmits<{
    (e: 'close'): void
    (e: 'share-state', state: SharedNetworkDialog): void
}>()
const props = defineProps<{ readOnly?: boolean; sharedState?: SharedNetworkDialog | null }>()

// 250ms 刷新一次:速度取最近约 2s 的窗口,肉眼看到的是平滑值;
// 延迟/抖动跟随连接级 Ping(弹窗打开时被加快到 1s)。
const REFRESH_MS = 250
// 弹窗打开期间 RTT 采样周期(默认 5s 太长,抖动需要更多样本)。
const FAST_PROBE_INTERVAL_MS = 1000

const mux = props.readOnly ? null : getMultiplexer()
const snapshot = ref(mux?.networkSnapshot() ?? null)
const meter = new RateMeter(2000)
const rates = ref<{ inBps: number; outBps: number } | null>(null)
let timer: number | null = null

function sample() {
    if (!mux) return
    const next = mux.networkSnapshot()
    snapshot.value = next
    meter.push(performance.now(), next.bytesIn, next.bytesOut)
    rates.value = meter.rates()
    emit('share-state', {
        connected: next.connected, latency: formatMs(next.latencyMs, t('net.noValue')),
        jitter: formatMs(next.jitterMs, t('net.noValue')),
        upSpeed: rateText('out'), downSpeed: rateText('in'),
        upTraffic: formatBytes(next.bytesOut), downTraffic: formatBytes(next.bytesIn),
    })
}

const display = computed<SharedNetworkDialog>(() => {
    if (props.readOnly) return props.sharedState ?? {
        connected: false, latency: t('net.noValue'), jitter: t('net.noValue'),
        upSpeed: t('net.noValue'), downSpeed: t('net.noValue'),
        upTraffic: t('net.noValue'), downTraffic: t('net.noValue'),
    }
    const value = snapshot.value
    return {
        connected: value?.connected ?? false, latency: formatMs(value?.latencyMs ?? null, t('net.noValue')),
        jitter: formatMs(value?.jitterMs ?? null, t('net.noValue')),
        upSpeed: rateText('out'), downSpeed: rateText('in'),
        upTraffic: formatBytes(value?.bytesOut ?? 0), downTraffic: formatBytes(value?.bytesIn ?? 0),
    }
})

function close() {
    if (!props.readOnly) emit('close')
}

// rateText 区分"刚打开还没有窗口"与"确实 0 B/s":前者显示 —。
function rateText(direction: 'in' | 'out'): string {
    if (!rates.value) return t('net.noValue')
    return formatSpeed(direction === 'in' ? rates.value.inBps : rates.value.outBps)
}

// Esc 挂在 window 上:`.window` 不是 Vue 的事件修饰符(编译后会被当成
// key alias,而非 window 监听),焦点在弹窗外时也要能关闭弹窗。
function onWindowKey(e: KeyboardEvent) {
    if (e.key === 'Escape') close()
}

onMounted(() => {
    if (!mux) return
    // 弹窗打开期间把 RTT 采样加快到 1s:抖动的样本数才够(默认 5s 要等
    // 半分钟才有可读的抖动)。关闭时恢复默认周期。
    mux.setProbeInterval(FAST_PROBE_INTERVAL_MS)
    window.addEventListener('keydown', onWindowKey)
    sample()
    timer = window.setInterval(sample, REFRESH_MS)
})

onBeforeUnmount(() => {
    if (timer != null) {
        window.clearInterval(timer)
        timer = null
    }
    window.removeEventListener('keydown', onWindowKey)
    mux?.setProbeInterval(null)
})
</script>

<style scoped>
.net-overlay {
    position: fixed;
    inset: 0;
    z-index: 1000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay);
}

.net-dialog {
    width: 360px;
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

.net-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-dialog);
}

.net-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--fg-bright);
}

.net-state {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--fg-dim);
}

.net-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--fg-muted);
}

.state-live .net-dot {
    background: var(--net-good);
}

.state-down .net-dot {
    background: var(--net-bad);
}

.net-spacer {
    flex: 1;
}

.net-close {
    border: none;
    background: transparent;
    color: var(--fg-dim);
    cursor: pointer;
    font-size: 14px;
    padding: 2px 6px;
    border-radius: var(--radius-sm);
}

.net-close:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.net-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 12px;
    margin: 0;
    padding: 14px;
}

.net-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 10px;
    background: var(--bg-tab);
    border-radius: var(--radius-sm);
}

.net-item dt {
    font-size: 11px;
    color: var(--fg-muted);
}

.net-value {
    margin: 0;
    font-family: 'SF Mono', Consolas, 'DejaVu Sans Mono', monospace;
    font-size: 12px;
    color: var(--fg-bright);
}

.net-hint {
    margin: 0;
    padding: 0 14px 14px;
    font-size: 11px;
    line-height: 1.6;
    color: var(--fg-dim);
}
</style>
