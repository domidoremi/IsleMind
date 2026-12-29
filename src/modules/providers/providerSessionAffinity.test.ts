import { deriveProviderSessionIdentityKey, deriveSessionAffinityKey } from './providerSessionAffinity'

const identity = { providerId: 'provider', model: 'model' }

it('distinguishes missing conversation IDs from a real conversation named global', () => {
  const implicitConversation = deriveSessionAffinityKey({ ...identity, sessionId: 'default' })
  const namedConversation = deriveSessionAffinityKey({ ...identity, conversationId: 'global', sessionId: 'default' })
  const implicitLease = deriveProviderSessionIdentityKey({ ...identity, sessionId: 'default' })
  const namedConversationLease = deriveProviderSessionIdentityKey({ ...identity, conversationId: 'global', sessionId: 'default' })

  expect(implicitConversation).not.toBe(namedConversation)
  expect(implicitLease).not.toBe(namedConversationLease)
})

it('distinguishes a missing session ID from a real session named default', () => {
  const implicitSession = deriveSessionAffinityKey({ ...identity, conversationId: 'global' })
  const namedSession = deriveSessionAffinityKey({ ...identity, conversationId: 'global', sessionId: 'default' })
  const implicitLease = deriveProviderSessionIdentityKey({ ...identity, conversationId: 'global' })
  const namedSessionLease = deriveProviderSessionIdentityKey({ ...identity, conversationId: 'global', sessionId: 'default' })

  expect(implicitSession).not.toBe(namedSession)
  expect(implicitLease).not.toBe(namedSessionLease)
})

it('keeps unscoped lease identities distinct from real global/default identifiers', () => {
  const unscoped = deriveProviderSessionIdentityKey(identity)
  const explicitlyNamed = deriveProviderSessionIdentityKey({ ...identity, conversationId: 'global', sessionId: 'default' })

  expect(unscoped).not.toBe(explicitlyNamed)
})
