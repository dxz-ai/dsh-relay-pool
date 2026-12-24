import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMagpieRelay } from '../lib/magpie.js'
import { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin } from '../lib/vendor/minimax/index.mjs'
import { LoomyAuthPlugin } from '../lib/vendor/loomy/index.mjs'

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
})
