// 基于 Magpie 社区插件实现的 ZCode / Trae / 商汤小浣熊 等多供应商反代。
// 直接复用 vendor 里的 Magpie 插件协议代码，只提供最小宿主适配层：
// 账号凭证存在本插件，登录/模型/聊天/额度都交给对应 Magpie 插件处理。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createUsageMeter, usageTotal, formatCount, formatTokens, agoText } from './usage.js'
import { createCheckinManager, checkinDetail, checkinShort, checkinStreak, checkinHistoryText, summarizeCheckin } from './checkin.js'
import { openaiToAnthropic, anthropicToOpenai, pipeAnthropicStream, completionToSse } from './anthropic-bridge.js'
import { mapLimit, writeChunk, appendLogLine, withTimeoutSignal } from './limits.js'
import { ZCodeAuthPlugin } from './vendor/zcode.mjs'
import { TraeCNAuthPlugin, TraeGlobalAuthPlugin } from './vendor/trae.mjs'
import { RaccoonAuthPlugin } from './vendor/raccoon.mjs'
import { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin } from './vendor/minimax/index.mjs'
import { LoomyAuthPlugin } from './vendor/loomy/index.mjs'

const STRATEGIES = ['priority', 'round-robin', 'balanced', 'sticky']
const CREDITS_TTL_MS = 5 * 60 * 1000
const DEAD_COOLDOWN_MS = 30 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000
// 等上游响应头的超时（拿到响应头就取消，流式正文不受限）。
const UPSTREAM_HEADER_TIMEOUT_MS = 2 * 60 * 1000
// 商汤小浣熊上游 403 / code 200114「当前请求无权访问模型服务」：
// 不是登录失效，也不该按账号风控冷却 30 分钟，短冷却后重试即可。
const NO_SERVICE_CODE = '200114'
const NO_SERVICE_COOLDOWN_MS = 60 * 1000

const ANTHROPIC_KINDS = new Set(['zcode', 'minimax'])

const DEFS = {
  zcode: {
    name: 'ZCode',
    plugin: ZCodeAuthPlugin,
    port: 18770,
    kind: 'zcode',
    loginMode: 'zcode',
    loginOptions: [
      { id: 'zai', label: 'Z.ai 网页登录', method: 0 },
      { id: 'zai_cn', label: 'Z.ai 国内网页登录', method: 1 },
      { id: 'bigmodel', label: 'BigModel 网页登录', method: 2 },
      { id: 'app', label: 'ZCode App 登录', method: 4 },
    ],
    apiKeySites: [
      { label: 'Z.ai', value: 'zai' },
      { label: 'BigModel（智谱）', value: 'bigmodel' },
    ],
  },
  'trae-cn': {
    name: 'Trae 国内版',
    plugin: TraeCNAuthPlugin,
    port: 18771,
    kind: 'trae',
    loginMode: 'browser',
    loginOptions: [
      { id: 'personal', label: '网页登录', method: 0 },
      { id: 'enterprise', label: '企业版网页登录', method: 1 },
    ],
  },
  'trae-global': {
    name: 'Trae 国际版',
    plugin: TraeGlobalAuthPlugin,
    port: 18772,
    kind: 'trae',
    loginMode: 'browser',
    loginOptions: [
      { id: 'personal', label: '网页登录', method: 0 },
      { id: 'enterprise', label: '企业版网页登录', method: 1 },
    ],
  },
  raccoon: {
    name: '商汤小浣熊',
    plugin: RaccoonAuthPlugin,
    port: 18775,
    kind: 'raccoon',
    loginMode: 'raccoon',
    loginOptions: [{ id: 'browser', label: '网页登录', method: 0 }],
  },
  minimax: {
    name: 'MiniMax Code',
    plugin: MiniMaxCodeAuthPlugin,
    pluginId: 'minimax-code',
    port: 18776,
    kind: 'minimax',
    loginMode: 'generic',
    loginOptions: [{ id: 'device', label: '设备码登录', method: 0 }],
  },
  'minimax-global': {
    name: 'MiniMax Code 国际版',
    plugin: MiniMaxCodeGlobalAuthPlugin,
    pluginId: 'minimax-code-global',
    port: 18777,
    kind: 'minimax',
    loginMode: 'generic',
    loginOptions: [{ id: 'device', label: '设备码登录', method: 0 }],
  },
  loomy: {
    name: 'Loomy 讯飞',
    plugin: LoomyAuthPlugin,
    port: 18779,
    kind: 'loomy',
    loginMode: 'generic',
    loginOptions: [
      { id: 'sms', label: '短信验证码登录', method: 0, codeFlow: true, prompts: [
        { key: 'webSession', label: '网页会话（签到用）', placeholder: 'loomy_web_session', required: false },
        { key: 'phone', label: '手机号（11 位）', placeholder: '13800138000' },
      ] },
      { id: 'paste', label: '粘贴 session / JSON', method: 1, prompts: [
        { key: 'session', label: 'session 或账号 JSON' },
        { key: 'webSession', label: '网页会话（可选，签到用）', placeholder: 'loomy_web_session', required: false },
      ] },
      { id: 'web', label: '只更新网页会话', method: 2, prompts: [
        { key: 'webSession', label: '网页会话（loomy_web_session）', placeholder: 'loomy_web_session' },
      ] },
    ],
  },
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function defaultDataDir(provider) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, '.relay-pool', provider)
}
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}
function compactNumber(n) {
  const v = Number(n) || 0
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function normalizeAuth(result) {
  if (!result || typeof result !== 'object') return null
  const copy = { ...result }
  if (copy.type === 'success') copy.type = 'oauth'
  return copy
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return { text: '', left: null, plan: '', error: '额度接口无返回' }
  if (usage.error) return { text: '', left: null, plan: usage.plan || '', error: String(usage.error).slice(0, 160) }
  const parts = []
  let left = null
  if (usage.balance !== undefined && usage.balance !== null && usage.balance !== '') {
    parts.push(String(usage.balance))
    if (typeof usage.balance === 'number' && Number.isFinite(usage.balance)) left = usage.balance
  }
  const windows = Array.isArray(usage.windows) ? usage.windows.filter((w) => w && typeof w === 'object') : []
  const mainWindows = windows.filter((w) => !w.aside)
  const ordered = mainWindows.length > 0 ? mainWindows : windows
  for (const w of ordered) {
    if (w.display) parts.push(`${w.name ? `${w.name} ` : ''}${w.display}`)
    else if (w.limit > 0 && w.amount != null) parts.push(`${w.name ? `${w.name} ` : ''}${compactNumber(w.amount)}/${compactNumber(w.limit)}`)
    else if (w.balance != null) parts.push(`${w.name ? `${w.name} ` : ''}${compactNumber(w.balance)}`)
    if (left === null) {
      if (typeof w.balance === 'number' && Number.isFinite(w.balance)) left = w.balance
      else if (typeof w.limit === 'number' && w.limit > 0 && typeof w.amount === 'number') left = Math.max(0, w.limit - w.amount)
    }
  }
  return { text: parts.slice(0, 2).join(' · '), left, plan: usage.plan || '', error: '' }
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let over = false
    req.on('data', (chunk) => {
      if (over) return
      size += chunk.length
      if (size > limit) {
        over = true
        const error = new Error('body too large')
        error.code = 'BODY_TOO_LARGE'
        reject(error)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', (error) => { if (!over) reject(error) })
  })
}
function sendJson(res, status, value, headers = {}) {
  if (res.headersSent) return
  const body = JSON.stringify(value)
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}
function accumulateSse(text) {
  const out = { content: '', reasoning: '', toolCalls: new Map(), finish: null, usage: null, id: '', model: '' }
  for (const rawLine of text.split(/\r?\n/)) {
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

export function createMagpieRelay(options = {}) {
  const provider = DEFS[options.provider] ? options.provider : 'zcode'
  const def = DEFS[provider]
  const dir = options.dir || defaultDataDir(provider)
  const configFile = path.join(dir, 'config.json')
  const credentialFile = path.join(dir, 'credential.json')
  const modelsFile = path.join(dir, 'models.json')
  const logFile = path.join(dir, 'relay.log')

  ensureDir(dir)
  let config = readJson(configFile, null)
  if (!config || typeof config !== 'object') config = {}
  if (typeof config.apiKey !== 'string' || config.apiKey.length < 16) {
    config.apiKey = `mg-${crypto.randomBytes(24).toString('hex')}`
  }
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
    config.port = Number.isInteger(options.port) ? options.port : def.port
  }
  if (!STRATEGIES.includes(config.distribution)) config.distribution = 'round-robin'
  if (typeof config.autoCheckin !== 'boolean') config.autoCheckin = true
  writeJson(configFile, config)

  let accounts = loadAccounts()
  let models = readJson(modelsFile, null)
  if (!Array.isArray(models) || models.length === 0) models = []
  const login = { status: 'idle', message: '', error: '', method: '' }
  let pendingCodeLogin = null
  let server = null
  let port = 0
  let lastError = ''
  let creditsTimer = null
  let modelsTimer = null
  const stickyBindings = new Map()
  const pluginCache = new Map()

  function loadAccounts() {
    const raw = readJson(credentialFile, null)
    if (!raw || !Array.isArray(raw.accounts)) return []
    // 旧记录里昵称是 UUID / 邮箱的，等插件拿到 cardName / 手机号后自动换成更好认的名字。
    let renamed = false
    for (const a of raw.accounts) {
      if (!a || !a.credential || typeof a.credential !== 'object') continue
      const c = a.credential
      const label = displayNameOf(c, '')
      const old = a.nickname || c.accountId || def.name
      if (label && old !== label && (old === c.accountId || old === c.uid || old === c.email || !a.nickname)) {
        a.nickname = label
        renamed = true
      }
    }
    if (renamed) writeJson(credentialFile, { ...raw, version: 2 })
    return raw.accounts
      .filter((a) => a && a.credential && typeof a.credential === 'object')
      .map((a) => ({
        id: a.id || crypto.createHash('sha1').update(JSON.stringify(a.credential)).digest('hex').slice(0, 16),
        nickname: a.nickname || displayNameOf(a.credential, def.name),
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
        credits: a.credits && typeof a.credits === 'object' ? a.credits : null,
        modelIds: Array.isArray(a.modelIds) ? a.modelIds.filter((x) => typeof x === 'string') : [],
        modelCooldowns: a.modelCooldowns && typeof a.modelCooldowns === 'object' ? a.modelCooldowns : {},
        backoffLevel: Number(a.backoffLevel) || 0,
        checkin: a.checkin && typeof a.checkin === 'object' ? a.checkin : null,
        checkinHistory: Array.isArray(a.checkinHistory) ? a.checkinHistory.filter((x) => x && typeof x.day === 'string') : [],
        noModels: a.noModels === true,
      }))
  }
  function saveAccounts() {
    saveDirty = false
    writeJson(credentialFile, { version: 2, accounts })
  }
  // 写盘合并：请求成功 / 记 token 这类高频路径只标脏，1 秒后合并成一次写盘；
  // 登录、冷却、错误等要紧状态照旧立即 saveAccounts()。
  let saveDirty = false
  let saveTimer = null
  function markDirty() {
    saveDirty = true
    if (saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (!saveDirty) return
      saveDirty = false
      writeJson(credentialFile, { version: 2, accounts })
    }, 1000)
    saveTimer.unref?.()
  }
  function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    if (!saveDirty) return
    saveDirty = false
    writeJson(credentialFile, { version: 2, accounts })
  }
  function log(line) {
    try {
      ensureDir(dir)
      appendLogLine(logFile, `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* ignore */
    }
  }

  function accountIdOf(credential) {
    const raw =
      credential.uid ||
      credential.user_id ||
      credential.userId ||
      credential.accountId ||
      credential.email ||
      (credential.key ? crypto.createHash('sha1').update(String(credential.key)).digest('hex').slice(0, 16) : '') ||
      crypto.createHash('sha1').update(JSON.stringify(credential)).digest('hex').slice(0, 16)
    return String(raw)
  }
  // 账号显示名：优先用插件认的卡片名（小浣熊等的 cardName，通常是手机号
  // 或邮箱），其次沿用原来的 accountId / email 顺序；accountId 仍是内部身份不变。
  function displayNameOf(credential, fallback = '') {
    const c = credential && typeof credential === 'object' ? credential : {}
    const shown = c.cardName || c.phoneLabel || c.phone
    const rest = c.accountId || c.email || c.name || c.uid || ''
    return String(shown || rest || fallback || def.name)
  }
  function addOrUpdateAccount(credential, displayName) {
    const id = accountIdOf(credential)
    const existing = accounts.find((a) => a.id === id || (credential.accountId && a.credential.accountId === credential.accountId && a.credential.email === credential.email))
    if (existing) {
      existing.credential = { ...existing.credential, ...credential }
      if (displayName) existing.nickname = displayName
      existing.expired = false
      existing.cooldownUntil = 0
      existing.error = ''
      existing.backoffLevel = 0
    } else {
      accounts.push({
        id,
        nickname: displayName || displayNameOf(credential, def.name),
        credential,
        addedAt: Date.now(),
        lastUsed: 0,
        cooldownUntil: 0,
        disabled: false,
        requests: 0,
        errors: 0,
        tokens: 0,
        expired: false,
        error: '',
        credits: null,
        modelIds: [],
        modelCooldowns: {},
        backoffLevel: 0,
        checkin: null,
        checkinHistory: [],
        noModels: false,
      })
    }
    pluginCache.delete(id)
    saveAccounts()
  }

  function loggedIn() {
    return accounts.length > 0
  }
  function usableAccounts() {
    const now = Date.now()
    return accounts.filter((a) => !a.disabled && !a.expired && !(a.cooldownUntil > now))
  }
  function markExpired(account, message) {
    account.expired = true
    account.error = message || '登录已失效，请重新登录'
    saveAccounts()
  }
  function addTokens(account, usage) {
    const total = usageTotal(usage)
    if (!account || total <= 0) return
    account.tokens = (account.tokens || 0) + total
    markDirty()
  }

  function pickAccount(tried, conversationKey, model = '') {
    const now = Date.now()
    let candidates = usableAccounts().filter((a) => !tried.has(a.id))
    if (candidates.length === 0) return undefined
    if (model) {
      const modelKey = def.kind === 'raccoon' ? String(model).replace(/-p$/, '') : String(model)
      const modelOk = (a) => !(Number(a.modelCooldowns?.[model]) > now) && !(Number(a.modelCooldowns?.[modelKey]) > now)
      const supported = (a) =>
        !Array.isArray(a.modelIds) || a.modelIds.length === 0 || a.modelIds.includes(model) || a.modelIds.includes(modelKey)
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
      return pinned
    }
    if (strategy === 'priority') candidates.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0))
    else if (strategy === 'balanced') {
      const scored = candidates.map((a) => ({ a, score: (a.requests || 0) + Math.random() * 2 }))
      scored.sort((x, y) => x.score - y.score)
      candidates.length = 0
      candidates.push(...scored.map((x) => x.a))
    } else {
      candidates.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
    }
    const picked = candidates[0]
    picked.lastUsed = Date.now()
    return picked
  }

  // ---- Magpie 插件实例（每个账号一个，保证 auth.set 写回对应账号） ----
  const authLocks = new Map()
  function runAuthLocked(id, fn) {
    const prev = authLocks.get(id) || Promise.resolve()
    const run = prev.catch(() => {}).then(() => fn())
    authLocks.set(id, run.catch(() => {}))
    return run
  }
  async function makePluginInstance(account) {
    const client = {
      auth: {
        lock: async (input, fn) => {
          const id = account?.id || input?.path?.id || 'auth'
          return runAuthLocked(id, () => fn(account?.credential))
        },
        set: async ({ body } = {}) => {
          if (account && body && typeof body === 'object') {
            const before = account.credential || {}
            const oldName = account.nickname
            account.credential = normalizeAuth(body) || account.credential
            // 续期拿到 cardName / 手机号后，把还是内部 id 的昵称换掉
            if (!oldName || oldName === before.accountId || oldName === before.uid || oldName === before.email) {
              const label = displayNameOf(account.credential, '')
              if (label) account.nickname = label
            }
            saveAccounts()
          }
        },
      },
      app: { log: () => {} },
    }
    const magpie = { options: () => ({}), option: () => undefined }
    return await def.plugin({ client, magpie })
  }
  async function pluginFor(account) {
    const cached = pluginCache.get(account.id)
    if (cached) return cached
    const plugin = await makePluginInstance(account)
    pluginCache.set(account.id, plugin)
    return plugin
  }
  async function freshPlugin() {
    const dummy = { credential: null }
    const plugin = await makePluginInstance(dummy)
    return { plugin, dummy }
  }

  function finishLogin(result, fallbackName, credentialType) {
    if (!result || result.type !== 'success') {
      const message = result?.error || '登录失败'
      login.status = 'error'
      login.error = message
      return { ok: false, message }
    }
    const credential = normalizeAuth(result)
    if (credential && credentialType) credential.type = credentialType
    if (!credential) {
      login.status = 'error'
      login.error = '登录返回无效'
      return { ok: false, message: login.error }
    }
    const name = displayNameOf(credential, fallbackName || def.name)
    addOrUpdateAccount(credential, name)
    login.status = 'done'
    login.message = `已登录：${name}`
    login.error = ''
    log(`login done (${name})`)
    fetchModels().catch(() => {})
    refreshCredits(true).catch(() => {})
    return { ok: true, message: login.message }
  }

  async function startLogin(methodId, inputs = {}, extra = {}) {
    const option = def.loginOptions.find((o) => o.id === methodId) || def.loginOptions[0]
    if (!option) return { ok: false, message: '该服务商没有可用的登录方式' }
    login.status = 'starting'
    login.error = ''
    login.message = '正在准备登录…'
    login.method = option.id
    pendingCodeLogin = null
    try {
      const { plugin } = await freshPlugin()
      const method = plugin.auth?.methods?.[option.method]
      if (!method?.authorize) throw new Error('登录方式不可用')
      const ctxAccount = extra?.accountId ? accounts.find((a) => a.id === extra.accountId) : null
      const auth = await method.authorize(inputs || {}, { account: ctxAccount?.credential })
      if (auth && (auth.type === 'success' || auth.type === 'failed')) {
        return finishLogin(auth, option.label, method.type === 'api' ? 'api' : undefined)
      }
      if (auth && typeof auth.callback === 'function' && (auth.method === 'code' || auth.method === 'input')) {
        pendingCodeLogin = { auth, label: option.label }
        login.status = 'code'
        login.message = String(auth.instructions || '请输入验证码')
        login.error = ''
        return { ok: true, message: login.message, needsCode: true }
      }
      if (!auth?.url) {
        // 不需要浏览器的方式（如 ZCode App 本地登录）：直接执行 callback。
        const result = await auth.callback()
        return finishLogin(result, option.label)
      }
      login.status = 'waiting'
      login.message = auth.instructions || '请在浏览器完成登录'
      const task = (async () => {
        try {
          const result = await auth.callback()
          finishLogin(result, option.label)
        } catch (error) {
          login.status = 'error'
          login.error = String(error?.message || error)
          log(`login failed: ${login.error}`)
        }
      })()
      task.catch(() => {})
      return { ok: true, url: auth.url, message: login.message }
    } catch (error) {
      login.status = 'error'
      login.error = String(error?.message || error)
      return { ok: false, message: login.error }
    }
  }

  async function submitLoginCode(code) {
    if (!pendingCodeLogin) return { ok: false, message: '没有等待验证码的登录' }
    const { auth, label } = pendingCodeLogin
    try {
      const result = await auth.callback(String(code ?? '').trim())
      if (result && result.type === 'failed') {
        login.status = 'code'
        login.error = String(result.error || '验证码错误')
        login.message = login.error
        return { ok: false, message: login.error }
      }
      pendingCodeLogin = null
      return finishLogin(result, label)
    } catch (error) {
      login.status = 'error'
      login.error = String(error?.message || error)
      return { ok: false, message: login.error }
    }
  }

  async function importPat(pat) {
    const value = String(pat ?? '').trim()
    if (def.kind === 'raccoon') {
      if (!value) return { ok: false, message: '请粘贴回调链接或 Token' }
      try {
        const { plugin } = await freshPlugin()
        const method = (plugin.auth?.methods ?? [])[2]
        if (!method?.authorize) throw new Error('该服务商不支持手动导入')
        const auth = await method.authorize()
        const result = await auth.callback(value)
        return finishLogin(result, def.name)
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    }
    if (!value) return { ok: false, message: '请粘贴 Personal Access Token' }
    try {
      const { plugin } = await freshPlugin()
      const methods = plugin.auth?.methods ?? []
      const method = methods.find((m) => typeof m.label === 'string' && /PAT/i.test(m.label)) || methods[1]
      if (!method?.authorize) throw new Error('该服务商不支持 PAT 登录')
      const auth = await method.authorize({ pat: value })
      const result = await auth.callback()
      return finishLogin(result, def.name)
    } catch (error) {
      return { ok: false, message: String(error?.message || error) }
    }
  }

  async function importApiKey(key, site) {
    const value = String(key ?? '').trim()
    if (!value) return { ok: false, message: '请粘贴 API Key' }
    const credential = { type: 'api', key: value, metadata: { site: site === 'bigmodel' ? 'bigmodel' : 'zai' } }
    try {
      const { plugin, dummy } = await freshPlugin()
      dummy.credential = credential
      if (typeof plugin.auth?.usage === 'function') {
        const usage = await plugin.auth.usage(async () => credential, { id: provider })
        if (usage?.error) return { ok: false, message: `API Key 校验失败：${String(usage.error).slice(0, 60)}` }
      }
      const name = `ZCode ${site === 'bigmodel' ? 'BigModel' : 'Z.ai'}`
      addOrUpdateAccount(credential, name)
      login.status = 'done'
      login.message = 'API Key 已导入'
      login.error = ''
      fetchModels().catch(() => {})
      refreshCredits(true).catch(() => {})
      return { ok: true, message: login.message }
    } catch (error) {
      return { ok: false, message: String(error?.message || error) }
    }
  }

  // ---- 模型 ----
  const pluginId = def.pluginId || provider
  async function defaultModelsFor(plugin) {
    const cfg = {}
    try {
      if (typeof plugin.config === 'function') await plugin.config(cfg)
    } catch {
      /* ignore */
    }
    return cfg?.provider?.[pluginId]?.models || {}
  }
  async function fetchModels(force = false) {
    if (!loggedIn()) return 0
    const list = accounts.filter((a) => !a.expired)
    if (list.length === 0) return models.length
    const merged = new Map()
    let anySuccess = false
    const fellBackMark = Symbol.for('magpie.fellBack')
    // Raccoon 付费号的目录 id 带 "-p"，免费号不带；这里统一成裸 id，避免同一
    // 模型在 mixed/free 两种目录里列出两条。
    const canonicalId = (key) => (def.kind === 'raccoon' ? String(key).replace(/-p$/, '') : String(key))
    await mapLimit(list, 4, async (account) => {
        try {
          const plugin = await pluginFor(account)
          const fallback = await defaultModelsFor(plugin)
          let map = null
          if (typeof plugin.provider?.models === 'function') {
            map = await plugin.provider.models(
              { id: pluginId, models: fallback },
              force ? { auth: account.credential, refresh: true } : { auth: account.credential },
            )
          }
          // vendor 返回的 fallback（目录被上游拒绝/读取失败）不能覆盖上次真实目录。
          if (map && typeof map === 'object' && map[fellBackMark] === true) {
            for (const key of account.modelIds || []) {
              if (!merged.has(key)) merged.set(key, { id: key, name: key })
            }
            return
          }
          const ids = []
          if (map && typeof map === 'object') {
            for (const rawKey of Object.keys(map)) {
              if (!rawKey) continue
              const key = canonicalId(rawKey)
              ids.push(key)
              const m = map[rawKey]
              if (!merged.has(key)) merged.set(key, { id: key, name: typeof m?.name === 'string' && m.name ? m.name : key })
            }
          }
          if (ids.length === 0) {
            for (const rawKey of Object.keys(fallback)) {
              if (!rawKey) continue
              const key = canonicalId(rawKey)
              ids.push(key)
              const m = fallback[rawKey]
              if (!merged.has(key)) merged.set(key, { id: key, name: typeof m?.name === 'string' && m.name ? m.name : key })
            }
          }
          if (ids.length > 0) {
            anySuccess = true
            account.modelIds = [...new Set(ids)]
            account.noModels = false
          }
        } catch (error) {
          log(`models error (${account.nickname}): ${error?.message || error}`)
          // 保留该账号上一次成功的模型列表
          for (const key of account.modelIds || []) {
            if (!merged.has(key)) merged.set(key, { id: key, name: key })
          }
        }
      })
    if (merged.size > 0) {
      models = [...merged.values()]
      writeJson(modelsFile, models)
      if (anySuccess) log(`models updated: ${models.length}`)
    } else if (anySuccess) {
      models = []
      writeJson(modelsFile, models)
      log('models updated: 0')
    } else if (!models.length) {
      try {
        const plugin = await pluginFor(list[0])
        const fallback = await defaultModelsFor(plugin)
        const out = Object.keys(fallback).map((id) => ({ id, name: fallback[id]?.name || id }))
        if (out.length > 0) {
          models = out
          writeJson(modelsFile, models)
        }
      } catch {
        /* ignore */
      }
    }
    if (anySuccess) saveAccounts()
    return models.length
  }

  // ---- 额度 / 积分 ----
  async function refreshCreditsForAccount(account) {
    try {
      const plugin = await pluginFor(account)
      if (typeof plugin.auth?.usage !== 'function') throw new Error('该服务商没有额度接口')
      const usage = await plugin.auth.usage(async () => account.credential, { id: provider })
      // 额度接口返回的 user（如 Trae 的名字）比内部 id 好认：
      // 昵称还是内部 id / 邮箱时顺手换掉。
      const usageUser = typeof usage?.user === 'string' ? usage.user.trim() : ''
      if (usageUser) {
        const before = account.credential || {}
        const oldName = account.nickname
        if ((!oldName || oldName === before.accountId || oldName === before.uid || oldName === before.email) && oldName !== usageUser) {
          account.nickname = usageUser
          saveAccounts()
        }
      }
      if (usage?.signIn === 'expired') {
        markExpired(account, String(usage.error || '登录已失效，请重新登录').slice(0, 160))
      }
      const summary = summarizeUsage(usage)
      account.credits = { at: Date.now(), text: summary.text, left: summary.left, plan: summary.plan, error: summary.error }
      return !summary.error
    } catch (error) {
      const message = String(error?.message || error).slice(0, 160)
      account.credits = { ...(account.credits || { text: '', left: null, plan: '' }), at: Date.now(), error: message }
      log(`credits error (${account.nickname}): ${message}`)
      return false
    }
  }
  async function refreshCredits(force = false) {
    if (!loggedIn()) return 0
    const now = Date.now()
    let updated = 0
    for (const account of accounts) {
      if (account.expired) continue
      const cached = account.credits
      if (!force && cached?.at && !cached.error && now - cached.at < CREDITS_TTL_MS) continue
      if (await refreshCreditsForAccount(account)) updated += 1
    }
    saveAccounts()
    return updated
  }
  function creditsTextOf(account) {
    const c = account?.credits
    if (!c || c.error || !c.text) return ''
    return c.text
  }
  function creditsLeftOf(account) {
    const c = account?.credits
    if (!c || c.error || typeof c.left !== 'number' || !Number.isFinite(c.left)) return null
    return c.left
  }

  // ---- 聊天 ----
  async function sendOpenai(account, body, wantsStream, signal) {
    const plugin = await pluginFor(account)
    const loader = await plugin.auth.loader(async () => account.credential)
    if (!loader?.fetch) throw new Error('插件没有提供聊天接口')
    const payload = { ...body, stream: wantsStream }
    delete payload.prompt_cache_key
    delete payload.stream_options
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${loader.apiKey || 'x'}` }
    const timeout = withTimeoutSignal(signal, UPSTREAM_HEADER_TIMEOUT_MS)
    try {
      return await loader.fetch(`${String(loader.baseURL || '').replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: timeout.signal,
      })
    } finally {
      timeout.clear()
    }
  }

  async function sendAnthropic(account, body, signal) {
    const plugin = await pluginFor(account)
    const loader = await plugin.auth.loader(async () => account.credential)
    if (!loader?.fetch) throw new Error('插件没有提供聊天接口')
    const { payload, model } = openaiToAnthropic(body)
    const timeout = withTimeoutSignal(signal, UPSTREAM_HEADER_TIMEOUT_MS)
    try {
      const response = await loader.fetch(`${String(loader.baseURL || '').replace(/\/$/, '')}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: timeout.signal,
      })
      return { response, model }
    } finally {
      timeout.clear()
    }
  }

  // 并发槽：同一个服务商最多同时跑 config.maxConcurrency 个请求。
  let activeRequests = 0
  const waitQueue = []
  function makeRelease() {
    let released = false
    return () => {
      if (released) return
      released = true
      activeRequests = Math.max(0, activeRequests - 1)
      const next = waitQueue.shift()
      if (next) next()
    }
  }
  function acquireSlot(signal) {
    const limit = Math.max(1, Math.min(16, Number(config.maxConcurrency) || 3))
    if (activeRequests < limit) {
      activeRequests += 1
      return Promise.resolve(makeRelease())
    }
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(() => {})
        return
      }
      const waiter = () => {
        activeRequests += 1
        signal?.removeEventListener?.('abort', onAbort)
        resolve(makeRelease())
      }
      const onAbort = () => {
        const at = waitQueue.indexOf(waiter)
        if (at >= 0) waitQueue.splice(at, 1)
        resolve(() => {})
      }
      waitQueue.push(waiter)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }
  function retryAfterMs(headers) {
    const value = headers?.get?.('retry-after')
    if (!value) return 0
    const n = Number(value)
    if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, 10 * 60 * 1000)
    const t = Date.parse(value)
    if (Number.isFinite(t)) return Math.min(Math.max(0, t - Date.now()), 10 * 60 * 1000)
    return 0
  }
  const MODEL_QUOTA_RE = /quota|credit|余额|额度|积分|免费额度|exhaust|用尽|用完|上限/i
  const BANNED_RE = /banned|封禁|封号|账号异常|账户异常|suspended|frozen|blocked/i

  async function chat(req, res) {
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch (error) {
      const tooLarge = error?.code === 'BODY_TOO_LARGE'
      return sendJson(res, tooLarge ? 413 : 400, {
        error: {
          message: tooLarge ? 'request body too large' : `invalid request body: ${error.message}`,
          type: 'invalid_request_error',
        },
      })
    }
    if (!usableAccounts().length) {
      const now = Date.now()
      const cooling = accounts.filter((a) => !a.disabled && !a.expired && a.cooldownUntil > now)
      if (cooling.length > 0) {
        const soon = Math.min(...cooling.map((a) => a.cooldownUntil)) - now
        const wait = Math.max(1, Math.ceil(soon / 1000))
        const why = cooling.map((a) => a.error).find(Boolean) || '账号冷却中'
        return sendJson(
          res,
          429,
          { error: { message: `${def.name}: ${why}（约 ${wait} 秒后可重试）`, type: 'rate_limit_error' } },
          { 'retry-after': String(wait) },
        )
      }
      return sendJson(res, 401, { error: { message: `${def.name} 没有可用账号，请在反代池面板登录`, type: 'authentication_error' } })
    }
    // OpenAI 协议默认 stream=false；只有客户端显式要流式才回 SSE。
    const wantsStream = body.stream === true
    const model = String(body.model || '')
    const conversationKey = String(body.prompt_cache_key || body.user || crypto.createHash('sha1').update(JSON.stringify(body.messages?.slice(0, 2) ?? [])).digest('hex'))
    const started = Date.now()
    const tried = new Set()
    let response
    let usedAccount
    let anthropicModel = ''
    let lastError = { status: 502, message: `${def.name} 没有可用账号` }

    const controller = new AbortController()
    let releaseSlotFn = null
    let released = false
    let clientClosed = false
    const releaseOnce = () => {
      if (released || !releaseSlotFn) return
      released = true
      releaseSlotFn()
    }
    res.once('close', () => {
      clientClosed = true
      if (!res.writableEnded) controller.abort()
      releaseOnce()
    })
    const acquired = await acquireSlot(controller.signal)
    if (clientClosed || controller.signal.aborted) {
      acquired()
      return
    }
    releaseSlotFn = acquired

    while (true) {
      const account = pickAccount(tried, conversationKey, model)
      if (!account) break
      tried.add(account.id)
      usedAccount = account
      try {
        if (ANTHROPIC_KINDS.has(def.kind)) {
          const out = await sendAnthropic(account, body, controller.signal)
          response = out.response
          anthropicModel = out.model
        } else {
          response = await sendOpenai(account, body, wantsStream, controller.signal)
        }
      } catch (error) {
        account.error = `网络错误：${error?.message || error}`
        account.errors = (account.errors || 0) + 1
        saveAccounts()
        lastError = { status: 502, message: `${def.name}: ${error?.message || error}` }
        continue
      }
      if (response.ok) {
        account.requests = (account.requests || 0) + 1
        account.error = ''
        account.backoffLevel = 0
        if (model && account.modelCooldowns) delete account.modelCooldowns[model]
        markDirty()
        break
      }
      account.errors = (account.errors || 0) + 1
      const signIn = response.headers.get('X-Magpie-Sign-In') || ''
      const retryAfter = retryAfterMs(response.headers)
      const text = await response.text().catch(() => '')
      let message = text.slice(0, 300)
      let errorCode = ''
      try {
        const parsed = JSON.parse(text)
        message = parsed.error?.message || parsed.msg || parsed.message || message
        errorCode = String(parsed.error?.code ?? parsed.code ?? '')
      } catch {
        /* keep text */
      }
      lastError = { status: response.status, message }
      const now = Date.now()
      const noService = errorCode === NO_SERVICE_CODE || /当前请求无权访问模型服务/.test(String(message))
      if (response.status === 401 || response.status === 403 || signIn === 'expired') {
        if (noService) {
          account.error = `上游拒绝模型服务：${String(message).slice(0, 60)}`
          account.cooldownUntil = now + NO_SERVICE_COOLDOWN_MS
          saveAccounts()
          lastError = { status: 503, upstreamStatus: response.status, message: `上游拒绝模型服务（200114）：${message}` }
        } else if (BANNED_RE.test(message)) {
          account.error = `账号受限：${String(message).slice(0, 80)}`
          account.cooldownUntil = now + DEAD_COOLDOWN_MS
        } else if (signIn === 'expired') {
          markExpired(account, '登录已失效，请重新登录')
        } else {
          account.error = '登录被上游拒绝'
          account.cooldownUntil = now + DEAD_COOLDOWN_MS
        }
        saveAccounts()
        continue
      }
      if (response.status === 429) {
        const base = retryAfter || RATE_LIMIT_COOLDOWN_MS
        if (model && MODEL_QUOTA_RE.test(String(message))) {
          // 模型级额度：只冷却这个模型，同账号其他模型继续可用。
          account.modelCooldowns = account.modelCooldowns || {}
          account.modelCooldowns[model] = now + Math.max(base, 60 * 1000)
          account.error = `模型 ${model} 额度用尽/受限`
          saveAccounts()
          continue
        }
        account.backoffLevel = Math.min(4, (Number(account.backoffLevel) || 0) + 1)
        const wait = Math.min(10 * 60 * 1000, Math.max(base, RATE_LIMIT_COOLDOWN_MS) * 2 ** (account.backoffLevel - 1))
        account.error = `被限流，冷却 ${Math.round(wait / 1000)} 秒`
        account.cooldownUntil = now + wait
        saveAccounts()
        continue
      }
      if (response.status >= 500) {
        account.error = `上游错误 HTTP ${response.status}`
        saveAccounts()
        continue
      }
      // 4xx：模型/套餐类错误换下一个账号试；请求本身错误直接返回原状态码。
      const retryable =
        response.status === 404 ||
        response.status === 422 ||
        (response.status === 400 && /model|模型|plan|套餐|function|not found|invalid/i.test(String(message)))
      if (retryable) continue
      break
    }

    const elapsed = Date.now() - started
    if (!response || !response.ok) {
      let status = 502
      if (lastError.status === 401 || lastError.status === 403) status = 401
      else if (lastError.status === 429) status = 429
      else if (lastError.status >= 400 && lastError.status < 500) status = lastError.status
      const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'upstream_error' : 'invalid_request_error'
      log(`chat failed status=${lastError.upstreamStatus || lastError.status} ${elapsed}ms ${String(lastError.message).slice(0, 200)}`)
      return sendJson(res, status, {
        error: { message: `${def.name}: ${lastError.message || '上游错误'}`, type },
      })
    }
    const contentType = String(response.headers.get('content-type') || '')
    log(`chat ok account=${usedAccount?.nickname || '?'} status=${response.status} ${elapsed}ms stream=${wantsStream} type=${contentType}`)

    // ZCode / MiniMax：Anthropic Messages 响应 → OpenAI
    if (ANTHROPIC_KINDS.has(def.kind)) {
      if (wantsStream && contentType.includes('text/event-stream')) {
        await pipeAnthropicStream(response, res, anthropicModel, (usage) => addTokens(usedAccount, usage))
        return
      }
      const text = await response.text()
      let data
      try {
        data = JSON.parse(text)
      } catch {
        return sendJson(res, 502, { error: { message: `${def.name}: 无法解析上游响应`, type: 'upstream_error' } })
      }
      if (data?.type === 'error' || data?.error) {
        const message = data.error?.message || data.message || '上游错误'
        return sendJson(res, 502, { error: { message: `${def.name}: ${message}`, type: 'upstream_error' } })
      }
      const out = anthropicToOpenai(data, anthropicModel)
      if (out.usage) addTokens(usedAccount, out.usage)
      if (wantsStream) {
        // 上游返回普通 JSON，但客户端要流式：转成 OpenAI SSE。
        const sse = completionToSse(out)
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
        return res.end(sse)
      }
      return sendJson(res, 200, out)
    }

    // Trae 等：插件已输出 OpenAI 兼容响应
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
      let completion = null
      try {
        completion = JSON.parse(text)
      } catch {
        /* not JSON: keep the plain text as content */
      }
      if (completion && Array.isArray(completion.choices)) {
        res.end(completionToSse(completion))
        return
      }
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

  // ---- 面板 ----
  // ---- 每日签到（复用 vendor 插件的 auth.checkin） ----
  async function checkinAccount(account) {
    try {
      const plugin = await pluginFor(account)
      if (typeof plugin.auth?.checkin !== 'function') return { outcome: 'inactive', message: '该服务商没有签到接口' }
      const result = await plugin.auth.checkin(async () => account.credential)
      if (result?.signIn === 'expired') markExpired(account, result.message || '登录已失效，请重新登录')
      return result || { outcome: 'failed', message: '签到接口没有返回' }
    } catch (error) {
      return { outcome: 'failed', message: String(error?.message || error).slice(0, 160) }
    }
  }
  const checkinManager = createCheckinManager({
    getConfig: () => config,
    getAccounts: () => accounts,
    checkinAccount,
    refreshCreditsForAccount,
    saveAccounts,
    log,
    onChange: () => {},
  })

  function accountRows() {
    const now = Date.now()
    return accounts.map((account) => {
      let status = '可用'
      let tone = 'good'
      if (account.disabled) { status = '已禁用'; tone = 'muted' }
      else if (account.expired) { status = '已失效'; tone = 'bad' }
      else if (account.cooldownUntil > now) { status = '冷却中'; tone = 'warn' }
      const next = account.cooldownUntil > now ? Math.ceil((account.cooldownUntil - now) / 1000) : 0
      const creditsText = creditsTextOf(account)
      const left = creditsLeftOf(account)
      const creditsGone = left !== null && left <= 0
      if (status === '可用' && creditsGone) tone = 'warn'
      if (status === '可用' && account.noModels) { status = '无可用模型'; tone = 'warn' }
      let subtitle
      if (status === '冷却中') {
        subtitle = account.error ? `${String(account.error).slice(0, 60)}（${next} 秒后恢复）` : `${next} 秒后恢复`
      }
      else if (status === '无可用模型') subtitle = '当前账号套餐没有可用模型'
      else if (status === '可用') {
        if (account.error) subtitle = String(account.error).slice(0, 60)
        else subtitle = creditsGone ? '额度已用尽' : `最近使用：${agoText(account.lastUsed)}`
      }
      else subtitle = account.error || status
      const parts = []
      if (creditsText) parts.push(`额度 ${creditsText}`)
      parts.push(`${formatCount(account.requests || 0)} 次`)
      const streak = checkinStreak(account)
      const checkLabel = checkinShort(account.checkin)
      parts.push(streak > 1 ? `${checkLabel} · 连签 ${streak} 天` : checkLabel)
      return {
        id: account.id,
        status,
        tone,
        disabled: account.disabled === true,
        title: account.nickname || def.name,
        subtitle,
        creditsShort: creditsText ? `额度 ${creditsText}` : '',
        checkinLabel: streak > 1 ? `${checkLabel} · 连签 ${streak} 天` : checkLabel,
        trailing: parts.join(' · '),
        checkinText: checkinDetail(account.checkin),
        checkinStreakText: streak > 0 ? `已连续签到 ${streak} 天` : '暂无连续签到',
        checkinHistoryText: checkinHistoryText(account),
        action: { id: 'acct', args: { id: account.id } },
      }
    })
  }
  function stats() {
    const out = { accounts: accounts.length, usable: usableAccounts().length, requests: 0, errors: 0, tokens: 0, creditsLeft: 0, creditsKnown: 0 }
    for (const account of accounts) {
      out.requests += Number(account.requests) || 0
      out.errors += Number(account.errors) || 0
      out.tokens += Number(account.tokens) || 0
      const left = creditsLeftOf(account)
      if (left !== null) {
        out.creditsKnown += 1
        out.creditsLeft += left
      }
    }
    return out
  }
  function accountCredits(id) {
    const account = accounts.find((a) => a.id === id)
    const c = account?.credits
    if (!c) return { plan: '—', credits: '—', extra: '—', reset: '—', updated: '—', error: '' }
    return {
      plan: c.plan || def.name,
      credits: c.error ? '—' : c.text || '—',
      extra: '—',
      reset: '—',
      updated: agoText(c.at),
      error: c.error || '',
    }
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
  function setDistribution(value) {
    if (!STRATEGIES.includes(value)) return config.distribution
    config.distribution = value
    writeJson(configFile, config)
    return value
  }
  function setAccountDisabled(id, disabled) {
    const account = accounts.find((a) => a.id === id)
    if (!account) return false
    account.disabled = disabled === true
    saveAccounts()
    return true
  }
  function removeAccount(id) {
    const before = accounts.length
    accounts = accounts.filter((a) => a.id !== id)
    if (accounts.length === before) return false
    pluginCache.delete(id)
    saveAccounts()
    return true
  }
  async function refreshAccountById(id) {
    const account = accounts.find((a) => a.id === id)
    if (!account) return false
    account.expired = false
    account.cooldownUntil = 0
    account.error = ''
    const ok = await refreshCreditsForAccount(account)
    saveAccounts()
    return ok && !account.expired
  }
  function accessInfo() {
    const baseURL = `http://127.0.0.1:${port || config.port}/v1`
    const modelIds = models.map((model) => model.id)
    return {
      baseURL,
      apiKey: config.apiKey,
      models: modelIds,
      text: JSON.stringify({ baseURL, apiKey: config.apiKey, models: modelIds }, null, 2),
    }
  }
  function uiState() {
    const usable = usableAccounts().length
    const s = stats()
    let statusText = '未登录'
    let hint = def.kind === 'zcode'
      ? '选登录站点后点网页登录，或粘贴 GLM Coding Plan API Key。'
      : def.kind === 'raccoon'
        ? '点网页登录在浏览器授权；也可粘贴回调链接或 Token。'
        : ['zcode', 'trae', 'raccoon'].includes(def.kind)
          ? '点网页登录，在浏览器完成授权后回到面板。'
          : '选登录方式，按提示填写后点登录。'
    let hintTone = 'info'
    if (login.status === 'starting') {
      statusText = '正在准备登录'
      hint = '请稍候…'
    } else if (login.status === 'waiting') {
      statusText = '等待浏览器授权'
      hint = login.message || '请在浏览器完成登录，完成后回到面板。'
      hintTone = 'warn'
    } else if (login.status === 'code') {
      statusText = '等待验证码'
      hint = login.message || '请输入验证码。'
      hintTone = 'warn'
    } else if (login.status === 'error' && !loggedIn()) {
      statusText = '登录失败'
      hint = login.error || '请重试。'
      hintTone = 'bad'
    } else if (loggedIn()) {
      if (usable === 0) {
        statusText = '全部账号不可用'
        hint = '所有账号都在冷却或登录失效，等冷却结束或重新登录。'
        hintTone = 'bad'
      } else if (models.length === 0) {
        statusText = '已登录但无可用模型'
        hint = '当前账号套餐没有可用模型；换账号或开通会员后点「刷新」。'
        hintTone = 'warn'
      } else {
        statusText = `已登录 ${usable}/${accounts.length}`
        hint = '在「设置 → 模型」用下面的接入地址和 Key 添加自定义模型。'
        hintTone = 'good'
      }
    } else if (lastError) {
      statusText = '网关异常'
      hint = lastError
      hintTone = 'bad'
    }
    const accountNames = accounts.length === 0
      ? '—'
      : accounts.map((a) => `${a.nickname || def.name}${a.expired ? '（失效）' : a.cooldownUntil > Date.now() ? '（冷却）' : ''}`).join('、')
    const key = config.apiKey
    return {
      statusText,
      account: accountNames,
      accountCount: String(accounts.length),
      statsAccounts: `${s.usable} / ${s.accounts}`,
      statsRequests: formatCount(s.requests),
      statsTokens: formatTokens(s.tokens),
      statsCredits: s.creditsKnown > 0 ? `${s.creditsKnown} 个账号` : '—',
      hasDisabled: accounts.some((account) => account.disabled === true),
      modelCount: String(models.length),
      baseURL: `http://127.0.0.1:${port || config.port}/v1`,
      apiKeyMasked: `${key.slice(0, 6)}…${key.slice(-4)}`,
      modelsText: models.length > 0 ? models.map((model) => model.id).join('、') : '—',
      hint,
      hintTone,
      hasAccounts: accounts.length > 0,
      loginStatus: login.status,
    }
  }
  function checkAuth(req) {
    const header = String(req.headers.authorization || '')
    const key = header.replace(/^Bearer\s+/i, '').trim()
    return key === config.apiKey
  }
  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      if (!checkAuth(req)) return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
      return sendJson(res, 200, {
        ok: true,
        provider,
        loggedIn: loggedIn(),
        accounts: accounts.length,
        usable: usableAccounts().length,
        login: login.status,
        models: models.length,
        port: port || config.port,
      })
    }
    if (url.pathname.startsWith('/v1/')) {
      if (!checkAuth(req)) return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return sendJson(res, 200, {
          object: 'list',
          data: models.map((model) => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: provider,
            ...(model.name ? { name: model.name } : {}),
          })),
        })
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return chat(req, res).finally(flushSave)
      return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
    }
    return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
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
            try {
              sendJson(res, 500, { error: { message: lastError, type: 'server_error' } })
            } catch {
              /* ignore */
            }
          })
        })
        s.once('error', (error) => {
          if (error?.code === 'EADDRINUSE' && tries < 8) {
            tries += 1
            setTimeout(attempt, 1000)
            return
          }
          lastError = error?.code === 'EADDRINUSE' ? `端口 ${candidate} 被占用，网关没有启动` : error?.message || String(error)
          log(`relay listen failed: ${lastError}`)
          reject(error)
        })
        s.listen(candidate, '127.0.0.1', () => {
          server = s
          s.unref?.()
          port = candidate
          log(`relay listening on 127.0.0.1:${port}`)
          if (!creditsTimer) {
            creditsTimer = setInterval(() => {
              refreshCredits(false).catch(() => {})
            }, CREDITS_TTL_MS)
            creditsTimer.unref?.()
          }
          if (!modelsTimer) {
            modelsTimer = setInterval(() => {
              if (loggedIn()) fetchModels().catch(() => {})
            }, 10 * 60 * 1000)
            modelsTimer.unref?.()
          }
          if (loggedIn()) {
            fetchModels().catch(() => {})
            refreshCredits(false).catch(() => {})
          }
          checkinManager.start()
          resolve(port)
        })
      }
      attempt()
    })
  }
  function stop() {
    checkinManager.stop()
    flushSave()
    if (creditsTimer) {
      clearInterval(creditsTimer)
      creditsTimer = null
    }
    if (modelsTimer) {
      clearInterval(modelsTimer)
      modelsTimer = null
    }
    if (!server) return
    try {
      server.close()
    } catch {
      /* ignore */
    }
    server = null
  }

  return {
    kind: provider,
    loginMode: def.loginMode,
    loginOptions: def.loginOptions,
    apiKeySites: def.apiKeySites || [],
    start,
    stop,
    startLogin,
    submitLoginCode,
    checkinSupported: true,
    getAutoCheckin() {
      return config.autoCheckin !== false
    },
    setAutoCheckin(value) {
      config.autoCheckin = value !== false
      writeJson(configFile, config)
      log(`autoCheckin -> ${config.autoCheckin}`)
      if (config.autoCheckin) {
        checkinManager.start()
        checkinManager.runAll({ manual: true }).catch(() => {})
      }
      return config.autoCheckin
    },
    runCheckin(accountId = '', options = {}) {
      return checkinManager.runAll({ ...options, manual: true, accountId })
    },
    checkinSummary() {
      return summarizeCheckin(accounts, config.autoCheckin !== false)
    },
    importPat,
    importApiKey,
    async refresh() {
      await refreshCredits(false).catch(() => {})
      return true
    },
    refreshModels: () => fetchModels(true),
    refreshCredits,
    accountCredits,
    accessInfo,
    uiState,
    accountRows,
    stats,
    enableAllAccounts,
    resetStats,
    setDistribution,
    setAccountDisabled,
    removeAccount,
    refreshAccountById,
    get distribution() {
      return config.distribution
    },
    logoutAll() {
      accounts = []
      saveAccounts()
      pluginCache.clear()
      login.status = 'idle'
      login.message = ''
      login.error = ''
    },
    get port() {
      return port || config.port
    },
    get models() {
      return models
    },
    get loggedIn() {
      return loggedIn()
    },
    get accountCount() {
      return accounts.length
    },
  }
}
