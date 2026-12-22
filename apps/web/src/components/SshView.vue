<template>
  <div class="ssh-view">
    <!-- 会话工具条:主机标识 + 服务端↔主机延时(第一段 WS 延时在顶部工具条) -->
    <div class="ssh-toolbar">
      <span class="ssh-host" :title="hostLabel">{{ hostLabel }}</span>
      <span
        v-if="!isLocal"
        class="net-status"
        :class="hostNetClass"
        :title="hostLatencyTitle"
      >
        {{ hostLatencyText }}
      </span>
    </div>

    <TerminalPane
      ref="paneRef"
      class="ssh-pane"
      :session-id="sessionId"
      :host-id="hostId"
      :active="active"
      @close="emit('close')"
      @host-latency="(ms) => emit('host-latency', ms)"
      @conn="(c) => emit('conn', c)"
      @tab-title="(ti) => emit('tab-title', ti)"
      @credential-required="(msg) => emit('credential-required', msg)"
      @paste-error="(msg) => emit('paste-error', msg)"
      @link-copied="(status) => emit('link-copied', status)"
      @gone="emit('gone')"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import TerminalPane from './TerminalPane.vue'
import { t } from '../utils/i18n'
import { formatLatency, latencyClass, latencyTitleKey } from '../utils/latency'

const props = defineProps<{
    sessionId: string
    hostId: string
    // "user@addr[:port]" 展示串
    hostLabel: string
    active?: boolean
    // 第二段:服务端 ↔ 主机 RTT(ms);null 为未知。
    hostLatency?: number | null
}>()

const emit = defineEmits<{
    (e: 'close'): void
    (e: 'host-latency', ms: number | null): void
    (e: 'conn', connected: boolean): void
    (e: 'tab-title', title: string): void
    (e: 'credential-required', message: string): void
    (e: 'paste-error', message: string): void
    (e: 'link-copied', status: 'copied' | 'failed'): void
    (e: 'gone'): void
}>()

// 本地服务器没有 SSH 连接,不存在第二段延时。
const isLocal = computed(() => props.hostId === 'local')

// 延时颜色分级与文案:与第一段共用同一套阈值和格式(见 utils/latency.ts)
const hostNetClass = computed(() => latencyClass(props.hostLatency))

const hostLatencyText = computed(() =>
    formatLatency(props.hostLatency, 'tab.hostBadge', 'tab.hostBadgeUnknown', t),
)

const hostLatencyTitle = computed(() =>
    t(latencyTitleKey(props.hostLatency, 'tab.hostLatency', 'tab.hostLatencyUnknown')),
)

// 供上层在凭据重建成功后触发重连
const paneRef = ref<InstanceType<typeof TerminalPane>>()
function reattach() {
    paneRef.value?.reattach()
}

defineExpose({ reattach })
</script>

<style scoped>
.ssh-view {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
}

.ssh-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    height: var(--toolbar-height);
    flex: 0 0 auto;
    padding: 0 10px;
    background: var(--bg-bar);
    border-bottom: 1px solid var(--bg-bar-border);
    user-select: none;
}

.ssh-host {
    font-size: 12px;
    color: var(--fg-dim);
    font-family: 'SF Mono', Consolas, 'DejaVu Sans Mono', monospace;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
}

.ssh-pane {
    flex: 1 1 auto;
    min-height: 0;
}
</style>
