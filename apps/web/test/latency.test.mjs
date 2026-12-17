// Browser-side contract test for SetHostLatency payload decoding and the
// shared latency presentation helpers. Runs with plain Node by transpiling
// the pure TypeScript helper with the workspace's typescript package.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const source = readFileSync(fileURLToPath(new URL('../src/utils/latency.ts', import.meta.url)), 'utf8')
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
})
const dir = mkdtempSync(join(tmpdir(), 'gossh-web-latency-'))
try {
    const outPath = join(dir, 'latency.mjs')
    writeFileSync(outPath, outputText)
    const { decodeLatencyPayload, formatLatency, latencyClass, latencyTitleKey } =
        await import(pathToFileURL(outPath).href)
    const enc = new TextEncoder()

    // SetHostLatency payload (Go EncodeHostLatency output): JSON ms number.
    assert.equal(decodeLatencyPayload(enc.encode('42')), 42)
    assert.equal(decodeLatencyPayload(enc.encode('42.4')), 42)
    // Empty payload and malformed/negative payloads mean unknown.
    assert.equal(decodeLatencyPayload(new Uint8Array(0)), null)
    assert.equal(decodeLatencyPayload(enc.encode('not-a-number')), null)
    assert.equal(decodeLatencyPayload(enc.encode('-5')), null)

    // Both latency segments share the same thresholds.
    assert.equal(latencyClass(null), 'net-unknown')
    assert.equal(latencyClass(29), 'net-good')
    assert.equal(latencyClass(30), 'net-fair')
    assert.equal(latencyClass(99), 'net-fair')
    assert.equal(latencyClass(100), 'net-bad')

    const dict = { value: 'WS %dms', unknown: 'WS —', knownTitle: 'known', unknownTitle: 'unknown' }
    const t = (key) => dict[key]
    assert.equal(formatLatency(42, 'value', 'unknown', t), 'WS 42ms')
    assert.equal(formatLatency(null, 'value', 'unknown', t), 'WS —')
    assert.equal(latencyTitleKey(42, 'knownTitle', 'unknownTitle'), 'knownTitle')
    assert.equal(latencyTitleKey(null, 'knownTitle', 'unknownTitle'), 'unknownTitle')

    console.log('web latency tests passed')
} finally {
    rmSync(dir, { recursive: true, force: true })
}
