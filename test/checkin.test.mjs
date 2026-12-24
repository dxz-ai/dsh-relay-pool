import test from 'node:test'
import assert from 'node:assert/strict'
import { createCheckinManager, summarizeCheckin, beijingDay, checkinStreak, normalizeCheckin, checkinShort } from '../lib/checkin.js'

test('checkin manager: once per day and retry failed after 30 minutes', async () => {
  const config = { autoCheckin: true }
  const accounts = [
    { id: 'a1', nickname: 'A1', checkin: null },
    { id: 'a2', nickname: 'A2', checkin: null },
  ]
  let calls = 0
  const mgr = createCheckinManager({
    getConfig: () => config,
    getAccounts: () => accounts,
    checkinAccount: async (a) => {
      calls += 1
      return a.id === 'a1' ? { outcome: 'claimed', credit: 400, streak: 2 } : { outcome: 'inactive' }
    },
    refreshCreditsForAccount: async () => {},
    saveAccounts: () => {},
    log: () => {},
  })
  const r1 = await mgr.runAll({ manual: true })
  assert.equal(r1.total, 2)
  assert.equal(r1.success, 1)
  assert.equal(r1.failed, 0)
  assert.equal(calls, 2)
  assert.equal(mgr.due(accounts[0]), false)
  assert.equal(mgr.due(accounts[1]), false)
  const summary = summarizeCheckin(accounts, true)
  assert.match(summary, /已签 1 个 \+400/)
  assert.match(summary, /不可签 1 个/)
  assert.doesNotMatch(summary, /待签/)
  const r2 = await mgr.runAll({ manual: true })
  assert.equal(r2.total, 0)
  assert.equal(calls, 2)
})

test('checkin manager: failed account retries after retry interval and auto off skips timers', async () => {
  const config = { autoCheckin: false }
  const accounts = [{ id: 'a1', nickname: 'A1', checkin: { day: beijingDay(), outcome: 'failed', at: Date.now() - 31 * 60 * 1000 } }]
  let calls = 0
  const mgr = createCheckinManager({
    getConfig: () => config,
    getAccounts: () => accounts,
    checkinAccount: async () => { calls += 1; return { outcome: 'done', credit: 50 } },
    refreshCreditsForAccount: async () => {},
    saveAccounts: () => {},
    log: () => {},
  })
  const skipped = await mgr.runAll()
  assert.equal(skipped.skipped, true)
  assert.equal(calls, 0)
  const manual = await mgr.runAll({ manual: true })
  assert.equal(manual.total, 1)
  assert.equal(calls, 1)
  assert.equal(accounts[0].checkin.outcome, 'done')
})

test('checkinStreak does not depend on history order', () => {
  const now = Date.parse('2026-12-21T04:00:00Z')
  const account = {
    checkinHistory: [
      { day: '2026-12-20', outcome: 'done', streak: 2 },
      { day: '2026-12-21', outcome: 'done', streak: 3 },
    ],
  }
  assert.equal(checkinStreak(account, now), 3)
})

test('re-checkin keeps credit and streak recorded earlier the same day', async () => {
  const config = { autoCheckin: true }
  const day = beijingDay()
  const accounts = [{
    id: 'a1', nickname: 'A1',
    checkin: { day, outcome: 'claimed', credit: 400, streak: 5, at: Date.now() - 60000 },
    checkinHistory: [{ day, outcome: 'claimed', credit: 400, streak: 5 }],
  }]
  const mgr = createCheckinManager({
    getConfig: () => config,
    getAccounts: () => accounts,
    // 上游对重复签到只返回 already，没有奖励和连签字段
    checkinAccount: async () => ({ outcome: 'already' }),
    refreshCreditsForAccount: async () => {},
    saveAccounts: () => {},
    log: () => {},
  })
  const res = await mgr.runAll({ manual: true, accountId: 'a1', force: true })
  assert.equal(res.success, 1)
  assert.equal(accounts[0].checkin.credit, 400)
  assert.equal(accounts[0].checkin.streak, 5)
  assert.equal(accounts[0].checkinHistory[0].credit, 400)
  assert.match(summarizeCheckin(accounts, true), /已签 1 个 \+400/)
})

test('captcha with credit counts as claimed (shows credit, streak kept)', () => {
  const rec = normalizeCheckin({ outcome: 'captcha', credit: 10 })
  assert.equal(rec.outcome, 'claimed')
  assert.equal(rec.credit, 10)
  const day = beijingDay()
  assert.match(checkinShort({ day, ...rec }), /今日已签 \+10/)
  assert.equal(checkinStreak({ checkin: { day, ...rec } }), 1)
})

test('captcha without credit stays ineligible', () => {
  assert.equal(normalizeCheckin({ outcome: 'captcha' }).outcome, 'ineligible')
})

test('checkin until is passed through and due() waits for it', async () => {
  const day = beijingDay()
  const until = Date.now() + 3600 * 1000
  const accounts = [{ id: 'a1', checkin: { day, outcome: 'failed', message: 'blocked for security', until, at: Date.now() - 31 * 60 * 1000 } }]
  let calls = 0
  const mgr = createCheckinManager({
    getConfig: () => ({ autoCheckin: true }), getAccounts: () => accounts,
    checkinAccount: async () => { calls += 1; return { outcome: 'done' } },
    refreshCreditsForAccount: async () => {}, saveAccounts: () => {}, log: () => {},
  })
  assert.equal(mgr.due(accounts[0]), false)
  await mgr.runAll()
  assert.equal(calls, 0)
  accounts[0].checkin.until = Date.now() - 1000
  assert.equal(mgr.due(accounts[0]), true)
})

test('failed record without at can retry same day', () => {
  const day = beijingDay()
  const accounts = [{ id: 'a1', checkin: { day, outcome: 'failed', message: 'x' } }]
  const mgr = createCheckinManager({
    getConfig: () => ({ autoCheckin: true }), getAccounts: () => accounts,
    checkinAccount: async () => ({ outcome: 'done' }),
    refreshCreditsForAccount: async () => {}, saveAccounts: () => {}, log: () => {},
  })
  assert.equal(mgr.due(accounts[0]), true)
})
