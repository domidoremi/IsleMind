import type { ProcessTrace } from '@/core'
import {
  createAssistantConversationProviderAdmissionRuntime,
  type AssistantConversationProviderAdmissionTarget,
} from '@/modules/assistant-runtime'
import { finishConversationTaskActivityForMessage } from '@/modules/tasks'
import { conversationProviderAdmissionRuntime } from '@/bootstrap/conversationProviderAdmissionRuntime'
import { projectConversationAssistantFailure } from '@/bootstrap/conversationAssistantMessageProjection'
import { createProviderCompatibilityTrace } from '@/bootstrap/providerRuntimeDiagnostics'
import { st } from '@/i18n/service'
import { buildSetupGuide } from '@/services/chatErrorUtils'
import { sanitizeTrace } from '@/services/chatTraceUtils'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import { getActiveStream } from '@/services/chatStreamLifecycle'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import type { BoundConversation, Conversation } from '@/types/chatContracts'
import { getModelConfig } from '@/types/modelCatalog'
import type { AIProvider, ChatErrorCode } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'

function ownsAdmission({ conversationId, assistantMessageId, signal }: AssistantConversationProviderAdmissionTarget) {
  const active = getActiveStream(conversationId)
  return active?.controller.signal === signal && active.messageId === assistantMessageId
}

function admissionStatus({ conversationId, assistantMessageId }: AssistantConversationProviderAdmissionTarget) {
  return useChatStore.getState().conversations.find(item => item.id === conversationId)
    ?.messages.findLast(item => item.id === assistantMessageId && item.role === 'assistant')?.status
}

export function stopConversationAdmission(target: AssistantConversationProviderAdmissionTarget) {
  if (!ownsAdmission(target)) return
  const { conversationId, assistantMessageId } = target
  const status = admissionStatus(target)
  // Stop settles live placeholders synchronously. Removed or terminal replies
  // can still own a task, unless an abort listener took over the same ID.
  const stopping = stopConversationMessage(conversationId)
  if (status !== 'streaming' && status !== 'sending' && getActiveStream(conversationId)?.messageId !== assistantMessageId) {
    finishConversationTaskActivityForMessage(conversationId, assistantMessageId,
      status === 'done' ? 'done' : status === 'error' ? 'failed' : 'cancelled')
  }
  return stopping
}

function prepareProjection(target: AssistantConversationProviderAdmissionTarget) {
  if (!ownsAdmission(target)) return false
  const status = admissionStatus(target)
  if (!target.signal.aborted && (status === 'streaming' || status === 'sending')) return true
  stopConversationAdmission(target)
  return false
}

export const conversationAssistantProviderAdmissionRuntime =
  createAssistantConversationProviderAdmissionRuntime<
    Conversation,
    AIProvider,
    readonly AIProvider[],
    Settings,
    ReturnType<typeof getModelConfig>,
    ChatErrorCode,
    ProcessTrace,
    BoundConversation
  >({
    async admitConversation(input, target) {
      let outcome
      try {
        outcome = await conversationProviderAdmissionRuntime.admitConversation(input)
      } catch (error) {
        if (prepareProjection(target)) {
          projectConversationAssistantFailure({
            conversationId: target.conversationId,
            assistantMessageId: target.assistantMessageId,
            content: st('chatRunner.error.sendFailed'),
          })
        }
        throw error
      }
      if (outcome.kind !== 'cancelled' && !(outcome.kind === 'rejected' && outcome.reason === 'confirmation_declined')) return outcome
      // Resolution can cancel independently of the user's Stop command.
      await stopConversationAdmission(target)
      return { kind: 'cancelled' as const }
    },
    prepareProjection,
    buildSetupGuide,
    translate(key, parameters, fallback) {
      return st(
        key,
        parameters as Record<string, string | number | boolean | null | undefined> | undefined,
        fallback,
      )
    },
    projectTerminalFailure: projectConversationAssistantFailure,
    buildCompatibilityTrace: createProviderCompatibilityTrace,
    recordTrace(input) {
      const safeTrace = sanitizeTrace(input.trace)
      const streamingStore = useChatStreamingStore.getState()
      if (streamingStore.activeStreams.get(
        `${input.conversationId}:${input.assistantMessageId}`,
      ) === true) {
        streamingStore.upsertTrace(
          input.conversationId,
          input.assistantMessageId,
          safeTrace,
        )
        return
      }
      useChatStore.getState().upsertMessageTrace(
        input.conversationId,
        input.assistantMessageId,
        safeTrace,
      )
    },
    missingKeyErrorCode: 'missing_key',
  })
