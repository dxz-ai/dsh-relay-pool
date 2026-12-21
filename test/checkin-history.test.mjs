import test from 'node:test'
import assert from 'node:assert/strict'
import { createCheckinManager, checkinStreak, checkinHistoryText, beijingDay } from '../lib/checkin.js'

const day = (offset) => beijingDay(Date.now() - offset * 86400000)

test('checkinStreak counts consecutive signed days and history text summarises last 7 days', () => {
  const account = {
    checkinHistory: [
      { day: day(0), outcome: 'claimed', credit: 100, streak: 4 },
      { day: day(1), outcome: 'done' },
      { day: day(2), outcome: 'failed', message: 'boom' },
      { day: day(3), outcome: 'done' },
    ],
  }
  assert.equal(checkinStreak(account), 4)
  const text = checkinHistoryText(account)
  assert.match(text, /近7天：已签 3 天/)
  assert.match(text, /失败 1 天/)
  assert.match(text, /未签 3 天/)
})

test('checkinStreak continues from yesterday if today is not signed yet', () => {
  const account = {
    checkinHistory: [
      { day: day(1), outcome: 'claimed' },
      { day: day(2), outcome: 'claimed' },
    ],
  }
  assert.equal(checkinStreak(account), 2)
})

test('checkin manager appends history record for today and replaces same-day entry', async () => {
  const config = { autoCheckin: true }
  const accounts = [{ id: 'a1', nickname: 'A1', checkinHistory: [{ day: day(1), outcome: 'done' }], checkin: { day: day(1), outcome: 'done' } }]
  let calls = 0
  const mgr = createCheckinManager({
    getConfig: () => config,
    getAccounts: () => accounts,
    checkinAccount: async () => { calls += 1; return { outcome: 'claimed', credit: 200, streak: 2 } },
    refreshCreditsForAccount: async () => {},
    saveAccounts: () => {},
    log: () => {},
  })
  const res = await mgr.runAll({ manual: true })
  assert.equal(res.success, 1)
  assert.equal(calls, 1)
  assert.equal(accounts[0].checkinHistory.length, 2)
  assert.equal(accounts[0].checkinHistory[0].day, day(0))
  assert.equal(accounts[0].checkinHistory[0].credit, 200)
  assert.equal(checkinStreak(accounts[0]), 2)
})
