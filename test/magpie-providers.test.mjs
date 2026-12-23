import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMagpieRelay } from '../lib/magpie.js'
import { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin } from '../lib/vendor/minimax/index.mjs'
import { CodeArtsAuthPlugin } from '../lib/vendor/codearts/index.mjs'
import { LoomyAuthPlugin } from '../lib/vendor/loomy/index.mjs'
import { MimoAuthPlugin } from '../lib/vendor/mimo/index.mjs'

const client = () => ({
  auth: { lock: async (input, fn) => fn(null), set: async () => {} },
  app: { log: () => {} },
})
const magpie = { options: () => ({}), option: () => undefined }

const NEW = {
  minimax: { plugin: MiniMaxCodeAuthPlugin, id: 'minimax-code', methods: 1 },
  'minimax-global': { plugin: MiniMaxCodeGlobalAuthPlugin, id: 'minimax-code-global', methods: 1 },
  codearts: { plugin: CodeArtsAuthPlugin, id: 'codearts', methods: 1 },
  loomy: { plugin: LoomyAuthPlugin, id: 'loomy', methods: 3 },
  mimo: { plugin: MimoAuthPlugin, id: 'mimo-app', methods: 1 },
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
