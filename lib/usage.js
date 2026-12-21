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

  const consider = (text) => {
    if (!text || text === '[DONE]') return
    if (!text.includes('"usage"') && !text.includes('"total_tokens"')) return
    try {
      const obj = JSON.parse(text)
      if (obj && typeof obj === 'object') {
        if (obj.usage && typeof obj.usage === 'object') best = obj.usage
        else if (obj.data?.usage && typeof obj.data.usage === 'object') best = obj.data.usage
        else if (obj.total_tokens !== undefined || obj.prompt_tokens !== undefined) best = obj
      }
    } catch {
      /* 不是完整 JSON 的行，跳过 */
    }
  }

  const drain = () => {
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line.startsWith('data:')) consider(line.slice(5).trim())
      else if (line.startsWith('{')) consider(line)
    }
  }

  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      drain()
      // 防止没有换行的超长响应把内存撑大：usage 总在结尾附近。
      if (buffer.length > 1_000_000) buffer = buffer.slice(-120_000)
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
