import { DEFAULT_WORKFLOW_RUN_LIMITS } from '@/modules/tasks'
import type { Conversation } from '@/types/chatContracts'
import type { Settings } from '@/types/settingsContracts'

import {
  createConversationReplyDispatchController,
  type ConversationReplyDecisionContext,
} from './conversationReplyDispatchController'
import {
  CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR,
  withConversationStoreRestore,
} from './conversationStorePersistenceCommand'

it('does not start a structured reply after a restore completes while the workflow context is loading', async () => {
  let resolveContext!: (context: ConversationReplyDecisionContext) => void
  const context = new Promise<ConversationReplyDecisionContext>(resolve => { resolveContext = resolve })
  const resolveDecisionContext = jest.fn(() => context)
  const startWorkflowReply = jest.fn(async () => {})
  const startAssistantReply = jest.fn(async () => {})
  const controller = createConversationReplyDispatchController({
    normalizeContent: content => content.trim(),
    readSettings: () => ({} as Settings),
    resolveDecisionContext,
    resolveWorkflowRunLimits: () => DEFAULT_WORKFLOW_RUN_LIMITS,
    startWorkflowReply,
    startAssistantReply,
    reportError: jest.fn(),
    sendFailedFallback: () => 'Send failed',
  })
  const conversation: Conversation = {
    id: 'conversation', title: 'Synthetic history', messages: [],
    createdAt: 1, updatedAt: 1, providerId: 'synthetic', model: 'synthetic',
    systemPrompt: '', temperature: 0.7, maxTokens: 512,
  }

  const sending = controller.dispatch({ conversation, content: 'Structured request', workflowId: 'workflow' })
  expect(resolveDecisionContext).toHaveBeenCalledTimes(1)
  await withConversationStoreRestore(async () => undefined)
  resolveContext({})

  await expect(sending).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
  expect(startWorkflowReply).not.toHaveBeenCalled()
  expect(startAssistantReply).not.toHaveBeenCalled()
})
