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
  const streak = Number(raw.streak ?? raw.continuous_days)
  const out = { outcome }
  if (Number.isFinite(credit) && credit > 0) out.credit = credit
  if (Number.isFinite(streak) && streak > 0) out.streak = streak
  if (raw.message) out.message = String(raw.message).slice(0, 200)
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
    return `今日已签到${record.credit ? ` +${record.credit}` : ''}${record.streak ? ` · 连签 ${record.streak} 天` : ''}`
  }
  if (record.outcome === 'done') return `今日已签到${record.credit ? ` +${record.credit}` : ''}`
  if (record.outcome === 'inactive') return `今日无签到活动${record.message ? `：${record.message}` : ''}`
  if (record.outcome === 'ineligible') return `今日不可签到${record.message ? `：${record.message}` : ''}`
  if (record.outcome === 'failed') return `签到失败${record.message ? `：${record.message}` : ''}`
  return `签到：${record.outcome}`
}

export function summarizeCheckin(accounts, enabled) {
  if (!enabled) return '自动签到已关闭'
  const day = beijingDay()
  let done = 0, pending = 0, failed = 0, credits = 0
  for (const account of accounts) {
    if (!account || account.disabled || account.expired) continue
    const rec = account.checkin
    if (rec && rec.day === day) {
      if (rec.outcome === 'done' || rec.outcome === 'claimed') {
        done += 1
        credits += Number(rec.credit) || 0
      } else if (rec.outcome === 'failed') failed += 1
      else pending += 1
    } else pending += 1
  }
  const parts = []
  if (done) parts.push(`已签 ${done} 个${credits ? ` +${credits}` : ''}`)
  if (failed) parts.push(`失败 ${failed} 个`)
  if (pending) parts.push(`待签 ${pending} 个`)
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
  const enabled = () => getConfig().autoCheckin !== false

  function due(account, now = Date.now()) {
    if (!account || account.disabled || account.expired) return false
    const rec = account.checkin
    if (!rec) return true
    if (rec.day === beijingDay(now)) {
      if (rec.outcome === 'failed') return now - (Number(rec.at) || 0) >= retryMs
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
      at: Date.now(),
    }
    account.checkin = record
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

  async function runAll({ force = false, accountId = '' } = {}) {
    if (running) return { ok: false, total: 0, success: 0, failed: 0, credits: 0, message: '签到进行中' }
    if (!force && !enabled()) return { ok: true, total: 0, success: 0, failed: 0, credits: 0, skipped: true, message: '自动签到已关闭' }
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
    }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => {
      runAll().catch(() => {})
    }, tickMs)
    timer.unref?.()
    firstTimer = setTimeout(() => {
      firstTimer = null
      runAll().catch(() => {})
    }, 8000)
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
