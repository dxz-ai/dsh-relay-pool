// 从 OpenAI 兼容响应里提取 token 用量，用于账号统计。
// 流式（SSE）和非流式（整段 JSON）都走同一套解析。
import { StringDecoder } from 'node:string_decoder'

export function usageTotal(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const total = Number(usage.total_tokens)
  if (Number.isFinite(total) && total > 0) return Math.floor(total)
  const input = Number(usage.prompt_tokens ?? usage.input_tokens) || 0
  const output = Number(usage.completion_tokens ?? usage.output_tokens) || 0
  return Math.max(0, Math.floor(input + output))
}

// 逐块喂响应体，最后 end() 返回最后一次见到的 usage 对象。
export function createUsageMeter() {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let best = null

  const looksLikeUsage = (text) =>
    text.includes('"usage"') || text.includes('"total_tokens"') || text.includes('"prompt_tokens"') || text.includes('"completion_tokens"') || text.includes('"input_tokens"') || text.includes('"output_tokens"')

  const consider = (text) => {
    if (!text || text === '[DONE]') return
    if (!looksLikeUsage(text)) return
    try {
      const obj = JSON.parse(text)
      if (obj && typeof obj === 'object') {
        if (obj.usage && typeof obj.usage === 'object') best = obj.usage
        else if (obj.data?.usage && typeof obj.data.usage === 'object') best = obj.data.usage
        else if (obj.total_tokens !== undefined || obj.prompt_tokens !== undefined || obj.input_tokens !== undefined) best = obj
      }
    } catch {
      /* 不是完整 JSON 的行，跳过；超长行被截断的尝试抠 usage */
      salvageUsage(text)
    }
  }

  // 从被截断的尾巴里尽量把 usage 抠出来（一行超长 SSE 被 slice 切在 JSON 中间时）：
  // 在尾巴里找 `"usage": {…}` 这一小段，能 JSON.parse 就用它。
  const salvageUsage = (tail) => {
    const idx = tail.lastIndexOf('"usage"')
    if (idx < 0) return
    const start = tail.indexOf('{', idx)
    if (start < 0) return
    let depth = 0
    for (let i = start; i < tail.length; i += 1) {
      const ch = tail[i]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            const u = JSON.parse(tail.slice(start, i + 1))
            if (u && typeof u === 'object') best = u
          } catch {
            /* ignore */
          }
          return
        }
      }
    }
  }

  const drain = () => {
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line.startsWith('data:')) consider(line.slice(5).trim())
      else if (line.startsWith('{')) consider(line)
      // 被 1MB 截断过的超长行不再以 data:/{ 开头，只能从残段里抠 usage。
      else if (looksLikeUsage(line)) consider(line)
    }
  }

  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      drain()
      // 防止没有换行的超长响应把内存撑大：usage 总在结尾附近。
      // 截断要对齐换行：切成半截 JSON 会让整行的 usage 都解析不出（一次长 SSE 行）。
      if (buffer.length > 1_000_000) {
        const keep = buffer.slice(-120_000)
        const nl = keep.indexOf('\n')
        if (nl >= 0) {
          // 尾巴里还有换行 → 从那一行之后开始，留给 drain 正常逐行扫。
          buffer = keep.slice(nl + 1)
        } else {
          // 整行 >1MB，没有换行可对齐：留下尾巴，并尽量从尾巴里抠出 usage 对象。
          salvageUsage(keep)
          buffer = keep
        }
      }
    },
    end() {
      buffer += decoder.end()
      drain()
      let rest = buffer.trim()
      buffer = ''
      if (rest) {
        // 最后一行没有换行符时，残余还带着 SSE 的 "data:" 前缀，先剥掉再解析。
        if (rest.startsWith('data:')) rest = rest.slice(5).trim()
        consider(rest)
      }
      return best
    },
    get usage() {
      return best
    },
  }
}

export function formatCount(value) {
  const n = Number(value) || 0
  try {
    return n.toLocaleString('en-US')
  } catch {
    return String(n)
  }
}

export function formatTokens(value) {
  const n = Number(value) || 0
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`
  return formatCount(n)
}

export function agoText(ts, zh = true) {
  if (!ts) return zh ? '从未使用' : 'never'
  const diff = Math.max(0, Date.now() - Number(ts))
  if (diff < 60_000) return zh ? '刚刚' : 'just now'
  if (diff < 3_600_000) return zh ? `${Math.floor(diff / 60_000)} 分钟前` : `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return zh ? `${Math.floor(diff / 3_600_000)} 小时前` : `${Math.floor(diff / 3_600_000)}h ago`
  return zh ? `${Math.floor(diff / 86_400_000)} 天前` : `${Math.floor(diff / 86_400_000)}d ago`
}
