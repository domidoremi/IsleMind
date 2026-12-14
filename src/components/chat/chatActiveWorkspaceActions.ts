import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from 'i18next'

import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { isSupersededConversationStop } from '@/presentation/features/conversations/conversationControlController'
import { captureConversationFeedbackGuard } from '@/presentation/features/conversations/conversationFeedback'
import { useChatStore } from '@/store/chatStore'
import { isConversationLocked } from '@/services/conversationLock'
import type { Attachment, CommandReference, Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

import type { useIsleDialog } from '@/components/ui/isle'
import type { ModelAccessSettings } from './chatModelSelection'
import { confirmConversationModelSwitch } from './chatModelActions'
import {
  confirmActionForMessage,
  deleteChatMessageWithConfirmation,
  repairAgentEvidenceDraft,
} from './chatMessageBubbleActions'

type ChatActionDialog = ReturnType<typeof useIsleDialog>
type ApplyStarterDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void

interface ChatActiveWorkspaceActionOptions {
  active?: boolean
  activeConversation: Conversation
  dialog: ChatActionDialog
  modelAccessSettings: ModelAccessSettings
  onApplyStarter: ApplyStarterDraft
  removeMessage: (conversationId: string, messageId: string) => void
  setShowOptions: Dispatch<SetStateAction<boolean>>
  switchConversationModel: (id: string, providerId: string, model: string, options?: { routingPlan?: Conversation['routingPlan'] }) => boolean
  t: TFunction
  updateConversation: (id: string, updates: Partial<Conversation>) => void
}

export interface ChatActiveWorkspaceActions {
  confirmActionFromMessage: (item: Message) => void
  deleteMessage: (item: Message) => void
  getMessageActionSignal: () => AbortSignal
  confirmSwitchModel: (nextProvider: AIProvider, nextModel: string, routingPlan?: Conversation['routingPlan'], intent?: 'routing-preference') => boolean
  rememberCommandReference: (reference: CommandReference) => void
  repairAgentEvidenceFromMessage: (item: Message) => void
  safeStopMessage: (conversationId: string, onSuperseded?: () => void) => Promise<boolean>
}

export function useChatActiveWorkspaceActions({
  active = true,
  activeConversation,
  dialog,
  modelAccessSettings,
  onApplyStarter,
  removeMessage,
  setShowOptions,
  switchConversationModel,
  t,
  updateConversation,
}: ChatActiveWorkspaceActionOptions): ChatActiveWorkspaceActions {
  const lifetime = useMemo(() => ({ controller: new AbortController() }), [active, activeConversation.id])
  useEffect(() => {
    const controller = new AbortController()
    lifetime.controller.abort()
    lifetime.controller = controller
    if (!active) controller.abort()
    return () => controller.abort()
  }, [active, lifetime])

  const getMessageActionSignal = useCallback(() => lifetime.controller.signal, [lifetime])

  const safeStopMessage = useCallback(async (conversationId: string, onSuperseded?: () => void) => {
    const signal = getMessageActionSignal()
    if (signal.aborted || isConversationLocked(conversationId)) return false
    const canReport = captureConversationFeedbackGuard(conversationId, signal)
    let stopping: void | Promise<void> = undefined
    try {
      stopping = stopConversationMessage(conversationId)
      await stopping
      return true
    } catch {
      if (isSupersededConversationStop(stopping)) {
        onSuperseded?.()
      } else if (canReport()) {
        const message = t('chat.stopFailedMessage')
        const chat = useChatStore.getState()
        if (chat.error !== message) chat.setError(message)
      }
      return false
    }
  }, [getMessageActionSignal, t])

  function rememberCommandReference(reference: CommandReference) {
    const existing = activeConversation.commandRefs ?? []
    if (existing.some((item) => item.type === reference.type && item.id === reference.id)) return
    updateConversation(activeConversation.id, { commandRefs: [reference, ...existing].slice(0, 12) })
  }

  function confirmSwitchModel(nextProvider: AIProvider, nextModel: string, routingPlan?: Conversation['routingPlan'], intent?: 'routing-preference') {
    if (lifetime.controller.signal.aborted) return false
    return confirmConversationModelSwitch({
      activeConversation,
      modelAccessSettings,
      nextModel,
      nextProvider,
      routingPlan,
      intent,
      setShowOptions,
      switchConversationModel,
    })
  }

  const repairAgentEvidenceFromMessage = useCallback((item: Message) => {
    repairAgentEvidenceDraft({ dialog, message: item, onApplyStarter, t })
  }, [dialog, onApplyStarter, t])

  const confirmActionFromMessage = useCallback((item: Message) => {
    if (lifetime.controller.signal.aborted) return
    confirmActionForMessage({ conversationId: activeConversation.id, dialog, message: item, t, signal: lifetime.controller.signal })
  }, [activeConversation.id, dialog, lifetime, t])

  const deleteMessage = useCallback((item: Message) => {
    if (lifetime.controller.signal.aborted) return
    deleteChatMessageWithConfirmation({ conversationId: activeConversation.id, dialog, message: item, removeMessage, t, signal: lifetime.controller.signal })
  }, [activeConversation.id, dialog, lifetime, removeMessage, t])

  return {
    confirmActionFromMessage,
    deleteMessage,
    getMessageActionSignal,
    confirmSwitchModel,
    rememberCommandReference,
    repairAgentEvidenceFromMessage,
    safeStopMessage,
  }
}
