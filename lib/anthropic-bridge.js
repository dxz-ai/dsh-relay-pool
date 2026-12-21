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
    buffer += decoder.decode()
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

// ---- 反向转换：Anthropic Messages 请求 → OpenAI，OpenAI 响应/流 → Anthropic ----

function imageUrlOf(source) {
  if (!source || typeof source !== 'object') return ''
  if (source.type === 'base64' && source.data) return `data:${source.media_type || 'image/png'};base64,${source.data}`
  if (source.type === 'url' && source.url) return source.url
  return ''
}

// tool_result 的 content 可能是字符串，也可能是含 text / image 块的数组。
// 含图片时返回 OpenAI 的多段 content 数组，只有文字时返回拼接后的字符串。
function toolResultContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return textOf(content)
  const parts = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string' && b.text) parts.push({ type: 'text', text: b.text })
    else if (b.type === 'image') {
      const url = imageUrlOf(b.source)
      if (url) parts.push({ type: 'image_url', image_url: { url } })
    }
  }
  if (parts.some((p) => p.type === 'image_url')) return parts
  return parts.map((p) => p.text).join('\n')
}

/** Anthropic /v1/messages 请求转 OpenAI /v1/chat/completions 请求。 */
export function anthropicRequestToOpenai(body) {
  const out = { model: String(body?.model || ''), stream: body?.stream === true }
  const maxTokens = Number(body?.max_tokens ?? body?.max_completion_tokens)
  if (Number.isFinite(maxTokens) && maxTokens > 0) out.max_tokens = maxTokens
  if (typeof body?.temperature === 'number') out.temperature = body.temperature
  if (typeof body?.top_p === 'number') out.top_p = body.top_p
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences

  const messages = []
  const system = textOf(body?.system)
  if (system) messages.push({ role: 'system', content: system })

  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
    if (m.role === 'assistant') {
      const blocks = typeof m.content === 'string'
        ? [{ type: 'text', text: m.content }]
        : Array.isArray(m.content) ? m.content : []
      let text = ''
      const toolCalls = []
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && typeof b.text === 'string') text += b.text
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id || `call_${crypto.randomUUID().slice(0, 8)}`,
            type: 'function',
            function: { name: b.name || '', arguments: JSON.stringify(b.input ?? {}) },
          })
        }
      }
      const msg = { role: 'assistant', content: text || null }
      if (toolCalls.length) msg.tool_calls = toolCalls
      messages.push(msg)
      continue
    }
    const blocks = typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : Array.isArray(m.content) ? m.content : []
    const parts = []
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue
      if (b.type === 'tool_result') {
        messages.push({ role: 'tool', tool_call_id: String(b.tool_use_id || ''), content: toolResultContent(b.content) })
        continue
      }
      if (b.type === 'text' && typeof b.text === 'string' && b.text) {
        parts.push({ type: 'text', text: b.text })
      } else if (b.type === 'image' && b.source && typeof b.source === 'object') {
        const src = b.source
        let url = ''
        if (src.type === 'base64' && src.data) url = `data:${src.media_type || 'image/png'};base64,${src.data}`
        else if (src.type === 'url' && src.url) url = src.url
        if (url) parts.push({ type: 'image_url', image_url: { url } })
      }
    }
    if (parts.length) {
      const hasImage = parts.some((p) => p.type === 'image_url')
      if (hasImage) messages.push({ role: 'user', content: parts })
      else {
        const text = parts.map((p) => p.text).join('\n')
        if (text) messages.push({ role: 'user', content: text })
      }
    }
  }
  out.messages = messages

  if (Array.isArray(body?.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && typeof t.name === 'string' && t.name)
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.input_schema || { type: 'object', properties: {} },
        },
      }))
    const tc = body.tool_choice
    if (tc && typeof tc === 'object') {
      if (tc.type === 'auto') out.tool_choice = 'auto'
      else if (tc.type === 'any') out.tool_choice = 'required'
      else if (tc.type === 'none') out.tool_choice = 'none'
      else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } }
    }
  }
  return out
}

/** OpenAI 非流式响应转 Anthropic message。 */
export function openaiToAnthropicMessage(data, fallbackModel) {
  const choice = data?.choices?.[0] || {}
  const msg = choice.message || {}
  const content = []
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content, signature: '' })
  }
  if (typeof msg.content === 'string' && msg.content) content.push({ type: 'text', text: msg.content })
  else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && part.type === 'text' && typeof part.text === 'string' && part.text) content.push({ type: 'text', text: part.text })
    }
  }
  for (const call of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    let input = {}
    try { input = JSON.parse(call.function?.arguments || '{}') } catch { input = {} }
    if (!input || typeof input !== 'object' || Array.isArray(input)) input = {}
    content.push({
      type: 'tool_use',
      id: call.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      name: call.function?.name || '',
      input,
    })
  }
  const finish = choice.finish_reason
  const hasToolUse = content.some((b) => b.type === 'tool_use')
  // 有些上游带 tool_calls 却返回 finish_reason:'stop'，按实际内容判 tool_use。
  const stopReason = finish === 'length' ? 'max_tokens' : finish === 'tool_calls' || hasToolUse ? 'tool_use' : 'end_turn'
  const usage = data?.usage || {}
  return {
    id: data?.id || `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: data?.model || fallbackModel || '',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: Number(usage.prompt_tokens) || 0,
      output_tokens: Number(usage.completion_tokens) || 0,
    },
  }
}

/** OpenAI SSE 流转成 Anthropic SSE 流。 */
export async function pipeOpenaiToAnthropicStream(upstream, res, fallbackModel) {
  const decoder = new TextDecoder()
  let buffer = ''
  let id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  let model = fallbackModel || ''
  let started = false
  let nextBlock = 0
  let thinkingBlock = null
  let textBlock = null
  const toolBlocks = new Map()
  let stopReason = 'end_turn'
  let inputTokens = 0
  let outputTokens = 0
  let finished = false

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  const startMessage = () => {
    if (started) return
    started = true
    send('message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
  }
  const closeThinking = () => {
    if (thinkingBlock === null) return
    send('content_block_stop', { type: 'content_block_stop', index: thinkingBlock })
    thinkingBlock = null
  }
  const emitThinking = (text) => {
    if (typeof text !== 'string' || !text) return
    if (textBlock !== null) return // 正文已经开始，不再追加思考块
    startMessage()
    if (thinkingBlock === null) {
      thinkingBlock = nextBlock++
      send('content_block_start', { type: 'content_block_start', index: thinkingBlock, content_block: { type: 'thinking', thinking: '', signature: '' } })
    }
    send('content_block_delta', { type: 'content_block_delta', index: thinkingBlock, delta: { type: 'thinking_delta', thinking: text } })
  }
  const startText = () => {
    if (textBlock !== null) return textBlock
    closeThinking()
    startMessage()
    textBlock = nextBlock++
    send('content_block_start', { type: 'content_block_start', index: textBlock, content_block: { type: 'text', text: '' } })
    return textBlock
  }
  const startTool = (key, call) => {
    if (toolBlocks.has(key)) return toolBlocks.get(key)
    closeThinking()
    startMessage()
    const index = nextBlock++
    const entry = { index, id: call.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, name: call.function?.name || '', started: true, input: '' }
    toolBlocks.set(key, entry)
    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } })
    return entry
  }
  const emitText = (text) => {
    if (typeof text !== 'string' || !text) return
    startMessage()
    const index = startText()
    send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
  }
  const emitTool = (key, call) => {
    const entry = startTool(key, call)
    if (call.id && !entry.id) entry.id = call.id
    const args = call.function?.arguments
    if (typeof args === 'string' && args) {
      entry.input += args
      send('content_block_delta', { type: 'content_block_delta', index: entry.index, delta: { type: 'input_json_delta', partial_json: args } })
    }
  }
  const finish = () => {
    if (finished) return
    finished = true
    startMessage()
    closeThinking()
    if (textBlock !== null) send('content_block_stop', { type: 'content_block_stop', index: textBlock })
    for (const entry of toolBlocks.values()) send('content_block_stop', { type: 'content_block_stop', index: entry.index })
    send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: toolBlocks.size > 0 ? 'tool_use' : stopReason, stop_sequence: null },
      usage: { ...(inputTokens ? { input_tokens: inputTokens } : {}), output_tokens: outputTokens },
    })
    send('message_stop', { type: 'message_stop' })
    res.end()
  }
  const handle = (payload) => {
    if (!payload || typeof payload !== 'object') return
    if (typeof payload.id === 'string' && payload.id && !started) id = `msg_${payload.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`
    if (typeof payload.model === 'string' && payload.model && !started) model = payload.model
    if (payload.usage && typeof payload.usage === 'object') {
      if (Number(payload.usage.prompt_tokens) > 0) inputTokens = Number(payload.usage.prompt_tokens)
      if (Number(payload.usage.completion_tokens) > 0) outputTokens = Number(payload.usage.completion_tokens)
    }
    for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
      const delta = choice?.delta || {}
      if (typeof delta.reasoning_content === 'string') emitThinking(delta.reasoning_content)
      if (typeof delta.content === 'string') emitText(delta.content)
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        emitTool(call.index ?? 0, call)
      }
      if (choice?.finish_reason) {
        const reason = choice.finish_reason
        stopReason = reason === 'length' ? 'max_tokens' : reason === 'tool_calls' ? 'tool_use' : 'end_turn'
      }
    }
  }

  try {
    for await (const chunk of upstream.body) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '')
        buffer = buffer.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw || raw === '[DONE]') continue
        try { handle(JSON.parse(raw)) } catch { /* ignore */ }
      }
    }
    buffer += decoder.decode()
    if (buffer.trim().startsWith('data:')) {
      const raw = buffer.trim().slice(5).trim()
      if (raw && raw !== '[DONE]') {
        try { handle(JSON.parse(raw)) } catch { /* ignore */ }
      }
    }
  } catch (error) {
    if (!finished) send('error', { type: 'error', error: { type: 'api_error', message: error?.message || String(error) } })
  }
  finish()
}
