<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="cred-overlay"
      :inert="readOnly || undefined"
      role="dialog"
      aria-modal="true"
      @mousedown.self="close"
      @keydown.esc.window="close"
    >
      <div class="cred-dialog">
        <div class="cred-header">
          <span class="cred-title">{{ t('cred.title') }}</span>
          <button class="cred-close" :title="t('common.close')" @click="close">✕</button>
        </div>

        <div class="cred-body">
          <div class="cred-message">{{ message }}</div>

          <label class="cred-field">
            <span class="cred-label">{{ t('cred.password') }}</span>
            <input
              v-model="displayPassword"
              class="cred-input"
              type="password"
              autocomplete="off"
              :placeholder="t('cred.password')"
            />
          </label>

          <label class="cred-field">
            <span class="cred-label">{{ t('cred.passphrase') }}</span>
            <input
              v-model="displayPassphrase"
              class="cred-input"
              type="password"
              autocomplete="off"
              :placeholder="t('cred.passphrase')"
            />
          </label>

          <div class="cred-save-row">
            <label class="cred-check">
              <input v-model="displaySavePassword" type="checkbox" />
              <span>{{ t('cred.saveToKeyring') }}</span>
            </label>
          </div>

          <div v-if="error" class="cred-error">{{ error }}</div>
        </div>

        <div class="cred-footer">
          <button class="btn-secondary" :disabled="busy" @click="close">{{ t('common.cancel') }}</button>
          <button class="btn-primary" :disabled="busy || (!displayPassword && !displayPassphrase)" @click="submit">
            {{ busy ? t('cred.busy') : t('cred.submit') }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { t } from '../utils/i18n'
import type { CredentialPayload } from '../utils/types'
import type { SharedCredentialDialog } from '../utils/share-ui'

const props = defineProps<{
    open: boolean
    // 提示文案(主机名已由调用方拼好)
    message: string
    // 提交进行中(App 驱动:调 API 期间置 true 防重复提交)
    busy?: boolean
    // 提交失败的错误信息(App 回填,弹窗内展示)
    error?: string
    readOnly?: boolean
    sharedState?: SharedCredentialDialog | null
}>()

const emit = defineEmits<{
    (e: 'submit', payload: CredentialPayload): void
    (e: 'close'): void
    (e: 'share-state', state: SharedCredentialDialog | null): void
}>()

const password = ref('')
const passphrase = ref('')
const savePassword = ref(false)
const savePassphrase = ref(false)
const displayPassword = computed({
    get: () => props.readOnly ? (props.sharedState?.passwordPresent ? '••••••' : '') : password.value,
    set: (value: string) => { if (!props.readOnly) password.value = value },
})
const displayPassphrase = computed({
    get: () => props.readOnly ? (props.sharedState?.passphrasePresent ? '••••••' : '') : passphrase.value,
    set: (value: string) => { if (!props.readOnly) passphrase.value = value },
})
const displaySavePassword = computed({
    get: () => props.readOnly ? !!props.sharedState?.savePassword : savePassword.value,
    set: (value: boolean) => { if (!props.readOnly) savePassword.value = value },
})

// 共享边界只暴露字段是否填写，不传密码、口令或服务端错误文本。
watch([() => props.open, () => props.message, () => props.busy, () => props.error,
    password, passphrase, savePassword], ([open, message, busy, error, pw, phrase, save]) => {
    if (props.readOnly) return
    emit('share-state', open ? {
        message, passwordPresent: !!pw, passphrasePresent: !!phrase,
        savePassword: save, busy: !!busy, hasError: !!error,
    } : null)
}, { immediate: true })

// 每次打开清空上次输入
watch(
    () => props.open,
    (open) => {
        if (open) {
            password.value = ''
            passphrase.value = ''
            savePassword.value = false
            savePassphrase.value = false
        }
    },
)

function submit() {
    if (props.readOnly) return
    emit('submit', {
        password: password.value || undefined,
        passphrase: passphrase.value || undefined,
        savePassword: savePassword.value,
        savePassphrase: savePassphrase.value,
    })
}

function close() {
    if (!props.readOnly && !props.busy) emit('close')
}
</script>

<style scoped>
.cred-overlay {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay);
}

.cred-dialog {
    width: 360px;
    max-width: calc(100vw - 32px);
    background: var(--bg-dialog);
    border: 1px solid var(--border-dialog);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-dialog);
    display: flex;
    flex-direction: column;
    overflow: hidden;
}

.cred-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 14px;
    border-bottom: 1px solid var(--bg-bar-border);
}

.cred-title {
    font-size: 14px;
    font-weight: 600;
    line-height: 1.4;
    color: var(--fg-bright);
}

.cred-close {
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

.cred-close:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-bright);
}

.cred-body {
    padding: 16px 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.cred-message {
    font-size: 13px;
    color: var(--fg);
    line-height: 1.5;
    word-break: break-word;
}

.cred-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.cred-label {
    font-size: 12px;
    color: var(--fg-muted);
}

.cred-input {
    height: 26px;
    padding: 0 8px;
    background: var(--bg-input);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: 13px;
    font-family: inherit;
    outline: none;
}

.cred-input::placeholder {
    color: var(--fg-hint);
}

.cred-input:focus {
    border-color: var(--focus-border);
}

.cred-save-row {
    display: flex;
    align-items: center;
}

.cred-check {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--fg-dim);
    cursor: pointer;
    user-select: none;
}

.cred-error {
    font-size: 12px;
    line-height: 1.5;
    color: var(--net-bad);
    word-break: break-word;
}

.cred-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px 14px;
    border-top: 1px solid var(--bg-bar-border);
}
</style>
