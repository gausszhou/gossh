<template>
  <div class="terminal-pane">
    <!-- 纯净的 xterm:无头部、无边框、无任何修饰 -->
    <Terminal
      ref="terminalRef"
      class="pane-terminal"
      :share-session-id="sessionId"
      :upload-pasted-image="uploadPastedImage"
      @title="onProgramTitle"
      @link-copied="(status) => emit('link-copied', status)"
    />

    <!-- 断开 / 会话消失:VSCode 风格弹窗(异常态提示,正常态不出现) -->
    <div
      v-if="connState === 'disconnected' || connState === 'gone'"
      class="pane-overlay"
      @mousedown.stop
      @contextmenu.prevent.stop
    >
      <div class="vsc-dialog">
        <div class="dialog-title">{{ connState === 'gone' ? t('dialog.gone') : t('dialog.lost') }}</div>
        <div class="dialog-message">{{ overlayMessage }}</div>
        <div class="dialog-actions">
          <button
            v-if="connState === 'disconnected'"
            class="btn-primary"
            @click="reconnect"
          > {{ t('dialog.reconnect') }}</button>
          <button class="btn-secondary" @click="close">{{ t('dialog.close') }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'
import Terminal from './Terminal.vue'
import { openTerminalWS, type TermHandle, type WSWrapper } from '../utils/ws'
import { probeSession, APIError, createSession, isCredentialError, uploadSessionImage } from '../utils/api'
import type { SessionResolution } from '../utils/session-channel'
import { t } from '../utils/i18n'
import { logger } from '../utils/logger'
import { backoffDelay } from '../utils/backoff'
import { onNetworkWake } from '../utils/wake'

const props = defineProps<{
    sessionId: string
    // 会话绑定的主机清单 id:会话消失时凭它复活同 id 会话
    hostId: string
    // v-show 常驻视图:是否当前可见(可见时重新 fit 终端)
    active?: boolean
}>()

const emit = defineEmits<{
    (e: 'close'): void
    // 第二段实测 RTT(毫秒):服务端 ↔ 主机,由上层展示在会话工具条
    (e: 'host-latency', ms: number | null): void
    // WS 连接状态(connected = 本设备已成功附着)
    (e: 'conn', connected: boolean): void
    // 程序设置的终端标题(OSC 0/2),由上层更新页签标题
    (e: 'tab-title', title: string): void
    // 重建会话时缺少凭据(密码/口令):上层弹凭据框,成功后再 reattach
    (e: 'credential-required', message: string): void
    // 浏览器图片粘贴失败(上传/远端写文件失败):上层用 toast 提示
    (e: 'paste-error', message: string): void
    // 右键复制终端链接的结果:上层用 toast 提示
    (e: 'link-copied', status: 'copied' | 'failed'): void
    // 会话已确定结束(销毁/进程退出/重建失败):上层立即清理清单与页签
    (e: 'gone'): void
    // 探测/重建返回的权威锁定状态:上层同步页签锁图标
    (e: 'session-locked', locked: boolean): void
}>()

// onProgramTitle:程序标题 → 上层(App 更新页签标题 + 清单)
function onProgramTitle(title: string) {
    emit('tab-title', title)
}

// uploadPastedImage 把浏览器剪贴板图片暂存到会话运行的位置。失败时向上抛 toast,
// 并把错误继续交给 Terminal 记录;成功返回绝对路径供终端粘贴。
async function uploadPastedImage(image: Blob): Promise<string> {
    try {
        const saved = await uploadSessionImage(props.sessionId, image)
        return saved.path
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        emit('paste-error', message)
        throw err
    }
}

type ConnState = 'connecting' | 'connected' | 'disconnected' | 'gone'

const terminalRef = ref<InstanceType<typeof Terminal>>()
const connState = ref<ConnState>('connecting')
const overlayMessage = ref('')

let wsWrapper: WSWrapper | null = null

// resolveSession 确认绑定会话是否仍在,返回三态结果(见 SessionResolution):
//   alive       —— 直接附着
//   gone        —— 用主机记录重建同 id 会话;重建被明确拒绝才算消失
//   unreachable —— 探测本身失败(断网/服务重启中):会话状态未知,退避重试
const resolveSession = async (): Promise<SessionResolution> => {
    const probe = await probeSession(props.sessionId)
    if (probe.kind === 'alive') {
        emit('session-locked', probe.session.locked === true)
        return { kind: 'alive', id: probe.session.id }
    }
    if (probe.kind === 'unreachable') return { kind: 'unreachable' }
    return rebuildSession()
}

// rebuildSession:凭主机记录重建同 id 会话(服务端按记录的 spec 复活,
// run_count+1)。失败要分两类:服务端给出错误响应(命令非法等)说明复活
// 确实不可行 → gone;连不上服务端 → unreachable,会话本身可能还在,
// 不能判死。重建缺少凭据 → 上报上层弹凭据框。
let credentialPending = false
async function rebuildSession(): Promise<SessionResolution> {
    logger.info('attach', 'session %s gone, rebuilding on host %s', props.sessionId, props.hostId)
    try {
        const s = await createSession({ host_id: props.hostId, id: props.sessionId })
        logger.info('attach', 'session rebuilt: %s', s.id)
        emit('session-locked', s.locked === true)
        return { kind: 'alive', id: s.id }
    } catch (err) {
        if (isCredentialError(err)) {
            const message = err instanceof Error ? err.message : String(err)
            credentialPending = true
            emit('credential-required', message)
            // 凭据确认后由上层 reattach 重试;这里不排重试,也不显示终态。
            return { kind: 'gone' }
        }
        if (!(err instanceof APIError)) {
            logger.warn('attach', 'rebuild failed (server unreachable?) session=%s: %s', props.sessionId, err)
            return { kind: 'unreachable' }
        }
        logger.warn('attach', 'failed to rebuild session=%s: %s', props.sessionId, err)
        return { kind: 'gone' }
    }
}

// xterm 组件暴露的能力,直接映射给收发层
const termHandle: TermHandle = {
    info: () => terminalRef.value!.info(),
    write: (data) => terminalRef.value!.write(data),
    setWindowTitle: () => {},
    reset: () => terminalRef.value!.reset(),
    deactivate: () => terminalRef.value!.deactivate(),
    onInput: (cb) => terminalRef.value!.onInput(cb),
    onResize: (cb) => terminalRef.value!.onResize(cb),
    onWriteParsed: (cb) => terminalRef.value!.onWriteParsed(cb),
}

// ── 附着期退避重试(服务端暂不可达时) ────────────────────────────────
// 只处理"还没建立通道"的首次附着(包括 resolveSession unreachable);
// 通道建立后的断线重连由 multiplexer 自己按同一策略退避。
// 与 multiplexer 同一策略:0.5s 起、翻倍、上限 30s,带抖动。
const RETRY_BASE_MS = 500
const RETRY_MAX_MS = 30_000
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryAttempt = 0
// 组件卸载后不能再排重试/写状态(异步 resolveSession 可能晚于 unmount 返回)。
let disposed = false
let unsubscribeWake: (() => void) | null = null

function clearRetryTimer() {
    if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
    }
}

function scheduleAttachRetry() {
    if (disposed) return
    retryAttempt++
    const delay = backoffDelay(retryAttempt, RETRY_BASE_MS, RETRY_MAX_MS)
    logger.info('attach', 'server unreachable, retry #%d in %dms (session=%s)', retryAttempt, delay, props.sessionId)
    clearRetryTimer()
    retryTimer = setTimeout(() => {
        retryTimer = null
        if (!disposed) attach(true)
    }, delay)
}

// online / 页面回到可见:若正在等首次附着重试,立即重试并复位退避。
function wakeAttachRetry() {
    if (disposed) return
    if (!retryTimer) return
    retryAttempt = 0
    clearRetryTimer()
    attach(true)
}

// attach 建立(或重建)通道。silent=true 时不重置连接态与弹窗文案 ——
// 退避重试的每次尝试都不该让"已断开"弹窗闪一下再消失。
function attach(silent = false) {
    if (disposed) return
    if (!silent) {
        // 用户手动点击/首次挂载:收起此前排的退避重试,避免两条重试链并存。
        clearRetryTimer()
        retryAttempt = 0
        credentialPending = false
        connState.value = 'connecting'
        overlayMessage.value = ''
    }
    logger.info('attach', 'attach session=%s (host=%s)', props.sessionId, props.hostId)

    void (async () => {
        const res = await resolveSession()
        if (disposed) return
        if (res.kind === 'unreachable') {
            // 服务端暂时不可达(启动中/重启中):会话状态未知,不能判死,
            // 保持"已断开"并退避重试,服务端恢复后自动接上。
            logger.warn('attach', 'server unreachable (session=%s)', props.sessionId)
            connState.value = 'disconnected'
            overlayMessage.value = t('dialog.unreachable')
            emit('host-latency', null)
            scheduleAttachRetry()
            return
        }
        if (res.kind === 'gone') {
            logger.warn('attach', 'session gone (session=%s)', props.sessionId)
            connState.value = 'gone'
            overlayMessage.value = t('dialog.goneMsg')
            emit('host-latency', null)
            // 重建缺凭据只是暂时停在凭据弹窗后等 reattach,不能当终态摘页签;
            // 其余确认 gone(不存在/重建被拒)立即通知上层清理清单与页签。
            if (!credentialPending) emit('gone')
            return
        }
        logger.info('attach', 'session resolved ok (session=%s)', res.id)

        let wrapper: WSWrapper
        try {
            wrapper = openTerminalWS(termHandle, res.id, {
                onConnect: () => {
                    if (disposed) return
                    logger.info('attach', 'connected (session=%s)', props.sessionId)
                    clearRetryTimer()
                    retryAttempt = 0
                    connState.value = 'connected'
                },
                onDisconnect: (notice) => {
                    if (disposed) return
                    const message = notice.kind === 'unreachable' ? t('dialog.unreachable') : notice.message
                    logger.warn('attach', 'disconnected (session=%s): %s', props.sessionId, message)
                    connState.value = 'disconnected'
                    overlayMessage.value = message
                    emit('host-latency', null)
                },
                onGone: () => {
                    if (disposed) return
                    logger.warn('attach', 'gone (session=%s)', props.sessionId)
                    connState.value = 'gone'
                    overlayMessage.value = t('dialog.goneMsg')
                    emit('host-latency', null)
                    emit('gone')
                },
                onHostLatency: (ms) => {
                    if (!disposed) emit('host-latency', ms)
                },
                resolveSession,
            })
        } catch (err) {
            if (disposed) return
            logger.warn('attach', 'openTerminalWS failed (session=%s): %s', props.sessionId, err)
            connState.value = 'disconnected'
            overlayMessage.value = t('dialog.unreachable')
            emit('host-latency', null)
            scheduleAttachRetry()
            return
        }
        if (disposed) {
            wrapper.close()
            return
        }
        wsWrapper = wrapper
    })()
}

function reconnect() {
    clearRetryTimer()
    retryAttempt = 0
    connState.value = 'connecting'
    overlayMessage.value = ''
    if (wsWrapper) {
        wsWrapper.reconnect()
    } else {
        attach()
    }
}

function close() {
    clearRetryTimer()
    wsWrapper?.close()
    emit('close')
}

onMounted(() => {
    disposed = false
    // 首次附着若因服务端不可达在退避,online/回到可见时立即补一次。
    unsubscribeWake = onNetworkWake(wakeAttachRetry)
    attach()
    // 新建会话的 pane 挂载即激活:props.active 初始为 true,下方 watcher
    // 只在值变化时回调,不会触发;这里补一次 fit + 聚焦(子 Terminal
    // 已 open,光标直接落到新终端,无需点击)。
    if (props.active) {
        requestAnimationFrame(() => {
            terminalRef.value?.fit()
            terminalRef.value?.focus()
        })
    }
})

// 连接状态变化 → 上报上层(页签圆点即时变色)
watch(connState, (v) => emit('conn', v === 'connected'))

// v-show 从隐藏切回可见时,容器尺寸恢复,重新 fit 终端;
// 同时把键盘焦点交给 xterm —— 新建/切换会话后无需点击即可直接输入。
watch(
    () => props.active,
    (visible) => {
        if (visible) {
            requestAnimationFrame(() => {
                terminalRef.value?.fit()
                terminalRef.value?.focus()
            })
        }
    },
)

onBeforeUnmount(() => {
    disposed = true
    logger.info('attach', 'detach/unmount (session=%s)', props.sessionId)
    clearRetryTimer()
    unsubscribeWake?.()
    unsubscribeWake = null
    wsWrapper?.close()
    wsWrapper = null
    emit('host-latency', null)
})

// reattach:凭据弹窗确认并重建会话成功后,由上层调用重新附着
function reattach() {
    attach()
}

defineExpose({ reattach })
</script>

<style scoped>
/* 终端内容区内边距:约半个字符宽(字号 14px 的等宽字符宽约 8.4px,
   取 7px 折中);box-sizing: border-box 下 clientWidth/Height 已扣掉
   padding,所以 FitAddon 计算的 cols/rows 依然准确,不会溢出 */
.terminal-pane {
    position: relative;
    flex: 1 1 0%;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    padding: 7px;
    background: var(--term-bg);
    overflow: hidden;
}

.pane-terminal {
    width: 100%;
    height: 100%;
}

/* ── 断开弹窗(仿 VSCode 模态框,仅异常态) ── */
.pane-overlay {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay);
    z-index: 10;
}

.vsc-dialog {
    min-width: 340px;
    max-width: 460px;
    padding: 16px;
    background: var(--bg-dialog); /* VSCode 对话框背景 */
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-dialog);
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.dialog-title {
    font-size: 15px;
    font-weight: 500;
    color: var(--fg-bright);
}

.dialog-message {
    font-size: 13px;
    color: var(--fg);
    line-height: 1.5;
    word-break: break-word;
}

.dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
}
</style>
