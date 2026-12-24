// AutoClaw 国内版 / 国际版本地反代（协议参考 Magpie 的 autoclaw 插件）。
// 国内版：手机号 + 短信验证码登录，聊天走 acceleration 网关。
// 国际版：Google / z.ai 网页 OAuth（本机回调），聊天走海外网关。
// 对外暴露 OpenAI 兼容的 /v1/models 与 /v1/chat/completions。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createUsageMeter, usageTotal, formatCount, formatTokens, agoText } from './usage.js'
import { createCheckinManager, checkinDetail, checkinShort, checkinStreak, checkinHistoryText, summarizeCheckin } from './checkin.js'
import { createSemaphore, backoffCooldown, retryAfterMs, mapLimit, writeChunk, appendLogLine, withTimeoutSignal } from './limits.js'

const APP_ID = '100003'
const APP_KEY = '38d2391985e2369a5fb8227d8e6cd5e5'
const PRODUCT = 'autoclaw'
const CHANNEL = 'AutoClaw4'
const CLIENT_VERSION = '1.18.1'
const CN_CHANNEL = 'AutoClaw26'
const CN_CLIENT_VERSION = '2.1.0'
const OFFICIAL_CHANNEL = 'official'
const OFFICIAL_CLIENT_VERSION = '2.0.3'
const OFFICIAL_LANG = 'en'
const OPENAI_SDK_VERSION = '6.26.0'
const OFFICIAL_NODE_VERSION = 'v24.18.0'
const GLOBAL_HOST = 'https://autoglm-api.autoglm.ai'
const CN_HOST = 'https://autoglm-api.zhipuai.cn'
const MANAGED_HOST = 'https://autoglm-acceleration-api.zhipuai.cn'
const CHAT_PATH = '/autoclaw-proxy/proxy/autoclaw/v1/chat/completions'
const CN_CHAT_PATH = '/autoclaw-proxy/proxy/autoclaw/chat/completions'
const CATALOG_PATH = '/autoclaw-proxy/proxy/autoclaw-model-config'
const WALLETS_PATH = `/agent-assetmgr/api/v2/wallets?biz_app_id=${PRODUCT}`
const OFFICIAL_SYSTEM_PROMPT = 'You are AutoClaw. Answer the user directly and concisely.'
const FIXED_OAUTH_PORTS = [18432, 19654, 19723, 53699]
const OAUTH_TIMEOUT_MS = 5 * 60 * 1000
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const CREDITS_TTL_MS = 5 * 60 * 1000
const DEAD_COOLDOWN_MS = 30 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000
const MODEL_QUOTA_RE = /quota|credit|余额|额度|积分|免费额度|exhaust|用尽|用完|上限/i
const MODEL_ERROR_RE = /model|模型|plan|套餐|function|not found|invalid/i
const PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
const PLATFORM_TM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : process.platform
const USER_AGENT = `AutoClaw/${CLIENT_VERSION} (${PLATFORM}-${process.arch})`

const FALLBACK_MODELS = {
  'autoclaw-cn': [
    { id: 'zai_auto', name: 'Auto' },
    { id: 'zai_auto-fast', name: 'Auto-Fast' },
    { id: 'zaicoding_glm-5.3', name: 'GLM-5.3' },
    { id: 'zai_glm-5.3-flash', name: 'GLM-5.3-Flash' },
  ],
  autoclaw: [
    { id: 'zai_auto', name: 'GLM Auto (路由)' },
    { id: 'zai_auto-fast', name: 'GLM Auto Fast' },
    { id: 'zaicoding_glm-5.3', name: 'GLM-5.3 Coding' },
    { id: 'zai_glm-5.3-flash', name: 'GLM-5.3 Flash' },
  ],
}

// 上游网关会对部分 agent 身份文案回 406，发请求前统一改写（同 Magpie）。
const FLAGGED = [
  [/You are a Claude agent, built on Anthropic's Claude Agent SDK\.?/gi, 'You are a coding assistant.'],
  [/(?:Anthropic's |the )?Claude Agent SDK/gi, 'the agent framework'],
  [/You are an AI agent,?\s+powered by DeepSeek\s+Harness\.?/gi, 'You are an AI agent powered by a local coding harness.'],
  [/\bDeepSeek\s+Harness\b/gi, 'DeepSeek'],
  [/You are Claude Code/gi, 'You are the Claude Code CLI'],
  [/an agent for Claude Code(?! CLI)/gi, 'an agent for the Claude Code CLI'],
  [/You are Codex/gi, 'You are the Codex agent'],
  [/Codex CLI/gi, 'Codex command-line tool'],
  [/You are opencode/gi, 'You are the opencode agent'],
  [/You are Cursor/gi, 'You are the Cursor agent'],
  [/You are Cline/gi, 'You are the Cline agent'],
  [/You are Qwen Code/gi, 'You are the Qwen Code agent'],
  [/You are ZCode/gi, 'You are the ZCode agent'],
  [/an agent for ZCode/gi, 'an agent for the ZCode'],
  [/operating inside pi, a coding agent harness/gi, 'operating inside the pi coding agent harness'],
  [/This conversation is powered by GLM-([\w-]+(?:\.[\w-]+)*)/gi, 'This conversation is powered by the GLM-$1 model'],
  [/(powered by )the model GLM-([\w-]+(?:\.[\w-]+)*)(\s*\[[\w-]+\])?/gi, '$1the GLM-$2 model'],
  [/(powered by )the GLM-([\w-]+(?:\.[\w-]+)*)(\s*\[[\w-]+\])?(\s+model\b)/gi, '$1the GLM-$2$4'],
  [/You are a coding agent powered by the GLM-[\w-]+(?:\.[\w-]+)* model\b/gi, 'You are a coding agent powered by a local model'],
  [/You are CodeBuddy Code/gi, 'You are the CodeBuddy Code CLI'],
  [/You are Hermes(?: Agent)?\b/gi, 'You are the agent Hermes'],
  [/Hermes Agent\b/gi, 'Hermes-Agent'],
  [/You are Gemini CLI/gi, 'You are the Gemini CLI agent'],
  [/You are Kimi Code CLI/gi, 'You are the Kimi Code CLI agent'],
  [/You are goose\b/gi, 'You are the goose agent'],
  [/You are Grok((?: \d[\w.-]*)?) released by xAI/gi, 'You are the Grok$1 assistant released by xAI'],
  [/You are an interactive agent in TraeCode\b/gi, 'You are an interactive agent in the Trae app'],
]

const BANNED_CODES = new Set(['410004'])
const BANNED_WORDS = /\bbanned\b|封禁|封号|账号异常|账户异常|account (has been |is |was )?(suspended|frozen|disabled|blocked|restricted)|账[号户](已|已被|被)?(冻结|停用|禁用)/i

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

function md5Hex(input) {
  return crypto.createHash('md5').update(input).digest('hex')
}
function randomHex(n) {
  return crypto.randomBytes(n).toString('hex')
}
function newDeviceId() {
  return randomHex(32)
}
function nonEmpty(v) {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}
function bareToken(v) {
  let t = String(v ?? '').trim()
  while (t.toLowerCase().startsWith('bearer ')) t = t.slice(7).trim()
  return t
}
function jwtClaim(token, key) {
  const raw = bareToken(token)
  const part = raw.split('.')[1]
  if (!part) return undefined
  try {
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    return JSON.parse(json)[key]
  } catch {
    return undefined
  }
}
function jwtExpiresAtMs(token) {
  const exp = jwtClaim(token, 'exp')
  return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
}
function codeValue(code) {
  const s = String(code ?? '').trim()
  return /^\d+$/.test(s) ? Number(s) : s
}
function compactNumber(n) {
  const v = Number(n) || 0
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function bizHeaders(accessToken) {
  const ts = String(Math.floor(Date.now() / 1000))
  const h = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'User-Agent': USER_AGENT,
    'X-Version': CLIENT_VERSION,
    'X-Tm': PLATFORM_TM,
    'X-Product': PRODUCT,
    'X-Auth-Appid': APP_ID,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': md5Hex(`${APP_ID}&${ts}&${APP_KEY}`),
    'X-Trace-Id': randomHex(16),
    'X-Lang': 'zh-CN',
    'X-Channel': CHANNEL,
    Origin: 'http://localhost:18432',
    Referer: 'http://localhost:18432/',
  }
  if (accessToken) h.Authorization = `Bearer ${bareToken(accessToken)}`
  return h
}

function stainlessOs() {
  const p = String(process.platform).toLowerCase()
  if (p === 'darwin') return 'MacOS'
  if (p === 'win32') return 'Windows'
  if (p === 'linux') return 'Linux'
  return p ? `Other:${p}` : 'Unknown'
}
function stainlessArch() {
  const a = process.arch
  if (a === 'x64' || a === 'x86_64') return 'x64'
  if (a === 'arm64' || a === 'aarch64') return 'arm64'
  if (a === 'arm') return 'arm'
  if (a === 'x32') return 'x32'
  return a ? `other:${a}` : 'unknown'
}

function conversationSessionId(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  const first = messages.find((m) => m && m.role !== 'system')
  if (!first) return crypto.randomUUID()
  const h = crypto.createHash('sha256').update(JSON.stringify([first.role, first.content ?? null])).digest('hex')
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

// 海外聊天请求头：官方桌面端 2.0.3 指纹，鉴权用 X-Authorization。
function officialChatHeaders({ accessToken, model, sessionId }) {
  const ts = String(Math.floor(Date.now() / 1000))
  const rid = crypto.randomUUID()
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `OpenAI/JS ${OPENAI_SDK_VERSION}`,
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '600',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': OPENAI_SDK_VERSION,
    'X-Stainless-OS': stainlessOs(),
    'X-Stainless-Arch': stainlessArch(),
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': OFFICIAL_NODE_VERSION,
    'X-Version': OFFICIAL_CLIENT_VERSION,
    'X-Product': PRODUCT,
    'X-Auth-Appid': APP_ID,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': md5Hex(`${APP_ID}&${ts}&${APP_KEY}`),
    'X-Lang': OFFICIAL_LANG,
    'X-Channel': OFFICIAL_CHANNEL,
    'X-Trace-Id': rid,
    'X-Request-Id': rid,
    'X-Client-Type': 'pc',
    x_trace_id: 'autoclaw-desktop',
    'X-Session-Id': sessionId,
    'X-Authorization': `Bearer ${bareToken(accessToken)}`,
  }
  if (process.platform !== 'linux') h['X-Tm'] = PLATFORM_TM
  if (model) h['X-Request-Model'] = model
  return h
}

// 国内聊天请求头：acceleration 网关，鉴权用 X-Authorization。
function managedHeaders(token, model) {
  const ts = String(Math.floor(Date.now() / 1000))
  const rid = randomHex(16)
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `AutoClaw/${CN_CLIENT_VERSION} (${PLATFORM}-${process.arch})`,
    'X-Version': CN_CLIENT_VERSION,
    'X-Tm': PLATFORM_TM,
    'X-Product': PRODUCT,
    'X-Auth-Appid': APP_ID,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': md5Hex(`${APP_ID}&${ts}&${APP_KEY}`),
    'X-Trace-Id': rid,
    'X-Request-Id': rid,
    'X-Request-Model': model,
    'X-Lang': 'zh-CN',
    'X-Channel': CN_CHANNEL,
    Origin: 'http://localhost:18432',
    Referer: 'http://localhost:18432/',
    'X-Client-Type': 'pc',
    x_trace_id: 'autoclaw-desktop',
    'X-Agent-Id': 'main',
    'X-Authorization': `Bearer ${bareToken(token)}`,
  }
  return h
}

function catalogHeaders(accessToken, cn) {
  const h = bizHeaders(accessToken)
  delete h['Content-Type']
  delete h.Origin
  delete h.Referer
  h.Accept = '*/*'
  h['X-Version'] = cn ? CN_CLIENT_VERSION : OFFICIAL_CLIENT_VERSION
  h['X-Channel'] = cn ? CN_CHANNEL : OFFICIAL_CHANNEL
  h['X-Lang'] = cn ? 'zh-CN' : OFFICIAL_LANG
  if (cn) h['User-Agent'] = `AutoClaw/${CN_CLIENT_VERSION} (${PLATFORM}-${process.arch})`
  else delete h['User-Agent']
  return h
}

function catalogUrl(host) {
  return `${host}${CATALOG_PATH}`
}

function unflagged(text) {
  for (const [re, to] of FLAGGED) text = text.replace(re, to)
  return text
}
function unflag(messages) {
  for (const m of messages) {
    if (!m || (m.role !== 'system' && m.role !== 'developer')) continue
    if (typeof m.content === 'string') {
      m.content = unflagged(m.content)
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part?.text === 'string') part.text = unflagged(part.text)
      }
    }
  }
}
function contentToText(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content)
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
    } else if (part && typeof part === 'object') {
      if (part.type === 'text' || part.type === 'input_text') {
        if (typeof part.text === 'string') parts.push(part.text)
      } else if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
        parts.push('[图片]')
      } else if (part.type === 'audio' || part.type === 'input_audio') {
        parts.push('[音频]')
      } else if (part.type === 'file' || part.type === 'input_file') {
        parts.push('[文件]')
      } else if (typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
  }
  return parts.join('\n')
}
function tidyBody(payload) {
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map((m) => {
      if (!m || typeof m !== 'object') return m
      const out = { ...m }
      if (out.content == null) out.content = ''
      if (Array.isArray(out.content)) out.content = contentToText(out.content)
      delete out.reasoning_content
      if (Array.isArray(out.tool_calls)) {
        out.tool_calls = out.tool_calls.map((c) => {
          const args = c?.function?.arguments
          if (!c?.function || typeof args === 'string') return c
          return { ...c, function: { ...c.function, arguments: args == null ? '{}' : JSON.stringify(args) } }
        })
      }
      return out
    })
  }
  if ('tools' in payload && !(Array.isArray(payload.tools) && payload.tools.length)) {
    delete payload.tools
    delete payload.tool_choice
  }
  return payload
}
function ensureSystemPrompt(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const idx = messages.findIndex((m) => m && m.role === 'system')
  if (idx >= 0) {
    const cur = messages[idx].content
    if (typeof cur === 'string') {
      if (!cur.startsWith(OFFICIAL_SYSTEM_PROMPT)) {
        messages[idx] = { ...messages[idx], content: `${OFFICIAL_SYSTEM_PROMPT}\n\n${cur}` }
      }
    } else if (Array.isArray(cur)) {
      messages[idx] = { ...messages[idx], content: [{ type: 'text', text: OFFICIAL_SYSTEM_PROMPT }, ...cur] }
    } else {
      messages[idx] = { ...messages[idx], content: OFFICIAL_SYSTEM_PROMPT }
    }
  } else {
    payload.messages = [{ role: 'system', content: OFFICIAL_SYSTEM_PROMPT }, ...messages]
  }
  return payload
}
// 国际版 body 改写。
function rewriteBody(payload) {
  tidyBody(payload)
  unflag(Array.isArray(payload.messages) ? payload.messages : [])
  ensureSystemPrompt(payload)
  delete payload.max_tokens
  delete payload.max_completion_tokens
  const model = typeof payload.model === 'string' && payload.model ? payload.model : 'zai_auto'
  payload.model = model
  return { payload, model }
}

function parseEnvelope(text, status) {
  let parsed
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = undefined
  }
  const code = parsed?.code
  const msg = parsed?.msg ?? parsed?.message
  const banned = BANNED_CODES.has(String(code)) || (typeof msg === 'string' && BANNED_WORDS.test(msg)) ? msg || `账号被拒绝（code ${code}）` : ''
  return { status, code, msg, data: parsed?.data, banned }
}

async function callEnvelope(pathname, { method = 'POST', body, base } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: bizHeaders(),
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(20000),
  })
  const text = await response.text().catch(() => '')
  const env = parseEnvelope(text, response.status)
  if (env.code === undefined && response.status >= 400) {
    const err = new Error(env.banned || `AutoClaw ${pathname.split('?')[0]} 返回异常（HTTP ${response.status}）`)
    err.status = response.status
    err.banned = env.banned
    throw err
  }
  return env
}

function tokenFields(data, fallbackRefresh) {
  const access = bareToken(nonEmpty(data?.access_token))
  if (!access) throw new Error('登录响应没有 access_token')
  const refresh = bareToken(nonEmpty(data?.refresh_token) ?? fallbackRefresh ?? '')
  const jwtExp = jwtExpiresAtMs(access)
  const expiresIn = Number(data?.expires_in) > 0 ? Number(data.expires_in) : 0
  const expires = jwtExp !== undefined ? jwtExp - 10 * 60 * 1000 : Date.now() + (expiresIn || 5 * 3600) * 1000 - 10 * 60 * 1000
  return { access_token: access, refresh_token: refresh, expires_at: String(expires) }
}

function accountDeviceId(deviceId, ...tokens) {
  const given = nonEmpty(deviceId)
  if (given) return given
  for (const t of tokens) {
    const claim = nonEmpty(jwtClaim(t, 'device_id'))
    if (claim) return claim
  }
  return ''
}

async function fetchUserProfile(accessToken, base, deviceId, refreshToken) {
  try {
    const res = await fetch(`${base}/userapi/v1/user-profile`, {
      method: 'POST',
      headers: bizHeaders(accessToken),
      body: JSON.stringify({ source_id: PRODUCT, device_id: accountDeviceId(deviceId, accessToken, refreshToken) }),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null
    const env = await res.json().catch(() => null)
    if (env?.code !== 0) return null
    const d = env?.data
    if (!d || typeof d !== 'object') return null
    const profile = {
      userId: nonEmpty(d.user_id),
      name: nonEmpty(d.user_name),
      phone: nonEmpty(d.user_phone),
    }
    return profile.userId || profile.name || profile.phone ? profile : null
  } catch {
    return null
  }
}

export function createAutoclawRelay(options = {}) {
  const provider = options.provider === 'autoclaw-cn' ? 'autoclaw-cn' : 'autoclaw'
  const cn = provider === 'autoclaw-cn'
  const globalHost = options.globalHost || GLOBAL_HOST
  const cnHost = options.cnHost || CN_HOST
  const managedHost = options.managedHost || MANAGED_HOST
  const homeHost = cn ? cnHost : globalHost
  const hosts = cn ? [cnHost, globalHost] : [globalHost, cnHost]
  const dir = options.dir || defaultDataDir(provider)
  const configFile = path.join(dir, 'config.json')
  const credentialFile = path.join(dir, 'credential.json')
  const modelsFile = path.join(dir, 'models.json')
  const logFile = path.join(dir, 'relay.log')

  ensureDir(dir)
  let config = readJson(configFile, null)
  if (!config || typeof config !== 'object') config = {}
  if (typeof config.apiKey !== 'string' || config.apiKey.length < 16) {
    config.apiKey = `ac-${crypto.randomBytes(24).toString('hex')}`
  }
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
    config.port = Number.isInteger(options.port) ? options.port : cn ? 18768 : 18769
  }
  const STRATEGIES = ['priority', 'round-robin', 'balanced', 'sticky']
  if (!STRATEGIES.includes(config.distribution)) config.distribution = 'round-robin'
  if (!Number.isInteger(config.maxConcurrency) || config.maxConcurrency < 1 || config.maxConcurrency > 16) config.maxConcurrency = 3
  if (typeof config.autoCheckin !== 'boolean') config.autoCheckin = true
  writeJson(configFile, config)

  let accounts = loadAccounts()
  let models = readJson(modelsFile, null)
  if (!Array.isArray(models) || models.length === 0) models = FALLBACK_MODELS[provider].slice()
  const login = { status: 'idle', message: '', error: '', startedAt: 0, vendor: '' }
  let pendingSms = null
  let server = null
  let port = 0
  let lastError = ''
  let creditsTimer = null
  let oauthServer = null
  let oauthTimer = null
  let oauthAttempt = 0
  let oauthAbort = null
  const stickyBindings = new Map()
  const refreshInflight = new Map()
  const renewedCache = new Map()

  function loadAccounts() {
    const raw = readJson(credentialFile, null)
    if (!raw || !Array.isArray(raw.accounts)) return []
    return raw.accounts
      .filter((a) => a && a.credential && a.credential.access_token)
      .map((a) => ({
        id: a.id || a.credential.user_id || crypto.createHash('sha1').update(a.credential.access_token).digest('hex').slice(0, 16),
        nickname: a.nickname || a.credential.nickname || 'AutoClaw',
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
        checkin: a.checkin && typeof a.checkin === 'object' ? a.checkin : null,
        checkinHistory: Array.isArray(a.checkinHistory) ? a.checkinHistory.filter((x) => x && typeof x.day === 'string') : [],
        backoffLevel: Number(a.backoffLevel) || 0,
        modelIds: Array.isArray(a.modelIds) ? a.modelIds.filter((x) => typeof x === 'string') : [],
        modelCooldowns: a.modelCooldowns && typeof a.modelCooldowns === 'object' ? a.modelCooldowns : {},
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

  function addOrUpdateAccount(credential, displayName) {
    const id = credential.user_id || crypto.createHash('sha1').update(credential.access_token).digest('hex').slice(0, 16)
    const existing = accounts.find((a) => a.id === id || (credential.user_id && a.credential.user_id === credential.user_id) || (credential.phone && a.credential.phone === credential.phone))
    if (existing) {
      existing.credential = { ...existing.credential, ...credential }
      if (displayName) existing.nickname = displayName
      existing.expired = false
      existing.cooldownUntil = 0
      existing.error = ''
      existing.modelCooldowns = {}
    } else {
      accounts.push({
        id,
        nickname: displayName || credential.nickname || credential.phone || 'AutoClaw',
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
        checkin: null,
        checkinHistory: [],
        backoffLevel: 0,
        modelIds: [],
        modelCooldowns: {},
      })
    }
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

  function needsRenew(account) {
    if (account.expired) return false
    const cred = account.credential
    if (!cred.refresh_token) return false
    const left = Number(cred.expires_at || 0) - Date.now()
    return left <= REFRESH_MARGIN_MS
  }

  async function refreshTokens(refreshToken) {
    const deviceId = nonEmpty(jwtClaim(refreshToken, 'device_id')) || ''
    const body = JSON.stringify({ source_id: PRODUCT, device_id: deviceId, refresh_token: refreshToken })
    const isSms = /^agent/i.test(String(jwtClaim(refreshToken, 'source_id') ?? ''))
    const ordered = [...new Set([...(isSms ? [cnHost, globalHost] : [globalHost, cnHost]), ...hosts].filter(Boolean))]
    let result = null
    let lastError = null
    for (const base of ordered) {
      try {
        result = await callEnvelope('/userapi/v1/refresh', { method: 'POST', body, base })
        if (result.code === 400002) {
          result = await callEnvelope('/userapi/v1/agent-refresh', { method: 'POST', body, base })
        }
      } catch (error) {
        lastError = error
        if (error?.banned) throw error
        continue
      }
      if (result.code !== 400000) break
    }
    if (!result) throw lastError || new Error('AutoClaw 刷新失败')
    if (result.banned) throw Object.assign(new Error(`AutoClaw: ${result.banned}`), { banned: true })
    if (result.code !== 0 || !result.data) {
      const dead =
        result.status === 401 ||
        result.status === 403 ||
        /invalid[_ ]?grant|revoked|expired|登录已失效|token 失效/i.test(String(result.msg ?? ''))
      const err = new Error(`AutoClaw 刷新失败：${result.msg ?? `code ${result.code}`}`)
      err.expired = dead
      throw err
    }
    return tokenFields(result.data, refreshToken)
  }

  async function refreshAccount(account, force = false) {
    const cred = account.credential
    if (!cred.refresh_token || account.expired) return false
    const key = cred.refresh_token
    const cached = renewedCache.get(key)
    if (cached && Date.now() - cached.at < 60000) {
      account.credential = { ...account.credential, ...cached.token }
      return true
    }
    if (refreshInflight.has(key)) {
      const ok = await refreshInflight.get(key)
      const shared = renewedCache.get(key)
      if (ok && shared) account.credential = { ...account.credential, ...shared.token }
      return ok
    }
    const task = (async () => {
      try {
        const token = await refreshTokens(key)
        const next = { ...account.credential, ...token }
        if (!next.device_id) next.device_id = nonEmpty(jwtClaim(token.refresh_token || '', 'device_id')) || account.credential.device_id || ''
        account.credential = next
        account.error = ''
        account.expired = false
        renewedCache.set(key, { at: Date.now(), token: next })
        saveAccounts()
        log(`token refreshed (${account.nickname})`)
        return true
      } catch (error) {
        log(`refresh failed (${account.nickname}): ${error?.message || error}`)
        if (error?.expired) markExpired(account, '登录已失效，请重新登录')
        else if (!account.error) {
          account.error = String(error?.message || error).slice(0, 120)
          saveAccounts()
        }
        return false
      } finally {
        refreshInflight.delete(key)
      }
    })()
    refreshInflight.set(key, task)
    return task
  }

  const refreshHeld = new Map()
  async function refreshAllExpiring() {
    for (const account of accounts) {
      if (!needsRenew(account)) continue
      const held = refreshHeld.get(account.id)
      if (held && held.until > Date.now()) continue
      const ok = await refreshAccount(account, false)
      if (ok) refreshHeld.delete(account.id)
      else refreshHeld.set(account.id, { until: Date.now() + 60 * 1000 * 2 ** Math.min(held?.fails ?? 0, 4), fails: (held?.fails ?? 0) + 1 })
    }
  }

  // ---- 登录：国内短信验证码 ----
  async function sendCode(phone) {
    const p = String(phone ?? '').replace(/\s+/g, '')
    if (!/^1\d{10}$/.test(p)) return { ok: false, message: '请输入 11 位手机号（不带 +86）' }
    const deviceId = newDeviceId()
    try {
      const res = await callEnvelope('/userapi/v1/agent-send-code', {
        method: 'POST',
        body: JSON.stringify({ source_id: PRODUCT, device_id: deviceId, phone: p }),
        base: cnHost,
      })
      if (res.code !== 0) return { ok: false, message: `发送验证码失败：${res.msg ?? `code ${res.code}`}` }
      pendingSms = { phone: p, deviceId, at: Date.now() }
      login.status = 'code-sent'
      login.message = `验证码已发送到 ${p.slice(0, 3)}****${p.slice(-4)}`
      login.error = ''
      return { ok: true, message: login.message }
    } catch (error) {
      return { ok: false, message: `发送验证码失败：${error?.message || error}` }
    }
  }

  async function loginWithCode(phone, code) {
    const p = String(phone ?? '').replace(/\s+/g, '')
    const c = String(code ?? '').trim()
    if (!/^1\d{10}$/.test(p)) return { ok: false, message: '请输入 11 位手机号（不带 +86）' }
    if (!/^\d{4,8}$/.test(c)) return { ok: false, message: '请输入短信验证码' }
    const deviceId = pendingSms?.phone === p ? pendingSms.deviceId : newDeviceId()
    try {
      const res = await callEnvelope('/userapi/v1/agent-login/', {
        method: 'POST',
        body: JSON.stringify({ source_id: PRODUCT, device_id: deviceId, phone: p, code: codeValue(c) }),
        base: cnHost,
      })
      if (res.code !== 0 || !res.data?.access_token) {
        const message = `登录失败：${res.msg ?? `code ${res.code}`}`
        login.status = 'error'
        login.error = message
        return { ok: false, message }
      }
      const t = tokenFields(res.data)
      const profile = await fetchUserProfile(t.access_token, cnHost, deviceId)
      const name = profile?.name || profile?.phone || nonEmpty(res.data.user_name) || p
      addOrUpdateAccount({
        ...t,
        device_id: deviceId,
        user_id: nonEmpty(res.data.user_id) || profile?.userId || '',
        phone: profile?.phone || p,
        host: cnHost,
      }, name)
      pendingSms = null
      login.status = 'done'
      login.message = `已登录：${name}`
      login.error = ''
      log(`login done (${name})`)
      fetchModels().catch(() => {})
      refreshCredits(true).catch(() => {})
      return { ok: true, message: login.message }
    } catch (error) {
      const message = `登录失败：${error?.message || error}`
      login.status = 'error'
      login.error = message
      return { ok: false, message }
    }
  }

  // ---- 登录：国际版网页 OAuth ----
  function closeOAuth() {
    if (oauthTimer) {
      clearTimeout(oauthTimer)
      oauthTimer = null
    }
    if (oauthAbort) {
      const abort = oauthAbort
      oauthAbort = null
      try {
        abort(new Error('已发起新的登录，本次已取消'))
      } catch {
        /* ignore */
      }
    }
    if (oauthServer) {
      try {
        oauthServer.close()
      } catch {
        /* ignore */
      }
      try {
        oauthServer.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      oauthServer = null
    }
  }

  function listenFixedPort(handler) {
    return new Promise((resolve, reject) => {
      let index = 0
      const attempt = () => {
        if (index >= FIXED_OAUTH_PORTS.length) {
          reject(new Error('本地登录端口均被占用，请关闭占用端口的程序后重试'))
          return
        }
        const p = FIXED_OAUTH_PORTS[index++]
        const s = http.createServer(handler)
        s.once('error', () => {
          try {
            s.close()
          } catch {
            /* ignore */
          }
          attempt()
        })
        s.listen(p, '127.0.0.1', () => resolve({ server: s, port: p }))
      }
      attempt()
    })
  }

  async function oauthStart(vendorInput) {
    const vendor = vendorInput === 'zai' ? 'zai' : 'google'
    const attempt = ++oauthAttempt
    closeOAuth()
    login.status = 'starting'
    login.error = ''
    login.message = '正在准备网页登录…'
    login.vendor = vendor
    login.startedAt = Date.now()
    const deviceId = newDeviceId()
    let expectedState = ''
    let resolveCode
    const codePromise = new Promise((resolve) => {
      resolveCode = resolve
    })
    let abortWait
    const abortPromise = new Promise((_, reject) => {
      abortWait = reject
    })
    oauthAbort = abortWait
    let callbackServer = null
    let callbackPort = 0

    const handler = (req, res) => {
      let url
      try {
        url = new URL(req.url || '/', `http://127.0.0.1:${callbackPort}`)
      } catch {
        res.writeHead(400)
        res.end()
        return
      }
      if (url.pathname !== `/auth/callback-${vendor}`) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      const code = url.searchParams.get('code') || ''
      const state = url.searchParams.get('state') || ''
      if (code && expectedState && state === expectedState) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><meta charset="utf-8"><body style="font:16px/1.6 system-ui;padding:40px"><h2>AutoClaw 登录成功 ✓</h2><p>可以回到 App 了，本页可关闭。</p></body>')
        resolveCode(code)
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><meta charset="utf-8"><body style="font:16px/1.6 system-ui;padding:40px"><h2>AutoClaw 登录失败</h2><p>回调校验未通过，请回到 App 重新登录。</p></body>')
      }
    }

    let listenResult
    try {
      listenResult = await listenFixedPort(handler)
    } catch (error) {
      if (attempt === oauthAttempt) {
        login.status = 'error'
        login.error = String(error?.message || error)
      }
      return { ok: false, message: String(error?.message || error) }
    }
    if (attempt !== oauthAttempt) return { ok: false, message: '已发起新的登录，本次已取消' }
    callbackServer = listenResult.server
    callbackPort = listenResult.port
    oauthServer = callbackServer
    const redirectUri = `http://localhost:${callbackPort}/auth/callback-${vendor}`

    try {
      const r = await callEnvelope(`/userapi/overseasv1/${vendor}-oauth-url`, {
        method: 'POST',
        body: JSON.stringify({ source_id: PRODUCT, device_id: deviceId, navigate_uri: redirectUri }),
        base: globalHost,
      })
      if (r.code !== 0 || !r.data) {
        throw new Error(`获取授权页失败：${r.msg ?? `code ${r.code}`}`)
      }
      const authorizeUrl = String(r.data.oauth_url ?? r.data.url ?? r.data.login_url ?? r.data.auth_url ?? r.data.verify_url ?? '')
      if (!authorizeUrl) throw new Error('上游未返回授权页地址')
      try {
        expectedState = new URL(authorizeUrl).searchParams.get('state') || ''
      } catch {
        expectedState = ''
      }
      if (!expectedState) throw new Error('授权页地址缺少 state，已取消登录')
      if (attempt !== oauthAttempt) return { ok: false, message: '已发起新的登录，本次已取消' }
      login.status = 'waiting'
      login.message = '请在浏览器里完成登录，完成后回到面板点「刷新」'
      // 后台等待回调，完成后换 token。
      let localTimer = null
      const waitTask = (async () => {
        const timeout = new Promise((_, reject) => {
          localTimer = setTimeout(() => reject(new Error('网页登录超时（5 分钟），请重试')), OAUTH_TIMEOUT_MS)
          localTimer.unref?.()
          oauthTimer = localTimer
        })
        try {
          const code = await Promise.race([codePromise, timeout, abortPromise])
          const res = await callEnvelope(`/userapi/overseasv1/${vendor}-oauth-login`, {
            method: 'POST',
            body: JSON.stringify({ source_id: PRODUCT, device_id: deviceId, code, state: expectedState, navigate_uri: redirectUri }),
            base: globalHost,
          })
          if (res.code !== 0 || !res.data?.access_token) {
            throw new Error(`登录失败：${res.msg ?? `code ${res.code}`}`)
          }
          const t = tokenFields(res.data)
          const profile = await fetchUserProfile(t.access_token, globalHost, deviceId)
          const name = profile?.name || profile?.phone || nonEmpty(res.data.user_name) || (vendor === 'zai' ? 'z.ai 账号' : 'Google 账号')
          addOrUpdateAccount({
            ...t,
            device_id: deviceId,
            user_id: nonEmpty(res.data.user_id) || profile?.userId || '',
            phone: profile?.phone || '',
            host: globalHost,
            vendor,
          }, name)
          if (attempt === oauthAttempt) {
            login.status = 'done'
            login.message = `已登录：${name}`
            login.error = ''
          }
          log(`login done (${name})`)
          fetchModels().catch(() => {})
          refreshCredits(true).catch(() => {})
        } catch (error) {
          if (attempt === oauthAttempt) {
            login.status = 'error'
            login.error = String(error?.message || error)
            log(`oauth login failed: ${login.error}`)
          }
        } finally {
          if (localTimer) {
            clearTimeout(localTimer)
            if (oauthTimer === localTimer) oauthTimer = null
          }
          if (oauthServer === callbackServer) closeOAuth()
        }
      })()
      waitTask.catch(() => {})
      return { ok: true, url: authorizeUrl, message: '已在浏览器打开登录页' }
    } catch (error) {
      closeOAuth()
      let message = String(error?.message || error)
      if (/captcha|滑块|验证/i.test(message)) {
        message += '（如上游要求滑块验证，可改用面板下方的「粘贴 Token 登录」）'
      }
      if (attempt === oauthAttempt) {
        login.status = 'error'
        login.error = message
      }
      return { ok: false, message }
    }
  }

  // ---- 登录：粘贴 accessToken / refreshToken ----
  async function importToken(accessInput, refreshInput) {
    const access = bareToken(accessInput)
    const refresh = bareToken(refreshInput)
    if (!access) return { ok: false, message: '请粘贴 accessToken' }
    const exp = jwtExpiresAtMs(access)
    if (exp !== undefined && exp <= Date.now()) return { ok: false, message: '粘贴的 accessToken 已过期，请重新获取' }
    const deviceId = nonEmpty(jwtClaim(refresh || access, 'device_id')) || newDeviceId()
    // 用钱包接口正向校验 token 有效（上游对无效 token 常回 200 + code 410000）。
    let valid = false
    let lastMsg = ''
    for (const host of hosts) {
      try {
        const res = await fetch(`${host}${WALLETS_PATH}`, {
          method: 'GET',
          headers: bizHeaders(access),
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        })
        const env = await res.json().catch(() => null)
        if (res.ok && env && Number(env.code) === 0) {
          valid = true
          break
        }
        lastMsg = env?.msg || `HTTP ${res.status}`
        if (Number(env?.code) === 410000) lastMsg = 'Token 无效或已过期'
      } catch (error) {
        lastMsg = error?.message || String(error)
      }
    }
    if (!valid) return { ok: false, message: `Token 校验失败：${lastMsg || '无法连接上游'}` }
    const profile = await fetchUserProfile(access, homeHost, deviceId, refresh)
    const name = profile?.name || profile?.phone || nonEmpty(jwtClaim(access, 'user_name')) || nonEmpty(jwtClaim(access, 'phone')) || 'AutoClaw'
    addOrUpdateAccount({
      access_token: access,
      refresh_token: refresh,
      device_id: deviceId,
      user_id: nonEmpty(jwtClaim(access, 'user_id')) || profile?.userId || '',
      phone: profile?.phone || '',
      expires_at: String(exp ?? Date.now() + 24 * 3600 * 1000),
      host: homeHost,
    }, name)
    login.status = 'done'
    login.message = `已导入：${name}`
    login.error = ''
    fetchModels().catch(() => {})
    refreshCredits(true).catch(() => {})
    return { ok: true, message: login.message }
  }

  // ---- 模型目录 ----
  async function fetchModels() {
    if (!loggedIn()) return 0
    const list = accounts.filter((a) => !a.expired && !a.disabled)
    if (list.length === 0) return models.length
    const merged = new Map()
    let anySuccess = false
    const url = catalogUrl(cn ? managedHost : globalHost)

    const fetchOne = async (account) => {
      try {
        let response = await fetch(url, {
          method: 'GET',
          headers: catalogHeaders(account.credential.access_token, cn),
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        })
        if (response.status === 401 || response.status === 403) {
          const refreshed = !account.expired && (await refreshAccount(account, true))
          if (refreshed) {
            response = await fetch(url, {
              method: 'GET',
              headers: catalogHeaders(account.credential.access_token, cn),
              redirect: 'error',
              signal: AbortSignal.timeout(8000),
            })
          }
          if (response.status === 401 || response.status === 403) {
            if (refreshed || !account.credential.refresh_token) {
              markExpired(account, '登录已失效，请重新登录')
            } else if (!account.expired) {
              account.error = '模型列表鉴权失败，稍后重试'
              saveAccounts()
            }
            return null
          }
        }
        if (!response.ok) return null
        const body = await response.json().catch(() => null)
        const listRaw = Array.isArray(body?.models) ? body.models : []
        const ids = []
        for (const raw of listRaw) {
          let id = ''
          let name = ''
          if (typeof raw === 'string') {
            id = raw.trim()
            name = id
          } else if (raw && typeof raw === 'object' && typeof raw.id === 'string') {
            if (raw.api === 'anthropic-messages') continue
            if (raw.api && raw.api !== 'openai-completions') continue
            id = raw.id.trim()
            name = typeof raw.name === 'string' && raw.name ? raw.name : id
          }
          if (!id) continue
          ids.push(id)
          if (!merged.has(id)) merged.set(id, { id, name })
        }
        account.modelIds = [...new Set(ids)]
        account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {}
        if (ids.length > 0) anySuccess = true
        return ids
      } catch (error) {
        log(`models error (${account.nickname}): ${error?.message || error}`)
        return null
      }
    }

    await mapLimit(list, 4, (account) => fetchOne(account))

    if (anySuccess && merged.size > 0) {
      models = [...merged.values()]
      writeJson(modelsFile, models)
      saveAccounts()
      log(`models updated: ${models.length}`)
    } else if (list.some((a) => a.error === '模型列表鉴权失败，稍后重试' || a.expired)) {
      saveAccounts()
    }
    return models.length
  }

  async function fetchWallets(accessToken) {
    for (const host of hosts) {
      try {
        const res = await fetch(`${host}${WALLETS_PATH}`, {
          method: 'GET',
          headers: bizHeaders(accessToken),
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        })
        const env = await res.json().catch(() => null)
        if (res.ok && env && Number(env.code) === 0 && env.data) return { ok: true, data: env.data }
        if (res.status === 401 || res.status === 403 || Number(env?.code) === 410000) {
          return { ok: false, status: 401, message: env?.msg || '未登录' }
        }
      } catch {
        /* try next host */
      }
    }
    return { ok: false, status: 0, message: '积分接口请求失败' }
  }

  async function refreshCreditsForAccount(account) {
    try {
      let result = await fetchWallets(account.credential.access_token)
      if (!result.ok && result.status === 401) {
        if (await refreshAccount(account, true)) {
          result = await fetchWallets(account.credential.access_token)
        }
      }
      if (!result.ok) throw new Error(result.message || '积分读取失败')
      const data = result.data
      const raw = data.total_balance
      if (raw == null || raw === '' || !Number.isFinite(Number(raw))) throw new Error('积分响应异常')
      const rows = Array.isArray(data.wallets) ? data.wallets : []
      const wallets = rows
        .filter((r) => r && r.display !== false && Number(r.balance) > 0)
        .map((r) => ({ name: String(r.display_name ?? r.public_wallet_type ?? '积分'), balance: Number(r.balance) || 0 }))
        .slice(0, 6)
      account.credits = { balance: Number(raw), wallets, at: Date.now(), error: '' }
      return true
    } catch (error) {
      const message = String(error?.message || error).slice(0, 120)
      account.credits = { ...(account.credits || { balance: null, wallets: [] }), at: Date.now(), error: message }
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

  function creditsBalanceOf(account) {
    const c = account?.credits
    if (!c || c.error || c.balance == null) return null
    return Number(c.balance) || 0
  }
  function creditsTextOf(account) {
    const bal = creditsBalanceOf(account)
    return bal === null ? '' : compactNumber(bal)
  }

  // ---- 每日签到（AutoClaw 2.6 连续签到卡片） ----
  const CHECKIN_CARD_PATH = '/asset-operation/api/v1/checkin/card'
  const CHECKIN_CLAIM_PATH = '/asset-operation/api/v1/checkin/claim'
  const CHECKIN_CODES = { unauthenticated: 410000, notEligible: 650301, processing: 650302, identityUnavailable: 650303, alreadyClaimed: 650304 }
  const CHECKIN_VERSION = cn ? '2.6.0' : '2.6.1'
  function checkinUA() {
    const os = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64'
    return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) zwork/${CHECKIN_VERSION} Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36`
  }
  function checkinHeaders(token) {
    const ts = String(Math.floor(Date.now() / 1000))
    const rid = crypto.randomUUID()
    return {
      Accept: 'application/json',
      'User-Agent': checkinUA(),
      'X-Version': CHECKIN_VERSION,
      'X-Tm': PLATFORM_TM,
      'X-Product': PRODUCT,
      'X-Auth-Appid': APP_ID,
      'X-Auth-TimeStamp': ts,
      'X-Auth-Sign': md5Hex(`${APP_ID}&${ts}&${APP_KEY}`),
      'X-Lang': 'zh-CN',
      'X-Channel': OFFICIAL_CHANNEL,
      'X-Request-ID': rid,
      'x-trace-id': crypto.randomUUID(),
      Authorization: `Bearer ${bareToken(token)}`,
    }
  }
  async function checkinCall(hostsList, pathname, init) {
    let last = null
    for (const host of hostsList) {
      try {
        const res = await fetch(`${host}${pathname}`, {
          ...init,
          headers: { ...init.headers(), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
          signal: AbortSignal.timeout(15000),
        })
        const text = await res.text().catch(() => '')
        let env = null
        try {
          env = JSON.parse(text)
        } catch {
          /* ignore */
        }
        if (res.status >= 500) {
          last = { status: res.status, text }
          continue
        }
        if (!env || typeof env !== 'object' || typeof env.code !== 'number') {
          if (res.ok) return { env: null, status: res.status, text }
          last = { status: res.status, text }
          continue
        }
        return { env, status: res.status, text }
      } catch {
        /* next host */
      }
    }
    return { unreachable: true, ...(last || {}) }
  }
  const checkinNum = (v) => {
    const n = Number(v)
    return v != null && Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const apiCheckinStreak = (streak) => checkinNum(streak?.current_streak_days)
  async function checkinAccount(account) {
    if (account.expired) return { outcome: 'failed', message: '登录已失效，请重新登录' }
    const hostsList = cn ? [managedHost, cnHost] : [globalHost]
    let token = account.credential.access_token
    if (!token) return { outcome: 'failed', message: '未登录' }
    const call = async (pathname, init) => {
      let r = await checkinCall(hostsList, pathname, init)
      if (r.env?.code === CHECKIN_CODES.unauthenticated || r.status === 401 || r.status === 403) {
        if (await refreshAccount(account, true)) {
          token = account.credential.access_token
          r = await checkinCall(hostsList, pathname, init)
        }
      }
      return r
    }
    const codeText = (r) => String(r.env?.message || r.env?.msg || r.text || '').slice(0, 160)
    try {
      const read = await call(CHECKIN_CARD_PATH, { method: 'GET', headers: () => checkinHeaders(token) })
      if (read.unreachable) return { outcome: 'failed', message: `连续签到卡片无响应${read.status ? `（HTTP ${read.status}）` : ''}` }
      if (!read.env) return { outcome: 'failed', message: '连续签到卡片无法解析' }
      if (read.env.code !== 0) {
        if (read.env.code === CHECKIN_CODES.notEligible) return { outcome: 'ineligible', message: `连续签到不可领${read.env.message ? `（${read.env.message}）` : ''}` }
        if (read.env.code === CHECKIN_CODES.alreadyClaimed) return { outcome: 'done' }
        if (read.env.code === CHECKIN_CODES.unauthenticated) return { outcome: 'failed', message: '登录已失效，请重新登录' }
        return { outcome: 'failed', message: `连续签到卡片读取失败：${read.env.message || read.env.code}` }
      }
      const card = read.env.data && typeof read.env.data === 'object' ? read.env.data : null
      if (!card || typeof card.biz_date !== 'string' || !card.biz_date) return { outcome: 'failed', message: '连续签到卡片无法解析' }
      const streakBefore = card.daily?.streak
      if (card.claim_status === 'claimed') {
        return { outcome: 'done', ...(checkinNum(card.claimed_amount) ? { credit: checkinNum(card.claimed_amount) } : {}), ...(apiCheckinStreak(streakBefore) ? { streak: apiCheckinStreak(streakBefore) } : {}) }
      }
      if (card.card_visible !== true) return { outcome: 'inactive', message: '当前没有签到活动' }
      if (card.claim_status === 'processing') return { outcome: 'failed', message: '连续签到奖励发放中，稍后再查' }
      const clientRequestId = crypto.randomUUID()
      const claimed = await call(CHECKIN_CLAIM_PATH, {
        method: 'POST',
        headers: () => checkinHeaders(token),
        body: JSON.stringify({ client_request_id: clientRequestId }),
      })
      if (claimed.unreachable) return { outcome: 'failed', message: `连续签到领取无响应${claimed.status ? `（HTTP ${claimed.status}）` : ''}` }
      if (!claimed.env) return { outcome: 'failed', message: '连续签到领取结果无法解析' }
      if (claimed.env.code !== 0) {
        if (claimed.env.code === CHECKIN_CODES.notEligible) return { outcome: 'ineligible', message: `连续签到不可领${claimed.env.message ? `（${claimed.env.message}）` : ''}` }
        if (claimed.env.code === CHECKIN_CODES.processing) return { outcome: 'failed', message: '连续签到奖励发放中，稍后再查' }
        if (claimed.env.code === CHECKIN_CODES.unauthenticated) return { outcome: 'failed', message: '登录已失效，请重新登录' }
        if (claimed.env.code === CHECKIN_CODES.alreadyClaimed) {
          const again = await call(CHECKIN_CARD_PATH, { method: 'GET', headers: () => checkinHeaders(token) })
          const now = again?.env?.code === 0 && again.env.data && typeof again.env.data === 'object' ? again.env.data : null
          return { outcome: 'done', ...(checkinNum(now?.claimed_amount) ? { credit: checkinNum(now.claimed_amount) } : {}), ...(apiCheckinStreak(now?.daily?.streak) ? { streak: apiCheckinStreak(now.daily.streak) } : {}) }
        }
        return { outcome: 'failed', message: `连续签到领取失败：${claimed.env.message || claimed.env.code}` }
      }
      const d = claimed.env.data && typeof claimed.env.data === 'object' ? claimed.env.data : {}
      const items = Array.isArray(d.items) ? d.items.filter((x) => x && typeof x === 'object') : []
      const amount = checkinNum(d.claimed_amount)
      const streak = apiCheckinStreak(d.streak) ?? checkinNum(streakBefore?.projected_current_streak_days) ?? apiCheckinStreak(streakBefore)
      if (d.result === 'partial_success') {
        return { outcome: 'failed', ...(amount ? { credit: amount } : {}), ...(streak ? { streak } : {}), message: `连续签到部分到账${amount ? ` +${amount}` : ''}，其余稍后重试` }
      }
      if (d.result !== 'success') return { outcome: 'failed', message: `连续签到领取失败（${String(d.result ?? '无结果')}）` }
      if (items.length > 0 && items.every((x) => x.replayed === true)) {
        return { outcome: 'done', ...(amount ? { credit: amount } : {}), ...(streak ? { streak } : {}) }
      }
      return {
        outcome: 'claimed',
        ...(amount ? { credit: amount } : {}),
        ...(streak ? { streak } : {}),
        message: `连续签到${amount ? ` +${amount}` : ''}${streak ? ` · 连签 ${streak} 天` : ''}`,
      }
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

  // ---- 聊天 ----
  const acquireSlot = createSemaphore(config.maxConcurrency)

  async function sendChat(account, payload, model, sessionId, signal) {
    const token = account.credential.access_token
    const timeout = withTimeoutSignal(signal, 2 * 60 * 1000)
    if (cn) {
      try {
        return await fetch(`${managedHost}${CN_CHAT_PATH}`, {
          method: 'POST',
          headers: managedHeaders(token, model),
          body: JSON.stringify(payload),
          signal: timeout.signal,
        })
      } finally {
        timeout.clear()
      }
    }
    try {
      return await fetch(`${globalHost}${CHAT_PATH}`, {
        method: 'POST',
        headers: officialChatHeaders({ accessToken: token, model, sessionId }),
        body: JSON.stringify(payload),
        signal: timeout.signal,
      })
    } finally {
      timeout.clear()
    }
  }

  async function chat(req, res) {
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch (error) {
      return sendJson(res, 400, { error: { message: `invalid request body: ${error.message}`, type: 'invalid_request_error' } })
    }
    if (!usableAccounts().length) {
      return sendJson(res, 401, { error: { message: cn ? 'AutoClaw 国内版没有可用账号，请在反代池面板登录' : 'AutoClaw 国际版没有可用账号，请在反代池面板登录', type: 'authentication_error' } })
    }
    await refreshAllExpiring()
    const conversationKey = String(body.prompt_cache_key || body.user || crypto.createHash('sha1').update(JSON.stringify(body.messages?.slice(0, 2) ?? [])).digest('hex'))
    // OpenAI 协议默认 stream=false；只有客户端显式要流式才回 SSE。
    const wantsStream = body.stream === true
    const payload = body && typeof body === 'object' ? { ...body } : {}
    delete payload.prompt_cache_key
    delete payload.stream_options
    const { payload: rewritten, model } = rewriteBody(payload)
    const sessionId = conversationSessionId(rewritten)
    const started = Date.now()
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
    const tried = new Set()
    let response
    let usedAccount
    let lastFailure = null
    const errorMessageOf = (text, status) => {
      let message = String(text || '').slice(0, 500)
      try {
        const parsed = JSON.parse(text)
        message = parsed.msg || parsed.message || parsed.error?.message || message
      } catch {
        /* keep text */
      }
      return message || `HTTP ${status}`
    }
    while (true) {
      const account = pickAccount(tried, conversationKey, model)
      if (!account) break
      tried.add(account.id)
      usedAccount = account
      let authRetried = false
      // 内层循环：同一个账号最多刷新 token 重试一次；其余失败直接结束本账号，换下一个。
      while (true) {
        try {
          response = await sendChat(account, rewritten, model, sessionId, controller.signal)
        } catch (error) {
          account.error = `网络错误：${error?.message || error}`
          account.errors = (account.errors || 0) + 1
          saveAccounts()
          response = null
          break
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
        const text = await response.text().catch(() => '')
        const message = errorMessageOf(text, response.status)
        lastFailure = { status: response.status, message, text }
        if (response.status === 401 || response.status === 403) {
          if (!authRetried) {
            authRetried = true
            const refreshed = await refreshAccount(account, true)
            // 刷新成功后回到内层开头重发；重发的响应走下面正常的状态码分支。
            if (refreshed) continue
          }
          if (!account.expired) {
            account.error = '登录被上游拒绝'
            account.cooldownUntil = Date.now() + DEAD_COOLDOWN_MS
            saveAccounts()
          }
          break
        }
        if (response.status === 429) {
          if (model && MODEL_QUOTA_RE.test(message)) {
            account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {}
            account.modelCooldowns[model] = Date.now() + Math.max(retryAfterMs(response.headers), RATE_LIMIT_COOLDOWN_MS)
            account.error = `模型 ${model} 额度用尽或受限`
            saveAccounts()
            break
          }
          const wait = backoffCooldown(account, response.headers, RATE_LIMIT_COOLDOWN_MS)
          account.error = `被限流，冷却 ${Math.round(wait / 1000)} 秒`
          account.cooldownUntil = Date.now() + wait
          saveAccounts()
          break
        }
        if (response.status >= 500) {
          account.error = `上游错误 HTTP ${response.status}`
          saveAccounts()
          break
        }
        const retryableModel = response.status === 404 || response.status === 422 ||
          (response.status === 400 && MODEL_ERROR_RE.test(message))
        if (retryableModel) {
          account.error = `模型不可用：${String(message).slice(0, 80)}`
          saveAccounts()
          break
        }
        break
      }
      if (response?.ok) break
    }

    const elapsed = Date.now() - started
    if (!response) {
      return sendJson(res, 502, { error: { message: cn ? '没有可用的 AutoClaw 国内版账号（全部在冷却或登录失效）' : '没有可用的 AutoClaw 国际版账号（全部在冷却或登录失效）', type: 'upstream_error' } })
    }
    if (!response.ok) {
      const failure = lastFailure || { status: response.status, message: `HTTP ${response.status}`, text: '' }
      log(`chat failed status=${failure.status} ${elapsed}ms ${String(failure.text || failure.message).slice(0, 200)}`)
      return sendJson(res, failure.status === 401 ? 401 : failure.status >= 500 ? 502 : failure.status, {
        error: { message: `AutoClaw: ${failure.message}`, type: failure.status === 429 ? 'rate_limit_error' : 'upstream_error' },
      })
    }
    const contentType = String(response.headers.get('content-type') || '')
    log(`chat ok account=${usedAccount?.nickname || '?'} status=${response.status} ${elapsed}ms stream=${wantsStream} type=${contentType}`)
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

  // ---- 面板数据 ----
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
      const balance = creditsBalanceOf(account)
      const creditsGone = balance !== null && balance <= 0
      if (status === '可用' && creditsGone) tone = 'warn'
      let subtitle
      if (status === '冷却中') subtitle = `${next} 秒后恢复`
      else if (status === '可用') subtitle = creditsGone ? '积分已用尽' : `最近使用：${agoText(account.lastUsed)}`
      else subtitle = account.error || status
      const parts = []
      if (creditsText) parts.push(`积分 ${creditsText}`)
      parts.push(`${formatCount(account.requests || 0)} 次`)
      const streak = checkinStreak(account)
      const checkLabel = checkinShort(account.checkin)
      parts.push(streak > 1 ? `${checkLabel} · 连签 ${streak} 天` : checkLabel)
      const creditsShort = balance !== null ? `剩 ${compactNumber(balance)}` : ''
      return {
        id: account.id,
        status,
        tone,
        disabled: account.disabled === true,
        title: account.nickname || 'AutoClaw',
        subtitle,
        creditsShort,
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
      const bal = creditsBalanceOf(account)
      if (bal !== null) {
        out.creditsKnown += 1
        out.creditsLeft += bal
      }
    }
    return out
  }

  function accountCredits(id) {
    const account = accounts.find((a) => a.id === id)
    const c = account?.credits
    if (!c) return { plan: '—', credits: '—', extra: '—', reset: '—', updated: '—', error: '' }
    const wallets = Array.isArray(c.wallets) && c.wallets.length > 0
      ? c.wallets.map((w) => `${w.name} ${compactNumber(w.balance)}`).join('、')
      : '—'
    return {
      plan: '积分',
      credits: c.balance != null && !c.error ? compactNumber(c.balance) : '—',
      extra: wallets,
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
    log(`distribution -> ${value}`)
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
    saveAccounts()
    return true
  }
  async function refreshAccountById(id) {
    const account = accounts.find((a) => a.id === id)
    if (!account) return false
    account.expired = false
    account.cooldownUntil = 0
    const ok = await refreshAccount(account, true)
    if (ok) account.error = ''
    saveAccounts()
    return ok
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
    let hint = cn
      ? '输入手机号 → 发送验证码 → 填验证码 → 登录；也可以粘贴 accessToken 导入。'
      : '选 Google 或 z.ai 点网页登录；也可以粘贴 accessToken 导入。'
    let hintTone = 'info'
    if (login.status === 'starting') {
      statusText = '正在准备登录'
      hint = '请稍候…'
    } else if (login.status === 'code-sent') {
      statusText = '验证码已发送'
      hint = login.message || '请输入收到的验证码并点「登录」。'
      hintTone = 'warn'
    } else if (login.status === 'waiting') {
      statusText = '等待网页授权'
      hint = login.message || '请在浏览器里完成登录，完成后回到面板点「刷新」。'
      hintTone = 'warn'
    } else if (login.status === 'error' || login.status === 'timeout') {
      statusText = '登录失败'
      hint = login.error || '请重试。'
      hintTone = 'bad'
    } else if (loggedIn()) {
      if (usable === 0) {
        statusText = '全部账号不可用'
        hint = '所有账号都在冷却或登录失效，等冷却结束或重新登录。'
        hintTone = 'bad'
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
      : accounts.map((a) => `${a.nickname || 'AutoClaw'}${a.expired ? '（失效）' : a.cooldownUntil > Date.now() ? '（冷却）' : ''}`).join('、')
    const key = config.apiKey
    return {
      statusText,
      account: accountNames,
      accountCount: String(accounts.length),
      statsAccounts: `${s.usable} / ${s.accounts}`,
      statsRequests: formatCount(s.requests),
      statsTokens: formatTokens(s.tokens),
      statsCredits: s.creditsKnown > 0 ? compactNumber(s.creditsLeft) : '—',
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
    closeOAuth()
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
    loginMode: cn ? 'sms' : 'oauth',
    start,
    stop,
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
    loginStart: cn ? async () => { throw new Error('国内版请使用手机号验证码登录') } : async () => (await oauthStart('google')).url,
    sendCode,
    loginWithCode,
    oauthStart,
    importToken,
    async refresh() {
      await refreshAllExpiring()
      await refreshCredits(false).catch(() => {})
      return true
    },
    refreshModels: fetchModels,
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

// ---- 请求体与 SSE 工具 ----
function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
function sendJson(res, status, value) {
  if (res.headersSent) return
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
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
