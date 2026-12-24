// 通用并发与限流工具：服务商级并发槽、Retry-After 解析、指数退避冷却。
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
  return function acquire() {
    if (active < max) {
      active += 1
      return Promise.resolve(makeRelease())
    }
    return new Promise((resolve) => {
      waiters.push(() => {
        active += 1
        resolve(makeRelease())
      })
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
