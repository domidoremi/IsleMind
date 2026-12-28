import { createAssistantConversationReplyStartRuntime } from '@/modules/assistant-runtime'
import {
  filterSendableAttachments,
  mergeConversationAdmission,
  resolveConversationContextSettings,
  resolveConversationSceneSettings,
  selectConversationRequestMessages,
} from '@/modules/conversations'
import { conversationAssistantContextAcquisitionRuntime } from '@/bootstrap/conversationAssistantContextAcquisitionRuntime'
import { projectConversationAssistantFailure } from '@/bootstrap/conversationAssistantMessageProjection'
import { conversationAssistantPlainChatHandoffRuntime } from '@/bootstrap/conversationAssistantPlainChatHandoffRuntime'
import { conversationAssistantProviderAdmissionRuntime } from '@/bootstrap/conversationAssistantProviderAdmissionRuntime'
import {
  allocateConversationAssistantRunId,
  conversationAssistantDurableExecutionRuntime,
} from '@/bootstrap/conversationAssistantDurableExecutionRuntime'
import { conversationAssistantProviderToolAdmissionRuntime } from '@/bootstrap/conversationAssistantProviderToolAdmissionRuntime'
import { conversationAssistantReplySessionRuntime } from '@/bootstrap/conversationAssistantReplySessionRuntime'
import { conversationAssistantRequestPlanningRuntime } from '@/bootstrap/conversationAssistantRequestPlanningRuntime'
import { conversationAssistantStreamLifecycleRuntime } from '@/bootstrap/conversationAssistantStreamLifecycleRuntime'
import { createConversationModelOperationSession } from '@/bootstrap/conversationModelOperationRuntime'
import { finishConversationTaskActivityForMessage } from '@/modules/tasks'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { saveConversationRecord } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  conversationAssistantWorkspaceSourceRuntime,
  conversationAssistantWorkspaceWritebackHandoffRuntime,
} from '@/bootstrap/tavernWorkspace'
import { st } from '@/i18n/service'
import { getActiveStream } from '@/services/chatStreamLifecycle'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { BoundConversation, Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'

export const conversationAssistantReplyStartRuntime =
  createAssistantConversationReplyStartRuntime({
    projectLifecycleStage(input) {
      useChatStore.getState().transitionMessageLifecycle(
        input.conversationId,
        input.assistantMessageId,
        input.stage,
      )
    },
    allocateAssistantRunId: allocateConversationAssistantRunId,
    workspaceSourceRuntime: conversationAssistantWorkspaceSourceRuntime,
    workspaceWritebackHandoffRuntime:
      conversationAssistantWorkspaceWritebackHandoffRuntime,
    projectWorkspaceWritebackHandoffTerminal(input) {
      if (input.outcome.kind === 'cancelled') return
      projectConversationAssistantFailure({
        conversationId: input.conversationId,
        assistantMessageId: input.assistantMessageId,
        content: st('chatRunner.error.sendFailed'),
        providerId: input.providerId,
      })
    },
    replySessionRuntime: conversationAssistantReplySessionRuntime,
    cancelSupersededSession({ conversation, message, requestController }) {
      const active = getActiveStream(conversation.id)
      if (active?.controller !== requestController || active.messageId !== message.id) {
        requestController.abort()
        return
      }
      const current = useChatStore.getState().conversations.find(item => item.id === conversation.id)
      const answer = current?.messages.findLast(item => item.id === message.id && item.role === 'assistant')
      const request = conversation.messages.findLast(item => item.role === 'user')
      if (answer?.status === 'streaming' && request && current?.messages.findLast(item => item.role === 'user') === request) return

      // Stop settles a live placeholder. For an absent or terminal one, only
      // settle its task if an abort listener hasn't taken over the same ID.
      stopConversationMessage(conversation.id)
      requestController.abort()
      if (answer?.status !== 'streaming' && answer?.status !== 'sending'
        && getActiveStream(conversation.id)?.messageId !== message.id) {
        const status = answer?.status === 'done' ? 'done' : answer?.status === 'error' ? 'failed' : 'cancelled'
        finishConversationTaskActivityForMessage(conversation.id, message.id, status)
      }
    },
    providerAdmissionRuntime: conversationAssistantProviderAdmissionRuntime,
    async persistAdmissionConversation({ conversationId, assistantMessageId, admissionInput, conversation }): Promise<void | false> {
      // Messages and answer selections are one live projection, including after a stop.
      const latestConversation = useChatStore
        .getState()
        .conversations
        .find((item) => item.id === conversationId)
      if (!latestConversation?.messages.some(message => message.id === assistantMessageId && message.role === 'assistant')) return false
      return saveConversationRecord(admissionInput
        ? mergeConversationAdmission(latestConversation, admissionInput, conversation)
        : latestConversation)
    },
    projectAdmissionPersistenceFailure({
      conversationId,
      assistantMessageId,
      providerId,
    }) {
      const message = useChatStore.getState().conversations
        .find((conversation) => conversation.id === conversationId)
        ?.messages.find((item) => item.id === assistantMessageId)
      if (message?.status === 'cancelled') return
      projectConversationAssistantFailure({
        conversationId,
        assistantMessageId,
        content: st('chatRunner.error.sendFailed'),
        errorCode: 'unknown',
        providerId,
      })
    },
    plainChatHandoffRuntime: conversationAssistantPlainChatHandoffRuntime,
    contextAcquisitionRuntime: conversationAssistantContextAcquisitionRuntime,
    providerToolAdmissionRuntime:
      conversationAssistantProviderToolAdmissionRuntime,
    requestPlanningRuntime: conversationAssistantRequestPlanningRuntime,
    streamLifecycleRuntime: {
      build(input) {
        return conversationAssistantStreamLifecycleRuntime.build(
          input as unknown as Parameters<
            typeof conversationAssistantStreamLifecycleRuntime.build
          >[0],
        )
      },
    },
    durableDispatchRuntime: {
      dispatch(input) {
        return conversationAssistantDurableExecutionRuntime.dispatch(
          input as unknown as Parameters<
            typeof conversationAssistantDurableExecutionRuntime.dispatch
          >[0],
        )
      },
    },
    getProviderSettingsState(conversationId) {
      const state = useSettingsStore.getState()
      const conversation = useChatStore.getState().conversations.find(item => item.id === conversationId)
      return {
        providers: state.providers,
        settings: resolveConversationSceneSettings(resolveConversationContextSettings(state.settings, conversation), conversation),
      }
    },
    getLatestConversation(conversationId) {
      const conversation = useChatStore
        .getState()
        .conversations.find((conversation) => conversation.id === conversationId)
      return conversation ? { ...conversation, messages: selectConversationRequestMessages(conversation) } : undefined
    },
    getSettings() {
      return useSettingsStore.getState().settings
    },
    createModelOperationSession(input: { conversation: BoundConversation; provider: AIProvider; settings: Settings; allowConfirmation: boolean; signal?: AbortSignal }) {
      return createConversationModelOperationSession({
        conversation: input.conversation,
        provider: input.provider,
        settings: input.settings,
        allowConfirmation: input.allowConfirmation,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    },
    filterSendableAttachments,
  })

export async function startConversationAssistantReplyAfterHistoryProjection(
  conversationId: string,
  answerVersionOf?: string,
): Promise<void> {
  await conversationAssistantReplyStartRuntime.start({
    conversationId,
    ...(answerVersionOf ? { answerVersionOf } : {}),
  })
}
