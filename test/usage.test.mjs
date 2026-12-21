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
