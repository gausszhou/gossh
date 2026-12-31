import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 先运行 make build；本测试启动独立服务，不读写用户的 ~/.gossh。
const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const binary = process.env.GOSSH_TEST_BINARY || join(root, 'build/gossh')
const chrome = process.env.GOSSH_TEST_CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync)
if (!existsSync(binary) || !chrome) throw new Error('Run make build and set GOSSH_TEST_CHROME to a Chromium executable')
const tempRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()
const dataDir = await mkdtemp(join(tempRoot, 'gossh-share-browser-'))
const listener = net.createServer()
await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve))
const port = listener.address().port
await new Promise((resolve, reject) => listener.close((err) => err ? reject(err) : resolve()))
const token = randomBytes(24).toString('hex')
const base = `http://127.0.0.1:${port}`
let server, browser, context, viewerContext
try {
server = spawn(binary, ['serve', '--port', String(port), '--hosts-file', join(dataDir, 'hosts.json'),
    '--known-hosts-file', join(dataDir, 'known_hosts'), '--session-file', join(dataDir, 'sessions.json'),
    '--log-file', ''], { env: { ...process.env, GOSSH_TOKEN: token }, stdio: 'ignore' })
let ready = false
for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) throw new Error(`test server exited: ${server.exitCode}`)
    try {
        const response = await fetch(`${base}/api/hosts`, { headers: { Authorization: `Bearer ${token}` } })
        if (response.ok) { ready = true; break }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
}
if (!ready) throw new Error('test server did not start')
browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-gpu'] })
context = await browser.newContext({ viewport: { width: 1200, height: 800 } })
await context.addInitScript(() => {
    localStorage.setItem('gossh.lang', 'en')
    const Native = window.WebSocket
    window.__sockets = []
    window.WebSocket = class extends Native {
        constructor(...args) {
            super(...args)
            window.__sockets.push(this)
        }
    }
})
const publisher = await context.newPage()
viewerContext = await browser.newContext({ viewport: { width: 850, height: 620 } })
await viewerContext.addInitScript(() => {
    localStorage.setItem('gossh.lang', 'en')
    const Native = window.WebSocket
    window.__sockets = []
    window.WebSocket = class extends Native {
        constructor(...args) {
            super(...args)
            window.__sockets.push(this)
        }
    }
})
const viewer = await viewerContext.newPage()
const errors = []
const viewerAPICalls = []
publisher.on('pageerror', (error) => errors.push(`publisher: ${error.message}`))
viewer.on('pageerror', (error) => errors.push(`viewer: ${error.message}`))
viewer.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) viewerAPICalls.push(request.method())
})
const wire = []
const viewerSocketPaths = []
const terminalUpdates = []
let terminalParts = []
viewer.on('websocket', (ws) => {
    viewerSocketPaths.push(new URL(ws.url()).pathname)
    ws.on('framereceived', ({ payload }) => {
        try {
            const m = JSON.parse(payload)
            if (typeof m.data === 'string') wire.push(Buffer.from(m.data, 'base64'))
            const change = m.changes?.[0]
            if (typeof change?.data === 'string') {
                const data = Buffer.from(change.data, 'base64')
                wire.push(data)
                if (change.kind === 'terminal-part') {
                    if (change.index === 0) terminalParts = []
                    terminalParts.push(data)
                    if (change.index + 1 === change.chunks) {
                        try {
                            const snapshot = JSON.parse(Buffer.concat(terminalParts).toString('utf8'))
                            terminalUpdates.push({ id: change.id, scrollOffset: snapshot.scrollOffset })
                        } catch {}
                    }
                }
            }
        } catch {}
    })
})
    await publisher.goto(`${base}/?token=${token}`, { waitUntil: 'domcontentloaded' })
    await publisher.locator('.host-row.builtin').hover()
    await publisher.locator('.host-row.builtin .connect').click()
    await publisher.locator('.tab.active').waitFor()
    await publisher.locator('.xterm-helper-textarea').first().fill("printf 'GOSSH_E2E_FIRST\\n'")
    await publisher.locator('.xterm-helper-textarea').first().press('Enter')
    await publisher.waitForTimeout(500)
    await publisher.locator('.host-row.builtin').hover()
    await publisher.locator('.host-row.builtin .connect').click()
    await publisher.locator('.tab').nth(1).waitFor()
    const firstId = await publisher.locator('.tab').nth(0).getAttribute('data-tab-id')
    const secondId = await publisher.locator('.tab').nth(1).getAttribute('data-tab-id')
    await publisher.locator('.tab').nth(1).click()
    await publisher.locator('.terminal-pane:visible .xterm-helper-textarea').fill("printf 'GOSSH_E2E_SECOND\\n'")
    await publisher.locator('.terminal-pane:visible .xterm-helper-textarea').press('Enter')
    await publisher.locator('button[title="Share terminal view"]').click()
    await publisher.getByRole('button', { name: 'Start sharing' }).click()
    const link = await publisher.locator('.share-link').inputValue()
    assert.match(link, /\/share#code=/)
    await viewer.goto(link, { waitUntil: 'domcontentloaded' })
    await viewer.locator(`.tab.active[data-tab-id="${secondId}"]`).waitFor()
    assert.equal(await viewer.locator('.viewer-bar, .viewer-hint').count(), 0)
    const secondViewer = await viewerContext.newPage()
    await secondViewer.goto(link, { waitUntil: 'domcontentloaded' })
    await secondViewer.getByText('This share has expired or does not exist', { exact: true }).waitFor({ timeout: 10000 })
    await secondViewer.close()
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('GOSSH_E2E_SECOND', { exact: false }).first().waitFor({ timeout: 10000 })
    await publisher.locator('.tab').first().click()
    await viewer.locator(`.tab.active[data-tab-id="${firstId}"]`).waitFor({ timeout: 10000 })
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('GOSSH_E2E_FIRST', { exact: false }).first().waitFor({ timeout: 10000 })
    const input = publisher.locator('.terminal-pane:visible .xterm-helper-textarea')
    await input.fill("printf '\\033[?1049h\\033[HSHARE_ALT_SCREEN'")
    await input.press('Enter')
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('SHARE_ALT_SCREEN', { exact: false }).first().waitFor({ timeout: 10000 })
    await input.fill("printf '\\033[?1049l'")
    await input.press('Enter')
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('GOSSH_E2E_FIRST', { exact: false }).first().waitFor({ timeout: 10000 })
    await viewer.evaluate(() => {
        window.__shareFrames = { missing: 0, frames: 0, running: true }
        const sample = () => {
            if (!window.__shareFrames.running) return
            const rows = document.querySelector('.viewer-pane:not([style*="display: none"]) .viewer-terminal-slot:not(.staging) .xterm-rows')
            window.__shareFrames.frames++
            if (!rows?.textContent?.includes('GOSSH_E2E_FIRST')) window.__shareFrames.missing++
            requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
    })
    await input.fill(`for i in $(seq 1 12); do printf 'SHARE_LIVE_%02d\\n' "$i"; sleep 0.1; done`)
    await input.press('Enter')
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('SHARE_LIVE_12', { exact: false }).first().waitFor({ timeout: 10000 })
    const frames = await viewer.evaluate(() => { window.__shareFrames.running = false; return window.__shareFrames })
    assert.ok(frames.frames > 10, 'sampled continuous updates')
    assert.equal(frames.missing, 0, 'visible terminal must not show an empty or partial snapshot')
    // 连续输出期间改变界面状态，随后滚到回滚区并检查观看页跟随。
    await input.fill(`for i in $(seq 1 80); do printf 'SHARE_SCROLL_%03d\\n' "$i"; done`)
    await input.press('Enter')
    await publisher.locator('.tab-actions-left button').click()
    await viewer.waitForFunction(() => !document.querySelector('.shared-sidebar'))
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('SHARE_SCROLL_080', { exact: false }).first().waitFor({ timeout: 10000 })
    await publisher.locator('.terminal-pane:visible .xterm-screen').hover()
    await publisher.mouse.wheel(0, -5000)
    try {
        await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('SHARE_SCROLL_001', { exact: false }).first().waitFor({ timeout: 10000 })
    } catch (err) {
        console.error('scroll diagnostic', {
            publisher: await publisher.locator('.terminal-pane:visible .xterm-viewport').evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight })),
            viewer: await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-viewport').evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight })),
            text: await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').innerText(),
            updates: terminalUpdates.slice(-10),
        })
        throw err
    }
    await publisher.locator('.tab-actions-left button').click()
    await viewer.locator('.shared-sidebar').waitFor()
    await viewer.locator('.tab').nth(1).click({ force: true })
    assert.equal(await publisher.locator('.tab.active').getAttribute('data-tab-id'), firstId)
    assert.equal(await viewer.locator('.tab.active').getAttribute('data-tab-id'), firstId)
    await publisher.locator('.tab-actions-left button').click()
    await viewer.waitForFunction(() => !document.querySelector('.shared-sidebar'))
    await publisher.locator('.tab-actions-left button').click()
    await viewer.locator('.shared-sidebar').waitFor()

    // 凭据字段只允许出现掩码。分享链接和 token 也不得进入数据负载。
    await publisher.locator('.new-host-btn').click()
    await publisher.locator('.host-form .form-grid input').nth(0).fill('E2E ordinary host')
    await viewer.waitForFunction(() => document.querySelector('.host-form .form-grid input')?.value === 'E2E ordinary host', null, { timeout: 10000 })
    await viewer.locator('.host-form .modal-close').click({ force: true })
    await viewer.locator('.host-form').waitFor()
    await publisher.locator('.host-form .modal-footer .btn-primary').click()
    await viewer.locator('.host-form').getByText('Name, address and user are required').waitFor({ timeout: 10000 })
    await publisher.locator('.host-form input[type="password"]').fill('E2E_PASSWORD_MUST_NOT_LEAK')
    await viewer.waitForFunction(() => document.querySelector('.host-form input[type="password"]')?.value === '••••••', null, { timeout: 10000 })
    await publisher.locator('.host-form .kind-btn').filter({ hasText: /^key$/ }).click()
    await publisher.locator('.key-path-field input[type="text"]').fill('/E2E_PRIVATE_KEY_MUST_NOT_LEAK')
    await viewer.waitForFunction(() => document.querySelector('.host-form .key-path-field input[type="text"]')?.value === '••••••', null, { timeout: 10000 })
    await viewer.waitForTimeout(500)
    await publisher.locator('.host-form .kind-btn').filter({ hasText: /^password$/ }).click()
    await publisher.locator('.host-form input[type="password"]').fill('')
    await publisher.locator('.host-form .form-grid input').nth(1).fill('127.0.0.1')
    await publisher.locator('.host-form .form-grid input').nth(3).fill(`gossh-test-${randomBytes(6).toString('hex')}`)
    // 补充足够多的主机，让两种视口都能验证列表滚动。
    for (let i = 0; i < 36; i++) {
        const response = await context.request.post(`${base}/api/hosts`, {
            headers: { Authorization: `Bearer ${token}` },
            data: { name: `E2E scroll host ${String(i).padStart(2, '0')}`, address: '127.0.0.1',
                user: `e2e-${i}`, credential: { kind: 'default' } },
        })
        assert.equal(response.status(), 201)
    }
    await publisher.locator('.host-form .modal-footer .btn-primary').click()
    await viewer.waitForFunction(() => !document.querySelector('.host-form'))
    const newHost = publisher.locator('.host-row').filter({ hasText: 'E2E ordinary host' })
    const viewerHost = viewer.locator('.host-row').filter({ hasText: 'E2E ordinary host' })
    await newHost.click({ button: 'right' })
    await viewer.locator('.host-menu-head').getByText('E2E ordinary host').waitFor({ timeout: 10000 })
    await viewer.locator('.host-menu-item').filter({ hasText: 'Delete' }).click({ force: true })
    await publisher.locator('.host-menu-head').getByText('E2E ordinary host').waitFor()
    await publisher.locator('.host-menu-item').filter({ hasText: 'Delete' }).click()
    await viewerHost.locator('button[title="Confirm?"]').waitFor({ timeout: 10000 })
    await newHost.hover()
    await newHost.locator('button[title="Cancel"]').click()
    await viewerHost.locator('button[title="Confirm?"]').waitFor({ state: 'hidden', timeout: 10000 })
    await publisher.locator('.host-scroll').evaluate((el) => { el.scrollTop = 250 })
    try {
        await viewer.waitForFunction(() => Math.abs(document.querySelector('.host-scroll')?.scrollTop - 250) < 2, null, { timeout: 10000 })
    } catch (error) {
        const metrics = (el) => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight, rows: el.querySelectorAll('.host-row').length })
        console.error('host scroll diagnostic', {
            publisher: await publisher.locator('.host-scroll').evaluate(metrics),
            viewer: await viewer.locator('.host-scroll').evaluate(metrics),
        })
        throw error
    }
    await newHost.hover()
    await newHost.locator('button[title="Forwards"]').click()
    await publisher.locator('.hf-dialog').waitFor()
    await publisher.locator('.hf-field input').nth(0).fill('127.0.0.1:5199')
    await publisher.locator('.hf-field input').nth(1).fill('localhost:80')
    await viewer.waitForFunction(() => {
        const fields = document.querySelectorAll('.hf-field input')
        return fields.length === 2 && fields[0].value === '127.0.0.1:5199' && fields[1].value === 'localhost:80'
    }, null, { timeout: 10000 })
    await publisher.locator('.hf-add-row .btn-primary').click()
    await viewer.locator('.hf-item').getByText('127.0.0.1:5199', { exact: false }).waitFor({ timeout: 10000 })
    await viewer.locator('.hf-item-del').click({ force: true })
    await viewer.locator('.hf-item').getByText('127.0.0.1:5199', { exact: false }).waitFor()
    await publisher.locator('.hf-item').getByText('127.0.0.1:5199', { exact: false }).waitFor()
    await publisher.locator('.hf-item-toggle input').uncheck({ force: true })
    await viewer.locator('.hf-item input[type="checkbox"]').waitFor()
    await viewer.waitForFunction(() => document.querySelector('.hf-item input[type="checkbox"]')?.checked === false)
    await viewer.locator('.hf-close').click({ force: true })
    await viewer.locator('.hf-dialog').waitFor()
    await publisher.locator('.hf-close').click()
    await viewer.waitForFunction(() => !document.querySelector('.hf-dialog'))
    // 不提供密码会在拨号前触发凭据弹窗，不需要运行 sshd。
    await newHost.hover()
    await newHost.locator('button[title="Connect"]').click()
    await publisher.locator('.cred-dialog').waitFor({ timeout: 10000 })
    await publisher.locator('.cred-dialog input[type="password"]').nth(0).fill('E2E_DIALOG_PASSWORD_SECRET')
    await publisher.locator('.cred-dialog input[type="password"]').nth(1).fill('E2E_DIALOG_PASSPHRASE_SECRET')
    await viewer.waitForFunction(() => {
        const fields = document.querySelectorAll('.cred-dialog input[type="password"]')
        return fields.length === 2 && [...fields].every((field) => field.value === '••••••')
    }, null, { timeout: 10000 })
    await viewer.locator('.cred-close').click({ force: true })
    await viewer.keyboard.press('Escape')
    await viewer.locator('.cred-dialog').waitFor()
    await publisher.locator('.cred-dialog').waitFor()
    await publisher.locator('.cred-dialog input[type="checkbox"]').check()
    await viewer.waitForFunction(() => document.querySelector('.cred-dialog input[type="checkbox"]')?.checked === true)
    await publisher.locator('.cred-close').click()
    await viewer.waitForFunction(() => !document.querySelector('.cred-dialog'))
    await publisher.locator('button[title="Open settings"]').click()
    await viewer.locator('.settings-body').waitFor({ timeout: 10000 })
    const publisherDrawerWidth = (await publisher.locator('.side-drawer').boundingBox()).width
    const viewerDrawerWidth = (await viewer.locator('.side-drawer').boundingBox()).width
    assert.ok(publisherDrawerWidth < viewerDrawerWidth, 'settings drawer must adapt to each viewport')
    await viewer.locator('.token-input').waitFor()
    await publisher.locator('.title-input').fill('Shared title draft')
    await viewer.waitForFunction(() => document.querySelector('.title-input')?.value === 'Shared title draft', null, { timeout: 10000 })
    await publisher.locator('.settings-options .option-btn').filter({ hasText: 'Light' }).click()
    await viewer.locator('.settings-options .option-btn.active').filter({ hasText: 'Light' }).waitFor({ timeout: 10000 })
    await viewer.locator('.settings-options .option-btn').filter({ hasText: 'Dark' }).click({ force: true })
    await viewer.locator('.settings-options .option-btn.active').filter({ hasText: 'Light' }).waitFor()
    const shownToken = await viewer.locator('.token-input').inputValue()
    assert.ok(shownToken === '' || shownToken === '••••••')
    // 发布页可同时挂载抽屉和弹窗；观看页不能因互斥分支隐藏底层组件。
    await publisher.locator('.ws-latency').dispatchEvent('click')
    await publisher.locator('.net-dialog').waitFor()
    await viewer.locator('.net-dialog').waitFor({ timeout: 10000 })
    await viewer.locator('.settings-body').waitFor()
    await viewer.locator('.net-close').click({ force: true })
    await viewer.locator('.net-dialog').waitFor()
    await publisher.locator('.net-close').click({ force: true })
    await viewer.waitForFunction(() => !document.querySelector('.net-dialog'))
    await viewer.locator('.settings-body').waitFor()
    await publisher.locator('.settings-close').click()
    await viewer.waitForFunction(() => !document.querySelector('.settings-body'))
    await publisher.locator('.ws-latency').click()
    await viewer.locator('.net-grid').waitFor({ timeout: 10000 })
    assert.deepEqual(await viewer.locator('.net-grid dt').allTextContents(), await publisher.locator('.net-grid dt').allTextContents())
    await viewer.locator('.net-close').click({ force: true })
    await viewer.locator('.net-dialog').waitFor()
    await publisher.locator('.net-close').click()
    await viewer.waitForFunction(() => !document.querySelector('.net-grid'))
    await viewer.evaluate(() => {
        const s = window.__sockets.find((ws) => ws.url.includes('/share/watch'))
        if (!s) throw new Error('viewer socket missing')
        s.close()
    })
    await viewer.waitForFunction(() => window.__sockets.filter((ws) => ws.url.includes('/share/watch')).length >= 2, null, { timeout: 10000 })
    await viewer.locator('.viewer-status').waitFor({ state: 'hidden', timeout: 15000 })
    await viewer.locator(`.tab.active[data-tab-id="${firstId}"]`).waitFor()
    await viewer.locator('.viewer-pane:visible .viewer-terminal-slot:not(.staging) .xterm-rows').getByText('GOSSH_E2E_FIRST', { exact: false }).first().waitFor({ timeout: 10000 })
    const decoded = Buffer.concat(wire).toString('utf8')
    for (const secret of ['E2E_PASSWORD_MUST_NOT_LEAK', '/E2E_PRIVATE_KEY_MUST_NOT_LEAK', 'E2E_DIALOG_PASSWORD_SECRET', 'E2E_DIALOG_PASSPHRASE_SECRET', token, link.split('#code=')[1]]) {
        assert.ok(!decoded.includes(secret), 'sensitive value appeared in the share stream')
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(viewerAPICalls, [])
    assert.ok(viewerSocketPaths.length >= 2 && viewerSocketPaths.every((path) => path === '/share/watch'))
    console.log('PASS: terminals, alternate screen, scroll, host menu, delete confirmation, forms, forwards, settings, network, read-only, redaction, reconnect, no viewer API calls')
} finally {
    await viewerContext?.close()
    await context?.close()
    await browser?.close()
    if (server && server.exitCode === null) {
        server.kill()
        await new Promise((resolve) => server.once('exit', resolve))
    }
    await rm(dataDir, { recursive: true, force: true })
}
