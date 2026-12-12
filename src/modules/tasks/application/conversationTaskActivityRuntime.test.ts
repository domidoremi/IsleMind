import {
  bindConversationTaskActivityCancellation,
  clearConversationTaskActivitiesForTest,
  finishConversationTaskActivity,
  finishConversationTaskActivityForMessage,
  requestConversationTaskActivityCancellation,
  startConversationTaskActivity,
} from './conversationTaskActivityRuntime'

beforeEach(() => clearConversationTaskActivitiesForTest())

test('finishing an older activity preserves the current activity mapping for the same message', async () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const older = startConversationTaskActivity(identity, 1)
  const current = startConversationTaskActivity(identity, 2)
  expect(current.id).not.toBe(older.id)

  finishConversationTaskActivity(older.id, 'failed', {}, 3)

  const requestCancellation = jest.fn(async () => 'cancelled' as const)
  const unbind = bindConversationTaskActivityCancellation({
    ...identity,
    assistantRunId: 'assistant-run-1',
    requestCancellation,
  })
  const result = await requestConversationTaskActivityCancellation({
    activityId: current.id,
    ...identity,
  })

  expect(result).toMatchObject({ status: 'cancelled', activityId: current.id })
  expect(requestCancellation).toHaveBeenCalledTimes(1)
  unbind()
})

test('message identity pairs remain distinct when either identifier contains the old separator', () => {
  const firstIdentity = { conversationId: 'conversation:part', messageId: 'assistant' }
  const secondIdentity = { conversationId: 'conversation', messageId: 'part:assistant' }
  const first = startConversationTaskActivity(firstIdentity, 1)
  const second = startConversationTaskActivity(secondIdentity, 2)

  expect(finishConversationTaskActivityForMessage(firstIdentity.conversationId, firstIdentity.messageId, 'done', {}, 3)?.id)
    .toBe(first.id)
  expect(finishConversationTaskActivityForMessage(secondIdentity.conversationId, secondIdentity.messageId, 'cancelled', {}, 4)?.id)
    .toBe(second.id)
})
