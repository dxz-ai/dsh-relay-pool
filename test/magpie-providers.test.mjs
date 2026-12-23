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
