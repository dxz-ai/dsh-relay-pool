// WorkBuddy 国内版本地反代。
//
// 对外暴露 OpenAI 兼容的 /v1/models 和 /v1/chat/completions，
// 把请求翻译成 WorkBuddy（copilot.tencent.com）的 /v2/chat/completions。
// 账号登录沿用 WorkBuddy 网页登录的 state 轮询流程，凭据只落在本机。
// 支持多账号：失败/限流自动换号，冷却结束后恢复。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import crypto from 'node:crypto'
import { createUsageMeter, usageTotal, formatCount, formatTokens, agoText } from './usage.js'
import { createCheckinManager, checkinDetail, checkinShort, checkinStreak, checkinHistoryText, summarizeCheckin } from './checkin.js'
import { createSemaphore, backoffCooldown, retryAfterMs, mapLimit, writeChunk, appendLogLine, withTimeoutSignal } from './limits.js'

// 两个站点共用同一套协议：国内版和國際版。
export const WORKBUDDY_SITES = {
  workbuddy: {
    id: 'workbuddy',
    name: 'WorkBuddy 国内版',
    endpoint: 'https://copilot.tencent.com',
    domain: 'copilot.tencent.com',
    platform: 'workbuddy',
    appVersion: '5.13.1',
    cliVersion: '2.185.0',
    appName: 'WorkBuddy',
    modelsPaths: ['/v2/enterprises/personal/models', '/console/enterprises/personal/models'],
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai',
    name: 'WorkBuddy 国际版',
    endpoint: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
    platform: 'workbuddy-ai',
    appVersion: '5.12.5',
    cliVersion: '2.181.0',
    appName: 'workbuddy-ai',
    modelsPaths: ['/v3/config'],
  },
}
const AUTH_REFRESH_SOURCE = 'plugin'
const AHEAD_MS = 10 * 86400 * 1000
const AGED_MS = 86400 * 1000
const LONG_LIFE_MS = 20 * 86400 * 1000
const AHEAD_RETRY_MS = 60 * 1000
const CODE_TOKEN_NOT_READY = 11217
const CODE_ACCOUNT_NOT_READY = 12151
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const DEAD_COOLDOWN_MS = 30 * 60 * 1000
const MODEL_QUOTA_RE = /quota|credit|余额|额度|积分|免费额度|exhaust|用尽|用完|上限/i
const MODEL_ERROR_RE = /model|模型|plan|套餐|function|not found|invalid/i
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000
const CREDITS_TTL_MS = 5 * 60 * 1000

// ---- 积分（credits）读取，接口与分组规则参考 Magpie 的 WorkBuddy 插件 ----
const CREDIT_CODE = (n, s) => `TCACA_code_${n}_${s}`
const CREDIT_PLAN_CODES = [
  CREDIT_CODE('002', 'AkiJS3ZHF5'), CREDIT_CODE('005', 'maRGyrHhw1'), CREDIT_CODE('003', 'FAnt7lcmRT'),
  CREDIT_CODE('023', '4xbGhMrE6q'), CREDIT_CODE('026', 'BaESVICNoi'), CREDIT_CODE('027', '0FCGVA6vSa'),
  CREDIT_CODE('043', '6oIkxT7Z0S'), CREDIT_CODE('035', 'ArVxJcGDsm'), CREDIT_CODE('039', 'KRcQj7wUat'),
  CREDIT_CODE('040', 'mi9rCYg46x'),
]
const CREDIT_FREE_MON = CREDIT_CODE('008', 'cfWoLwvjU4')
const CREDIT_PAID_CODES = [
  CREDIT_CODE('002', 'AkiJS3ZHF5'), CREDIT_CODE('005', 'maRGyrHhw1'), CREDIT_CODE('003', 'FAnt7lcmRT'),
  CREDIT_CODE('023', '4xbGhMrE6q'), CREDIT_CODE('026', 'BaESVICNoi'), CREDIT_CODE('027', '0FCGVA6vSa'),
  CREDIT_CODE('043', '6oIkxT7Z0S'), CREDIT_CODE('009', '0XmEQc2xOf'), CREDIT_CODE('038', 'OhvqZtiPKr'),
  CREDIT_CODE('036', 'lupO5WgNdG'),
]
const CREDIT_FREE_CODES = [
  CREDIT_CODE('001', 'PqouKr6QWV'), CREDIT_CODE('008', 'cfWoLwvjU4'), CREDIT_CODE('035', 'ArVxJcGDsm'),
  CREDIT_CODE('006', 'DbXS0lrypC'), CREDIT_CODE('039', 'KRcQj7wUat'), CREDIT_CODE('040', 'mi9rCYg46x'),
  CREDIT_CODE('007', 'nzdH5h4Nl0'), CREDIT_CODE('028', 'NtpWi0jzXs'), CREDIT_CODE('037', 'WxOD3MpI2o'),
  CREDIT_CODE('029', '6wCGEWquYy'), CREDIT_CODE('030', 'BjSt89qTvr'),
]

function creditCapacity(value) {
  if (value == null || value === '') return 0
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function compactNumber(n) {
  const v = Number(n) || 0
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function parseBeijingTime(value) {
  if (typeof value !== 'string') return 0
  const s = value.trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return Date.parse(s.replace(' ', 'T') + '+08:00')
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : 0
}

function emptyCredits(plan) {
  return {
    plan: plan || '',
    isPaid: false,
    planUsed: 0,
    planTotal: 0,
    extraUsed: 0,
    extraTotal: 0,
    totalUsed: 0,
    totalTotal: 0,
    prepaid: 0,
    resetsAt: '',
  }
}

// 把资源汇总（get-user-resource-summary）拆成套餐积分 + 额外积分 + 预付费余额。
function parseCredits(summary, ai) {
  if (!summary || typeof summary !== 'object') return null
  const out = emptyCredits(summary.IsPaidUser ? 'Pro' : 'Free')
  out.isPaid = summary.IsPaidUser === true
  const subscription = typeof summary.SubscriptionPackageCode === 'string' ? summary.SubscriptionPackageCode : ''
  const ofPlan = (code) =>
    !!code && (code === subscription || CREDIT_PLAN_CODES.includes(code) || (!ai && code === CREDIT_FREE_MON))
  const hasTotal = (p) => p && p.CycleTotalCapacity != null && p.CycleTotalCapacity !== ''
  const add = (kind, p) => {
    kind.total += creditCapacity(p.CycleTotalCapacity)
    kind.used += creditCapacity(p.CycleUsedCapacity)
  }
  const plan = { used: 0, total: 0 }
  const extra = { used: 0, total: 0 }
  const groups = (Array.isArray(summary.CreditGroups) ? summary.CreditGroups : []).filter(hasTotal)
  for (const g of groups) add(g?.Kind === 'plan_base' ? plan : extra, g)
  for (const p of Array.isArray(summary.Packages) ? summary.Packages : []) {
    if (hasTotal(p)) {
      if (groups.length === 0) add(ofPlan(p.PackageCode) ? plan : extra, p)
    } else if (p && p.CycleRemainCapacity != null && p.CycleRemainCapacity !== '') {
      out.prepaid += creditCapacity(p.CycleRemainCapacity)
    }
  }
  out.planUsed = plan.used
  out.planTotal = plan.total
  out.extraUsed = extra.used
  out.extraTotal = extra.total
  out.totalUsed = plan.used + extra.used
  out.totalTotal = plan.total + extra.total
  return out
}

function parseEnterpriseCredits(data) {
  if (!data || typeof data !== 'object') return null
  const limit = creditCapacity(data.limitNum)
  if (!(limit > 0)) return null
  const used = creditCapacity(data.credit)
  const out = emptyCredits('Enterprise')
  out.planUsed = used
  out.planTotal = limit
  out.totalUsed = used
  out.totalTotal = limit
  const reset = parseBeijingTime(data.cycleResetTime)
  if (reset > 0) out.resetsAt = new Date(reset).toISOString()
  return out
}

const FALLBACK_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1000000, maxTokens: 128000, supportsImages: true },
  { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', contextWindow: 1000000, maxTokens: 128000, supportsImages: true },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 48000, supportsImages: true },
  { id: 'kimi-k3', name: 'Kimi-K3', contextWindow: 1000000, maxTokens: 32000, supportsImages: true },
  { id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 1000000, maxTokens: 64000, supportsImages: true },
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, '.workbuddy-relay')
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
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function uuidFrom(seed) {
  const h = crypto.createHash('sha256').update(String(seed)).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function jwtPayload(token) {
  try {
    const part = String(token).split('.')[1]
    if (!part) return undefined
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

function expiryMs(record, absoluteKey, relativeKey, token) {
  const raw = record?.[absoluteKey]
  if (typeof raw === 'string' && raw.length > 0) {
    if (/^\d+$/.test(raw)) {
      const n = Number(raw)
      return n > 1e12 ? n : n * 1000
    }
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  const rel = record?.[relativeKey]
  if (typeof rel === 'number' && Number.isFinite(rel) && rel > 0) {
    const iat = jwtPayload(token)?.iat
    const base = typeof iat === 'number' ? iat * 1000 : Date.now()
    return base + rel * 1000
  }
  const exp = jwtPayload(token)?.exp
  return typeof exp === 'number' ? exp * 1000 : undefined
}

function parseToken(data) {
  const record = data && typeof data === 'object' ? data : {}
  const accessToken = record.accessToken ?? record.access_token ?? ''
  const refreshToken = record.refreshToken ?? record.refresh_token ?? ''
  return {
    accessToken: String(accessToken || ''),
    refreshToken: String(refreshToken || ''),
    expiresAt: expiryMs(record, 'expiresAt', 'expiresIn', accessToken) ?? expiryMs(record, 'expires_at', 'expires_in', accessToken),
    refreshExpiresAt: expiryMs(record, 'refreshExpiresAt', 'refreshExpiresIn', accessToken) ?? expiryMs(record, 'refresh_expires_at', 'refresh_expires_in', accessToken),
    tokenType: record.tokenType || record.token_type || 'Bearer',
    scope: record.scope || '',
    domain: record.domain || '',
  }
}

function sanitizeContent(value) {
  if (typeof value !== 'string') return value
  return value
    .replace(/powered by DeepSeek Harness/gi, 'running on DeepSeek Harness')
    .replace(/DeepSeek Harness Web GUI/gi, 'DeepSeek Harness web interface')
    .replace(/Relative paths resolve from the workspace root/gi, 'Relative paths are resolved against the workspace root')
}

function prepareBody(input, conversationKey, site = {}) {
  const obj = input && typeof input === 'object' ? { ...input } : {}
  obj.stream = true
  const so = obj.stream_options && typeof obj.stream_options === 'object' && !Array.isArray(obj.stream_options) ? { ...obj.stream_options } : {}
  so.include_usage = true
  obj.stream_options = so
  if (Array.isArray(obj.messages)) {
    obj.messages = obj.messages.map((message) => {
      if (!message || typeof message !== 'object') return message
      const next = { ...message }
      if (next.role === 'developer') next.role = 'system'
      if (typeof next.content === 'string') {
        if (next.role === 'system' || next.role === 'assistant') next.content = sanitizeContent(next.content)
      } else if (Array.isArray(next.content)) {
        next.content = next.content.map((part) => {
          if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
            return { ...part, text: sanitizeContent(part.text) }
          }
          return part
        })
      }
      return next
    })
  }
  // WorkBuddy 国内版会拦截带第三方 Agent 提示词指纹的 system/assistant 文本。
  // 把可疑的 system 提示搬进首条 user 的 <instructions>，system 换成中性提示。
  if (site.id === 'workbuddy' && Array.isArray(obj.messages)) {
    const textOfMessage = (message) => {
      if (typeof message?.content === 'string') return message.content
      if (Array.isArray(message?.content)) {
        return message.content
          .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('\n')
      }
      return ''
    }
    const systemMessages = obj.messages.filter((m) => m && (m.role === 'system' || m.role === 'developer'))
    const systemText = systemMessages.map(textOfMessage).filter(Boolean).join('\n\n')
    const suspicious = systemText.length > 0 && (
      systemText.length > 200 ||
      /Claude Code|Anthropic|DeepSeek Harness|Tokens prefixed with @|workspace root/i.test(systemText)
    )
    if (suspicious) {
      const rest = obj.messages.filter((m) => m && m.role !== 'system' && m.role !== 'developer')
      const instructions = `<instructions>\n${systemText}\n</instructions>`
      let injected = false
      const rewritten = rest.map((message) => {
        if (injected || message.role !== 'user') return message
        injected = true
        if (typeof message.content === 'string') return { ...message, content: `${instructions}\n\n${message.content}` }
        if (Array.isArray(message.content)) return { ...message, content: [{ type: 'text', text: instructions }, ...message.content] }
        return { ...message, content: instructions }
      })
      if (!injected) rewritten.unshift({ role: 'user', content: instructions })
      obj.messages = [{ role: 'system', content: 'You are a helpful assistant.' }, ...rewritten]
    }
  } else if (site.id === 'workbuddy-ai' && Array.isArray(obj.messages)) {
    const first = obj.messages[0]
    if (!first || first.role !== 'system') {
      obj.messages = [{ role: 'system', content: 'You are a helpful assistant.' }, ...obj.messages]
    }
  }
  if (obj.max_tokens === undefined && typeof obj.max_completion_tokens === 'number') obj.max_tokens = obj.max_completion_tokens
  delete obj.max_completion_tokens
  if (obj.reasoning_effort === 'off') delete obj.reasoning_effort
  const choice = obj.tool_choice
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete obj.tool_choice
      delete obj.tools
    }
  } else if (choice && typeof choice === 'object') {
    const type = String(choice.type || '').trim().toLowerCase()
    if (type === 'none') {
      delete obj.tool_choice
      delete obj.tools
    } else if (type === 'auto' || type === 'required') obj.tool_choice = type
    else if (type === 'function') {
      const name = choice.function?.name || choice.name || ''
      obj.tool_choice = String(name).trim() || 'auto'
    } else delete obj.tool_choice
  }
  obj.prompt_cache_key = conversationKey
  return obj
}

function enterpriseHeaders(credential) {
  if (!credential.enterprise_id) return {}
  return { 'X-Enterprise-Id': credential.enterprise_id, 'X-Tenant-Id': credential.enterprise_id }
}

function chatHeaders(site, credential, conversationKey, model) {
  const CHAT_UA = `WorkBuddy/${site.appVersion} ${site.appName}/${site.appVersion} CLI/${site.cliVersion}`
  const custom = typeof model === 'string' && /^custom(-local)?:/.test(model)
  const headers = {
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': CHAT_UA,
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.access_token}`,
    'X-User-Id': credential.user_id || '',
    'X-Domain': credential.domain || site.domain,
    'X-Product': 'SaaS',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': site.appVersion,
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'X-Agent-Runtime': 'local-agent',
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': '7.39.0',
    'X-Stainless-OS': 'Linux',
    'X-Stainless-Arch': 'arm64',
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': 'v22.21.1',
    'X-Trace-ID': crypto.randomBytes(16).toString('hex'),
    'X-Conversation-ID': uuidFrom(`${conversationKey}:conversation`),
    'X-Conversation-Request-ID': uuidFrom(`${conversationKey}:request`),
    'acp-connection-id': uuidFrom(`${conversationKey}:acp`),
    'X-Conversation-Message-ID': crypto.randomUUID(),
    'X-Request-ID': crypto.randomUUID(),
    ...enterpriseHeaders(credential),
  }
  if (custom) {
    delete headers['X-Private-Data']
    delete headers['X-Agent-Intent']
  } else {
    headers['X-Private-Data'] = 'true'
  }
  return headers
}

function modelsHeaders(site, credential) {
  const LOGIN_UA = `WorkBuddy/${site.appVersion}`
  return {
    Authorization: `Bearer ${credential.access_token}`,
    Accept: 'application/json',
    'User-Agent': LOGIN_UA,
    'X-Domain': credential.domain || site.domain,
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    'X-Requested-With': 'XMLHttpRequest',
    'X-User-Id': credential.user_id || '',
    ...enterpriseHeaders(credential),
  }
}

function parseCatalog(data) {
  const out = []
  const seen = new Set()
  const add = (id, meta) => {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return
    if (/(tts|asr|embed|rerank|ocr|image-gen)/i.test(id)) return
    seen.add(id)
    out.push({
      id,
      name: typeof meta?.name === 'string' && meta.name ? meta.name : id,
      contextWindow: typeof meta?.maxInputTokens === 'number' ? meta.maxInputTokens : undefined,
      maxTokens: typeof meta?.maxOutputTokens === 'number' ? meta.maxOutputTokens : undefined,
      supportsImages: meta?.supportsImages === true,
    })
  }
  const byId = new Map()
  if (Array.isArray(data?.models)) {
    for (const model of data.models) {
      if (model && typeof model === 'object' && typeof model.id === 'string') byId.set(model.id, model)
    }
  }
  if (Array.isArray(data?.agents)) {
    for (const agent of data.agents) {
      if (agent && Array.isArray(agent.models)) {
        for (const id of agent.models) if (typeof id === 'string') add(id, byId.get(id))
      }
    }
  }
  for (const [id, meta] of byId) add(id, meta)
  return out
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

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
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

export function createWorkBuddyRelay(options = {}) {
  const site = options.site || WORKBUDDY_SITES[options.provider || 'workbuddy'] || WORKBUDDY_SITES.workbuddy
  const ENDPOINT = site.endpoint
  const DOMAIN = site.domain
  const PLATFORM = site.platform
  const APP_VERSION = site.appVersion
  const LOGIN_UA = `WorkBuddy/${APP_VERSION}`
  const dir = options.dir || defaultDataDir()
  const configFile = path.join(dir, 'config.json')
  const credentialFile = path.join(dir, 'credential.json')
  const modelsFile = path.join(dir, 'models.json')
  const logFile = path.join(dir, 'relay.log')

  ensureDir(dir)
  let config = readJson(configFile, null)
  if (!config || typeof config !== 'object') config = {}
  if (typeof config.apiKey !== 'string' || config.apiKey.length < 16) {
    config.apiKey = `wb-${crypto.randomBytes(24).toString('hex')}`
  }
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
    config.port = Number.isInteger(options.port) ? options.port : Number(process.env.WORKBUDDY_RELAY_PORT) || 18765
  }
  const STRATEGIES = ['priority', 'round-robin', 'balanced', 'sticky']
  if (!STRATEGIES.includes(config.distribution)) config.distribution = 'round-robin'
  if (!Number.isInteger(config.maxConcurrency) || config.maxConcurrency < 1 || config.maxConcurrency > 16) config.maxConcurrency = 3
  if (typeof config.autoCheckin !== 'boolean') config.autoCheckin = true
  writeJson(configFile, config)

  let accounts = loadAccounts()
  let models = readJson(modelsFile, null)
  if (!Array.isArray(models) || models.length === 0) models = FALLBACK_MODELS.slice()
  const login = { status: 'idle', authUrl: '', state: '', error: '', startedAt: 0 }
  let server = null
  let port = 0
  let lastError = ''
  let lastUsedId = ''
  let creditsTimer = null
  // 粘住策略：对话 → 账号的绑定，避免上游缓存按账号隔离被作废。
  const stickyBindings = new Map()

  function loadAccounts() {
    const raw = readJson(credentialFile, null)
    if (!raw || typeof raw !== 'object') return []
    if (Array.isArray(raw.accounts)) {
      return raw.accounts
        .filter((account) => account && account.credential && account.credential.access_token)
        .map((account) => ({
          id: account.id || account.credential.user_id || crypto.createHash('sha1').update(account.credential.access_token).digest('hex').slice(0, 16),
          nickname: account.nickname || account.credential.nickname || 'WorkBuddy',
          credential: account.credential,
          addedAt: account.addedAt || Date.now(),
          deadUntil: Number(account.deadUntil) || 0,
          cooldownUntil: Number(account.cooldownUntil) || 0,
          lastUsed: Number(account.lastUsed) || 0,
          disabled: account.disabled === true,
          requests: Number(account.requests) || 0,
          errors: Number(account.errors) || 0,
          tokens: Number(account.tokens) || 0,
          expired: account.expired === true,
          error: account.error || '',
          credits: account.credits && typeof account.credits === 'object' ? account.credits : null,
          checkin: account.checkin && typeof account.checkin === 'object' ? account.checkin : null,
          checkinHistory: Array.isArray(account.checkinHistory) ? account.checkinHistory.filter((x) => x && typeof x.day === 'string') : [],
          backoffLevel: Number(account.backoffLevel) || 0,
          modelIds: Array.isArray(account.modelIds) ? account.modelIds.filter((x) => typeof x === 'string') : [],
          modelCooldowns: account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {},
        }))
    }
    // v0.1 单账号格式迁移
    if (raw.access_token) {
      return [{
        id: raw.user_id || crypto.createHash('sha1').update(raw.access_token).digest('hex').slice(0, 16),
        nickname: raw.nickname || 'WorkBuddy',
        credential: raw,
        addedAt: raw.logged_in_at || Date.now(),
        deadUntil: 0,
        cooldownUntil: 0,
        lastUsed: 0,
        disabled: raw.disabled === true,
        requests: 0,
        errors: 0,
        tokens: 0,
        expired: raw.expired === true,
        error: '',
        credits: null,
        checkin: null,
        checkinHistory: [],
        backoffLevel: 0,
        modelIds: [],
        modelCooldowns: {},
      }]
    }
    return []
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

  function addOrUpdateAccount(credential) {
    const id = credential.user_id || crypto.createHash('sha1').update(credential.access_token).digest('hex').slice(0, 16)
    const existing = accounts.find((account) => account.id === id || account.credential.user_id === credential.user_id)
    if (existing) {
      existing.credential = credential
      existing.nickname = credential.nickname || existing.nickname
      existing.deadUntil = 0
      existing.cooldownUntil = 0
      existing.expired = false
      existing.error = ''
    } else {
      accounts.push({
        id,
        nickname: credential.nickname || 'WorkBuddy',
        credential,
        addedAt: Date.now(),
        deadUntil: 0,
        cooldownUntil: 0,
        lastUsed: 0,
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
    return accounts.filter((account) => !account.disabled && !account.expired && account.deadUntil <= now && account.cooldownUntil <= now)
  }

  function pickAccount(tried, conversationKey, model = '') {
    const now = Date.now()
    let candidates = usableAccounts().filter((account) => !tried.has(account.id))
    if (candidates.length === 0) return undefined
    if (model) {
      const modelOk = (account) => !(Number(account.modelCooldowns?.[model]) > now)
      const supported = (account) => !Array.isArray(account.modelIds) || account.modelIds.length === 0 || account.modelIds.includes(model)
      const filtered = candidates.filter((account) => modelOk(account) && supported(account))
      candidates = filtered.length > 0 ? filtered : candidates.filter(modelOk)
      // 所有剩余账号都在这个模型的冷却里就直接返回空，不再退回去硬打冷却中的号。
      if (candidates.length === 0) return undefined
    }
    const strategy = config.distribution
    if (strategy === 'sticky' && conversationKey) {
      const boundId = stickyBindings.get(String(conversationKey))
      let pinned = boundId ? candidates.find((account) => account.id === boundId) : undefined
      if (!pinned) {
        // 新对话或绑定的账号暂时不可用：优先挑没被其他对话粘住的、最久没用的。
        const busy = new Set(stickyBindings.values())
        const pool = candidates.filter((account) => !busy.has(account.id))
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
    if (strategy === 'priority') {
      candidates.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0))
    } else if (strategy === 'balanced') {
      // 随机偏向请求少的账号。
      const scored = candidates.map((account) => ({ account, score: (account.requests || 0) + Math.random() * 2 }))
      scored.sort((a, b) => a.score - b.score)
      candidates.length = 0
      candidates.push(...scored.map((item) => item.account))
    } else {
      // round-robin：最久没用的优先。
      candidates.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
    }
    const picked = candidates[0]
    picked.lastUsed = Date.now()
    lastUsedId = picked.id
    return picked
  }

  function tokenLifeMs(credential) {
    const p = jwtPayload(credential.access_token)
    if (p && typeof p.exp === 'number' && typeof p.iat === 'number') return (p.exp - p.iat) * 1000
    return 0
  }

  function tokenAgeMs(credential) {
    const p = jwtPayload(credential.access_token)
    if (p && typeof p.iat === 'number') return Date.now() - p.iat * 1000
    return Infinity
  }

  function needsRenew(account) {
    const credential = account.credential
    if (!credential.refresh_token) return false
    const left = Number(credential.expires_at || 0) - Date.now()
    if (left <= REFRESH_MARGIN_MS) return true
    // 28 天有效期的登录，提前 10 天续期；或者已经用了 1 天就续一次。
    // 与 Magpie 对 WorkBuddy 的做法一致：每次续期都会拿到新的 30 天刷新令牌。
    if (tokenLifeMs(credential) >= LONG_LIFE_MS && (left <= AHEAD_MS || tokenAgeMs(credential) >= AGED_MS)) return true
    return false
  }

  function markExpired(account, message) {
    account.expired = true
    account.deadUntil = Number.MAX_SAFE_INTEGER
    account.error = message || '登录已失效，请重新登录'
    saveAccounts()
  }

  function addTokens(account, usage) {
    const total = usageTotal(usage)
    if (!account || total <= 0) return
    account.tokens = (account.tokens || 0) + total
    markDirty()
  }

  // 计费接口：和聊天接口同一个端点，没有 /v2 前缀。
  async function meterRequest(account, pathname, body = {}) {
    const credential = account.credential
    const response = await fetch(`${ENDPOINT}${pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': LOGIN_UA,
        Authorization: `Bearer ${credential.access_token}`,
        'X-User-Id': credential.user_id || '',
        'X-Domain': credential.domain || DOMAIN,
        'X-Product': 'SaaS',
        'X-IDE-Type': 'WorkBuddy',
        ...enterpriseHeaders(credential),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    const envelope = await response.json().catch(() => ({}))
    return { response, envelope }
  }

  // 套餐周期重置时间：资源汇总里没有，要查付费/免费资源包明细（参考 Magpie 的 cycleOf）。
  async function fetchCreditReset(account, summary) {
    const day = beijingDay()
    const lists = [
      ['/billing/meter/get-user-resource-paid-packages', { PackageCodes: CREDIT_PAID_CODES, NeedRenewInfo: true }],
      [
        '/billing/meter/get-user-resource-free-packages',
        { PackageCodes: CREDIT_FREE_CODES, SlicePeriodStartTime: `${day} 00:00:00`, SlicePeriodEndTime: `${day} 23:59:59` },
      ],
    ]
    const packages = []
    for (const [pathname, extra] of lists) {
      const { response, envelope } = await meterRequest(account, pathname, { PageNumber: 1, PageSize: 200, Status: [0, 3], ...extra })
      if (response.ok && Number(envelope.code) === 0) {
        packages.push(...(Array.isArray(envelope.data?.Accounts) ? envelope.data.Accounts : []))
      }
    }
    const endOf = (p) => {
      const end = parseBeijingTime(p?.CycleEndTime)
      return end > Date.now() ? new Date(end).toISOString() : ''
    }
    const subscription = typeof summary?.SubscriptionPackageCode === 'string' ? summary.SubscriptionPackageCode : ''
    if (subscription) {
      const p = packages.find((x) => x?.PackageCode === subscription)
      return p ? endOf(p) : ''
    }
    // 免费账号没有订阅号，套餐积分是每天刷新的 slice 资源包（CapacityType 4）。
    const slice = packages.find((p) => String(p?.CapacityType) === '4')
    return slice ? endOf(slice) : ''
  }

  async function refreshCreditsForAccount(account) {
    const ai = site.id === 'workbuddy-ai'
    try {
      let { response, envelope } = await meterRequest(account, '/billing/meter/get-user-resource-summary')
      if (response.status === 401 && (await refreshAccount(account, true))) {
        ;({ response, envelope } = await meterRequest(account, '/billing/meter/get-user-resource-summary'))
      }
      if (!response.ok || Number(envelope.code) !== 0) {
        throw new Error(envelope.msg || `HTTP ${response.status}`)
      }
      const summary = envelope.data || {}
      let parsed = parseCredits(summary, ai)
      if (!parsed || (parsed.totalTotal <= 0 && parsed.prepaid <= 0)) {
        // 企业账号的资源汇总没有资源包，改查企业用量接口。
        const ent = await meterRequest(account, '/billing/meter/get-enterprise-user-usage').catch(() => null)
        if (ent && ent.response.ok && Number(ent.envelope.code) === 0) {
          const ep = parseEnterpriseCredits(ent.envelope.data)
          if (ep) parsed = ep
        }
      }
      if (!parsed) throw new Error('读不到积分')
      if (!parsed.resetsAt && parsed.totalTotal > 0) {
        parsed.resetsAt = await fetchCreditReset(account, summary).catch(() => '')
      }
      account.credits = { ...parsed, at: Date.now(), error: '' }
      return true
    } catch (error) {
      const message = String(error?.message || error).slice(0, 120)
      account.credits = { ...(account.credits || emptyCredits('')), at: Date.now(), error: message }
      log(`credits error (${account.nickname}): ${message}`)
      return false
    }
  }

  // 刷新所有可用账号的积分；未过期的不重复请求（force=true 时强制）。
  async function refreshCredits(force = false) {
    if (!loggedIn()) return 0
    const now = Date.now()
    let updated = 0
    for (const account of accounts) {
      if (account.expired) continue
      const cached = account.credits
      if (!force && cached?.at && now - cached.at < CREDITS_TTL_MS) continue
      if (await refreshCreditsForAccount(account)) updated += 1
    }
    saveAccounts()
    return updated
  }

  function creditsLeftOf(account) {
    const c = account?.credits
    if (!c) return null
    const total = Number(c.totalTotal) || 0
    const used = Number(c.totalUsed) || 0
    return Math.max(0, total - used) + (Number(c.prepaid) || 0)
  }

  const CHECKIN_UA = site.id === 'workbuddy-ai'
    ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddyAI/${APP_VERSION} workbuddy-ai/${APP_VERSION} Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36`
    : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/${APP_VERSION} Chrome/138.0.7204.251 Electron/37.10.3 Safari/537.36`
  async function checkinMeter(account, pathname, body = {}) {
    const credential = account.credential
    const response = await fetch(`${ENDPOINT}${pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': CHECKIN_UA,
        Authorization: `Bearer ${credential.access_token}`,
        'X-User-Id': credential.user_id || '',
        'X-Domain': credential.domain || DOMAIN,
        'X-Product': 'SaaS',
        'X-IDE-Type': 'WorkBuddy',
        ...enterpriseHeaders(credential),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    const envelope = await response.json().catch(() => ({}))
    return { response, envelope }
  }
  async function checkinAccount(account) {
    const call = async (pathname, body = {}) => {
      let result = await checkinMeter(account, pathname, body)
      if ((result.response.status === 401 || result.response.status === 403) && (await refreshAccount(account, true))) {
        result = await checkinMeter(account, pathname, body)
      }
      return result
    }
    const CHECKIN_BLOCKED = /blocked for security/i
    const checkinRefused = (message) => {
      const out = { outcome: 'failed', message }
      if (!CHECKIN_BLOCKED.test(message)) return out
      const day = 24 * 3600 * 1000
      const zone = 8 * 3600 * 1000
      return { ...out, until: (Math.floor((Date.now() + zone) / day) + 1) * day - zone }
    }
    const codeOf = (env) => Number(env?.code ?? env?.error?.code ?? 0)
    const msgOf = (env) => String(env?.msg || env?.message || env?.error?.message || '').slice(0, 160)
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    try {
      const status = await call('/v2/billing/meter/checkin-activity-status')
      const sc = codeOf(status.envelope)
      if (sc === 1001) return { outcome: 'done' }
      if (!status.response.ok || sc !== 0) {
        if (status.response.status === 401 || status.response.status === 403) {
          account.expired = true
          account.deadUntil = Number.MAX_SAFE_INTEGER
          account.error = msgOf(status.envelope) || '登录已失效，请重新登录'
        }
        return checkinRefused(msgOf(status.envelope) || `HTTP ${status.response.status}`)
      }
      const data = status.envelope.data || {}
      if (data.active === false) return { outcome: 'inactive' }
      if (data.today_checked_in ?? data.todayCheckedIn) {
        const credit = Number(data.today_credit ?? data.daily_credit)
        return { outcome: 'done', ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}) }
      }
      let last = { outcome: 'failed', message: '签到失败' }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const got = await call('/v2/billing/meter/daily-checkin')
          const gc = codeOf(got.envelope)
          if (gc === 1001) return { outcome: 'done' }
          if (gc === 1002) return { outcome: 'ineligible', message: msgOf(got.envelope) }
          if (gc === 1003) return { outcome: 'inactive', message: msgOf(got.envelope) }
          if (got.response.ok && gc === 0) {
            const d = got.envelope.data || {}
            const credit = Number(d.credit)
            const streak = Number(d.streak_days)
            return {
              outcome: 'claimed',
              ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
              ...(Number.isFinite(streak) && streak > 0 ? { streak } : {}),
              ...(d.message ? { message: String(d.message) } : {}),
            }
          }
          last = checkinRefused(msgOf(got.envelope) || `HTTP ${got.response.status}`)
          if (CHECKIN_BLOCKED.test(last.message)) return last
          if (got.response.status >= 500 && attempt < 2) {
            await sleep(2000 * (attempt + 1))
            continue
          }
          return last
        } catch (error) {
          last = { outcome: 'failed', message: String(error?.message || error).slice(0, 160) }
          if (attempt < 2) {
            await sleep(2000 * (attempt + 1))
            continue
          }
          return last
        }
      }
      return last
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

  function creditsTextOf(account) {
    const c = account?.credits
    if (!c) return ''
    if (c.error && !(Number(c.totalTotal) > 0) && !(Number(c.prepaid) > 0)) return '积分读取失败'
    const parts = []
    if (Number(c.totalTotal) > 0) parts.push(`${compactNumber(c.totalUsed)}/${compactNumber(c.totalTotal)}`)
    if (Number(c.prepaid) > 0) parts.push(`+${compactNumber(c.prepaid)}`)
    return parts.length > 0 ? parts.join(' ') : ''
  }

  function resetTextOf(iso) {
    if (!iso) return ''
    const t = Date.parse(iso)
    if (!Number.isFinite(t)) return ''
    const diff = t - Date.now()
    if (diff <= 0) return '已重置'
    if (diff < 3600 * 1000) return `${Math.max(1, Math.round(diff / 60000))} 分钟后重置`
    if (diff < 86400 * 1000) return `${Math.round(diff / 3600000)} 小时后重置`
    return `${Math.round(diff / 86400000)} 天后重置`
  }

  const refreshInflight = new Map()
  const renewedCache = new Map()
  const aheadHeld = new Map()

  async function refreshAccount(account, force = false) {
    const credential = account.credential
    if (!credential.refresh_token) return false
    if (account.expired) return false
    const key = credential.refresh_token
    const cached = renewedCache.get(key)
    if (cached && Date.now() - cached.at < 60000) {
      account.credential = { ...account.credential, ...cached.token }
      return true
    }
    if (refreshInflight.has(key)) {
      const ok = await refreshInflight.get(key)
      // 共用同一个 refresh_token 的另一个账号：等任务结束后把新凭据同步给自己。
      const shared = renewedCache.get(key)
      if (ok && shared) account.credential = { ...account.credential, ...shared.token }
      return ok
    }
    const task = (async () => {
      try {
        const response = await fetch(`${ENDPOINT}/v2/plugin/auth/token/refresh`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': LOGIN_UA,
            Authorization: `Bearer ${credential.access_token}`,
            'X-Refresh-Token': credential.refresh_token,
            'X-Auth-Refresh-Source': AUTH_REFRESH_SOURCE,
            'X-Domain': credential.domain || DOMAIN,
            ...enterpriseHeaders(credential),
          },
          signal: AbortSignal.timeout(15000),
        })
        const envelope = await response.json().catch(() => ({}))
        if (!response.ok || envelope.code !== 0) {
          const message = envelope.msg || envelope.message || `HTTP ${response.status}`
          log(`refresh failed (${account.nickname}): ${message}`)
          // WorkBuddy 的明确说法：刷新令牌已吊销。不再花这个令牌。
          if (response.status === 401 || response.status === 403 || Number(envelope.code) === 12153 || /revoked|invalid_grant/i.test(message)) {
            markExpired(account, '登录已失效，请重新登录')
          }
          return false
        }
        const token = parseToken(envelope.data || {})
        if (!token.accessToken) return false
        const nextCredential = {
          ...credential,
          access_token: token.accessToken,
          refresh_token: token.refreshToken || credential.refresh_token,
          expires_at: String(token.expiresAt || Date.now() + 24 * 3600 * 1000),
          refresh_expires_at: String(token.refreshExpiresAt || credential.refresh_expires_at || ''),
          domain: token.domain || credential.domain || DOMAIN,
        }
        if (!token.refreshExpiresAt && token.refreshToken) {
          const p = jwtPayload(token.refreshToken)
          if (p && typeof p.exp === 'number') nextCredential.refresh_expires_at = String(p.exp * 1000)
        }
        account.credential = nextCredential
        account.error = ''
        account.expired = false
        renewedCache.set(key, { at: Date.now(), token: nextCredential })
        saveAccounts()
        log(`credential refreshed (${account.nickname})`)
        return true
      } catch (error) {
        log(`refresh error (${account.nickname}): ${error?.message || error}`)
        return false
      } finally {
        refreshInflight.delete(key)
      }
    })()
    refreshInflight.set(key, task)
    return task
  }

  async function refreshAllExpiring() {
    for (const account of accounts) {
      if (account.expired || !needsRenew(account)) continue
      const held = aheadHeld.get(account.id)
      if (held && held.until > Date.now()) continue
      const ok = await refreshAccount(account, false)
      if (ok) aheadHeld.delete(account.id)
      else aheadHeld.set(account.id, { until: Date.now() + AHEAD_RETRY_MS * 2 ** Math.min(held?.fails ?? 0, 4), fails: (held?.fails ?? 0) + 1 })
    }
  }

  async function fetchModels() {
    if (!loggedIn()) return 0
    const list = accounts.filter((a) => !a.expired && !a.disabled)
    if (list.length === 0) return models.length
    const merged = new Map()
    let anySuccess = false

    const fetchOne = async (account) => {
      for (const p of site.modelsPaths) {
        try {
          let response = await fetch(`${ENDPOINT}${p}`, {
            headers: modelsHeaders(site, account.credential),
            signal: AbortSignal.timeout(15000),
          })
          if (response.status === 401 || response.status === 403) {
            const refreshed = !account.expired && (await refreshAccount(account, true))
            if (refreshed) {
              response = await fetch(`${ENDPOINT}${p}`, {
                headers: modelsHeaders(site, account.credential),
                signal: AbortSignal.timeout(15000),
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
          const envelope = await response.json().catch(() => ({}))
          if (response.ok && envelope.code === 0 && envelope.data) {
            const parsed = parseCatalog(envelope.data)
            if (parsed.length > 0) return parsed
          }
        } catch (error) {
          log(`models fetch error (${account.nickname}, ${p}): ${error?.message || error}`)
        }
      }
      return null
    }

    await mapLimit(list, 4, async (account) => {
      const fetched = await fetchOne(account)
      if (!fetched || fetched.length === 0) return
      anySuccess = true
      account.modelIds = [...new Set(fetched.map((m) => m?.id).filter(Boolean))]
      account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {}
      for (const m of fetched) {
        if (!m?.id) continue
        if (!merged.has(m.id)) merged.set(m.id, m)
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

  async function pollAccount(state, token) {
    const response = await fetch(`${ENDPOINT}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'X-Domain': DOMAIN,
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'User-Agent': LOGIN_UA,
      },
      signal: AbortSignal.timeout(15000),
    })
    const envelope = await response.json().catch(() => ({}))
    if (response.ok && envelope.code === 0 && envelope.data) {
      const data = envelope.data
      return {
        uid: data.uid || jwtPayload(token)?.sub || '',
        nickname: data.nickname || jwtPayload(token)?.nickname || '',
        enterpriseId: data.enterpriseId || '',
        accountType: data.type || 'personal',
      }
    }
    if (envelope.code === CODE_ACCOUNT_NOT_READY) return null
    throw new Error(envelope.msg || `HTTP ${response.status}`)
  }

  async function runLoginPoll(state) {
    const deadline = Date.now() + LOGIN_TIMEOUT_MS
    while (Date.now() < deadline && login.state === state && login.status === 'waiting') {
      await sleep(1000)
      if (login.state !== state || login.status !== 'waiting') return
      try {
        const response = await fetch(`${ENDPOINT}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
          headers: { Accept: 'application/json', 'X-No-Authorization': 'true', 'User-Agent': LOGIN_UA },
          signal: AbortSignal.timeout(15000),
        })
        const envelope = await response.json().catch(() => ({}))
        if (envelope.code === CODE_TOKEN_NOT_READY) continue
        if (!(response.ok && envelope.code === 0 && envelope.data)) {
          if (response.status === 401 || response.status === 403) {
            login.status = 'error'
            login.error = envelope.msg || `HTTP ${response.status}`
            return
          }
          continue
        }
        const token = parseToken(envelope.data)
        if (!token.accessToken) continue
        let account = null
        const accountDeadline = Date.now() + 60000
        while (!account && Date.now() < accountDeadline) {
          try {
            account = await pollAccount(state, token.accessToken)
          } catch (error) {
            log(`account poll error: ${error?.message || error}`)
          }
          if (!account) await sleep(1000)
        }
        if (!account) account = { uid: jwtPayload(token.accessToken)?.sub || '', nickname: '', enterpriseId: '', accountType: 'personal' }
        addOrUpdateAccount({
          access_token: token.accessToken,
          refresh_token: token.refreshToken,
          expires_at: String(token.expiresAt || Date.now() + 24 * 3600 * 1000),
          refresh_expires_at: String(token.refreshExpiresAt || ''),
          token_type: token.tokenType,
          scope: token.scope,
          domain: token.domain || DOMAIN,
          user_id: account.uid,
          nickname: account.nickname || jwtPayload(token.accessToken)?.nickname || 'WorkBuddy',
          enterprise_id: account.enterpriseId,
          account_type: account.accountType,
          logged_in_at: Date.now(),
        })
        login.status = 'done'
        login.authUrl = ''
        log('login done')
        await fetchModels()
        await refreshCredits(true).catch(() => {})
        return
      } catch (error) {
        log(`login poll error: ${error?.message || error}`)
      }
    }
    if (login.status === 'waiting') {
      login.status = 'timeout'
      login.error = '登录超时（10 分钟），请重新开始'
    }
  }

  async function loginStart() {
    if (login.status === 'waiting') return login.authUrl
    login.status = 'starting'
    login.error = ''
    login.startedAt = Date.now()
    try {
      const response = await fetch(`${ENDPOINT}/v2/plugin/auth/state?platform=${PLATFORM}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': LOGIN_UA,
          'X-No-Authorization': 'true',
          'X-No-User-Id': 'true',
          'X-No-Enterprise-Id': 'true',
          'X-No-Department-Info': 'true',
        },
        signal: AbortSignal.timeout(15000),
      })
      const envelope = await response.json().catch(() => ({}))
      if (!response.ok || envelope.code !== 0 || !envelope.data?.state || !envelope.data?.authUrl) {
        throw new Error(envelope.msg || `HTTP ${response.status}`)
      }
      login.state = envelope.data.state
      // 像 WorkBuddy 桌面端一样打开登录页：带上客户端版本与本次登录会话 ID。
      let authUrl = envelope.data.authUrl
      try {
        const url = new URL(authUrl)
        url.searchParams.set('version', APP_VERSION)
        url.searchParams.set('loginSessionId', crypto.randomBytes(16).toString('hex'))
        authUrl = url.toString()
      } catch {
        /* keep the raw url */
      }
      login.authUrl = authUrl
      login.status = 'waiting'
      void runLoginPoll(login.state)
      return login.authUrl
    } catch (error) {
      login.status = 'error'
      login.error = error?.message || String(error)
      throw error
    }
  }

  const acquireSlot = createSemaphore(config.maxConcurrency)

  async function sendChat(account, prepared, conversationKey, signal) {
    const timeout = withTimeoutSignal(signal, 2 * 60 * 1000)
    try {
      return await fetch(`${ENDPOINT}/v2/chat/completions`, {
        method: 'POST',
        headers: chatHeaders(site, account.credential, conversationKey, prepared.model),
        body: JSON.stringify(prepared),
        signal: timeout.signal,
      })
    } catch (error) {
      log(`chat transport error (${account.nickname}): ${error?.message || error}`)
      throw error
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
    if (!loggedIn()) {
      return sendJson(res, 401, { error: { message: 'WorkBuddy 未登录，请打开 WorkBuddy 反代面板登录', type: 'authentication_error' } })
    }
    await refreshAllExpiring()
    // OpenAI 协议默认 stream=false；只有客户端显式要流式才回 SSE。
    const wantsStream = body.stream === true
    const conversationKey = String(body.prompt_cache_key || body.user || uuidFrom(JSON.stringify(body.messages?.slice(0, 2) ?? [])).replace(/-/g, ''))
    const prepared = prepareBody(body, conversationKey, site)
    const requestedModel = String(body.model || '')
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
      const account = pickAccount(tried, conversationKey, requestedModel)
      if (!account) break
      tried.add(account.id)
      usedAccount = account
      let authRetried = false
      // 内层循环：同一个账号最多刷新 token 重试一次；其余失败直接结束本账号，换下一个。
      while (true) {
        try {
          response = await sendChat(account, prepared, conversationKey, controller.signal)
        } catch (error) {
          // 网络错误：换下一个账号再试。
          account.error = `网络错误：${error?.message || error}`
          saveAccounts()
          response = null
          break
        }
        if (response.ok) {
          account.requests = (account.requests || 0) + 1
          account.error = ''
          account.backoffLevel = 0
          if (requestedModel && account.modelCooldowns) delete account.modelCooldowns[requestedModel]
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
            // 刷新成功后回到内层开头重发；重发的响应会走下面正常的状态码分支（429/5xx 不再被当成登录失效）。
            if (refreshed) continue
          }
          if (!account.expired) {
            account.error = '登录被上游拒绝'
            account.deadUntil = Date.now() + DEAD_COOLDOWN_MS
            saveAccounts()
          }
          break
        }
        if (response.status === 429) {
          const base = retryAfterMs(response.headers)
          if (requestedModel && MODEL_QUOTA_RE.test(message)) {
            account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {}
            account.modelCooldowns[requestedModel] = Date.now() + Math.max(base || 0, RATE_LIMIT_COOLDOWN_MS)
            account.error = `模型 ${requestedModel} 额度用尽或受限`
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
          // 上游临时故障：换下一个账号再试，全部失败时再把最后一次响应返回给客户端。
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
      return sendJson(res, 502, { error: { message: '没有可用的 WorkBuddy 账号（全部在冷却或登录失效）', type: 'upstream_error' } })
    }
    if (!response.ok) {
      const failure = lastFailure || { status: response.status, message: `HTTP ${response.status}`, text: '' }
      log(`chat failed status=${failure.status} ${elapsed}ms ${String(failure.text || failure.message).slice(0, 200)}`)
      return sendJson(res, failure.status === 401 ? 401 : failure.status >= 500 ? 502 : failure.status, {
        error: { message: `WorkBuddy: ${failure.message}`, type: failure.status === 429 ? 'rate_limit_error' : 'upstream_error' },
      })
    }
    const contentType = String(response.headers.get('content-type') || '')
    log(`chat ok account=${usedAccount?.nickname || '?'} status=${response.status} ${elapsed}ms stream=${wantsStream} type=${contentType}`)
    if (!wantsStream) {
      const text = await response.text()
      if (contentType.includes('text/event-stream') || /^data:/m.test(text)) {
        const out = accumulateSse(text)
        addTokens(usedAccount, out.usage)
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
      const meter = createUsageMeter()
      meter.push(text)
      addTokens(usedAccount, meter.end())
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
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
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

  function accountRows() {
    const now = Date.now()
    return accounts.map((account) => {
      let status = '可用'
      let tone = 'good'
      if (account.disabled) { status = '已禁用'; tone = 'muted' }
      else if (account.expired) { status = '已失效'; tone = 'bad' }
      else if (account.deadUntil > now) { status = '登录失效'; tone = 'bad' }
      else if (account.cooldownUntil > now) { status = '冷却中'; tone = 'warn' }
      const next = account.cooldownUntil > now ? Math.ceil((account.cooldownUntil - now) / 1000) : 0
      const creditsText = creditsTextOf(account)
      const creditsLeft = creditsLeftOf(account)
      const creditsGone = creditsLeft !== null && Number(account.credits?.totalTotal) > 0 && creditsLeft <= 0
      if (status === '可用' && creditsGone) {
        tone = 'warn'
      }
      let subtitle
      if (status === '冷却中') subtitle = `${next} 秒后恢复`
      else if (status === '可用') subtitle = creditsGone ? '积分已用尽' : `最近使用：${agoText(account.lastUsed)}`
      else subtitle = account.error || status
      const trailingParts = []
      if (creditsText) trailingParts.push(`积分 ${creditsText}`)
      trailingParts.push(`${formatCount(account.requests || 0)} 次`)
      const streak = checkinStreak(account)
      const checkLabel = checkinShort(account.checkin)
      trailingParts.push(streak > 1 ? `${checkLabel} · 连签 ${streak} 天` : checkLabel)
      const creditsShort = (() => {
        const c = account.credits
        if (!c || c.error) return ''
        const total = Number(c.totalTotal) || 0
        const prepaid = Number(c.prepaid) || 0
        if (!(total > 0) && !(prepaid > 0)) return ''
        return `剩 ${compactNumber(creditsLeftOf(account) || 0)}/${compactNumber(total + prepaid)}`
      })()
      return {
        id: account.id,
        status,
        tone,
        disabled: account.disabled === true,
        title: account.nickname || 'WorkBuddy',
        subtitle,
        creditsShort,
        checkinLabel: streak > 1 ? `${checkLabel} · 连签 ${streak} 天` : checkLabel,
        trailing: trailingParts.join(' · '),
        checkinText: checkinDetail(account.checkin),
        checkinStreakText: streak > 0 ? `已连续签到 ${streak} 天` : '暂无连续签到',
        checkinHistoryText: checkinHistoryText(account),
        action: { id: 'acct', args: { id: account.id } },
      }
    })
  }

  function stats() {
    const out = { accounts: accounts.length, usable: usableAccounts().length, requests: 0, errors: 0, tokens: 0, creditsLeft: 0, creditsTotal: 0, creditsKnown: 0 }
    for (const account of accounts) {
      out.requests += Number(account.requests) || 0
      out.errors += Number(account.errors) || 0
      out.tokens += Number(account.tokens) || 0
      const c = account.credits
      if (c && !c.error && (Number(c.totalTotal) > 0 || Number(c.prepaid) > 0)) {
        out.creditsKnown += 1
        out.creditsTotal += (Number(c.totalTotal) || 0) + (Number(c.prepaid) || 0)
        out.creditsLeft += creditsLeftOf(account) || 0
      }
    }
    return out
  }

  function accountCredits(id) {
    const account = accounts.find((a) => a.id === id)
    const c = account?.credits
    if (!c) return { plan: '—', credits: '—', extra: '—', reset: '—', updated: '—', error: '' }
    return {
      plan: c.plan || '—',
      credits: Number(c.totalTotal) > 0 ? `${compactNumber(c.totalUsed)} / ${compactNumber(c.totalTotal)}` : (Number(c.prepaid) > 0 ? `余额 ${compactNumber(c.prepaid)}` : '—'),
      extra: Number(c.extraTotal) > 0 ? `${compactNumber(c.extraUsed)} / ${compactNumber(c.extraTotal)}` : '—',
      reset: resetTextOf(c.resetsAt) || '—',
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
    account.deadUntil = 0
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
    const now = Date.now()
    const usable = usableAccounts().length
    let statusText = '未登录'
    let hint = '点「登录」在打开的页面完成登录，成功后回来点「刷新」。'
    let hintTone = 'info'
    if (login.status === 'waiting') {
      statusText = '等待网页授权'
      hint = '在登录页完成登录，如要求授权或安全验证按提示确认；成功后回来点「刷新」。'
      hintTone = 'warn'
    } else if (login.status === 'starting') {
      statusText = '正在获取登录链接'
      hint = '请稍候…'
      hintTone = 'info'
    } else if (login.status === 'error' || login.status === 'timeout') {
      statusText = '登录失败'
      hint = login.error || '重新点「开始登录」再试。'
      hintTone = 'bad'
    } else if (loggedIn()) {
      if (usable === 0) {
        statusText = '全部账号冷却中'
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
      : accounts.map((account) => `${account.nickname || 'WorkBuddy'}${account.expired ? '（失效）' : account.deadUntil > now || account.cooldownUntil > now ? '（冷却）' : ''}`).join('、')
    const key = config.apiKey
    const s = stats()
    const creditsLeftText = s.creditsKnown > 0
      ? `${compactNumber(s.creditsLeft)} / ${compactNumber(s.creditsTotal)}`
      : '—'
    return {
      statusText,
      account: accountNames,
      accountCount: String(accounts.length),
      statsAccounts: `${s.usable} / ${s.accounts}`,
      statsRequests: formatCount(s.requests),
      statsTokens: formatTokens(s.tokens),
      statsErrors: formatCount(s.errors),
      statsCredits: creditsLeftText,
      hasDisabled: accounts.some((account) => account.disabled === true),
      modelCount: String(models.length),
      baseURL: `http://127.0.0.1:${port || config.port}/v1`,
      apiKeyMasked: `${key.slice(0, 6)}…${key.slice(-4)}`,
      modelsText: models.length > 0 ? models.map((model) => model.id).join('、') : '—',
      hint,
      hintTone,
      hasAccounts: accounts.length > 0,
    }
  }

  function checkAuth(req) {
    const header = String(req.headers.authorization || '')
    const key = header.replace(/^Bearer\s+/i, '').trim()
    return key === config.apiKey
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      if (!checkAuth(req)) return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
      return sendJson(res, 200, {
        ok: true,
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
            owned_by: 'workbuddy',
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
            // 端口可能刚被上一个引擎实例释放，等一会儿再试；不静默换端口，
            // 否则已经配置好的模型渠道会全部失效。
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
          // 引擎进程本身就活着；unref 让加载检查器可以正常退出。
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
    if (!server) return
    try {
      server.close()
    } catch {
      /* ignore */
    }
    server = null
  }

  return {
    start,
    stop,
    loginStart,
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
      login.authUrl = ''
      login.state = ''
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
