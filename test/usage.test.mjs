import test from 'node:test'
import assert from 'node:assert/strict'
import { createUsageMeter, formatTokens } from '../lib/usage.js'

test('createUsageMeter.end() keeps usage on a tail line without trailing newline', () => {
  const meter = createUsageMeter()
  meter.push('data: {"usage":{"total_tokens":9}}')
  assert.deepEqual(meter.end(), { total_tokens: 9 })
})

test('createUsageMeter parses SSE with newline', () => {
  const meter = createUsageMeter()
  meter.push('data: {"choices":[]}\n\ndata: {"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\n')
  assert.deepEqual(meter.end(), { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
})

test('formatTokens drops redundant .0', () => {
  assert.equal(formatTokens(10000), '10K')
  assert.equal(formatTokens(12345), '12.3K')
})

test('createUsageMeter accepts top-level prompt_tokens/completion_tokens without "usage" key', () => {
  const meter = createUsageMeter()
  meter.push('{"prompt_tokens":10,"completion_tokens":20}\n')
  assert.deepEqual(meter.end(), { prompt_tokens: 10, completion_tokens: 20 })
})

test('createUsageMeter accepts top-level input_tokens/output_tokens', () => {
  const meter = createUsageMeter()
  meter.push('{"input_tokens":10,"output_tokens":20}\n')
  assert.deepEqual(meter.end(), { input_tokens: 10, output_tokens: 20 })
})

test('createUsageMeter keeps usage when a >1MB SSE line is truncated mid-JSON', () => {
  const line = 'data: {"choices":[{"delta":{"content":"' + 'a'.repeat(1_100_000) + '"}}],"usage":{"total_tokens":5}}\n'
  const meter = createUsageMeter()
  meter.push(line.slice(0, 1_050_000))
  meter.push(line.slice(1_050_000))
  assert.deepEqual(meter.end(), { total_tokens: 5 })
})
