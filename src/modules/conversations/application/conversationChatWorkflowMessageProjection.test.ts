import { buildConversationChatWorkflowAssistantMessagePatch } from './conversationChatWorkflowMessageProjection'

it.each(['cancelled', 'waiting', 'error', 'skipped'] as const)('keeps %s workflow notices out of token estimates', status => {
  const patch = buildConversationChatWorkflowAssistantMessagePatch({ handled: true, content: 'Local workflow notice', status, traces: [] }, 1)
  expect(patch.content).toBe('Local workflow notice')
  expect(patch.usage).toBeUndefined()
  expect(patch.tokenCount).toBeUndefined()
})

it('retains an estimate for completed workflow output', () => {
  const patch = buildConversationChatWorkflowAssistantMessagePatch({ handled: true, content: 'Completed answer', status: 'done', traces: [] }, 1)
  expect(patch.usage?.source).toBe('estimated')
  expect(patch.tokenCount).toBeGreaterThan(0)
})
