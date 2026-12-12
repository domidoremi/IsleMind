import {
  bindConversationTaskActivityCancellation,
  clearConversationTaskActivitiesForTest,
  finishConversationTaskActivity,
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
