// JoyCode（京东云 JoyCoder）浏览器登录反代。
// 登录：打开 joycode.jd.com 登录页，回调到本机随机端口，拿到 pt_key。
// 对话：OpenAI Chat Completions 兼容（只暴露 adapterType=chat 的模型）。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createUsageMeter, usageTotal, formatCount, formatTokens, agoText } from './usage.js'
import { createSemaphore, backoffCooldown, retryAfterMs, mapLimit, writeChunk } from './limits.js'

const BASE = 'https://api-ai.jd.com'
const APPID = 'joycode_ide'
const SIGN_KEY = '0691a3f0b37b4a85aeb63ad0fc7db3ed'
const LOGIN_URL = 'https://joycode.jd.com/login/'
const LOGIN_TYPE = 'PIN_JD_CLOUD'
const IDE_VERSION = '0.7.0'
const TIMEOUT = 10 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000
const MODEL_QUOTA_RE = /quota|credit|余额|额度|积分|免费额度|exhaust|用尽|用完|上限/i
const MODEL_ERROR_RE = /model|模型|plan|套餐|function|not found|invalid/i

function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, '.relay-pool', 'joycode')
}
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) }
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}
function signQuery(functionId, extra = {}) {
  const merged = { ...extra, appid: APPID, functionId, t: Date.now() }
  const h = Object.keys(merged).sort().map((k) => merged[k]).filter((v) => v !== '' && v !== undefined && v !== null).join('&')
  const sign = crypto.createHmac('sha256', SIGN_KEY).update(h).digest('hex')
  return { ...merged, sign }
}
function gatewayUrl(functionId) {
  const u = new URL('/api', BASE)
  for (const [k, v] of Object.entries(signQuery(functionId))) u.searchParams.set(k, String(v))
  return u.toString()
}
function gatewayHeaders(credential) {
  return {
    ptkey: credential.ptKey,
    logintype: credential.loginType || LOGIN_TYPE,
    ...(credential.tenant ? { tenant: credential.tenant } : {}),
    'X-JoyCode-Caller': 'IDE',
    'X-JoyCode-IDE-Version': IDE_VERSION,
  }
}
function adapterProtocol(model) {
  let ext = model?.extJson
  if (typeof ext === 'string') { try { ext = JSON.parse(ext) } catch { ext = undefined } }
  const type = ext?.adapterType ?? model?.adapterType
  if (typeof type !== 'string') return 'chat'
  if (type === 'anthropic') return 'anthropic'
  if (type === 'openai-response' || type === 'openai-responses' || type === 'responses') return 'responses'
  return 'chat'
}
function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function accumulateSse(text) {
  const out = { content: '', reasoning: '', toolCalls: new Map(), finish: null, usage: null, id: '', model: '' }
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    let data
    try {
      data = JSON.parse(payload)
    } catch {
      continue
    }
    if (typeof data.id === 'string') out.id = data.id
    if (typeof data.model === 'string') out.model = data.model
    if (data.usage && typeof data.usage === 'object') out.usage = data.usage
    const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
    if (!choice) continue
    if (typeof choice.finish_reason === 'string') out.finish = choice.finish_reason
    const delta = choice.delta || {}
    if (typeof delta.content === 'string') out.content += delta.content
    if (typeof delta.reasoning_content === 'string') out.reasoning += delta.reasoning_content
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const index = Number.isInteger(call.index) ? call.index : 0
      let entry = out.toolCalls.get(index)
      if (!entry) {
        entry = { id: call.id || '', type: 'function', function: { name: '', arguments: '' } }
        out.toolCalls.set(index, entry)
      }
      if (typeof call.id === 'string' && call.id) entry.id = call.id
      if (typeof call.function?.name === 'string') entry.function.name += call.function.name
      if (typeof call.function?.arguments === 'string') entry.function.arguments += call.function.arguments
    }
  }
  return out
}

export function createJoyCodeRelay(options = {}) {
  const dir = options.dir || defaultDataDir()
  ensureDir(dir)
  const configFile = path.join(dir, 'config.json')
  const credentialFile = path.join(dir, 'credential.json')
  const modelsFile = path.join(dir, 'models.json')
  const logFile = path.join(dir, 'relay.log')

  let config = readJson(configFile, null)
  if (!config || typeof config !== 'object') config = {}
  if (!config.apiKey) config.apiKey = `wb-${crypto.randomBytes(12).toString('hex')}`
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) config.port = Number(options.port) || 18767
  if (!['priority', 'round-robin', 'balanced', 'sticky'].includes(config.distribution)) config.distribution = 'round-robin'
  if (!Number.isInteger(config.maxConcurrency) || config.maxConcurrency < 1 || config.maxConcurrency > 16) config.maxConcurrency = 3
  writeJson(configFile, config)

  let accounts = loadAccounts()
  let models = readJson(modelsFile, [])
  let server = null
  let port = 0
  let lastError = ''
  let loginServer = null
  let loginTimer = null
  let lastUsedId = ''
  // 粘住策略：对话 → 账号的绑定。
  const stickyBindings = new Map()

  const login = { status: 'idle', authUrl: '', error: '', startedAt: 0 }

  function log(line) {
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }) } catch {}
  }
  function loadAccounts() {
    const raw = readJson(credentialFile, null)
    if (!raw || !Array.isArray(raw.accounts)) return []
    return raw.accounts.filter((a) => a && a.credential && a.credential.ptKey).map((a) => ({
      id: a.id || a.credential.userId || crypto.createHash('sha1').update(a.credential.ptKey).digest('hex').slice(0, 16),
      nickname: a.nickname || a.credential.userName || 'JoyCode',
      credential: a.credential,
      addedAt: a.addedAt || Date.now(),
      lastUsed: Number(a.lastUsed) || 0,
      cooldownUntil: Number(a.cooldownUntil) || 0,
      disabled: a.disabled === true,
      requests: Number(a.requests) || 0,
      errors: Number(a.errors) || 0,
      tokens: Number(a.tokens) || 0,
      expired: a.expired === true,
      error: a.error || '',
      backoffLevel: Number(a.backoffLevel) || 0,
      modelIds: Array.isArray(a.modelIds) ? a.modelIds.filter((x) => typeof x === 'string') : [],
      modelCooldowns: a.modelCooldowns && typeof a.modelCooldowns === 'object' ? a.modelCooldowns : {},
    }))
  }
  function saveAccounts() { writeJson(credentialFile, { version: 2, accounts }) }

  function usableAccounts() {
    const now = Date.now()
    return accounts.filter((a) => !a.disabled && !a.expired && !(a.cooldownUntil > now))
  }
  function pickAccount(tried, conversationKey, model = '') {
    const now = Date.now()
    let candidates = usableAccounts().filter((a) => !tried.has(a.id))
    if (candidates.length === 0) return undefined
    if (model) {
      const modelOk = (a) => !(Number(a.modelCooldowns?.[model]) > now)
      const supported = (a) => !Array.isArray(a.modelIds) || a.modelIds.length === 0 || a.modelIds.includes(model)
      const filtered = candidates.filter((a) => modelOk(a) && supported(a))
      candidates = filtered.length > 0 ? filtered : candidates.filter(modelOk)
      // 所有剩余账号都在这个模型的冷却里就直接返回空，不再退回去硬打冷却中的号。
      if (candidates.length === 0) return undefined
    }
    const strategy = config.distribution
    if (strategy === 'sticky' && conversationKey) {
      const boundId = stickyBindings.get(String(conversationKey))
      let pinned = boundId ? candidates.find((a) => a.id === boundId) : undefined
      if (!pinned) {
        const busy = new Set(stickyBindings.values())
        const pool = candidates.filter((a) => !busy.has(a.id))
        const list = pool.length > 0 ? pool : candidates
        list.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
        pinned = list[0]
        stickyBindings.set(String(conversationKey), pinned.id)
        if (stickyBindings.size > 500) stickyBindings.delete(stickyBindings.keys().next().value)
      }
      pinned.lastUsed = Date.now()
      lastUsedId = pinned.id
      return pinned
    }
    if (strategy === 'priority') candidates.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0))
    else if (strategy === 'balanced') {
      const scored = candidates.map((a) => ({ a, score: (a.requests || 0) + Math.random() * 2 }))
      scored.sort((x, y) => x.score - y.score)
      candidates.length = 0
      candidates.push(...scored.map((x) => x.a))
    } else candidates.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
    const picked = candidates[0]
    picked.lastUsed = Date.now()
    lastUsedId = picked.id
    return picked
  }

  function addOrUpdateAccount(cred) {
    const id = cred.userId || crypto.createHash('sha1').update(cred.ptKey).digest('hex').slice(0, 16)
    const existing = accounts.find((a) => a.id === id || a.credential.userId === cred.userId)
    if (existing) {
      existing.credential = cred
      existing.nickname = cred.userName || existing.nickname
      existing.expired = false
      existing.cooldownUntil = 0
      existing.error = ''
      existing.modelCooldowns = {}
    } else {
      accounts.push({ id, nickname: cred.userName || 'JoyCode', credential: cred, addedAt: Date.now(), lastUsed: 0, cooldownUntil: 0, disabled: false, requests: 0, errors: 0, tokens: 0, expired: false, error: '', backoffLevel: 0, modelIds: [], modelCooldowns: {} })
    }
    saveAccounts()
  }

  function addTokens(account, usage) {
    const total = usageTotal(usage)
    if (!account || total <= 0) return
    account.tokens = (account.tokens || 0) + total
    saveAccounts()
  }

  async function callGateway(functionId, body, credential, timeout = 20000) {
    const response = await fetch(gatewayUrl(functionId), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', ...gatewayHeaders(credential) },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeout),
    })
    const json = await response.json().catch(() => null)
    return { response, json }
  }

  async function fetchModels() {
    const list = usableAccounts().length > 0 ? usableAccounts() : accounts.filter((a) => !a.expired && !a.disabled)
    if (list.length === 0) return 0
    const merged = new Map()
    let anySuccess = false
    await mapLimit(list, 4, async (account) => {
      try {
        const { response, json } = await callGateway('joycode_modelList', {}, account.credential)
        if (response.status === 401 || Number(json?.code) === 401) {
          account.expired = true
          account.error = '登录已失效，请重新登录'
          saveAccounts()
          return
        }
        const rawList = Array.isArray(json?.data) ? json.data : Array.isArray(json?.data?.list) ? json.data.list : []
        const ids = []
        for (const model of rawList) {
          if (typeof model?.chatApiModel !== 'string' || !model.chatApiModel) continue
          if (model.hidden || model.isHidden) continue
          const type = model.modelFunctionType
          if (type && !['ALL', 'chat', 'agent'].includes(type)) continue
          if (adapterProtocol(model) !== 'chat') continue
          ids.push(model.chatApiModel)
          const id = model.chatApiModel
          if (!merged.has(id)) merged.set(id, { id, name: model.label || id })
        }
        account.modelIds = [...new Set(ids)]
        account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {}
        if (ids.length > 0) anySuccess = true
      } catch (error) {
        log(`models error (${account.nickname}): ${error?.message || error}`)
      }
    })
    if (anySuccess && merged.size > 0) {
      models = [...merged.values()]
      writeJson(modelsFile, models)
      saveAccounts()
      log(`models updated: ${models.length}`)
    }
    return models.length
  }

  function loginStart() {
    if (login.status === 'waiting' && login.authUrl) return login.authUrl
    if (loginServer) { try { loginServer.close() } catch {} loginServer = null }
    if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
    login.status = 'starting'
    login.error = ''
    login.startedAt = Date.now()
    const authKey = crypto.randomBytes(16).toString('hex')
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://localhost')
          const q = u.searchParams
          if (q.get('authKey') !== authKey || Number(q.get('authPort')) !== s.address()?.port) {
            res.writeHead(404); return res.end()
          }
          const ptKey = q.get('pt_key')
          const loginType = q.get('loginType') || LOGIN_TYPE
          const tenant = q.get('tenant') || ''
          const finish = (ok, message) => {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px/1.6 system-ui;padding:40px"><h2>${ok ? 'JoyCode 登录成功 ✓' : 'JoyCode 登录失败'}</h2><p>${ok ? '可以回到 App 了，此页面会自动关闭。' : message}</p><script>setTimeout(()=>window.close(),2000)</script></body>`)
          }
          if (!ptKey) { finish(false, '登录页没有返回 pt_key'); return }
          callGateway('joycode_userInfo', {}, { ptKey, loginType, tenant }).then(({ response, json }) => {
            const user = json?.data
            if (response.ok && json && Number(json.code) === 0 && typeof user?.userId === 'string' && user.userId) {
              addOrUpdateAccount({ ptKey, loginType, tenant: user.tenant || tenant, userId: user.userId, userName: user.userName || user.userId, orgFullName: user.orgFullName || '' })
              finish(true, '')
              login.status = 'done'
              login.authUrl = ''
              closeLoginServer()
              log('login done')
              fetchModels().catch(() => {})
            } else {
              finish(false, '账号信息校验未通过，请重新登录')
              login.status = 'error'
              login.error = '账号信息校验未通过'
              closeLoginServer()
            }
          }).catch(() => {
            finish(false, '验证票据时网络请求失败，请重试')
            login.status = 'error'
            login.error = '网络错误'
            closeLoginServer()
          })
        } catch {
          res.writeHead(500); res.end()
        }
      })
      const closeLoginServer = () => {
        try { s.close() } catch {}
        if (loginServer === s) loginServer = null
        if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
      }
      s.once('error', (error) => { login.status = 'error'; login.error = error.message; reject(error) })
      s.listen(0, '127.0.0.1', () => {
        loginServer = s
        const p = s.address().port
        login.authUrl = `${LOGIN_URL}?ideAppName=JoyCode&fromIde=ide&redirect=0&authPort=${p}&authKey=${authKey}`
        login.status = 'waiting'
        loginTimer = setTimeout(() => {
          login.status = 'timeout'
          login.error = '登录超时（10 分钟），请重新开始'
          closeLoginServer()
        }, TIMEOUT)
        loginTimer.unref?.()
        log(`login waiting on 127.0.0.1:${p}`)
        resolve(login.authUrl)
      })
    })
  }

  const acquireSlot = createSemaphore(config.maxConcurrency)

  async function sendChat(account, body, signal) {
    const url = gatewayUrl('chat_completions')
    const payload = {
      ...body,
      userId: account.credential.userId,
      tenant: account.credential.tenant || '',
      orgFullName: account.credential.orgFullName || '',
      language: 'UNKNOWN',
    }
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', Accept: 'text/event-stream, application/json', ...gatewayHeaders(account.credential) },
      body: JSON.stringify(payload),
      signal,
    })
  }

  function prepareBody(input) {
    const body = input && typeof input === 'object' ? { ...input } : {}
    delete body.prompt_cache_key
    delete body.stream_options
    if (Array.isArray(body.messages)) {
      body.messages = body.messages.map((message) => {
        if (!message || typeof message !== 'object') return message
        const out = { ...message }
        if (out.role === 'developer') out.role = 'system'
        if (Array.isArray(out.content)) {
          const text = out.content
            .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : part && part.type === 'image_url' ? '' : ''))
            .filter(Boolean)
            .join('\n')
          if (text) out.content = text
        }
        return out
      })
    }
    return body
  }

  async function chat(req, res) {
    let body
    try { body = JSON.parse(await readBody(req)) } catch (error) {
      return sendJson(res, 400, { error: { message: `invalid request body: ${error.message}`, type: 'invalid_request_error' } })
    }
    if (!usableAccounts().length) {
      return sendJson(res, 401, { error: { message: 'JoyCode 没有可用账号，请打开反代池面板登录', type: 'authentication_error' } })
    }
    const conversationKey = String(
      body.prompt_cache_key ||
      body.user ||
      crypto.createHash('sha1').update(JSON.stringify(body.messages?.slice(0, 2) ?? [])).digest('hex'),
    )
    const prepared = prepareBody(body)
    const requestedModel = String(body.model || '')
    // OpenAI 协议默认 stream=false；只有客户端显式要流式才回 SSE。
    const wantsStream = prepared.stream === true
    const releaseSlot = await acquireSlot()
    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      releaseSlot()
    }
    res.once('close', releaseOnce)
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    const tried = new Set()
    let response, usedAccount
    let lastFailure = null
    const errorMessageOf = (text, status) => {
      let message = String(text || '').slice(0, 500)
      try { const parsed = JSON.parse(text); message = parsed.error?.message || parsed.message || parsed.msg || message } catch {}
      return message || `HTTP ${status}`
    }
    while (true) {
      const account = pickAccount(tried, conversationKey, requestedModel)
      if (!account) break
      tried.add(account.id)
      usedAccount = account
      try {
        response = await sendChat(account, prepared, controller.signal)
      } catch (error) {
        account.error = `网络错误：${error?.message || error}`
        account.errors = (account.errors || 0) + 1
        saveAccounts()
        continue
      }
      if (response.ok) {
        account.requests = (account.requests || 0) + 1
        account.error = ''
        account.backoffLevel = 0
        if (requestedModel && account.modelCooldowns) delete account.modelCooldowns[requestedModel]
        saveAccounts()
        break
      }
      account.errors = (account.errors || 0) + 1
      const text = await response.text().catch(() => '')
      const message = errorMessageOf(text, response.status)
      lastFailure = { status: response.status, message, text }
      if (response.status === 401 || response.status === 403) {
        account.expired = true
        account.error = '登录已失效，请重新登录'
        saveAccounts()
        continue
      }
      if (response.status === 429) {
        if (requestedModel && MODEL_QUOTA_RE.test(message)) {
          account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {}
          account.modelCooldowns[requestedModel] = Date.now() + Math.max(retryAfterMs(response.headers), RATE_LIMIT_COOLDOWN_MS)
          account.error = `模型 ${requestedModel} 额度用尽或受限`
          saveAccounts()
          continue
        }
        const wait = backoffCooldown(account, response.headers, RATE_LIMIT_COOLDOWN_MS)
        account.error = `被限流，冷却 ${Math.round(wait / 1000)} 秒`
        account.cooldownUntil = Date.now() + wait
        saveAccounts()
        continue
      }
      if (response.status >= 500) {
        account.error = `上游错误 HTTP ${response.status}`
        saveAccounts()
        continue
      }
      const retryableModel = response.status === 404 || response.status === 422 ||
        (response.status === 400 && MODEL_ERROR_RE.test(message))
      if (retryableModel) {
        account.error = `模型不可用：${String(message).slice(0, 80)}`
        saveAccounts()
        continue
      }
      break
    }
    if (!response) return sendJson(res, 502, { error: { message: '没有可用的 JoyCode 账号', type: 'upstream_error' } })
    if (!response.ok) {
      const failure = lastFailure || { status: response.status, message: `HTTP ${response.status}`, text: '' }
      log(`chat failed status=${failure.status} ${String(failure.text || failure.message).slice(0, 200)}`)
      return sendJson(res, failure.status === 401 ? 401 : failure.status >= 500 ? 502 : failure.status, {
        error: { message: `JoyCode: ${failure.message}`, type: failure.status === 429 ? 'rate_limit_error' : 'upstream_error' },
      })
    }
    const contentType = String(response.headers.get('content-type') || '')
    log(`chat ok account=${usedAccount?.nickname || '?'} status=${response.status} stream=${wantsStream} type=${contentType}`)
    if (!wantsStream) {
      const text = await response.text()
      const meter = createUsageMeter()
      meter.push(text)
      addTokens(usedAccount, meter.end())
      if (contentType.includes('text/event-stream') || /^data:/m.test(text)) {
        const out = accumulateSse(text)
        const message = { role: 'assistant', content: out.content || null }
        if (out.reasoning) message.reasoning_content = out.reasoning
        if (out.toolCalls.size > 0) message.tool_calls = [...out.toolCalls.values()]
        return sendJson(res, 200, {
          id: out.id || `chatcmpl-${crypto.randomUUID()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: out.model || body.model || '',
          choices: [{ index: 0, message, finish_reason: out.finish || (out.toolCalls.size > 0 ? 'tool_calls' : 'stop') }],
          ...(out.usage ? { usage: out.usage } : {}),
        })
      }
      res.writeHead(200, { 'content-type': contentType || 'application/json; charset=utf-8' })
      return res.end(text)
    }
    if (!contentType.includes('text/event-stream')) {
      const text = await response.text()
      const meter = createUsageMeter()
      meter.push(text)
      addTokens(usedAccount, meter.end())
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      res.write(`data: ${JSON.stringify({ id: `chatcmpl-${crypto.randomUUID()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model || '', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const meter = createUsageMeter()
    try {
      for await (const chunk of response.body) {
        meter.push(chunk)
        if (!(await writeChunk(res, chunk))) break
      }
    } catch (error) {
      log(`stream error: ${error?.message || error}`)
    }
    addTokens(usedAccount, meter.end())
    try { res.end() } catch { /* ignore */ }
  }

  function accessInfo() {
    const baseURL = `http://127.0.0.1:${port || config.port}/v1`
    const modelIds = models.map((m) => m.id)
    return { baseURL, apiKey: config.apiKey, models: modelIds, text: JSON.stringify({ baseURL, apiKey: config.apiKey, models: modelIds }, null, 2) }
  }
  function accountRows() {
    const now = Date.now()
    return accounts.map((account) => {
      let status = '可用', tone = 'good'
      if (account.disabled) { status = '已禁用'; tone = 'muted' }
      else if (account.expired) { status = '已失效'; tone = 'bad' }
      else if (account.cooldownUntil > now) { status = '冷却中'; tone = 'warn' }
      let subtitle
      if (status === '冷却中') subtitle = `${Math.ceil((account.cooldownUntil - now) / 1000)} 秒后恢复`
      else if (status === '可用') subtitle = `最近使用：${agoText(account.lastUsed)}`
      else subtitle = account.error || status
      return {
        id: account.id, status, tone, disabled: account.disabled === true,
        title: account.nickname || 'JoyCode', subtitle,
        trailing: `请求 ${formatCount(account.requests || 0)} · ${formatTokens(account.tokens || 0)} tok`,
        action: { id: 'acct', args: { id: account.id } },
      }
    })
  }
  function stats() {
    const out = { accounts: accounts.length, usable: usableAccounts().length, requests: 0, errors: 0, tokens: 0 }
    for (const account of accounts) {
      out.requests += Number(account.requests) || 0
      out.errors += Number(account.errors) || 0
      out.tokens += Number(account.tokens) || 0
    }
    return out
  }
  function enableAllAccounts() {
    let changed = 0
    for (const account of accounts) {
      if (account.disabled) {
        account.disabled = false
        changed += 1
      }
    }
    if (changed > 0) saveAccounts()
    return changed
  }
  function resetStats() {
    for (const account of accounts) {
      account.requests = 0
      account.errors = 0
      account.tokens = 0
    }
    saveAccounts()
  }
  function uiState() {
    const usable = usableAccounts().length
    let statusText = '未登录', hint = '点「登录」，在打开的 JoyCode 登录页完成登录。', hintTone = 'info'
    if (login.status === 'waiting') { statusText = '等待网页登录'; hint = '在登录页完成登录（可扫码），成功后回来点「刷新」。'; hintTone = 'warn' }
    else if (login.status === 'starting') { statusText = '正在打开登录页'; hint = '请稍候…' }
    else if (login.status === 'error' || login.status === 'timeout') { statusText = '登录失败'; hint = login.error || '重新点「添加账号」再试。'; hintTone = 'bad' }
    else if (accounts.length > 0) {
      if (usable === 0) { statusText = '全部账号失效'; hint = '所有账号都已失效，请重新添加账号。'; hintTone = 'bad' }
      else { statusText = `已登录 ${usable}/${accounts.length}` }
    }
    const s = stats()
    return {
      statusText,
      account: accounts.map((a) => a.nickname || 'JoyCode').join('、') || '—',
      accountCount: String(accounts.length),
      statsAccounts: `${s.usable} / ${s.accounts}`,
      statsRequests: formatCount(s.requests),
      statsTokens: formatTokens(s.tokens),
      statsErrors: formatCount(s.errors),
      statsCredits: '—',
      hasDisabled: accounts.some((account) => account.disabled === true),
      modelCount: String(models.length),
      baseURL: `http://127.0.0.1:${port || config.port}/v1`,
      apiKeyMasked: `${config.apiKey.slice(0, 6)}…${config.apiKey.slice(-4)}`,
      modelsText: models.length ? models.map((m) => m.id).join('、') : '—',
      hint, hintTone, hasAccounts: accounts.length > 0,
    }
  }
  function checkAuth(req) {
    const header = String(req.headers.authorization || '')
    const token = header.replace(/^Bearer\s+/i, '').trim()
    return token && token === config.apiKey
  }
  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return sendJson(res, 200, { ok: true, provider: 'joycode', loggedIn: accounts.length > 0, accounts: accounts.length, usable: usableAccounts().length, login: login.status, models: models.length, port: port || config.port })
    }
    if (!checkAuth(req)) return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return sendJson(res, 200, { object: 'list', data: models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'joycode', name: m.name })) })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return chat(req, res)
    return sendJson(res, 404, { error: { message: 'not found', type: 'not_found_error' } })
  }

  function start() {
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
          if (error?.code === 'EADDRINUSE' && tries < 8) { tries += 1; setTimeout(attempt, 1000); return }
          lastError = error?.code === 'EADDRINUSE' ? `端口 ${candidate} 被占用，网关没有启动` : error?.message || String(error)
          log(`relay listen failed: ${lastError}`)
          reject(error)
        })
        s.listen(candidate, '127.0.0.1', () => {
          server = s
          s.unref?.()
          port = candidate
          log(`relay listening on 127.0.0.1:${port}`)
          resolve(port)
        })
      }
      attempt()
    })
  }
  function stop() {
    if (loginServer) { try { loginServer.close() } catch {} loginServer = null }
    if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
    try { server?.close() } catch {}
    server = null
  }

  return {
    start, stop, loginStart,
    async refresh() { return true },
    refreshModels: fetchModels,
    accessInfo, uiState, accountRows,
    stats, enableAllAccounts, resetStats,
    setDistribution(value) {
      if (!['priority', 'round-robin', 'balanced', 'sticky'].includes(value)) return config.distribution
      config.distribution = value; writeJson(configFile, config); return value
    },
    setAccountDisabled(id, disabled) {
      const a = accounts.find((x) => x.id === id); if (!a) return false
      a.disabled = disabled === true; saveAccounts(); return true
    },
    removeAccount(id) {
      const before = accounts.length; accounts = accounts.filter((a) => a.id !== id)
      if (accounts.length === before) return false
      saveAccounts(); return true
    },
    async refreshAccountById(id) {
      const a = accounts.find((x) => x.id === id); if (!a) return false
      a.expired = false; a.cooldownUntil = 0; a.error = ''; saveAccounts()
      const { response, json } = await callGateway('joycode_userInfo', {}, a.credential).catch(() => ({ response: { ok: false, status: 0 }, json: null }))
      const ok = response.ok && json && Number(json.code) === 0 && json.data?.userId
      if (!ok && (response.status === 401 || response.status === 403)) { a.expired = true; a.error = '登录已失效，请重新登录'; saveAccounts() }
      return !!ok
    },
    logoutAll() { accounts = []; saveAccounts(); login.status = 'idle'; login.authUrl = '' },
    get port() { return port || config.port },
    get models() { return models },
    get loggedIn() { return accounts.length > 0 },
    get accountCount() { return accounts.length },
    get distribution() { return config.distribution },
  }
}
