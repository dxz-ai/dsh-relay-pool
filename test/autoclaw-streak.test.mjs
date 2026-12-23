import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAutoclawRelay } from '../lib/autoclaw.js'
import { beijingDay } from '../lib/checkin.js'

test('autoclaw account rows show the real check-in streak', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-streak-'))
  const day = beijingDay()
  const yesterday = new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10)
  fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify({
    version: 2,
    accounts: [{
      id: 'ac1', nickname: 'AC号',
      credential: { access_token: 'tok' },
      checkin: { day, outcome: 'claimed', credit: 100, streak: 3 },
      checkinHistory: [
        { day, outcome: 'claimed', credit: 100, streak: 3 },
        { day: yesterday, outcome: 'claimed', credit: 100 },
      ],
    }],
  }))
  const relay = createAutoclawRelay({ dir, port: 0, provider: 'autoclaw-cn' })
  const row = relay.accountRows()[0]
  assert.match(row.checkinStreakText, /已连续签到 3 天/)
  assert.match(row.trailing, /连签 3 天/)
})
