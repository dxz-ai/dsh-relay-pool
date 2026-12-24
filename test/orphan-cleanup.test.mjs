import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// index.js reads DSH_HOME at module load: point it at a temp dir before importing.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relaypool-orphan-test-'))
process.env.DSH_HOME = home
const root = path.join(home, '.relay-pool')
fs.mkdirSync(path.join(root, 'gateway'), { recursive: true })
fs.mkdirSync(path.join(root, 'oldprovider'), { recursive: true })
fs.writeFileSync(path.join(root, 'oldprovider', 'credential.json'), '{"accounts":[]}')
fs.writeFileSync(path.join(root, 'ui.json'), '{"provider":"workbuddy"}')

test('index.js removes data dirs of providers that no longer exist', async () => {
  await import('../lib/index.js')
  assert.equal(fs.existsSync(path.join(root, 'oldprovider')), false, 'orphan dir removed')
  assert.equal(fs.existsSync(path.join(root, 'gateway')), true, 'gateway kept')
  assert.equal(fs.existsSync(path.join(root, 'workbuddy')), true, 'known provider dir created')
  assert.equal(fs.existsSync(path.join(root, 'ui.json')), true, 'ui.json untouched')
})
