import { selectConversationRequestMessages } from '@/modules/conversations'
import {
  createAssistantConversationPlainChatHandoffRuntime,
} from '@/modules/assistant-runtime'
import { resolveApplicationContextSummaryBudget, resolveProviderLocalCompressionPrivacy, type ProviderRuntimeChatSettings } from '@/modules/providers'
import type { ProcessTrace } from '@/core'
import { conversationAssistantDetachedWorkRegistry } from '@/bootstrap/conversationAssistantDetachedWorkRegistry'
import { createPlainChatRuntime } from '@/bootstrap/conversationRuntime'
import { projectConversationAssistantFailure } from '@/bootstrap/conversationAssistantMessageProjection'
import { runConversationMemoryExtraction } from '@/bootstrap/conversationMemoryExtractionRuntime'
import {
  isPlainChatEligible,
  tryStartPlainChatRun,
} from '@/presentation/features/conversations/plainChatCommand'
import {
  clearActiveStream,
  getActiveStream,
  setActiveStream,
} from '@/services/chatStreamLifecycle'
import { sanitizeTrace } from '@/services/chatTraceUtils'
import { resolveProviderNativeToolSupport } from '@/services/chatProviderNativeToolUtils'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import type { BoundConversation as Conversation } from '@/types/chatContracts'
import { hasConversationModelPreference } from '@/modules/conversations'
import type { AIProvider, ChatErrorCode } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { st } from '@/i18n/service'
import { readSummaryDialogueContent } from './contextPlanning'

const plainChatHandoffRuntime =
  createAssistantConversationPlainChatHandoffRuntime<
    Conversation,
    AIProvider,
    Settings,
    ChatErrorCode
  >({
    isEligible: isPlainChatEligible,
    shouldContinue({ runtimeConversation: conversation, provider, settings, executionConstraint }) {
      const runtimeSettings: ProviderRuntimeChatSettings = settings
      const identity = executionConstraint?.identity
      if (settings.modelContextCompressionEnabled !== true || (settings.remoteCompactMode ?? 'auto') !== 'auto'
        || !resolveProviderLocalCompressionPrivacy(runtimeSettings).allowed || settings.sessionAffinityEnabled === true
        || settings.cacheInjectionEnabled === true || (settings.proxyMode ?? 'off') !== 'off'
        || identity?.providerId !== provider.id || identity.endpointVariant !== 'compatible'
        || identity.protocolAdapterId !== 'openai-compatible-chat' || provider.type !== 'openai-compatible'
        || conversation.resourceScopeOverride?.tools !== 'none'
        || resolveProviderNativeToolSupport(provider, getModelConfig(identity.model, provider.type, provider)).supported) return false

      const messages = selectConversationRequestMessages(conversation)
      const { recentCount } = resolveApplicationContextSummaryBudget()
      if (messages.length <= recentCount || messages.some(message => message.attachments?.length)) return false
      // Plain Chat only packs locally. Rich planning can consider a model summary if there is older dialogue to summarize.
      let dialogueCount = 0
      return messages.some(message => Boolean(readSummaryDialogueContent(message)) && ++dialogueCount > recentCount)
    },
    getPersistedConversation(conversationId) {
      const conversation = useChatStore
        .getState()
        .conversations.find((conversation) => conversation.id === conversationId)
      return conversation && hasConversationModelPreference(conversation) ? conversation : undefined
    },
    isReplyCancelled({ conversationId, assistantMessageId, controller }) {
      if (controller.signal.aborted) return true
      const conversation = useChatStore
        .getState()
        .conversations.find((item) => item.id === conversationId)
      return conversation?.messages.find(
        (message) => message.id === assistantMessageId,
      )?.status === 'cancelled'
    },
    async startPlainChatRun(input) {
      const handle = await tryStartPlainChatRun({
        ...input,
        createRuntime: createPlainChatRuntime,
      })
      if (!handle) return undefined
      return {
        done: handle.done.then(() => {
          const active = getActiveStream(input.conversation.id)
          if (input.controller.signal.aborted || (active && active.controller !== input.controller)) return
          const conversation = useChatStore
            .getState()
            .conversations.find((item) => item.id === input.conversation.id)
          const assistantMessage = conversation?.messages.find(
            (message) => message.id === input.assistantMessageId,
          )
          if (!conversation || assistantMessage?.status !== 'done') return

          const detachedWork = conversationAssistantDetachedWorkRegistry.acquire({
            conversationId: conversation.id,
            workId: `memory-extraction:${input.assistantMessageId}`,
          })
          try {
            const extraction = runConversationMemoryExtraction({
              conversationId: conversation.id,
              assistantMessageId: input.assistantMessageId,
              messages: selectConversationRequestMessages(conversation),
              provider: input.provider,
              settings: input.settings,
              model: input.conversation.model,
              signal: detachedWork.signal,
              recordTrace(trace) {
                recordPlainChatTrace(
                  conversation.id,
                  input.assistantMessageId,
                  trace,
                )
              },
            })
            void Promise.resolve(extraction).then(
              () => detachedWork.release(),
              () => detachedWork.release(),
            )
          } catch {
            detachedWork.release()
          }
        }),
      }
    },
    setActiveStream,
    getActiveStream,
    clearActiveStream,
    projectFailure: projectConversationAssistantFailure,
    fallbackFailureMessage() {
      return st('chatRunner.error.sendFailed')
    },
    unknownErrorCode: 'unknown',
  })

export const conversationAssistantPlainChatHandoffRuntime = plainChatHandoffRuntime

function recordPlainChatTrace(
  conversationId: string,
  assistantMessageId: string,
  trace: ProcessTrace,
): void {
  const safeTrace = sanitizeTrace(trace)
  const streamingStore = useChatStreamingStore.getState()
  if (streamingStore.activeStreams.get(
    `${conversationId}:${assistantMessageId}`,
  ) === true) {
    streamingStore.upsertTrace(conversationId, assistantMessageId, safeTrace)
    return
  }
  useChatStore.getState().upsertMessageTrace(
    conversationId,
    assistantMessageId,
    safeTrace,
  )
}
