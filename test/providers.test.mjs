import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { createWorkBuddyRelay } from '../lib/workbuddy.js'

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

function chat(port, key, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(
      { host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
      },
    )
    req.on('error', reject)
    req.end(data)
  })
}

const sseBody = (content = 'hi') =>
  `data: ${JSON.stringify({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] })}\n\n` +
  `data: ${JSON.stringify({ id: 'c1', model: 'm', choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } })}\n\n` +
  'data: [DONE]\n\n'

async function setup(t, accounts, fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-'))
  const port = await freePort()
  const key = 'wb-test-key-1234567890'
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, apiKey: key, distribution: 'round-robin', autoCheckin: false, maxConcurrency: 3 }))
  fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify({ version: 2, accounts }))
  const realFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  const relay = createWorkBuddyRelay({ provider: 'workbuddy', dir })
  await relay.start()
  t.after(() => {
    relay.stop()
    globalThis.fetch = realFetch
  })
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'credential.json'), 'utf8')).accounts
  return { port, key, relay, saved }
}

const account = (id, token, refresh = `r-${id}`) => ({
  id, nickname: id, addedAt: 1,
  credential: { access_token: token, refresh_token: refresh, expires_at: String(Date.now() + 3600 * 1000), user_id: id, domain: 'workbuddy.cn' },
})

test('workbuddy: omitted stream returns JSON (OpenAI default)', async (t) => {
  const { port, key } = await setup(t, [account('a1', 'tok-1')], async (url) => {
    const u = String(url)
    if (u.includes('/chat/completions')) return new Response(sseBody(), { headers: { 'content-type': 'text/event-stream' } })
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  })
  const res = await chat(port, key, { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /application\/json/)
  const body = JSON.parse(res.text)
  assert.equal(body.choices[0].message.content, 'hi')
  assert.equal(body.usage.total_tokens, 5)
})

test('workbuddy: explicit stream:true still returns SSE', async (t) => {
  const { port, key } = await setup(t, [account('a1', 'tok-1')], async (url) => {
    if (String(url).includes('/chat/completions')) return new Response(sseBody(), { headers: { 'content-type': 'text/event-stream' } })
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  })
  const res = await chat(port, key, { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /text\/event-stream/)
  assert.match(res.text, /"content":"hi"/)
})

test('workbuddy: 401 -> refresh -> 429 cools down instead of marking login dead', async (t) => {
  let chatCalls = 0
  let refreshSignal = null
  const { port, key, saved } = await setup(t, [account('a1', 'tok-old')], async (url, init) => {
    const u = String(url)
    if (u.includes('/auth/token/refresh')) {
      refreshSignal = init?.signal
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'tok-new', refreshToken: 'r-new', expiresAt: Date.now() + 3600 * 1000 } }), { headers: { 'content-type': 'application/json' } })
    }
    if (u.includes('/chat/completions')) {
      chatCalls += 1
      if (chatCalls === 1) return new Response(JSON.stringify({ code: 401, msg: 'token expired' }), { status: 401, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({ error: { message: 'too many requests' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '5' } })
    }
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  })
  const res = await chat(port, key, { model: 'm', stream: false, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(res.status, 429)
  assert.ok(refreshSignal, 'refresh fetch should carry a timeout signal')
  const a = saved()[0]
  assert.match(a.error, /限流/)
  assert.equal(a.deadUntil || 0, 0)
  const cool = a.cooldownUntil - Date.now()
  // 限流冷却按 backoffCooldown（下限 60 秒）而不是 30 分钟的登录失效冻结。
  assert.ok(cool > 0 && cool <= 65000, `cooldown should be ~60s, got ${cool}`)
})

test('workbuddy: accounts sharing a refresh_token both get the new credential', async (t) => {
  let refreshCalls = 0
  const { port, key, saved } = await setup(t, [account('a1', 'tok-old', 'shared-r'), account('a2', 'tok-old', 'shared-r')], async (url, init) => {
    const u = String(url)
    if (u.includes('/auth/token/refresh')) {
      refreshCalls += 1
      await new Promise((r) => setTimeout(r, 30))
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'tok-new', refreshToken: 'shared-r2', expiresAt: Date.now() + 3600 * 1000 } }), { headers: { 'content-type': 'application/json' } })
    }
    if (u.includes('/chat/completions')) {
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '')
      if (auth.includes('tok-new')) return new Response(sseBody('ok'), { headers: { 'content-type': 'text/event-stream' } })
      return new Response(JSON.stringify({ code: 401, msg: 'expired' }), { status: 401, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  })
  const body = { model: 'm', stream: false, messages: [{ role: 'user', content: 'hi' }] }
  const [r1, r2] = await Promise.all([chat(port, key, body), chat(port, key, body)])
  assert.equal(r1.status, 200, r1.text)
  assert.equal(r2.status, 200, r2.text)
  assert.equal(refreshCalls, 1)
  for (const a of saved()) assert.equal(a.credential.access_token, 'tok-new')
})

test('workbuddy: blocked-for-security checkin keeps its until and will not retry before then', async (t) => {
  const { relay, saved } = await setup(t, [account('a1', 'tok-1')], async (url) => {
    const u = String(url)
    if (u.includes('checkin-activity-status')) return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false } }), { headers: { 'content-type': 'application/json' } })
    if (u.includes('daily-checkin')) return new Response(JSON.stringify({ code: 1005, msg: 'blocked for security' }), { headers: { 'content-type': 'application/json' } })
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  })
  const res = await relay.runCheckin('a1', {})
  assert.equal(res.failed, 1)
  const rec = saved()[0].checkin
  assert.equal(rec.outcome, 'failed')
  assert.equal(rec.message, 'blocked for security')
  // workbuddy.checkinRefused 算出的 until 应该被 checkin.js 透传、被 due() 消费
  assert.ok(Number(rec.until) > Date.now(), 'until should be in the future')
  const { createCheckinManager } = await import('../lib/checkin.js')
  const acct = saved()[0]
  const mgr = createCheckinManager({ getConfig: () => ({ autoCheckin: false }), getAccounts: () => [acct], checkinAccount: async () => ({}) })
  assert.equal(mgr.due(acct, Date.now() + 31 * 60 * 1000), false, 'no retry 30 min later, before until')
  assert.equal(mgr.due(acct, Number(rec.until) + 1), true, 'retry after until passes')
})
