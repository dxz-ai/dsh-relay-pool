import test from 'node:test'
import assert from 'node:assert/strict'
import {
  anthropicRequestToOpenai,
  openaiToAnthropicMessage,
  pipeOpenaiToAnthropicStream,
} from '../lib/anthropic-bridge.js'

test('tool_result images are converted to OpenAI image_url parts', () => {
  const out = anthropicRequestToOpenai({
    model: 'm', max_tokens: 10,
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'shot', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [
        { type: 'text', text: 'see' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ] }] },
    ],
  })
  const tool = out.messages.find((m) => m.role === 'tool')
  assert.ok(Array.isArray(tool.content))
  assert.deepEqual(tool.content[0], { type: 'text', text: 'see' })
  assert.equal(tool.content[1].type, 'image_url')
  assert.equal(tool.content[1].image_url.url, 'data:image/png;base64,AAAA')
})

test('text-only tool_result stays a plain string', () => {
  const out = anthropicRequestToOpenai({
    model: 'm', max_tokens: 10,
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'a', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'r1' }] }] },
    ],
  })
  const tool = out.messages.find((m) => m.role === 'tool')
  assert.equal(tool.content, 'r1')
})

test('finish_reason stop with tool_calls maps to tool_use', () => {
  const msg = openaiToAnthropicMessage({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }, 'm')
  assert.equal(msg.stop_reason, 'tool_use')
  assert.equal(msg.content[0].type, 'tool_use')
})

test('reasoning_content becomes a thinking block', () => {
  const msg = openaiToAnthropicMessage({ choices: [{ message: { role: 'assistant', content: 'answer', reasoning_content: 'thought' }, finish_reason: 'stop' }] }, 'm')
  assert.deepEqual(msg.content[0], { type: 'thinking', thinking: 'thought', signature: '' })
  assert.deepEqual(msg.content[1], { type: 'text', text: 'answer' })
})

test('stream emits thinking block, tool_use and input_tokens', async () => {
  const chunks = [
    { id: 'c1', model: 'm1', choices: [{ index: 0, delta: { reasoning_content: 'hmm' }, finish_reason: null }] },
    { id: 'c1', model: 'm1', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
    { id: 'c1', model: 'm1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'f', arguments: '' } }] }, finish_reason: null }] },
    { id: 'c1', model: 'm1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] }, finish_reason: null }] },
    { id: 'c1', model: 'm1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 11, completion_tokens: 7 } },
  ]
  const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  const upstream = new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  const out = { writeHead() {}, write(s) { this.buf = (this.buf || '') + s }, end() { this.ended = true } }
  await pipeOpenaiToAnthropicStream(upstream, out, 'fake/m1')
  const events = out.buf.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
  const starts = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type)
  assert.deepEqual(starts, ['thinking', 'text', 'tool_use'])
  const delta = events.find((e) => e.type === 'message_delta')
  assert.equal(delta.usage.input_tokens, 11)
  assert.equal(delta.usage.output_tokens, 7)
  assert.equal(delta.delta.stop_reason, 'tool_use')
  const stops = events.filter((e) => e.type === 'content_block_stop').map((e) => e.index)
  assert.deepEqual(stops, [0, 1, 2])
})
