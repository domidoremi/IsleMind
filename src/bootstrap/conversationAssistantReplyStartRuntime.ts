import { createAssistantConversationReplyStartRuntime } from '@/modules/assistant-runtime'
import { filterSendableAttachments, resolveConversationContextSettings, resolveConversationSceneSettings, selectConversationRequestMessages } from '@/modules/conversations'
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
import { saveConversationRecord } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  conversationAssistantWorkspaceSourceRuntime,
  conversationAssistantWorkspaceWritebackHandoffRuntime,
} from '@/bootstrap/tavernWorkspace'
import { st } from '@/i18n/service'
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
    providerAdmissionRuntime: conversationAssistantProviderAdmissionRuntime,
    async persistAdmissionConversation({ conversation, assistantMessageId }): Promise<void | false> {
      // Admission normalizes provider-owned conversation fields, while a
      // concurrent stop/recovery command may have already terminalized the
      // placeholder in the live store. Persist the admitted identity with
      // the latest message projection so an older streaming snapshot cannot
      // overwrite cancellation or recovery state in the queued mutation.
      const latestConversation = useChatStore
        .getState()
        .conversations
        .find((item) => item.id === conversation.id)
      if (!latestConversation?.messages.some(message => message.id === assistantMessageId && message.role === 'assistant')) return false
      return saveConversationRecord({
        ...conversation,
        title: latestConversation.title,
        messages: latestConversation.messages,
        updatedAt: latestConversation.updatedAt,
      })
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
