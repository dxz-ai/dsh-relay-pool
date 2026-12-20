// OpenAI Chat Completions ↔ Anthropic Messages 转换（给 ZCode 的 Anthropic 接口用）。
import crypto from 'node:crypto'

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return ''
        if (part.type === 'text' && typeof part.text === 'string') return part.text
        if (part.type === 'input_text' && typeof part.text === 'string') return part.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function contentBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text) out.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
      if (typeof url !== 'string' || !url) continue
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(url)
      if (m) {
        out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } })
      } else if (/^https?:\/\//i.test(url)) {
        out.push({ type: 'image', source: { type: 'url', url } })
      }
    }
  }
  return out
}

export function openaiToAnthropic(body) {
  const model = String(body?.model || '')
  const out = {
    model,
    max_tokens: Number(body?.max_tokens ?? body?.max_completion_tokens) || 16384,
    stream: body?.stream !== false,
  }
  if (typeof body?.temperature === 'number') out.temperature = body.temperature
  if (typeof body?.top_p === 'number') out.top_p = body.top_p
  if (body?.stop) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop]

  const systemParts = []
  const messages = []
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (!m || typeof m !== 'object') continue
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(m.content)
      if (t) systemParts.push(t)
      continue
    }
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id || ''),
        content: textOf(m.content),
      }
      const last = messages[messages.length - 1]
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every((x) => x.type === 'tool_result')) {
        last.content.push(block)
      } else {
        messages.push({ role: 'user', content: [block] })
      }
      continue
    }
    if (m.role === 'assistant') {
      const blocks = []
      const text = textOf(m.content)
      if (text) blocks.push({ type: 'text', text })
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        let input = {}
        try {
          input = JSON.parse(call.function?.arguments || '{}')
        } catch {
          input = {}
        }
        blocks.push({ type: 'tool_use', id: call.id || crypto.randomUUID(), name: call.function?.name || '', input })
      }
      if (blocks.length) messages.push({ role: 'assistant', content: blocks })
      continue
    }
    const blocks = contentBlocks(m.content)
    if (blocks.length) messages.push({ role: 'user', content: blocks })
  }
  if (systemParts.length) out.system = systemParts.join('\n\n')
  // Anthropic 要求 user/assistant 交替；合并连续同角色消息。
  const merged = []
  for (const msg of messages) {
    const last = merged[merged.length - 1]
    if (last && last.role === msg.role) {
      if (typeof last.content === 'string' && typeof msg.content === 'string') {
        last.content = last.content ? `${last.content}\n\n${msg.content}` : msg.content
      } else {
        const a = Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content || '' }]
        const b = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content || '' }]
        last.content = [...a, ...b]
      }
    } else {
      merged.push(msg)
    }
  }
  out.messages = merged

  if (Array.isArray(body?.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && t.type === 'function' && t.function?.name)
      .map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        input_schema: t.function.parameters || { type: 'object', properties: {} },
      }))
    const tc = body.tool_choice
    if (tc === 'auto') out.tool_choice = { type: 'auto' }
    else if (tc === 'required' || tc === 'any') out.tool_choice = { type: 'any' }
    else if (tc === 'none') delete out.tools
    else if (tc && typeof tc === 'object') {
      const name = tc.function?.name || tc.name
      if (name) out.tool_choice = { type: 'tool', name }
    }
  }
  return { payload: out, model }
}

function mapStop(reason, hasTools) {
  if (reason === 'tool_use' || hasTools) return 'tool_calls'
  if (reason === 'max_tokens') return 'length'
  if (reason === 'stop_sequence' || reason === 'end_turn') return 'stop'
  return reason || 'stop'
}

function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const input =
    (Number(usage.input_tokens) || 0) +
    (Number(usage.cache_creation_input_tokens) || 0) +
    (Number(usage.cache_read_input_tokens) || 0)
  const output = Number(usage.output_tokens) || 0
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
}

export function anthropicToOpenai(data, fallbackModel) {
  const blocks = Array.isArray(data?.content) ? data.content : []
  let content = ''
  let reasoning = ''
  const toolCalls = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') content += b.text
    else if (b.type === 'thinking' && typeof b.thinking === 'string') reasoning += b.thinking
    else if (b.type === 'tool_use') {
      toolCalls.push({
        id: b.id || `call_${crypto.randomUUID().slice(0, 8)}`,
        type: 'function',
        function: { name: b.name || '', arguments: JSON.stringify(b.input ?? {}) },
      })
    }
  }
  const message = { role: 'assistant', content: content || null }
  if (reasoning) message.reasoning_content = reasoning
  if (toolCalls.length) message.tool_calls = toolCalls
  const usage = mapUsage(data?.usage)
  return {
    id: data?.id || `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: data?.model || fallbackModel || '',
    choices: [{ index: 0, message, finish_reason: mapStop(data?.stop_reason, toolCalls.length > 0) }],
    ...(usage ? { usage } : {}),
  }
}

// 把 Anthropic SSE 流实时转成 OpenAI SSE，写到 res。
export async function pipeAnthropicStream(upstream, res, fallbackModel, onUsage) {
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let id = `chatcmpl-${crypto.randomUUID()}`
  let model = fallbackModel || ''
  const created = Math.floor(Date.now() / 1000)
  let inputTokens = 0
  let outputTokens = 0
  let sentRole = false
  let finished = false
  const toolIndexes = new Map()
  let nextToolIndex = 0

  const writeChunk = (delta, finish = null, extra = {}) => {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  const ensureRole = () => {
    if (sentRole) return
    sentRole = true
    writeChunk({ role: 'assistant' })
  }
  const finishWith = (reason) => {
    if (finished) return
    finished = true
    ensureRole()
    writeChunk({}, reason || 'stop')
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })

  const handle = (payload) => {
    if (!payload || typeof payload !== 'object') return
    const type = payload.type || eventName
    if (type === 'message_start') {
      const msg = payload.message || {}
      if (msg.id) id = msg.id
      if (msg.model) model = msg.model
      if (msg.usage) inputTokens = Number(msg.usage.input_tokens) || 0
      ensureRole()
    } else if (type === 'content_block_start') {
      ensureRole()
      const block = payload.content_block || {}
      if (block.type === 'tool_use') {
        const idx = nextToolIndex++
        toolIndexes.set(payload.index, idx)
        writeChunk({ tool_calls: [{ index: idx, id: block.id || `call_${idx}`, type: 'function', function: { name: block.name || '', arguments: '' } }] })
      }
    } else if (type === 'content_block_delta') {
      ensureRole()
      const delta = payload.delta || {}
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        writeChunk({ content: delta.text })
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        writeChunk({ reasoning_content: delta.thinking })
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const idx = toolIndexes.get(payload.index) ?? 0
        writeChunk({ tool_calls: [{ index: idx, function: { arguments: delta.partial_json } }] })
      }
    } else if (type === 'message_delta') {
      if (payload.usage) outputTokens = Number(payload.usage.output_tokens) || outputTokens
      const reason = mapStop(payload.delta?.stop_reason, nextToolIndex > 0)
      finishWith(reason)
    } else if (type === 'message_stop') {
      finishWith('stop')
    } else if (type === 'error') {
      const message = payload.error?.message || payload.message || 'upstream error'
      res.write(`data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`)
      finishWith('stop')
    }
  }

  try {
    for await (const chunk of upstream.body) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '')
        buffer = buffer.slice(idx + 1)
        if (line === '') {
          eventName = ''
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          const raw = line.slice(5).trim()
          if (!raw || raw === '[DONE]') continue
          try {
            handle(JSON.parse(raw))
          } catch {
            /* ignore malformed line */
          }
        }
      }
    }
    if (buffer.trim().startsWith('data:')) {
      try {
        handle(JSON.parse(buffer.trim().slice(5).trim()))
      } catch {
        /* ignore */
      }
    }
  } catch (error) {
    res.write(`data: ${JSON.stringify({ error: { message: error?.message || String(error), type: 'upstream_error' } })}\n\n`)
  }
  finishWith('stop')
  res.write('data: [DONE]\n\n')
  res.end()
  if (typeof onUsage === 'function' && (inputTokens || outputTokens)) {
    onUsage({ prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens })
  }
}

// 把 OpenAI 非流式 completion 转成 SSE 文本（给流式客户端兜底用）。
export function completionToSse(completion) {
  const id = completion?.id || `chatcmpl-${crypto.randomUUID()}`
  const model = completion?.model || ''
  const created = completion?.created || Math.floor(Date.now() / 1000)
  const choice = completion?.choices?.[0] || {}
  const msg = choice.message || {}
  const lines = []
  const push = (delta, finish = null, extra = {}) => {
    lines.push(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`)
  }
  push({ role: 'assistant' })
  if (typeof msg.content === 'string' && msg.content) push({ content: msg.content })
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) push({ reasoning_content: msg.reasoning_content })
  for (const [index, call] of (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).entries()) {
    push({ tool_calls: [{ index, id: call.id || `call_${index}`, type: 'function', function: { name: call.function?.name || '', arguments: call.function?.arguments || '' } }] })
  }
  push({}, choice.finish_reason || 'stop', completion.usage ? { usage: completion.usage } : {})
  lines.push('data: [DONE]\n\n')
  return lines.join('')
}
