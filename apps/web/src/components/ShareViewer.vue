<template>
  <div class="viewer">
    <div class="shared-app" inert>
      <aside v-if="ui && !ui.sidebarCollapsed" class="shared-sidebar" :style="{ width: `${ui.sidebarWidth}px` }">
        <HostList :hosts="ui.hosts" :shared-state="ui.hostList" read-only />
      </aside>
      <div class="shared-main">
        <TabBar v-if="ui" :tabs="ui.tabs" :active-id="ui.activeId" :collapsed="ui.sidebarCollapsed" />
        <div class="viewer-stage">
          <div v-for="id in terminalIds" v-show="!ui || ui.activeId === id" :key="id" class="viewer-pane">
            <div v-if="ui" class="viewer-pane-label">{{ ui.tabs.find((tab) => tab.id === id)?.hostLabel }}</div>
            <div :ref="(el) => setTerminalElement(id, el)" class="viewer-terminal"></div>
          </div>
          <div v-if="!terminalIds.length" class="viewer-placeholder">
            {{ phase === 'error' ? t('share.viewerExpired') : phase === 'ended' ? t('share.viewerEnded') : t('share.viewerWaiting') }}
          </div>
          <div v-else-if="phase !== 'connected'" class="viewer-status">
            {{ phase === 'ended' ? t('share.viewerEnded') : phase === 'error' ? t('share.viewerFailed') : t('share.viewerWaiting') }}
          </div>
        </div>
      </div>
      <HostFormModal v-if="ui?.hostForm" :open="true" :host="null"
        :hosts="ui.hosts" :shared-state="ui.hostForm" read-only />
      <CredentialsModal v-if="ui?.credentialOpen" :open="true"
        :message="ui.credentialDialog?.message ?? ''" :busy="ui.credentialDialog?.busy"
        :error="ui.credentialDialog?.hasError ? t('common.error') : ''"
        :shared-state="ui.credentialDialog" read-only />
      <SettingsDrawer v-if="ui?.settingsOpen" :theme="ui.settingsDialog?.theme ?? 'system'"
        :resolved-theme="ui.theme" :system-theme="ui.settingsDialog?.systemTheme"
        :shared-state="ui.settingsDialog" read-only />
      <NetworkInfoModal v-if="ui?.networkOpen" :shared-state="ui.networkDialog" read-only />
      <HostForwardsModal v-if="ui?.forwardsOpen" :host="viewerForwardHost"
        :shared-state="ui.forwardsDialog" read-only />
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import HostList from './HostList.vue'
import TabBar from './TabBar.vue'
import CredentialsModal from './CredentialsModal.vue'
import NetworkInfoModal from './NetworkInfoModal.vue'
import SettingsDrawer from './SettingsDrawer.vue'
import HostForwardsModal from './HostForwardsModal.vue'
import HostFormModal from './HostFormModal.vue'
import { shareCodeFromHash, signalingURL } from '../utils/share'
import { TerminalReceiver } from '../utils/share-sync'
import type { SharedTerminalSnapshot } from '../utils/share-terminals'
import type { SharedUI } from '../utils/share-ui'
import type { Host } from '../utils/types'
import { t, lang } from '../utils/i18n'
import { notifyThemeChange } from '../utils/theme'

type Phase = 'waiting' | 'connected' | 'ended' | 'error'
const phase = ref<Phase>('waiting')
const terminalIds = ref<string[]>([])
const ui = ref<SharedUI | null>(null)
const viewerForwardHost: Host = { id: '', name: '', address: '', user: '', credential: { kind: 'default' } }
const elements = new Map<string, HTMLElement>()
interface ViewerTerminal {
    slots: [HTMLElement, HTMLElement]
    terms: [Terminal, Terminal]
    front: number
}
const terminals = new Map<string, ViewerTerminal>()
const pending = new Map<string, SharedTerminalSnapshot>()
const writing = new Set<string>()
let socket: WebSocket | null = null
let resume = ''
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryUntil = 0
let disposed = false
let receiver = makeReceiver()

function setTerminalElement(id: string, el: unknown): void {
    if (el instanceof HTMLElement) elements.set(id, el)
    else elements.delete(id)
}

function removeTerminal(id: string): void {
    pending.delete(id)
    writing.delete(id)
    const viewer = terminals.get(id)
    if (viewer) {
        for (const term of viewer.terms) term.dispose()
        for (const slot of viewer.slots) slot.remove()
    }
    terminals.delete(id)
    elements.delete(id)
}

// 使用独立只读 xterm，不安装剪贴板或链接插件，也没有 onData/resize
// 上行；即使快照中包含终端查询，应答也不会发送给任何会话。
function applyTerminal(id: string, snapshot: SharedTerminalSnapshot): void {
    pending.set(id, snapshot)
    if (!terminalIds.value.includes(id)) terminalIds.value = [...terminalIds.value, id]
    flushTerminal(id)
}

function flushTerminal(id: string): void {
    void nextTick(() => {
        const snapshot = pending.get(id)
        if (disposed || !snapshot || writing.has(id)) return
        const el = elements.get(id)
        if (!el) return
        let viewer = terminals.get(id)
        if (!viewer) {
            const createSlot = (): [HTMLElement, Terminal] => {
                const slot = document.createElement('div')
                slot.className = 'viewer-terminal-slot staging'
                el.appendChild(slot)
                const term = new Terminal({
                    cols: snapshot.columns,
                    rows: snapshot.rows,
                    scrollback: 1000,
                    disableStdin: true,
                    cursorBlink: false,
                    fontSize: 14,
                    fontFamily: 'Menlo, Monaco, Consolas, "DejaVu Sans Mono", monospace',
                })
                term.open(slot)
                return [slot, term]
            }
            const [slot0, term0] = createSlot()
            const [slot1, term1] = createSlot()
            viewer = { slots: [slot0, slot1], terms: [term0, term1], front: 1 }
            terminals.set(id, viewer)
        }
        const current = viewer
        const back = 1 - current.front
        const term = current.terms[back]
        term.reset()
        term.resize(snapshot.columns, snapshot.rows)
        writing.add(id)
        term.write(snapshot.serialized, () => {
            if (terminals.get(id) !== current) return
            term.scrollToLine(Math.max(0, term.buffer.active.baseY - snapshot.scrollOffset))
            // xterm 的 write 回调早于浏览器渲染。先在隐藏槽位完成绘制，
            // 再一次性切换，避免把清空或部分解析的画面展示给观看者。
            const rendered = term.onRender(() => {
                rendered.dispose()
                if (terminals.get(id) !== current) return
                current.slots[current.front].classList.add('staging')
                current.slots[back].classList.remove('staging')
                current.front = back
                writing.delete(id)
                if (pending.get(id) === snapshot) pending.delete(id)
                else flushTerminal(id)
            })
            term.refresh(0, term.rows - 1)
        })
    })
}

function makeReceiver(): TerminalReceiver {
    return new TerminalReceiver(
        (items) => {
            for (const id of pending.keys()) if (!(id in items)) removeTerminal(id)
            for (const id of terminals.keys()) if (!(id in items)) removeTerminal(id)
            terminalIds.value = Object.keys(items)
            for (const [id, snapshot] of Object.entries(items)) applyTerminal(id, snapshot)
            phase.value = 'connected'
        },
        (id, snapshot) => {
            if (snapshot) applyTerminal(id, snapshot)
            else {
                removeTerminal(id)
                terminalIds.value = terminalIds.value.filter((item) => item !== id)
            }
        },
        (state) => {
            ui.value = state
            lang.value = state.language
            document.documentElement.dataset.theme = state.theme
            notifyThemeChange(state.theme)
        },
    )
}

function connect(param: { code?: string; resume?: string }): void {
    const ws = new WebSocket(signalingURL(window.location.protocol, window.location.host, 'watch', param))
    socket = ws
    let welcomed = false
    receiver = makeReceiver()
    ws.onmessage = (event) => {
        if (socket !== ws || typeof event.data !== 'string') return
        try {
            const msg = JSON.parse(event.data)
            if (!welcomed) {
                if (msg.v !== 1 || msg.type !== 'welcome' || typeof msg.resume !== 'string' ||
                    !/^[a-f0-9]{32}$/.test(msg.resume)) throw new Error('invalid welcome')
                resume = msg.resume
                welcomed = true
                retryUntil = 0
                ws.send(JSON.stringify({ v: 1, type: 'ready' }))
            } else {
                receiver.accept(event.data)
            }
        } catch {
            // 任何状态不同步都通过断线恢复完整快照，不展示损坏状态。
            ws.close()
        }
    }
    ws.onclose = () => {
        if (socket !== ws || disposed) return
        socket = null
        if (!resume) {
            phase.value = 'error'
            return
        }
        phase.value = 'waiting'
        if (!retryUntil) retryUntil = Date.now() + 30_000
        if (Date.now() >= retryUntil) {
            phase.value = 'ended'
            return
        }
        retryTimer = setTimeout(() => connect({ resume }), 500)
    }
}

onMounted(() => {
    const code = shareCodeFromHash(window.location.hash)
    if (!code) {
        phase.value = 'error'
        return
    }
    connect({ code })
})

onBeforeUnmount(() => {
    disposed = true
    if (retryTimer) clearTimeout(retryTimer)
    socket?.close()
    socket = null
    for (const id of terminals.keys()) removeTerminal(id)
})
</script>

<style scoped>
.viewer { display: flex; flex-direction: column; height: 100vh; background: var(--bg-app); color: var(--fg); }
.shared-app { position: relative; display: flex; flex: 1; min-height: 0; overflow: hidden; }
.shared-sidebar { flex: 0 0 auto; max-width: 60%; background: var(--bg-bar); border-right: 1px solid var(--bg-bar-border); overflow: hidden; }
.shared-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.viewer-stage { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; }
.viewer-pane { flex: 1; min-height: 180px; overflow: auto; background: var(--term-bg); }
.viewer-pane-label { padding: 4px 8px; color: var(--fg-muted); }
.viewer-terminal { position: relative; overflow: auto; padding: 8px; pointer-events: none; }
.viewer-terminal :deep(.viewer-terminal-slot.staging) { position: absolute; top: 8px; left: 8px; right: 8px; visibility: hidden; }
.viewer-placeholder { margin: auto; padding: 24px; color: var(--fg-dim); }
.viewer-status { position: absolute; top: 12px; right: 12px; padding: 8px 12px; background: var(--bg-bar); color: var(--fg); }
</style>
