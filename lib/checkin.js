// 自动签到共享逻辑：每天每账号一次（北京时间日界），失败 30 分钟后重试。
const DAY_MS = 24 * 3600 * 1000
export const CHECKIN_TICK_MS = 15 * 60 * 1000
export const CHECKIN_RETRY_MS = 30 * 60 * 1000

export function beijingDay(ts = Date.now()) {
  return new Date(Number(ts) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

export function normalizeCheckin(raw) {
  if (!raw || typeof raw !== 'object') return { outcome: 'failed', message: '签到接口没有返回' }
  let outcome = String(raw.outcome || '').toLowerCase()
  if (!outcome) outcome = raw.ok ? 'done' : 'failed'
  if (outcome === 'already' || outcome === 'already_claimed') outcome = 'done'
  const credit = Number(raw.credit ?? raw.reward_points ?? raw.reward)
  // 需要网页验证码/手动领取（如小浣熊的每日积分）：算作今日不可签，不再自动重试。
  // 但若这一轮已经真领到积分（credit>0），按已签到算 —— 否则「今日不可签」不显示积分、连签也断。
  if (outcome === 'captcha') outcome = Number.isFinite(credit) && credit > 0 ? 'claimed' : 'ineligible'
  const streak = Number(raw.streak ?? raw.continuous_days)
  const out = { outcome }
  if (Number.isFinite(credit) && credit > 0) out.credit = credit
  if (Number.isFinite(streak) && streak > 0) out.streak = streak
  if (raw.message) out.message = String(raw.message).slice(0, 200)
  // 上游给的「到下次可试之前」的时间戳（如 workbuddy blocked for security → 次日 00:00 北京时间）
  const until = Number(raw.until)
  if (Number.isFinite(until) && until > 0) out.until = until
  return out
}

export function checkinShort(record) {
  if (!record || record.day !== beijingDay()) return '未签到'
  if (record.outcome === 'claimed') return `今日已签${record.credit ? ` +${record.credit}` : ''}`
  if (record.outcome === 'done') return `今日已签${record.credit ? ` +${record.credit}` : ''}`
  if (record.outcome === 'inactive') return '今日无活动'
  if (record.outcome === 'ineligible') return '今日不可签'
  if (record.outcome === 'failed') return '签到失败'
  return '未签到'
}

export function checkinDetail(record) {
  if (!record) return '今日未签到'
  if (record.day !== beijingDay()) return '今日未签到'
  if (record.outcome === 'claimed') {
    return `今日已签到${record.credit ? ` +${record.credit}` : ''}`
  }
  if (record.outcome === 'done') return `今日已签到${record.credit ? ` +${record.credit}` : ''}`
  if (record.outcome === 'inactive') return `今日无签到活动${record.message ? `：${record.message}` : ''}`
  if (record.outcome === 'ineligible') return `今日不可签到${record.message ? `：${record.message}` : ''}`
  if (record.outcome === 'failed') return `签到失败${record.message ? `：${record.message}` : ''}`
  return `签到：${record.outcome}`
}

function historyOf(account) {
  const list = Array.isArray(account?.checkinHistory)
    ? account.checkinHistory.filter((x) => x && typeof x.day === 'string' && x.day)
    : []
  if (list.length === 0 && account?.checkin && typeof account.checkin.day === 'string') {
    return [{ ...account.checkin }]
  }
  return list
}

function previousDay(day) {
  const t = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(t) ? new Date(t - DAY_MS).toISOString().slice(0, 10) : day
}

function isSigned(rec) {
  return rec && (rec.outcome === 'done' || rec.outcome === 'claimed')
}

/** 连续签到天数：从今天（今天未签则从昨天）向前数连续已签天数。 */
export function checkinStreak(account, now = Date.now()) {
  const history = historyOf(account)
  const map = new Map(history.map((rec) => [rec.day, rec]))
  const sorted = [...history].sort((a, b) => String(b.day).localeCompare(String(a.day)))
  const latest = account?.checkin && account.checkin.day === beijingDay(now) ? account.checkin : sorted[0]
  const apiStreak = Number(latest?.streak) || 0
  let day = beijingDay(now)
  if (!isSigned(map.get(day))) day = previousDay(day)
  let count = 0
  while (isSigned(map.get(day)) && count < 366) {
    count += 1
    day = previousDay(day)
  }
  return Math.max(count, apiStreak)
}

/** 最近 N 天签到汇总，例如「近7天：已签 3 天，失败 1 天，未签 3 天」。 */
export function checkinHistoryText(account, days = 7, now = Date.now()) {
  const map = new Map(historyOf(account).map((rec) => [rec.day, rec]))
  let signed = 0, failed = 0, skipped = 0, missing = 0
  let day = beijingDay(now)
  for (let i = 0; i < days; i += 1) {
    const rec = map.get(day)
    if (!rec) missing += 1
    else if (isSigned(rec)) signed += 1
    else if (rec.outcome === 'failed') failed += 1
    else if (rec.outcome === 'inactive' || rec.outcome === 'ineligible') skipped += 1
    else missing += 1
    day = previousDay(day)
  }
  const parts = [`已签 ${signed} 天`]
  if (failed) parts.push(`失败 ${failed} 天`)
  if (skipped) parts.push(`不可签 ${skipped} 天`)
  if (missing) parts.push(`未签 ${missing} 天`)
  return `近${days}天：${parts.join('，')}`
}

export function recordCheckinHistory(account, record) {
  if (!account || !record || typeof record.day !== 'string') return
  const list = historyOf(account).filter((item) => item && item.day !== record.day)
  list.push({ ...record })
  list.sort((a, b) => String(b.day).localeCompare(String(a.day)))
  account.checkinHistory = list.slice(0, 60)
}

export function summarizeCheckin(accounts, enabled) {
  if (!enabled) return '自动签到已关闭'
  const day = beijingDay()
  let done = 0, pending = 0, failed = 0, skipped = 0, credits = 0
  for (const account of accounts) {
    if (!account || account.disabled || account.expired) continue
    const rec = account.checkin
    if (rec && rec.day === day) {
      if (rec.outcome === 'done' || rec.outcome === 'claimed') {
        done += 1
        credits += Number(rec.credit) || 0
      } else if (rec.outcome === 'failed') failed += 1
      else if (rec.outcome === 'inactive' || rec.outcome === 'ineligible') skipped += 1
      else pending += 1
    } else pending += 1
  }
  const parts = []
  if (done) parts.push(`已签 ${done} 个${credits ? ` +${credits}` : ''}`)
  if (failed) parts.push(`失败 ${failed} 个`)
  if (pending) parts.push(`待签 ${pending} 个`)
  if (skipped) parts.push(`不可签 ${skipped} 个`)
  return parts.length ? parts.join(' · ') : '暂无可签到账号'
}

export function createCheckinManager(options) {
  const {
    getConfig,
    getAccounts,
    checkinAccount,
    refreshCreditsForAccount,
    saveAccounts,
    log = () => {},
    onChange = () => {},
    tickMs = CHECKIN_TICK_MS,
    retryMs = CHECKIN_RETRY_MS,
  } = options
  let timer = null
  let firstTimer = null
  let running = false
  let queued = null
  const enabled = () => getConfig().autoCheckin !== false

  function due(account, now = Date.now()) {
    if (!account || account.disabled || account.expired) return false
    const rec = account.checkin
    if (!rec) return true
    if (rec.day === beijingDay(now)) {
      // 上游给了「到……之前别再试」的时间（如 workbuddy blocked for security → 次日 00:00）：
      // 还没到点就别重试。
      const until = Number(rec.until)
      if (Number.isFinite(until) && until > now) return false
      if (rec.outcome === 'failed') {
        const at = Number(rec.at)
        // 旧记录没有 at：没有可比较的时刻时不要放弃重试（当「已经过了 30 分钟」，当天可再试）。
        if (!Number.isFinite(at) || at <= 0) return true
        return now - at >= retryMs
      }
      return false
    }
    return true
  }

  async function runOne(account, { force = false } = {}) {
    if (!account || account.disabled || account.expired) return null
    if (!force && !due(account)) return null
    let raw
    try {
      raw = await checkinAccount(account)
    } catch (error) {
      raw = { outcome: 'failed', message: String(error?.message || error).slice(0, 160) }
    }
    const res = normalizeCheckin(raw)
    const record = {
      day: beijingDay(),
      outcome: res.outcome,
      ...(res.credit ? { credit: res.credit } : {}),
      ...(res.streak ? { streak: res.streak } : {}),
      ...(res.message ? { message: res.message } : {}),
      ...(res.until ? { until: res.until } : {}),
      at: Date.now(),
    }
    // 重复签到（force 或上游返回 already）时，保住当天已有的奖励和连签信息。
    const prev = account.checkin && account.checkin.day === record.day ? account.checkin : null
    if (prev && (prev.outcome === 'done' || prev.outcome === 'claimed') && (record.outcome === 'done' || record.outcome === 'claimed')) {
      if (!record.credit && prev.credit) record.credit = prev.credit
      if (!record.streak && prev.streak) record.streak = prev.streak
    }
    account.checkin = record
    recordCheckinHistory(account, record)
    saveAccounts()
    if (res.outcome === 'done' || res.outcome === 'claimed') {
      try {
        await refreshCreditsForAccount(account)
      } catch {
        /* ignore */
      }
    }
    log(`checkin ${account.nickname || account.id}: ${res.outcome}${res.credit ? ` +${res.credit}` : ''}${res.message ? ` (${res.message})` : ''}`)
    return record
  }

  async function runAll(opts = {}) {
    const { force = false, manual = false, accountId = '' } = opts
    if (running) {
      // 正在跑时手点的「立即签到」排队，等当前这轮结束再补跑一次，不丢请求。
      queued = { ...(queued || {}), ...opts }
      return { ok: true, queued: true, total: 0, success: 0, failed: 0, credits: 0, message: '签到进行中，已排队，马上补跑' }
    }
    if (!force && !manual && !enabled()) return { ok: true, total: 0, success: 0, failed: 0, credits: 0, skipped: true, message: '自动签到已关闭' }
    running = true
    try {
      let targets = getAccounts().filter((a) => a && !a.disabled && !a.expired)
      if (accountId) targets = targets.filter((a) => a.id === accountId)
      const results = []
      for (const account of targets) {
        if (!force && !due(account)) continue
        const rec = await runOne(account, { force: true })
        if (rec) results.push({ id: account.id, nickname: account.nickname, ...rec })
      }
      const success = results.filter((r) => r.outcome === 'done' || r.outcome === 'claimed').length
      const failed = results.filter((r) => r.outcome === 'failed').length
      const credits = results.reduce((sum, r) => sum + (Number(r.credit) || 0), 0)
      onChange()
      return { ok: failed === 0, total: results.length, success, failed, credits, results }
    } finally {
      running = false
      if (queued) {
        const next = queued
        queued = null
        setTimeout(() => {
          runAll(next).catch(() => {})
        }, 0)
      }
    }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => {
      runAll().catch(() => {})
    }, tickMs)
    timer.unref?.()
    const firstDelay = 8000 + Math.floor(Math.random() * 60000)
    firstTimer = setTimeout(() => {
      firstTimer = null
      runAll().catch(() => {})
    }, firstDelay)
    firstTimer.unref?.()
  }

  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (firstTimer) {
      clearTimeout(firstTimer)
      firstTimer = null
    }
  }

  return { start, stop, runAll, runOne, due, enabled }
}
