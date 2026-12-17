// Node-side unit tests for the pure network stats helpers used by the
// network info modal (no browser required).
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-module.mjs'

const { NetworkStats, RateMeter, formatBytes, formatMs, formatSpeed, meanAbsDelta } =
    await loadTsModule('../src/utils/network.ts')

assert.equal(meanAbsDelta([]), null)
assert.equal(meanAbsDelta([10]), null)
assert.equal(meanAbsDelta([10, 13, 9]), 4)

assert.equal(formatMs(null, '—'), '—')
assert.equal(formatMs(12.4, '—'), '12 ms')
assert.equal(formatBytes(0), '0 B')
assert.equal(formatBytes(1536), '1.5 KB')
assert.equal(formatBytes(10240), '10 KB')
assert.equal(formatSpeed(0), '0 B/s')
assert.equal(formatSpeed(1536), '1.5 KB/s')

const meter = new RateMeter(2000)
meter.push(0, 0, 0)
assert.equal(meter.rates(), null)
meter.push(1000, 1000, 500)
assert.deepEqual(meter.rates(), { inBps: 1000, outBps: 500 })
meter.push(3000, 3000, 1500)
assert.deepEqual(meter.rates(), { inBps: 1000, outBps: 500 })

// Connection-level counters and the 20-sample RTT window live in NetworkStats.
const stats = new NetworkStats()
assert.deepEqual(stats.snapshot(true), {
    connected: true,
    latencyMs: null,
    jitterMs: null,
    bytesIn: 0,
    bytesOut: 0,
})
stats.addBytesIn(100)
stats.addBytesOut(50)
stats.addRtt(12)
assert.deepEqual(stats.snapshot(true), {
    connected: true,
    latencyMs: 12,
    jitterMs: null,
    bytesIn: 100,
    bytesOut: 50,
})
stats.addRtt(17)
assert.equal(stats.snapshot(true).jitterMs, 5)
// Disconnected: latency/jitter are hidden, cumulative bytes stay visible.
assert.deepEqual(stats.snapshot(false), {
    connected: false,
    latencyMs: null,
    jitterMs: null,
    bytesIn: 100,
    bytesOut: 50,
})
stats.clearRtt()
assert.equal(stats.snapshot(true).latencyMs, null)

// Only the most recent 20 RTTs count: five old outliers must be pushed out.
const ring = new NetworkStats()
for (let i = 0; i < 5; i++) ring.addRtt(1000)
for (let i = 0; i < 20; i++) ring.addRtt(10 + i)
const ringSnap = ring.snapshot(true)
assert.equal(ringSnap.latencyMs, 29)
assert.equal(ringSnap.jitterMs, 1)

console.log('web network tests passed')
