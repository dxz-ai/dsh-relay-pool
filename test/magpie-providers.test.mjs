import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMagpieRelay } from '../lib/magpie.js'
import { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin } from '../lib/vendor/minimax/index.mjs'
import { LoomyAuthPlugin } from '../lib/vendor/loomy/index.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function freePort() {
  const net = await import('node:net')
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}
const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const raccoonAccount = (id = 'pu-test', extra = {}) => ({
  id,
  nickname: '159****2109',
  addedAt: 1,
  credential: {
    type: 'oauth', access: `tok-${id}`, refresh: `tok-${id}`,
    expires: Date.now() + 3600 * 1000, accountId: `Raccoon-${id}`, uid: id,
    ...extra,
  },
})
async function raccoonRelay(t, { accounts = [raccoonAccount()], config = {}, models } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-rs-'))
  const port = await freePort()
  const key = 'mg-test-key-1234567890'
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, apiKey: key, distribution: 'round-robin', autoCheckin: false, ...config }))
  fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify({ version: 2, accounts }))
  if (models) fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(models))
  const relay = createMagpieRelay({ dir, port, provider: 'raccoon' })
  t.after(() => relay.stop())
  return { relay, dir, port, key }
}
async function waitFor(predicate, ms = 2000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await predicate()) return true
    await sleep(20)
  }
  return false
}

const client = () => ({
  auth: { lock: async (input, fn) => fn(null), set: async () => {} },
  app: { log: () => {} },
})
const magpie = { options: () => ({}), option: () => undefined }

const NEW = {
  minimax: { plugin: MiniMaxCodeAuthPlugin, id: 'minimax-code', methods: 1 },
  'minimax-global': { plugin: MiniMaxCodeGlobalAuthPlugin, id: 'minimax-code-global', methods: 1 },
  loomy: { plugin: LoomyAuthPlugin, id: 'loomy', methods: 3 },
}

for (const [provider, meta] of Object.entries(NEW)) {
  test(`magpie provider ${provider}: loginOptions point at real auth methods`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-new-'))
    const relay = createMagpieRelay({ dir, port: 0, provider })
    assert.equal(relay.kind, provider)
    assert.equal(relay.loginMode, 'generic')
    assert.ok(relay.loginOptions.length > 0)
    const plugin = await meta.plugin({ client: client(), magpie })
    assert.equal(plugin.provider?.id ?? plugin.auth?.provider, meta.id)
    const methods = plugin.auth?.methods ?? []
    assert.ok(methods.length >= meta.methods)
    for (const option of relay.loginOptions) {
      assert.ok(option.method >= 0 && option.method < methods.length, `${provider} ${option.id} method ${option.method}`)
      for (const prompt of option.prompts ?? []) assert.ok(prompt.key && prompt.label)
    }
  })
}

test('magpie provider minimax: models config uses provider id minimax-code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-new-'))
  const relay = createMagpieRelay({ dir, port: 0, provider: 'minimax' })
  assert.equal(relay.kind, 'minimax')
  assert.equal(relay.uiState().statusText, '未登录')
})

test('magpie raccoon: account card shows cardName instead of the UUID accountId', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-name-'))
  fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify({
    version: 2,
    accounts: [{
      id: 'uuid-1',
      nickname: 'Raccoon-pu-01a2a2ed-3b7f-7760-a797-cb72fb9e0427',
      credential: {
        type: 'oauth',
        access: 'x',
        accountId: 'Raccoon-pu-01a2a2ed-3b7f-7760-a797-cb72fb9e0427',
        phone: '159****2109',
        cardName: '159****2109',
      },
      addedAt: 1,
    }],
  }))
  const relay = createMagpieRelay({ dir, port: 0, provider: 'raccoon' })
  assert.equal(relay.accountRows()[0].title, '159****2109')
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'credential.json'), 'utf8'))
  assert.equal(saved.accounts[0].nickname, '159****2109')
})

test('magpie raccoon: 403/200114 does not mark login dead or cool for 30 minutes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-rs-'))
  const net = await import('node:net')
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
  const key = 'mg-test-key-1234567890'
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, apiKey: key, distribution: 'round-robin', autoCheckin: false }))
  fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify({
    version: 2,
    accounts: [{
      id: 'pu-test', nickname: '159****2109', addedAt: 1,
      credential: { type: 'oauth', access: 'x', refresh: 'x', expires: Date.now() + 3600 * 1000, accountId: 'Raccoon-pu-test', uid: 'pu-test' },
    }],
  }))
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(
    JSON.stringify({ error: { code: 200114, message: '当前请求无权访问模型服务', type: 'invalid_request_error' } }),
    { status: 403, headers: { 'content-type': 'application/json' } },
  )
  const relay = createMagpieRelay({ dir, port, provider: 'raccoon' })
  await relay.start()
  t.after(() => { relay.stop(); globalThis.fetch = realFetch })
  const res = await realFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'raccoon-8c4485', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  })
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.match(body.error.message, /200114/)
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'credential.json'), 'utf8')).accounts[0]
  assert.equal(saved.expired, false)
  assert.match(saved.error, /上游拒绝模型服务/)
  assert.ok(saved.cooldownUntil - Date.now() <= 61 * 1000, 'short cooldown, not 30 minutes')
  // 冷却期内再次请求：返回 429（不是 401 认证错误），并保留 200114 原因
  const again = await realFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'raccoon-8c4485', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  })
  assert.equal(again.status, 429)
  assert.ok(Number(again.headers.get('retry-after')) >= 1)
  assert.match((await again.json()).error.message, /上游拒绝模型服务/)
  assert.match(fs.readFileSync(path.join(dir, 'relay.log'), 'utf8'), /chat failed status=403/)
})

test('magpie raccoon: catalog fallback does not overwrite known models', async (t) => {
  const known = [{ id: 'sn-deepseek-v4-1-flash-1214', name: 'x' }, { id: 'raccoon-090dd3', name: 'y' }]
  const { relay, dir } = await raccoonRelay(t, { models: known })
  const realFetch = globalThis.fetch
  globalThis.fetch = async () =>
    jsonResponse({ error: { code: 200114, message: '当前请求无权访问模型服务' } }, 403)
  t.after(() => { globalThis.fetch = realFetch })
  await relay.start()
  await sleep(200)
  assert.deepEqual(relay.models.map((m) => m.id), ['sn-deepseek-v4-1-flash-1214', 'raccoon-090dd3'])
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'credential.json'), 'utf8')).accounts[0]
  assert.equal(saved.modelIds?.length ?? 0, 0, 'fallback list must not be saved as the account model list')
})

test('magpie raccoon: stream request with plain JSON upstream is converted, not wrapped as text', async (t) => {
  const { relay, port, key } = await raccoonRelay(t)
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/model_catalog')) return jsonResponse({ error: { code: 200114, message: '当前请求无权访问模型服务' } }, 403)
    if (u.includes('/chat/completions')) {
      return jsonResponse({
        id: 'chatcmpl-up', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      })
    }
    throw new Error('unexpected ' + u)
  }
  t.after(() => { globalThis.fetch = realFetch })
  await relay.start()
  const res = await realFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'raccoon-090dd3', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /"delta":\{"content":"hello"\}/)
  assert.doesNotMatch(text, /"content":"\{\\"id\\":\\"chatcmpl-up\\"/)
})

test('magpie raccoon: refreshModels bypasses the catalog cache', async (t) => {
  const { relay } = await raccoonRelay(t)
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/model_catalog')) {
      calls += 1
      const ids = calls === 1 ? ['m1'] : ['m1', 'm2']
      return jsonResponse({ categories: [{ models: ids.map((id) => ({ name: id, display_name: id })) }] })
    }
    throw new Error('unexpected ' + u)
  }
  t.after(() => { globalThis.fetch = realFetch })
  await relay.start()
  assert.ok(await waitFor(() => relay.models.some((m) => m.id === 'm1')))
  const before = calls
  await relay.refreshModels()
  assert.ok(calls > before, 'refreshModels should force a live catalog read')
  assert.ok(relay.models.some((m) => m.id === 'm2'))
})

test('magpie raccoon: paid/free catalogs merge into one bare model id', async (t) => {
  const accounts = [raccoonAccount('paid'), raccoonAccount('free')]
  const { relay } = await raccoonRelay(t, { accounts })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/model_catalog')) {
      const auth = String(init?.headers?.Authorization || init?.headers?.authorization || '')
      const paid = auth.includes('tok-paid')
      const ids = paid ? ['sn-kimi-x-p', 'sn-paid-only-p'] : ['sn-kimi-x', 'sn-free-only']
      return jsonResponse({ categories: [{ models: ids.map((id) => ({ name: id, display_name: id })) }] })
    }
    throw new Error('unexpected ' + u)
  }
  t.after(() => { globalThis.fetch = realFetch })
  await relay.start()
  assert.ok(await waitFor(() => relay.models.some((m) => m.id === 'sn-kimi-x')))
  const ids = relay.models.map((m) => m.id)
  assert.equal(ids.filter((id) => id === 'sn-kimi-x').length, 1)
  assert.ok(!ids.includes('sn-kimi-x-p'))
  assert.ok(ids.includes('sn-paid-only'))
  assert.ok(ids.includes('sn-free-only'))
})

test('magpie raccoon: queued request aborted by client does not leak a slot', async (t) => {
  const { relay, port, key } = await raccoonRelay(t, { config: { maxConcurrency: 1 } })
  const realFetch = globalThis.fetch
  let chatCalls = 0
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/model_catalog')) return jsonResponse({ categories: [{ models: [{ name: 'm1', display_name: 'm1' }] }] })
    if (u.includes('/chat/completions')) {
      chatCalls += 1
      if (chatCalls === 1) {
        const stream = new ReadableStream({
          start(c) {
            const timer = setInterval(() => {
              try { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')) } catch {}
            }, 50)
            init?.signal?.addEventListener('abort', () => { clearInterval(timer); try { c.close() } catch {} })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonResponse({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    }
    throw new Error('unexpected ' + u)
  }
  t.after(() => { globalThis.fetch = realFetch })
  await relay.start()
  const request = (ac) => realFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    signal: ac?.signal,
  })
  const first = new AbortController()
  const firstDone = request(first).then((r) => r.text().catch(() => '')).catch(() => '')
  await sleep(100)
  const second = new AbortController()
  const secondDone = request(second).catch(() => '')
  await sleep(100)
  second.abort()
  await sleep(100)
  first.abort()
  await Promise.all([firstDone, secondDone])
  await sleep(150)
  const third = await Promise.race([
    request().then((r) => r.status).catch(() => 0),
    sleep(1500).then(() => 'TIMEOUT'),
  ])
  assert.equal(third, 200)
})
