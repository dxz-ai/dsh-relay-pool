// 通用并发与限流工具：服务商级并发槽、Retry-After 解析、指数退避冷却。
import fs from 'node:fs'

// 追加一行日志；单文件超过 maxBytes 时把旧文件轮成 .1/.2/.3（最多留 backups 个）。
export function appendLogLine(file, text, { maxBytes = 2 * 1024 * 1024, backups = 3 } = {}) {
  try {
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      /* no file yet */
    }
    if (size + Buffer.byteLength(text) > maxBytes) {
      for (let i = backups; i >= 1; i -= 1) {
        const src = i === 1 ? file : `${file}.${i - 1}`
        const dst = `${file}.${i}`
        try {
          fs.rmSync(dst, { force: true })
          fs.renameSync(src, dst)
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
  fs.appendFileSync(file, text, { mode: 0o600 })
}

// 给上游 fetch 的 signal 加一个「等响应头」超时：父 signal 照常生效，
// 超时后 abort；拿到响应头后调用 clear() 取消计时（流式正文不受它限制）。
export function withTimeoutSignal(signal, ms) {
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) controller.abort(signal.reason)
  else signal?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), ms)
  timer.unref?.()
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer)
      // 父 signal 的监听要留着：限制只是「等响应头」，拿到头之后客户端断开仍要能中止流。
    },
  }
}
export function retryAfterMs(headers) {
  const value = headers?.get?.('retry-after')
  if (!value) return 0
  const n = Number(value)
  if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, 10 * 60 * 1000)
  const t = Date.parse(value)
  if (Number.isFinite(t)) return Math.min(Math.max(0, t - Date.now()), 10 * 60 * 1000)
  return 0
}

export function createSemaphore(limit = 3) {
  const max = Math.max(1, Math.min(16, Number(limit) || 3))
  let active = 0
  const waiters = []
  // 每次 acquire 发一个只生效一次的 release，重复调用不会多减 active。
  const makeRelease = () => {
    let released = false
    return () => {
      if (released) return
      released = true
      active = Math.max(0, active - 1)
      const next = waiters.shift()
      if (next) next()
    }
  }
  return function acquire(signal) {
    if (active < max) {
      active += 1
      return Promise.resolve(makeRelease())
    }
    return new Promise((resolve) => {
      if (signal?.aborted) {
        // 已经在排队前就断了：给一个 no-op 的 release，调用方看到取消后自行退出。
        resolve(() => {})
        return
      }
      const waiter = () => {
        active += 1
        signal?.removeEventListener?.('abort', onAbort)
        resolve(makeRelease())
      }
      const onAbort = () => {
        const at = waiters.indexOf(waiter)
        if (at >= 0) waiters.splice(at, 1)
        resolve(() => {})
      }
      waiters.push(waiter)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }
}

// 带背压地写响应：客户端断开（close/error）时立即返回 false，避免等 drain 永久挂起。
export function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false)
  if (res.write(chunk)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const finish = (ok) => {
      res.off('drain', onDrain)
      res.off('close', onClose)
      res.off('error', onClose)
      resolve(ok)
    }
    const onDrain = () => finish(true)
    const onClose = () => finish(false)
    res.once('drain', onDrain)
    res.once('close', onClose)
    res.once('error', onClose)
  })
}

export function backoffCooldown(account, headers, baseMs = 60 * 1000) {
  const retry = retryAfterMs(headers)
  const level = Math.min(4, (Number(account?.backoffLevel) || 0) + 1)
  if (account) account.backoffLevel = level
  const wait = Math.min(10 * 60 * 1000, Math.max(retry || 0, baseMs) * 2 ** (level - 1))
  return wait
}

export async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : []
  const max = Math.max(1, Math.min(16, Number(limit) || 3))
  const results = new Array(list.length)
  let next = 0
  let failed = false // 有一个 fn reject 之后，其余 worker 不再取新 item
  const worker = async () => {
    while (!failed) {
      const index = next++
      if (index >= list.length) return
      try {
        results[index] = await fn(list[index], index)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(max, list.length) }, () => worker()))
  return results
}
