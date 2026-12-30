import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from 'i18next'
import { router } from 'expo-router'
import { Platform } from 'react-native'

import type { Attachment, Conversation, Message } from '@/types/chatContracts'

import {
  clearChatMessageSelection,
  editUserChatMessageDraft,
  quoteChatMessageDraft,
  startChatMessageMultiSelect,
  toggleChatMessageSelection,
} from './chatMessageDraftActions'
import { isUnfinishedReply, matchesChatMessageEditRange } from './chatMessageEditState'
import {
  confirmChatMessageEdit,
  copyConversationLinkToClipboard,
  copySelectedMessagesToClipboard,
  deleteSelectedMessagesWithConfirmation,
  exportSelectedMessagesMarkdown,
  saveSelectedMessagesAsDocument,
  type MessageActionDialog,
} from './chatMessageSelectionActions'
import { useActionFeedback } from '@/hooks/useActionFeedback'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { useReadChatContextDraft, type ChatContextDraft } from './chatContextDraft'
import { useChatMessageLifetime } from './useChatMessageLifetime'
import { isMessageSelectable } from './messageSelectionFormatting'
import { captureConversationFeedbackGuard } from '@/presentation/features/conversations/conversationFeedback'
import {
  getConversationStoreRestoreRevision,
  hasPendingConversationUserTurn,
  isConversationStoreRestoreBlocked,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { isConversationLocked } from '@/services/conversationLock'
import { useChatStore } from '@/store/chatStore'

function sameMessages(left: Message[], right: Message[]) {
  return left.length === right.length && left.every((message, index) => message === right[index])
}

export function useChatMessageSelectionController({
  active = true,
  conversation,
  dialog,
  language,
  onApplyStarter,
  safeStopMessage,
  setActiveActionMessageId,
  t,
  updateConversation,
}: {
  active?: boolean
  conversation: Conversation
  dialog: MessageActionDialog
  language?: string
  onApplyStarter: (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void
  safeStopMessage: (conversationId: string) => Promise<boolean>
  setActiveActionMessageId: Dispatch<SetStateAction<string | null>>
  t: TFunction
  updateConversation: (id: string, updates: Partial<Conversation>) => void
}) {
  const motion = useMotionPreference()
  const readDraft = useReadChatContextDraft()
  const editTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editRequestRef = useRef<AbortController | null>(null)
  const [multiSelectActive, setMultiSelectActive] = useState(false)
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(() => new Set())
  const [rewindingMessageIds, setRewindingMessageIds] = useState<Set<string>>(() => new Set())
  const selectionLifetime = useChatMessageLifetime(active, conversation.id)

  useLayoutEffect(() => {
    if (!active) setRewindingMessageIds(new Set())
    return () => {
      editRequestRef.current?.abort()
      editRequestRef.current = null
      if (editTimerRef.current !== null) {
        clearTimeout(editTimerRef.current)
        editTimerRef.current = null
      }
    }
  }, [active, selectionLifetime])

  const selectedMessageSignature = useMemo(() => Array.from(selectedMessageIds).sort().join('|'), [selectedMessageIds])
  const selectedMessages = useMemo(
    () => conversation.messages.filter((message) => selectedMessageIds.has(message.id)),
    [conversation.messages, selectedMessageIds]
  )
  const committedSelection = useRef<{
    snapshot: { selectedMessageIds: Set<string>; selectedMessages: Message[]; language: string | undefined; selectionLifetime: typeof selectionLifetime }
    signal: AbortSignal
  } | null>(null)
  const selection = useMemo(() => {
    const committed = committedSelection.current?.snapshot
    // Unselected replies may keep streaming while a confirmation is open.
    if (committed && committed.language === language && committed.selectionLifetime === selectionLifetime
      && committed.selectedMessageIds === selectedMessageIds && sameMessages(selectedMessages, committed.selectedMessages)) return committed
    return { selectedMessageIds, selectedMessages, language, selectionLifetime }
  }, [language, selectedMessageIds, selectedMessages, selectionLifetime])
  useLayoutEffect(() => {
    const owner = selectionLifetime.controller.signal
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (owner.aborted) abort()
    else owner.addEventListener('abort', abort, { once: true })
    committedSelection.current = { snapshot: selection, signal: controller.signal }
    return () => {
      committedSelection.current = null
      owner.removeEventListener('abort', abort)
      abort()
    }
  }, [selection, selectionLifetime])

  const clearMessageSelection = useCallback(() => {
    clearChatMessageSelection({ setMultiSelectActive, setSelectedMessageIds })
  }, [])

  const copyConversationLink = useCallback(async () => {
    await copyConversationLinkToClipboard({ conversationId: conversation.id, dialog, t, signal: selectionLifetime.controller.signal })
  }, [conversation.id, dialog, selectionLifetime, t])

  const quoteMessage = useCallback((message: Message) => {
    if (selectionLifetime.controller.signal.aborted) return
    quoteChatMessageDraft({ dialog, message, onApplyStarter, setActiveActionMessageId, setMultiSelectActive, setSelectedMessageIds, t })
  }, [dialog, onApplyStarter, selectionLifetime, setActiveActionMessageId, t])

  const editUserMessage = useCallback(async (message: Message) => {
    const owner = selectionLifetime.controller.signal
    if (owner.aborted || isConversationStoreRestoreBlocked() || message.role !== 'user') return
    const getConversation = () => {
      const state = useChatStore.getState()
      return state.currentId === conversation.id ? state.conversations.find(item => item.id === conversation.id) : undefined
    }
    const editingConversation = getConversation()
    if (!editingConversation) return
    const index = editingConversation.messages.indexOf(message)
    if (index < 0) return
    const range = editingConversation.messages.slice(index)
    const getCurrentConversation = () => {
      const current = getConversation()
      return current && matchesChatMessageEditRange(range, current.messages) ? current : undefined
    }
    const draftBusy = (value?: ChatContextDraft) => readDraft && (!value?.ready || value.historyEditBusy)
    const cannotStop = (current: Conversation) => {
      // Stop targets the conversation's unfinished reply. Never redirect it to a retained turn.
      const unfinished = current.messages.findIndex(isUnfinishedReply)
      return (unfinished >= 0 && unfinished < current.messages.length - range.length)
        || isConversationLocked(conversation.id) || hasPendingConversationUserTurn(conversation.id)
    }
    const draft = readDraft?.()
    if (draftBusy(draft) || cannotStop(editingConversation)) {
      dialog.toast({ title: t('messageBubble.editBusy'), tone: 'amber' })
      return
    }
    const unchanged = draft?.captureUnchangedDraft?.()
    const restoreRevision = getConversationStoreRestoreRevision()
    editRequestRef.current?.abort()
    const request = new AbortController()
    editRequestRef.current = request
    const signal = AbortSignal.any([owner, request.signal])
    const isDraftUnchanged = () => !signal.aborted && unchanged?.() !== false && !draftBusy(readDraft?.())
    if (editTimerRef.current !== null) {
      clearTimeout(editTimerRef.current)
      editTimerRef.current = null
      setRewindingMessageIds(new Set())
    }
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      if ((state.currentId !== previous.currentId || state.conversations !== previous.conversations)
        && !getCurrentConversation()) request.abort()
    })
    try {
      const accepted = await confirmChatMessageEdit({ range, draft, dialog, t, signal })
      if (!accepted || !isDraftUnchanged()) return
      const current = getCurrentConversation()
      if (!current || cannotStop(current)) return
    } finally {
      unsubscribe()
    }
    if (!await safeStopMessage(conversation.id) || signal.aborted
      || isConversationStoreRestoreBlocked() || restoreRevision !== getConversationStoreRestoreRevision()) return
    editTimerRef.current = editUserChatMessageDraft({
      conversation: editingConversation,
      isDraftUnchanged,
      getCurrentConversation,
      dialog,
      message,
      onApplyStarter,
      setActiveActionMessageId,
      setMultiSelectActive,
      setSelectedMessageIds,
      t,
      updateConversation,
      trimDelayMs: motion === 'full' ? 180 : 1,
      onBeforeTrim: (_messageId, removedMessageIds) => {
        setActiveActionMessageId(null)
        setMultiSelectActive(false)
        setSelectedMessageIds(new Set())
        setRewindingMessageIds(new Set(removedMessageIds))
      },
      onTrimSettled: () => {
        editTimerRef.current = null
        setRewindingMessageIds(new Set())
      },
    }) ?? null
  }, [conversation.id, dialog, motion, onApplyStarter, readDraft, safeStopMessage, selectionLifetime, setActiveActionMessageId, t, updateConversation])

  const startMessageMultiSelect = useCallback((message: Message) => {
    if (selectionLifetime.controller.signal.aborted) return
    startChatMessageMultiSelect({ message, setActiveActionMessageId, setMultiSelectActive, setSelectedMessageIds })
  }, [selectionLifetime, setActiveActionMessageId])

  const toggleSelectedMessage = useCallback((message: Message) => {
    if (selectionLifetime.controller.signal.aborted) return
    toggleChatMessageSelection({ message, setMultiSelectActive, setSelectedMessageIds })
  }, [selectionLifetime])

  const copySelectedMessages = useCallback(async () => {
    if (committedSelection.current?.snapshot !== selection) return false
    return copySelectedMessagesToClipboard({
      selectedMessages, dialog, t, language, signal: selectionLifetime.controller.signal,
      isCurrent: Platform.OS === 'web' ? () => committedSelection.current?.snapshot === selection : undefined,
    })
  }, [selection, dialog, language, selectedMessages, selectionLifetime, t])

  const { phase: exportPhase, run: runExport } = useActionFeedback(selection, 0)
  const exportSelectedMessages = useCallback(async () => {
    const current = committedSelection.current
    if (current?.snapshot !== selection || current.signal.aborted) return false
    return runExport(() => exportSelectedMessagesMarkdown({ conversation, selectedMessages, dialog, t, language, signal: current.signal }))
  }, [conversation, dialog, language, runExport, selectedMessages, selection, t])

  const { phase: saveDocumentPhase, run: runSaveDocument } = useActionFeedback(selection, 0)
  const saveSelectedMessagesDocument = useCallback(async () => {
    const current = committedSelection.current
    if (current?.snapshot !== selection || current.signal.aborted) return false
    const ownsChat = captureConversationFeedbackGuard(conversation.id, current.signal)
    const isCurrent = () => {
      if (!ownsChat() || committedSelection.current !== current || selectedMessageIds.size !== selectedMessages.length) return false
      // A store change can precede the React commit that invalidates this selection.
      const messages = useChatStore.getState().conversations.find(item => item.id === conversation.id)?.messages
      return !!messages && sameMessages(selectedMessages, messages.filter(message => selectedMessageIds.has(message.id)))
    }
    return runSaveDocument(async () => {
      const id = await saveSelectedMessagesAsDocument({ selectedMessages, dialog, t, language, signal: current.signal, isCurrent })
      if (!id) return false
      if (isCurrent()) {
        clearMessageSelection()
        try {
          router.push({ pathname: '/documents/edit', params: { id: encodeURIComponent(id) } })
        } catch {
          dialog.toast({ title: t('documents.saved'), message: t('messageBubble.selectionDocumentOpenFailed'), tone: 'amber' })
        }
      }
      return true
    })
  }, [clearMessageSelection, conversation.id, dialog, language, runSaveDocument, selectedMessageIds, selectedMessages, selection, t])

  const deleteSelectedMessages = useCallback(async () => {
    const current = committedSelection.current
    if (current?.snapshot !== selection) return 0
    const deletedCount = await deleteSelectedMessagesWithConfirmation({
      conversationId: conversation.id,
      selectedMessages,
      dialog,
      t,
      removeMessages: useChatStore.getState().removeMessages,
      signal: current.signal,
      isCurrent: () => {
        // The store can change before React commits the updated rows.
        const messages = useChatStore.getState().conversations.find(item => item.id === conversation.id)?.messages
        return !!messages && sameMessages(selectedMessages, messages.filter(message => selectedMessageIds.has(message.id)))
      },
    })
    // Deletion itself can refresh the rows without starting a new selection.
    if (deletedCount && !selectionLifetime.controller.signal.aborted
      && committedSelection.current?.snapshot.selectedMessageIds === selectedMessageIds) clearMessageSelection()
    return deletedCount
  }, [clearMessageSelection, conversation.id, selectionLifetime, dialog, selectedMessageIds, selectedMessages, selection, t])

  useLayoutEffect(() => {
    clearMessageSelection()
    setActiveActionMessageId(null)
    setRewindingMessageIds(new Set())
  }, [clearMessageSelection, conversation.id, selectionLifetime.revision, setActiveActionMessageId])

  useLayoutEffect(() => {
    setSelectedMessageIds(current => {
      if (current.size === 0) return current
      const retained = new Set(conversation.messages
        .filter(message => current.has(message.id) && isMessageSelectable(message))
        .map(message => message.id))
      return retained.size === current.size ? current : retained
    })
  }, [conversation.messages])

  useEffect(() => {
    if (multiSelectActive && selectedMessageIds.size === 0) setMultiSelectActive(false)
  }, [multiSelectActive, selectedMessageIds.size])

  return {
    clearMessageSelection,
    copyConversationLink,
    copySelectedMessages,
    deleteSelectedMessages,
    editUserMessage,
    exportPending: exportPhase === 'pending',
    exportSelectedMessages,
    multiSelectActive,
    quoteMessage,
    rewindingMessageIds,
    saveDocumentPending: saveDocumentPhase === 'pending',
    saveSelectedMessagesDocument,
    selectedMessageIds,
    selectedMessageSignature,
    selectedMessages,
    startMessageMultiSelect,
    toggleSelectedMessage,
  }
}
