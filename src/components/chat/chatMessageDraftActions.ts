import type { TFunction } from 'i18next'
import { LayoutAnimation, Platform } from 'react-native'

import {
  getConversationStoreRestoreRevision,
  hasPendingConversationUserTurn,
  isConversationStoreRestoreBlocked,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { isConversationLocked } from '@/services/conversationLock'
import type { Attachment, Conversation, Message } from '@/types/chatContracts'

import {
  buildQuotedMessageDraft,
  isMessageSelectable,
  toggleSelectedMessageIds,
} from './messageSelectionFormatting'
import { buildChatMessageEditPlan } from './chatMessageEditState'
import type { ApplyWorkspaceDraft } from './useChatWorkspaceDraftSession'

type ChatMessageDraftDialog = {
  toast: (options: { title: string; tone: 'mint' }) => void
}

type SetActiveActionMessageId = (value: string | null) => void
type SetMultiSelectActive = (value: boolean) => void
type SetSelectedMessageIds = (value: Set<string> | ((current: Set<string>) => Set<string>)) => void

interface MessageSelectionDraft {
  content: string
  attachments?: Attachment[]
  action: 'quote' | 'edit'
}

interface MessageDraftActionState {
  dialog: ChatMessageDraftDialog
  onApplyStarter: ApplyWorkspaceDraft
  setActiveActionMessageId: SetActiveActionMessageId
  setMultiSelectActive: SetMultiSelectActive
  setSelectedMessageIds: SetSelectedMessageIds
  t: TFunction
}

export function applyChatMessageDraft({
  dialog,
  draft,
  onApplyStarter,
  setActiveActionMessageId,
  setMultiSelectActive,
  setSelectedMessageIds,
  t,
}: MessageDraftActionState & {
  draft: MessageSelectionDraft
}) {
  // Only an explicit, confirmed history edit may replace a draft.
  if (draft.action === 'quote') onApplyStarter(draft.content, undefined, true, t('messageBubble.quoteInserted'))
  else onApplyStarter(draft.content, draft.attachments, false)
  setActiveActionMessageId(null)
  setMultiSelectActive(false)
  setSelectedMessageIds(new Set())
  if (draft.action === 'edit') dialog.toast({ title: t('messageBubble.editInserted'), tone: 'mint' })
}

export function quoteChatMessageDraft({
  message,
  ...state
}: MessageDraftActionState & {
  message: Message
}) {
  applyChatMessageDraft({
    ...state,
    draft: {
      content: buildQuotedMessageDraft(message, state.t),
      action: 'quote',
    },
  })
}

export function editUserChatMessageDraft({
  conversation,
  getCurrentConversation,
  isDraftUnchanged,
  message,
  updateConversation,
  onBeforeTrim,
  onTrimSettled,
  trimDelayMs = 0,
  ...state
}: MessageDraftActionState & {
  conversation: Conversation
  getCurrentConversation: () => Conversation | undefined
  isDraftUnchanged?: () => boolean
  message: Message
  updateConversation: (conversationId: string, updates: Partial<Conversation>) => void
  onBeforeTrim?: (messageId: string, removedMessageIds: string[]) => void
  onTrimSettled?: (messageId: string) => void
  trimDelayMs?: number
}): ReturnType<typeof setTimeout> | undefined {
  const restoreRevision = getConversationStoreRestoreRevision()
  const plan = buildChatMessageEditPlan(conversation, message)
  if (!plan) return undefined

  const plannedRemovalIds = new Set(plan.removedMessageIds)
  const resolveCurrentPlan = () => {
    if (isDraftUnchanged?.() === false || isConversationStoreRestoreBlocked() || restoreRevision !== getConversationStoreRestoreRevision()
      || isConversationLocked(conversation.id) || hasPendingConversationUserTurn(conversation.id)) return null
    const current = getCurrentConversation()
    // The immutable selected row must still be the one the user chose.
    if (!current?.messages.includes(message)) return null
    const currentPlan = buildChatMessageEditPlan(current, message)
    return currentPlan?.removedMessageIds.every(id => plannedRemovalIds.has(id)) ? currentPlan : null
  }
  const initialPlan = resolveCurrentPlan()
  if (!initialPlan) return undefined
  onBeforeTrim?.(initialPlan.messageId, initialPlan.removedMessageIds)

  const commit = () => {
    const currentPlan = resolveCurrentPlan()
    if (!currentPlan) {
      onTrimSettled?.(plan.messageId)
      return
    }
    if (Platform.OS === 'android') {
      LayoutAnimation.configureNext({
        duration: 180,
        create: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
        update: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.scaleXY },
        delete: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
      })
    } else if (Platform.OS !== 'web') {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut)
    }
    updateConversation(conversation.id, { messages: currentPlan.retainedMessages })
    applyChatMessageDraft({
      ...state,
      draft: {
        ...plan.draft,
        action: 'edit',
      },
    })
    onTrimSettled?.(plan.messageId)
  }

  if (trimDelayMs > 0) return setTimeout(commit, trimDelayMs)
  commit()
  return undefined
}

export function startChatMessageMultiSelect({
  message,
  setActiveActionMessageId,
  setMultiSelectActive,
  setSelectedMessageIds,
}: {
  message: Message
  setActiveActionMessageId: SetActiveActionMessageId
  setMultiSelectActive: SetMultiSelectActive
  setSelectedMessageIds: SetSelectedMessageIds
}) {
  if (!isMessageSelectable(message)) return
  setActiveActionMessageId(null)
  setMultiSelectActive(true)
  setSelectedMessageIds(new Set([message.id]))
}

export function toggleChatMessageSelection({
  message,
  setMultiSelectActive,
  setSelectedMessageIds,
}: {
  message: Message
  setMultiSelectActive: SetMultiSelectActive
  setSelectedMessageIds: SetSelectedMessageIds
}) {
  if (!isMessageSelectable(message)) return
  setMultiSelectActive(true)
  setSelectedMessageIds((current) => toggleSelectedMessageIds(current, message.id))
}

export function clearChatMessageSelection({
  setMultiSelectActive,
  setSelectedMessageIds,
}: {
  setMultiSelectActive: SetMultiSelectActive
  setSelectedMessageIds: SetSelectedMessageIds
}) {
  setMultiSelectActive(false)
  setSelectedMessageIds(new Set())
}
