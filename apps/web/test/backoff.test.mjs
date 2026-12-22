import assert from 'node:assert/strict'
import { loadTsModule } from './ts-module.mjs'

const { backoffDelay, jitterDelay } = await loadTsModule('../src/utils/backoff.ts')

// jitterDelay(..., 0) has no jitter and returns the nominal delay.
assert.equal(jitterDelay(1000, 0), 1000)

// backoffDelay starts at base, doubles per attempt, caps at max, and the
// default ±20% jitter keeps every result inside the documented band.
function within(actual, nominal, ratio = 0.2) {
    const spread = nominal * ratio
    assert.ok(actual >= Math.round(nominal - spread), `${actual} < ${nominal - spread}`)
    assert.ok(actual <= Math.round(nominal + spread), `${actual} > ${nominal + spread}`)
}

within(backoffDelay(1, 500, 30_000, 0), 500, 0)
within(backoffDelay(2, 500, 30_000, 0), 1000, 0)
within(backoffDelay(5, 500, 30_000, 0), 8000, 0)
within(backoffDelay(20, 500, 30_000, 0), 30_000, 0)
within(backoffDelay(1, 500, 30_000), 500)
within(backoffDelay(2, 500, 30_000), 1000)
within(backoffDelay(10, 500, 30_000), 30_000)

console.log('web backoff tests passed')
