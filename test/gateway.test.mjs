import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { createGateway } from '../lib/gateway.js'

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

function post(port, pathname, headers, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } },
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

function get(port, pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', agent: false, headers }, (res) => {
      let text = ''
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('gateway accepts Anthropic x-api-key on /v1/messages and /v1/models', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'))
  const relayPort = await freePort()
  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'c1', model: 'm1', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }))
      }
    })
  })
  await new Promise((r) => upstream.listen(relayPort, '127.0.0.1', r))
  const relay = {
    accessInfo: () => ({ baseURL: `http://127.0.0.1:${relayPort}/v1`, apiKey: 'up-key', models: ['m1'] }),
    uiState: () => ({ statsAccounts: '1 / 1', hasAccounts: true, modelCount: '1' }),
  }
  const port = await freePort()
  const gw = createGateway({ dir, port, providers: [{ id: 'fake', name: 'Fake', relay }] })
  await gw.start()
  t.after(() => { gw.stop(); upstream.close() })
  const key = gw.accessInfo().apiKey
  const body = { model: 'fake/m1', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }

  const withXApiKey = await post(port, '/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body)
  assert.equal(withXApiKey.status, 200, withXApiKey.text)
  assert.equal(JSON.parse(withXApiKey.text).type, 'message')

  const withBearer = await post(port, '/v1/messages', { authorization: `Bearer ${key}` }, body)
  assert.equal(withBearer.status, 200)

  const noKey = await post(port, '/v1/messages', {}, body)
  assert.equal(noKey.status, 401)

  const models = await get(port, '/v1/models', { 'x-api-key': key })
  assert.equal(models.status, 200)
  assert.equal(JSON.parse(models.text).data[0].id, 'fake/m1')
})

test('gateway streaming /v1/messages forwards include_usage and reports input_tokens', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw2-'))
  const relayPort = await freePort()
  let forwarded = null
  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      forwarded = JSON.parse(raw || '{}')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'c1', model: 'm1', choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => upstream.listen(relayPort, '127.0.0.1', r))
  const relay = {
    accessInfo: () => ({ baseURL: `http://127.0.0.1:${relayPort}/v1`, apiKey: 'up-key', models: ['m1'] }),
    uiState: () => ({ statsAccounts: '1 / 1', hasAccounts: true, modelCount: '1' }),
  }
  const port = await freePort()
  const gw = createGateway({ dir, port, providers: [{ id: 'fake', name: 'Fake', relay }] })
  await gw.start()
  t.after(() => { gw.stop(); upstream.close() })
  const key = gw.accessInfo().apiKey
  const res = await post(port, '/v1/messages', { authorization: `Bearer ${key}` }, { model: 'fake/m1', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hello' }] })
  assert.equal(res.status, 200)
  assert.equal(forwarded.stream_options?.include_usage, true)
  const events = res.text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
  const delta = events.find((e) => e.type === 'message_delta')
  assert.equal(delta.usage.input_tokens, 11)
  assert.equal(delta.usage.output_tokens, 7)
})

test('gateway falls back to the next model when the primary is unavailable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwfb-'))
  const mkUpstream = async (handler) => {
    const port = await freePort()
    const srv = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => handler(JSON.parse(raw || '{}'), res))
    })
    await new Promise((r) => srv.listen(port, '127.0.0.1', r))
    return { port, srv }
  }
  let aStatus = 429
  const a = await mkUpstream((body, res) => {
    res.writeHead(aStatus, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: aStatus === 429 ? 'quota exhausted' : 'bad parameter' } }))
  })
  const b = await mkUpstream((body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'c1', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'from-b' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
  })
  const relay = (port, models) => ({
    accessInfo: () => ({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'k', models }),
    uiState: () => ({ statsAccounts: '1 / 1', hasAccounts: true, modelCount: String(models.length) }),
  })
  const port = await freePort()
  const gw = createGateway({ dir, port, providers: [{ id: 'a', name: 'A', relay: relay(a.port, ['m1']) }, { id: 'b', name: 'B', relay: relay(b.port, ['m2']) }] })
  await gw.start()
  t.after(() => { gw.stop(); a.srv.close(); b.srv.close() })
  const key = gw.accessInfo().apiKey

  const saved = gw.setFallback('a/m1', 'b/m2')
  assert.equal(saved.ok, true)
  assert.deepEqual(gw.fallbacks(), [{ model: 'a/m1', targets: ['b/m2'] }])

  const res = await post(port, '/v1/chat/completions', { authorization: `Bearer ${key}` }, { model: 'a/m1', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.text).choices[0].message.content, 'from-b')
  assert.equal(res.headers['x-relay-model'], 'b/m2')
  assert.equal(res.headers['x-relay-fallback-from'], 'a/m1')

  // 请求本身有问题（400 bad parameter）不触发回退
  aStatus = 400
  const bad = await post(port, '/v1/chat/completions', { authorization: `Bearer ${key}` }, { model: 'a/m1', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(bad.status, 400)

  const removed = gw.removeFallback('a/m1')
  assert.equal(removed.ok, true)
  assert.equal(gw.fallbacks().length, 0)
})

test('gateway /health requires the api key', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwh-'))
  const port = await freePort()
  const relay = {
    accessInfo: () => ({ baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', models: ['m1'] }),
    uiState: () => ({ statsAccounts: '1 / 1', hasAccounts: true, modelCount: '1' }),
  }
  const gw = createGateway({ dir, port, providers: [{ id: 'fake', name: 'Fake', relay }] })
  await gw.start()
  t.after(() => gw.stop())
  const key = gw.accessInfo().apiKey
  const anon = await get(port, '/health', {})
  assert.equal(anon.status, 401)
  const authed = await get(port, '/health', { authorization: `Bearer ${key}` })
  assert.equal(authed.status, 200)
  assert.equal(JSON.parse(authed.text).ok, true)
})
