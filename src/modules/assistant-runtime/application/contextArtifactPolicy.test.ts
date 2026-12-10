import { createHash } from 'node:crypto'

import { createContextArtifactPolicy, createInMemoryContextArtifactStore } from './contextArtifactPolicy'

it('preserves source text while hashing its standard UTF-8 bytes', () => {
  const policy = createContextArtifactPolicy({
    store: createInMemoryContextArtifactStore(),
    estimateTextTokens: text => text.length,
    now: () => 1_000,
  })
  const content = 'Valid 🙂, truncated \ud83d, unmatched \ude42.'
  const pointer = policy.createContextArtifact({ conversationId: 'chat-unicode', authority: 'conversation', content })

  expect(pointer.contentHash).toBe(`sha256-exact-v1-${createHash('sha256').update(content, 'utf8').digest('hex')}`)
  expect(pointer.byteLength).toBe(Buffer.byteLength(content, 'utf8'))
  expect(policy.readContextArtifact({ pointer, conversationId: 'chat-unicode' })).toBe(content)
})

it.each([32, 96, 320])('keeps emoji complete at a %i-character preview boundary', previewChars => {
  const policy = createContextArtifactPolicy({
    store: createInMemoryContextArtifactStore(),
    estimateTextTokens: text => text.length,
    now: () => 1_000,
  })
  const prefix = '中'.repeat(previewChars - 4)
  const content = prefix + '🙂' + '文'.repeat(20)
  const pointer = policy.createContextArtifact({ conversationId: 'chat-unicode', authority: 'conversation', content, previewChars })

  expect(pointer.preview).toBe(`${prefix}...`)
  expect(Buffer.from(pointer.preview, 'utf8').toString('utf8')).toBe(pointer.preview)
  expect(pointer.preview.length).toBeLessThanOrEqual(previewChars)
  expect(pointer.contentHash).toBe(`sha256-exact-v1-${createHash('sha256').update(content, 'utf8').digest('hex')}`)
  expect(pointer.byteLength).toBe(Buffer.byteLength(content, 'utf8'))
  expect(pointer.originalByteLength).toBe(pointer.byteLength)
  expect(pointer.truncated).toBe(false)
  expect(policy.readContextArtifact({ pointer, conversationId: 'chat-unicode' })).toBe(content)
})

it('retains an emoji that fits completely before the preview suffix', () => {
  const policy = createContextArtifactPolicy({
    store: createInMemoryContextArtifactStore(),
    estimateTextTokens: text => text.length,
    now: () => 1_000,
  })
  const prefix = '中'.repeat(91) + '🙂'
  const pointer = policy.createContextArtifact({
    conversationId: 'chat-unicode', authority: 'conversation', content: prefix + '文'.repeat(20), previewChars: 96,
  })

  expect(pointer.preview).toBe(`${prefix}...`)
  expect(pointer.preview.length).toBe(96)
})

it.each(['\ud83dB', '\ude42B', '\ud83d🙂'])('preserves existing unmatched code units before %j is truncated', suffix => {
  const policy = createContextArtifactPolicy({
    store: createInMemoryContextArtifactStore(),
    estimateTextTokens: text => text.length,
    now: () => 1_000,
  })
  const prefix = '中'.repeat(92)
  const content = prefix + suffix + '文'.repeat(20)
  const pointer = policy.createContextArtifact({ conversationId: 'chat-unicode', authority: 'conversation', content, previewChars: 96 })

  expect(pointer.preview).toBe(`${prefix}${suffix[0]}...`)
  expect(policy.readContextArtifact({ pointer, conversationId: 'chat-unicode' })).toBe(content)
})
