import { useCallback, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from 'i18next'

import { isSameModelRoutingMemberEligible } from '@/bootstrap/providerRoutingGroups'
import { sameModelRoutingPlan } from '@/core/modelRoutingPlan'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { isSupersededConversationStop } from '@/presentation/features/conversations/conversationControlController'
import { captureConversationFeedbackGuard } from '@/presentation/features/conversations/conversationFeedback'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { isConversationLocked } from '@/services/conversationLock'
import type { Attachment, CommandReference, Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

import type { useIsleDialog } from '@/components/ui/isle'
import { COMPOSER_REFERENCE_HISTORY_LIMIT } from './chatComposerData'
import type { ModelAccessSettings } from './chatModelSelection'
import { confirmConversationModelSwitch } from './chatModelActions'
import { useChatMessageLifetime } from './useChatMessageLifetime'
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
  const lifetime = useChatMessageLifetime(active, activeConversation.id)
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

  const rememberCommandReference = useCallback(({ id, type }: CommandReference) => {
    const isCurrent = captureConversationFeedbackGuard(activeConversation.id, getMessageActionSignal())
    if (!isCurrent()) return
    const current = useChatStore.getState().conversations.find(item => item.id === activeConversation.id)
    if (!current) return
    const existing = current.commandRefs ?? []
    if (existing[0]?.type === type && existing[0].id === id) return
    const commandRefs = [{ id, type }]
    for (const item of existing) {
      if (!item?.id || !item.type || commandRefs.some(key => key.type === item.type && key.id === item.id)) continue
      commandRefs.push({ id: item.id, type: item.type })
      if (commandRefs.length === COMPOSER_REFERENCE_HISTORY_LIMIT) break
    }
    updateConversation(current.id, { commandRefs })
  }, [activeConversation.id, getMessageActionSignal, updateConversation])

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
      updateRoutingPlan: plan => {
        const state = useChatStore.getState()
        const live = state.getCurrent()
        if (!live || live.id !== activeConversation.id || live.providerId !== activeConversation.providerId
          || live.model !== activeConversation.model || !sameModelRoutingPlan(live.routingPlan, activeConversation.routingPlan)
          || live.messages.some(message => message.status === 'streaming')) return false
        const { providers, settings } = useSettingsStore.getState()
        const provider = providers.find(item => item.id === nextProvider.id)
        if (!plan.group || !isSameModelRoutingMemberEligible(provider, nextModel, plan.group.model, settings)) return false
        return state.updateConversation(live.id, { routingPlan: plan })
      },
    })
  }

  const repairAgentEvidenceFromMessage = useCallback((item: Message) => {
    const isCurrent = captureConversationFeedbackGuard(activeConversation.id, getMessageActionSignal())
    if (!isCurrent()) return
    repairAgentEvidenceDraft({ dialog, message: item, onApplyStarter, t })
  }, [activeConversation.id, dialog, getMessageActionSignal, onApplyStarter, t])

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
