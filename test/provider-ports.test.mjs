// 默认端口必须是连续的 18765–18776，避免删供应商后留下跳空。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-ports-'))
process.env.DSH_HOME = tmp
const { PROVIDERS } = await import('../lib/index.js')
const { DEFS } = await import('../lib/magpie.js')
const { createAutoclawRelay } = await import('../lib/autoclaw.js')

test('default ports: 12 providers contiguous from 18765', () => {
  assert.equal(PROVIDERS.length, 12)
  assert.deepEqual(PROVIDERS.map((p) => p.port), PROVIDERS.map((_, i) => 18765 + i))
})

test('magpie DEFS ports match PROVIDERS', () => {
  const magpieIds = ['zcode', 'trae-cn', 'trae-global', 'raccoon', 'minimax', 'minimax-global', 'codearts', 'loomy']
  for (const id of magpieIds) {
    const meta = PROVIDERS.find((p) => p.id === id)
    assert.ok(meta, id)
    assert.equal(DEFS[id]?.port, meta.port, id)
  }
})

test('autoclaw default ports are the renumbered ones', () => {
  for (const [provider, expected] of [['autoclaw-cn', 18767], ['autoclaw', 18768]]) {
    const dir = path.join(tmp, provider)
    createAutoclawRelay({ dir, provider })
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
    assert.equal(cfg.port, expected, provider)
  }
})
