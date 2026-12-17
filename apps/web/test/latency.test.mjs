// Browser-side contract test for SetHostLatency payload decoding and the
// shared latency presentation helpers.
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-module.mjs'

const { decodeLatencyPayload, formatLatency, latencyClass, latencyTitleKey } =
    await loadTsModule('../src/utils/latency.ts')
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
