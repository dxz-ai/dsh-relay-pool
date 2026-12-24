import test from 'node:test'
import assert from 'node:assert/strict'
import { retryAfterMs, createSemaphore, backoffCooldown, mapLimit } from '../lib/limits.js'

test('retryAfterMs parses seconds and dates', () => {
  const headers = (v) => ({ get: (k) => (k.toLowerCase() === 'retry-after' ? v : null) })
  assert.equal(retryAfterMs(headers('30')), 30000)
  assert.equal(retryAfterMs(headers('99999')), 600000)
  const future = new Date(Date.now() + 45000).toUTCString()
  const delta = retryAfterMs(headers(future))
  assert.ok(delta >= 30000 && delta <= 60000, `date delta ${delta}`)
})

test('backoffCooldown honours Retry-After and doubles on repeats', () => {
  const headers = (v) => ({ get: (k) => (k.toLowerCase() === 'retry-after' ? v : null) })
  const acc = {}
  const first = backoffCooldown(acc, headers('90'), 60000)
  assert.ok(first >= 90000)
  assert.equal(acc.backoffLevel, 1)
  const second = backoffCooldown(acc, headers(null), 60000)
  assert.ok(second >= 120000)
  assert.equal(acc.backoffLevel, 2)
})

test('semaphore limits concurrent holders', async () => {
  const acquire = createSemaphore(2)
  let active = 0, peak = 0
  const run = async () => {
    const release = await acquire()
    try {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 15))
    } finally {
      active -= 1
      release()
    }
  }
  await Promise.all([run(), run(), run(), run(), run()])
  assert.equal(peak, 2)
})

test('semaphore release is idempotent', async () => {
  const acquire = createSemaphore(1)
  let active = 0, peak = 0
  const run = async () => {
    const release = await acquire()
    active += 1
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 10))
    active -= 1
    release()
    release() // 重复调用不应多放一个 waiter 进来
  }
  await Promise.all([run(), run()])
  assert.equal(peak, 1)
})

test('mapLimit stops taking items after a rejection', async () => {
  let called = 0
  await assert.rejects(
    () => mapLimit([1, 2, 3, 4, 5], 2, async (x) => {
      called += 1
      if (x === 1) throw new Error('boom')
      await new Promise((r) => setTimeout(r, 10))
      return x
    }),
    /boom/,
  )
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(called, 2)
})
