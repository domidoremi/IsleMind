import { projectReplyFallback, type ReplyPreferenceSnapshot } from './chatReplyFallback'
import type { Conversation, Message } from '@/types/chatContracts'
import { PROVIDER_PROTOCOL_ADAPTER_IDS } from '@/types/providerContracts'

const snapshot: ReplyPreferenceSnapshot = { conversationId: 'c', responseMessageId: 'reply', userMessageId: 'user', providerId: 'a', model: 'A', upstreamModel: 'A', routingPlan: undefined }
const reply = { id: 'reply', role: 'assistant', status: 'streaming', providerId: 'b', model: 'B', generationProtocol: { schema: 'islemind.message-protocol.v1', adapterId: PROVIDER_PROTOCOL_ADAPTER_IDS[0] } } as Message
const conversation = { id: 'c', providerId: 'a', model: 'A', messages: [{ id: 'user', role: 'user' }, reply] } as Conversation
const primary = { providerId: 'a', model: 'A' }
const backup = { providerId: 'b', model: 'B' }
const plan = { schema: 'islemind.model-routing-plan.v1', id: 'group', name: 'Group',
  mode: 'group', primary, crossProvider: 'ask',
  group: { model: 'B', strategy: 'round-robin', members: [primary, backup] } } satisfies NonNullable<Conversation['routingPlan']>
const groupSnapshot = { ...snapshot, routingPlan: plan }

it('shows temporary fallback only for the captured turn and actual producing attribution', () => {
  expect(projectReplyFallback(snapshot, conversation)?.actual).toEqual({ providerId: 'b', model: 'B' })
  expect(projectReplyFallback(undefined, conversation)).toBeUndefined()
  expect(projectReplyFallback(snapshot, { ...conversation, messages: [conversation.messages[0], { ...reply, generationProtocol: undefined }] })).toBeUndefined()
})

it('requires a known initial upstream before inferring a same-connection fallback', () => {
  const unavailable = { ...snapshot, upstreamModel: undefined }
  expect(projectReplyFallback(unavailable, { ...conversation, messages: [conversation.messages[0], { ...reply, providerId: 'a' }] })).toBeUndefined()
  expect(projectReplyFallback(unavailable, conversation)?.actual).toEqual(backup)
})

it.each(['cancelled', 'error'] as const)('never proposes the producer of a %s partial reply as a new preference', status => {
  const partial = { ...conversation, messages: [conversation.messages[0], { ...reply, status }] }
  expect(projectReplyFallback(snapshot, partial)).toBeUndefined()
})

it('does not mislabel historical A → B → C selection changes or a new turn as fallback', () => {
  expect(projectReplyFallback(snapshot, { ...conversation, providerId: 'c', model: 'C' })).toBeUndefined()
  expect(projectReplyFallback(snapshot, { ...conversation, messages: [...conversation.messages, { id: 'next', role: 'user' } as Message] })).toBeUndefined()
})

it('does not attribute a group allocation to another selected version of the same turn', () => {
  const grouped = { ...conversation, routingPlan: plan, messages: [conversation.messages[0],
    { ...reply, id: 'first', status: 'done' as const }, { ...reply, answerVersionOf: 'first', status: 'done' as const }] }
  expect(projectReplyFallback(groupSnapshot, grouped)?.kind).toBe('group')
  expect(projectReplyFallback(groupSnapshot, { ...grouped, answerVersionSelections: { first: 'first' } })).toBeUndefined()
})

it('presents group allocation as the actual member, including the first member, without calling it fallback', () => {
  const grouped = { ...conversation, routingPlan: { ...plan, group: { members: [{ ...primary }, { ...backup }], model: 'B', strategy: plan.group.strategy } } }
  expect(projectReplyFallback(groupSnapshot, grouped)).toMatchObject({ kind: 'group', actual: backup })
  expect(projectReplyFallback(groupSnapshot, { ...grouped, messages: [grouped.messages[0], { ...reply, providerId: 'a' }] })?.kind).toBe('group')
  expect(projectReplyFallback(groupSnapshot, { ...grouped, messages: [grouped.messages[0], { ...reply, providerId: 'unlisted' }] })).toBeUndefined()
})

it('does not reclassify a reply when selecting the same primary with or without a group', () => {
  expect(projectReplyFallback(groupSnapshot, conversation)).toBeUndefined()
  expect(projectReplyFallback(snapshot, { ...conversation, routingPlan: plan })).toBeUndefined()
})

it('hides an old allocation after the same plan changes strategy, consent or members', () => {
  const alternatives: Conversation['routingPlan'][] = [
    { ...plan, group: { ...plan.group, strategy: 'priority' } },
    { ...plan, crossProvider: 'allow' },
    { ...plan, group: { ...plan.group, members: [primary, { ...backup, model: 'another-alias' }] } },
  ]
  for (const routingPlan of alternatives) {
    expect(projectReplyFallback(groupSnapshot, { ...conversation, routingPlan })).toBeUndefined()
  }
})

it('ties a fallback to the original backup as well as the primary', () => {
  const routingPlan = { ...plan, mode: 'fallback' as const, group: undefined, backup }
  const captured = { ...snapshot, routingPlan }
  expect(projectReplyFallback(captured, { ...conversation, routingPlan })?.kind).toBe('fallback')
  expect(projectReplyFallback(captured, { ...conversation, routingPlan: { ...routingPlan, backup: { ...backup, providerId: 'c' } } })).toBeUndefined()
})
