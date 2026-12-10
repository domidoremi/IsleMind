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
