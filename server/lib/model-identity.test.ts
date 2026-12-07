import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelIdentityLine } from './model-identity.ts'

test('an Anthropic model is named with its maker', () => {
  const line = modelIdentityLine({ provider: 'anthropic', model: 'claude-haiku-4-5' })
  assert.match(line, /running on Anthropic's claude-haiku-4-5\./)
})

test('a model behind an OpenAI-compatible endpoint is named, with no maker assumed', () => {
  const line = modelIdentityLine({ provider: 'openai-compatible', model: 'Qwen4-35B-A3B-oQ4e-mtp' })
  assert.match(line, /running on Qwen4-35B-A3B-oQ4e-mtp, served through an OpenAI-compatible endpoint\./)
  assert.doesNotMatch(line, /Anthropic/)
})

test('the line tells the model to answer with it and claim no other', () => {
  const line = modelIdentityLine({ provider: 'openai-compatible', model: 'm' })
  assert.match(line, /If asked which model you are, say that; do not claim to be any other model\./)
})
