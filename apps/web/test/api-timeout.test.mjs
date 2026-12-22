// 弱网保护:请求的取消/超时必须覆盖响应体读取阶段,而不是只覆盖到
// 收到响应头。这里用外部 AbortSignal 在 res.json() 挂起时触发取消,确认
// 调用方仍能及时失败而不是永久挂起。
import assert from 'node:assert/strict'
import { loadTsModuleGraph } from './ts-module.mjs'

const api = await loadTsModuleGraph('../src/utils/api.ts')

let startedResolve
const bodyStarted = new Promise((resolve) => {
    startedResolve = resolve
})
globalThis.fetch = (_url, init) =>
    Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
            new Promise((_resolve, reject) => {
                const signal = init?.signal
                const onAbort = () => {
                    const err = new Error('aborted')
                    err.name = 'AbortError'
                    reject(err)
                }
                if (signal?.aborted) onAbort()
                else signal?.addEventListener('abort', onAbort, { once: true })
                startedResolve()
            }),
    })

const controller = new AbortController()
const pending = api.fetchJSON('/api/test', { signal: controller.signal })
await bodyStarted
controller.abort()

const outcome = await Promise.race([
    pending.then(
        () => 'resolved',
        (err) => err,
    ),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
])
assert.notEqual(outcome, 'timeout', 'abort during response body read must not hang')
assert.equal(outcome.name, 'AbortError')

console.log('web api timeout tests passed')
