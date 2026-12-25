import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// index.js reads DSH_HOME at module load: point it at a temp dir before importing.
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'relaypool-idx-test-'))

test('panel provider action ignores prototype keys (constructor / __proto__)', async () => {
  const { registerUi } = await import('../lib/index.js')
  let panel = null
  // registerUi() only defines the dshGo panel — it does not start any relay.
  registerUi({ dshGo: { panel(id, def) { panel = def } } })
  assert.ok(panel, 'panel defined')
  panel.actions.provider(null, { value: 'constructor' })
  // snapshot remains usable (before the fix this threw relay.uiState is not a function)
  assert.doesNotThrow(() => {
    const stop = panel.data(null, () => {})
    stop?.()
  })
  panel.actions.providerMore(null, { value: '__proto__' })
  assert.doesNotThrow(() => {
    const stop = panel.data(null, () => {})
    stop?.()
  })
})

test('panel has a feedback button that opens the GitHub Issues page', async () => {
  const { registerUi } = await import('../lib/index.js')
  let panel = null
  registerUi({ dshGo: { panel(id, def) { panel = def } } })
  const res = panel.actions.feedback(null, { locale: 'zh' })
  assert.equal(res.link, 'https://github.com/dxz-ai/dsh-relay-pool/issues/new/choose')
  const tree = panel.view(null, { locale: 'zh' })
  assert.match(JSON.stringify(tree), /去 GitHub Issues 反馈/)
})
