import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createAutoclawRelay } from '../lib/autoclaw.js'

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
    s.on('error', reject)
  })
}

test('autoclaw: a second oauthStart cancels the first attempt so its timeout cannot clobber the new login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-oauth-'))
  const port = await freePort()
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, apiKey: 'ac-test-key-1234567890', autoCheckin: false, maxConcurrency: 3 }))
  const realFetch = globalThis.fetch
  let n = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('oauth-url')) {
      n += 1
      return new Response(JSON.stringify({ code: 0, data: { oauth_url: `https://auth.example/?state=state${n}` } }), { headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { headers: { 'content-type': 'application/json' } })
  }
  // 只把第一次 5 分钟超时缩到 50ms，第二次保留原值，否则两个定时器几乎同时到点分不清是谁写的状态。
  const realSetTimeout = globalThis.setTimeout
  let shortened = 0
  globalThis.setTimeout = (fn, ms, ...a) => {
    if (ms >= 5 * 60 * 1000 && shortened === 0) {
      shortened += 1
      return realSetTimeout(fn, 50, ...a)
    }
    return realSetTimeout(fn, ms, ...a)
  }
  const relay = createAutoclawRelay({ provider: 'autoclaw', dir })
  await relay.start()
  t.after(() => {
    relay.stop()
    globalThis.fetch = realFetch
    globalThis.setTimeout = realSetTimeout
  })
  assert.equal((await relay.oauthStart('google')).ok, true)
  assert.equal((await relay.oauthStart('google')).ok, true)
  assert.equal(relay.uiState().statusText, '等待网页授权')
  await new Promise((r) => realSetTimeout(r, 150))
  assert.equal(relay.uiState().statusText, '等待网页授权')
})
