// 统一入口网关：对外只暴露一个地址和 Key，按「供应商/模型」路由到各供应商本机 relay。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { anthropicRequestToOpenai, openaiToAnthropicMessage, pipeOpenaiToAnthropicStream } from './anthropic-bridge.js'
import { writeChunk } from './limits.js'

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) }
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  if (left.length === 0 || left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function sendAnthropicError(res, status, type, message) {
  const body = JSON.stringify({ type: 'error', error: { type, message } })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function sendAnthropicMessageAsSse(res, message) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  send('message_start', {
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, stop_sequence: null },
  })
  const content = Array.isArray(message.content) ? message.content : []
  content.forEach((block, index) => {
    if (block.type === 'tool_use') {
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) } })
    } else if (block.type === 'thinking') {
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      if (block.thinking) send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } })
    } else {
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      if (block.text) send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
    }
    send('content_block_stop', { type: 'content_block_stop', index })
  })
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: message.stop_reason || 'end_turn', stop_sequence: null },
    usage: {
      ...(message.usage?.input_tokens ? { input_tokens: message.usage.input_tokens } : {}),
      output_tokens: message.usage?.output_tokens || 0,
    },
  })
  send('message_stop', { type: 'message_stop' })
  res.end()
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    let done = false
    const chunks = []
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        chunks.length = 0
        reject(new Error('body too large'))
        // 不再 destroy socket：把剩余请求体排掉，让上层能把 400 正常写回客户端。
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

export function createGateway(options = {}) {
  const dir = options.dir
  ensureDir(dir)
  const configFile = path.join(dir, 'config.json')
  const logFile = path.join(dir, 'gateway.log')
  let config = readJson(configFile, null)
  if (!config || typeof config !== 'object') config = {}
  if (typeof config.apiKey !== 'string' || config.apiKey.length < 16) {
    config.apiKey = `gw-${crypto.randomBytes(18).toString('hex')}`
  }
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
    config.port = Number(options.port) || 18760
  }
  if (!config.aliases || typeof config.aliases !== 'object' || Array.isArray(config.aliases)) config.aliases = {}
  writeJson(configFile, config)

  const providers = (Array.isArray(options.providers) ? options.providers : [])
    .filter((p) => p && typeof p.id === 'string' && p.relay)
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  let server = null
  let port = 0
  let lastError = ''

  function log(line) {
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }) } catch {}
  }

  function providerUsable(p) {
    let st = null
    try { st = p.relay.uiState() } catch { st = null }
    if (!st) return true
    const match = String(st.statsAccounts || '').match(/\d+/)
    if (match) return Number(match[0]) > 0
    if (st.hasAccounts === false) return false
    return true
  }

  function modelIndex() {
    const list = []
    const byFull = new Map()
    const byBare = new Map()
    for (const p of providers) {
      let info
      try { info = p.relay.accessInfo() } catch { info = null }
      if (!providerUsable(p)) continue
      const models = Array.isArray(info?.models) ? info.models : []
      for (const name of models) {
        if (typeof name !== 'string' || !name) continue
        const id = `${p.id}/${name}`
        if (byFull.has(id)) continue
        byFull.set(id, { provider: p, model: name })
        const arr = byBare.get(name) || []
        if (!arr.some((x) => x.provider.id === p.id)) arr.push({ provider: p, model: name })
        byBare.set(name, arr)
        list.push({ id, object: 'model', created: 0, owned_by: p.id, provider: p.id, name })
      }
    }
    const aliases = config.aliases && typeof config.aliases === 'object' ? Object.entries(config.aliases) : []
    for (const [alias, target] of aliases) {
      if (!alias || typeof target !== 'string' || !target) continue
      const targetProvider = target.includes('/') ? target.slice(0, target.indexOf('/')) : ''
      if (!list.some((m) => m.id === alias)) {
        list.push({
          id: alias,
          object: 'model',
          created: 0,
          owned_by: targetProvider || 'alias',
          provider: targetProvider || 'alias',
          name: target,
          alias_of: target,
        })
      }
    }
    return { list, byFull, byBare }
  }

  function resolveModel(raw) {
    let model = String(raw || '')
    if (!model) return null
    const aliases = config.aliases && typeof config.aliases === 'object' ? config.aliases : {}
    if (typeof aliases[model] === 'string' && aliases[model] && aliases[model] !== model) {
      model = aliases[model]
    }
    const slash = model.indexOf('/')
    if (slash > 0) {
      const pid = model.slice(0, slash)
      const rest = model.slice(slash + 1)
      if (providerMap.has(pid) && rest) return { provider: providerMap.get(pid), model: rest }
    }
    const index = modelIndex()
    const matches = index.byBare.get(model) || []
    if (matches.length === 1) return matches[0]
    return null
  }

  function checkAuth(req) {
    const header = String(req.headers.authorization || '')
    const bearer = header.replace(/^Bearer\s+/i, '').trim()
    // Anthropic 客户端（官方 SDK / Claude Code / DSH Anthropic 渠道）走 x-api-key。
    const fromHeader = String(req.headers['x-api-key'] || '').trim()
    return safeEqual(bearer, config.apiKey) || safeEqual(fromHeader, config.apiKey)
  }

  function health() {
    const list = modelIndex().list
    const states = providers.map((p) => {
      let st = {}
      try { st = p.relay.uiState() || {} } catch { st = {} }
      return {
        id: p.id,
        name: p.name || p.id,
        status: st.statusText || '',
        usable: st.statsAccounts || '',
        models: st.modelCount || '0',
        loggedIn: st.hasAccounts === true,
      }
    })
    return { ok: true, port: port || config.port, models: list.length, providers: states }
  }

  async function handleChat(req, res) {
    let raw
    try { raw = await readBody(req) } catch (error) {
      return sendJson(res, 400, { error: { message: `invalid request body: ${error.message}`, type: 'invalid_request_error' } })
    }
    let body
    try { body = JSON.parse(raw) } catch (error) {
      return sendJson(res, 400, { error: { message: `invalid JSON body: ${error.message}`, type: 'invalid_request_error' } })
    }
    const resolved = resolveModel(body?.model)
    if (!resolved) {
      const sample = modelIndex().list.slice(0, 3).map((m) => m.id).join('、') || 'workbuddy/<模型>'
      return sendJson(res, 404, {
        error: {
          message: `未知模型 ${String(body?.model || '')}；请使用「供应商/模型」格式，例如 ${sample}`,
          type: 'invalid_request_error',
        },
      })
    }
    let info
    try { info = resolved.provider.relay.accessInfo() } catch { info = null }
    if (!info?.baseURL || !info?.apiKey) {
      return sendJson(res, 502, { error: { message: `${resolved.provider.name || resolved.provider.id} 网关信息不可用`, type: 'upstream_error' } })
    }
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const upstreamUrl = `${String(info.baseURL).replace(/\/+$/, '')}/chat/completions`
    const forwarded = { ...body, model: resolved.model }
    let upstream
    try {
      upstream = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${info.apiKey}`,
          'content-type': 'application/json',
          accept: String(req.headers.accept || 'text/event-stream, application/json'),
        },
        body: JSON.stringify(forwarded),
        signal: controller.signal,
      })
    } catch (error) {
      log(`chat error provider=${resolved.provider.id} model=${resolved.model}: ${error?.message || error}`)
      return sendJson(res, 502, { error: { message: `${resolved.provider.name || resolved.provider.id}: ${error?.message || error}`, type: 'upstream_error' } })
    }
    const contentType = upstream.headers.get('content-type') || ''
    const headers = {}
    if (contentType) headers['content-type'] = contentType
    headers['cache-control'] = 'no-cache'
    res.writeHead(upstream.status, headers)
    if (!upstream.body) return res.end()
    try {
      for await (const chunk of upstream.body) {
        if (!(await writeChunk(res, chunk))) break
      }
      res.end()
    } catch {
      try { res.end() } catch {}
    }
  }

  async function handleMessages(req, res) {
    let raw
    try { raw = await readBody(req) } catch (error) {
      return sendAnthropicError(res, 400, 'invalid_request_error', `invalid request body: ${error.message}`)
    }
    let body
    try { body = JSON.parse(raw) } catch (error) {
      return sendAnthropicError(res, 400, 'invalid_request_error', `invalid JSON body: ${error.message}`)
    }
    const resolved = resolveModel(body?.model)
    if (!resolved) {
      const sample = modelIndex().list.slice(0, 3).map((m) => m.id).join('、') || 'workbuddy/<模型>'
      return sendAnthropicError(res, 404, 'not_found_error', `未知模型 ${String(body?.model || '')}；请使用「供应商/模型」格式，例如 ${sample}`)
    }
    let info
    try { info = resolved.provider.relay.accessInfo() } catch { info = null }
    if (!info?.baseURL || !info?.apiKey) {
      return sendAnthropicError(res, 502, 'api_error', `${resolved.provider.name || resolved.provider.id} 网关信息不可用`)
    }
    const openaiBody = anthropicRequestToOpenai(body)
    openaiBody.model = resolved.model
    const wantsStream = body?.stream === true
    openaiBody.stream = wantsStream
    if (wantsStream) {
      // 让上游在流末尾带 usage（prompt_tokens），Anthropic 客户端要靠它算上下文占用。
      openaiBody.stream_options = { ...(openaiBody.stream_options || {}), include_usage: true }
    }
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    let upstream
    try {
      upstream = await fetch(`${String(info.baseURL).replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${info.apiKey}`,
          'content-type': 'application/json',
          accept: wantsStream ? 'text/event-stream, application/json' : 'application/json',
        },
        body: JSON.stringify(openaiBody),
        signal: controller.signal,
      })
    } catch (error) {
      log(`messages error provider=${resolved.provider.id} model=${resolved.model}: ${error?.message || error}`)
      return sendAnthropicError(res, 502, 'api_error', `${resolved.provider.name || resolved.provider.id}: ${error?.message || error}`)
    }
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '')
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text)
        message = parsed.error?.message || parsed.message || parsed.msg || message
      } catch { /* keep text */ }
      const status = upstream.status
      const type = status === 401 || status === 403 ? 'authentication_error'
        : status === 429 ? 'rate_limit_error'
          : status === 529 ? 'overloaded_error'
            : status >= 500 ? 'api_error' : 'invalid_request_error'
      log(`messages failed status=${status} provider=${resolved.provider.id}: ${String(message).slice(0, 200)}`)
      return sendAnthropicError(res, status, type, `${resolved.provider.name || resolved.provider.id}: ${message || `HTTP ${status}`}`)
    }
    const contentType = String(upstream.headers.get('content-type') || '')
    if (wantsStream) {
      if (contentType.includes('text/event-stream')) {
        await pipeOpenaiToAnthropicStream(upstream, res, String(body.model || resolved.model))
        return
      }
      const text = await upstream.text().catch(() => '')
      try {
        const data = JSON.parse(text)
        sendAnthropicMessageAsSse(res, openaiToAnthropicMessage(data, String(body.model || resolved.model)))
      } catch (error) {
        sendAnthropicError(res, 502, 'api_error', `上游返回格式无法解析：${error?.message || error}`)
      }
      return
    }
    const text = await upstream.text().catch(() => '')
    try {
      const data = JSON.parse(text)
      return sendJson(res, 200, openaiToAnthropicMessage(data, String(body.model || resolved.model)))
    } catch (error) {
      return sendAnthropicError(res, 502, 'api_error', `上游返回格式无法解析：${error?.message || error}`)
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return sendJson(res, 200, health())
    }
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      if (!checkAuth(req)) return sendAnthropicError(res, 401, 'authentication_error', 'invalid api key')
      return handleMessages(req, res)
    }
    if (url.pathname.startsWith('/v1/')) {
      if (!checkAuth(req)) return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const index = modelIndex()
        return sendJson(res, 200, { object: 'list', data: index.list })
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return handleChat(req, res)
      return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
    }
    return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
  }

  function accessInfo() {
    const root = `http://127.0.0.1:${port || config.port}`
    const baseURL = `${root}/v1`
    const anthropicBaseURL = root
    const anthropicURL = `${root}/v1/messages`
    const apiKey = config.apiKey
    return {
      baseURL,
      anthropicBaseURL,
      anthropicURL,
      apiKey,
      text: JSON.stringify({ baseURL, anthropicBaseURL, anthropicURL, apiKey, modelFormat: '<provider>/<model>' }, null, 2),
    }
  }

  function aliases() {
    const map = config.aliases && typeof config.aliases === 'object' ? config.aliases : {}
    return Object.entries(map)
      .filter(([alias, target]) => alias && typeof target === 'string' && target)
      .map(([alias, target]) => ({ alias, target }))
      .sort((a, b) => a.alias.localeCompare(b.alias))
  }

  function setAlias(alias, target) {
    const a = String(alias || '').trim()
    const t = String(target || '').trim()
    if (!a || !t) return { ok: false, message: '别名和目标模型都不能为空' }
    if (a.length > 128 || t.length > 200) return { ok: false, message: '别名或目标模型太长' }
    if (!config.aliases || typeof config.aliases !== 'object' || Array.isArray(config.aliases)) config.aliases = {}
    config.aliases[a] = t
    writeJson(configFile, config)
    log(`alias ${a} -> ${t}`)
    return { ok: true, message: `已保存别名 ${a} → ${t}` }
  }

  function removeAlias(alias) {
    const a = String(alias || '').trim()
    if (!a || !config.aliases || !Object.hasOwn(config.aliases, a)) return { ok: false, message: '没有这个别名' }
    delete config.aliases[a]
    writeJson(configFile, config)
    log(`alias removed ${a}`)
    return { ok: true, message: `已删除别名 ${a}` }
  }

  function status() {
    return { running: !!server, port: port || config.port, lastError, aliases: aliases().length }
  }

  function start() {
    if (server) return Promise.resolve(port)
    return new Promise((resolve, reject) => {
      const candidate = config.port
      let tries = 0
      const attempt = () => {
        const s = http.createServer((req, res) => {
          handle(req, res).catch((error) => {
            lastError = error?.message || String(error)
            log(`handler error: ${lastError}`)
            try { sendJson(res, 500, { error: { message: lastError, type: 'server_error' } }) } catch {}
          })
        })
        s.once('error', (error) => {
          if (error?.code === 'EADDRINUSE' && tries < 8) {
            tries += 1
            setTimeout(attempt, 1000)
            return
          }
          lastError = error?.code === 'EADDRINUSE' ? `端口 ${candidate} 被占用，统一网关没有启动` : error?.message || String(error)
          log(`gateway listen failed: ${lastError}`)
          reject(error)
        })
        s.listen(candidate, '127.0.0.1', () => {
          server = s
          s.unref?.()
          port = candidate
          lastError = ''
          log(`gateway listening on 127.0.0.1:${port}`)
          resolve(port)
        })
      }
      attempt()
    })
  }

  function stop() {
    if (!server) return
    try { server.close() } catch {}
    server = null
    port = 0
  }

  return { start, stop, accessInfo, status, providers, aliases, setAlias, removeAlias }
}
