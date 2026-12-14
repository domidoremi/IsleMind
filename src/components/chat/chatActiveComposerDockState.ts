import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { sendConversationMessage as sendMessage } from '@/presentation/features/conversations/conversationMessageCommand'
import { useChatStore } from '@/store/chatStore'
import { isConversationLocked, subscribeConversationLocks } from '@/services/conversationLock'

import type { ChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'
import { cancelPendingStreamingMessage, useChatStreamingSubmitActions } from './chatStreamingIntentActions'
import { ChatWorkspaceDraftContext } from './useChatWorkspaceDraftSession'
import { useRuntimeRepairIntentActions } from './runtimeRepairIntentActions'

const SYSTEM_PROMPT_PERSIST_DEBOUNCE_MS = 400

type ScrollToLatestMessage = (
  animated?: boolean,
  delay?: number,
  options?: { replacePending?: boolean; force?: boolean }
) => void

type ChatActiveComposerDockBaseProps = Pick<ChatActiveWorkspaceProps,
  | 'conversation'
  | 'chromeCollapsed'
  | 'provider'
  | 'insets'
  | 'isStreaming'
  | 'pendingNotice'
  | 'initialDraft'
  | 'initialDraftKey'
  | 'initialAttachments'
  | 'restoreInitialDraftIfEmpty'
  | 'runtimeRepairIntent'
  | 'intentDraft'
  | 'composerCommands'
  | 'composerReferences'
  | 'multimodalPolicy'
  | 'reasoningEffort'
  | 'readyProviders'
  | 'composerOutputMode'
  | 'supportsReasoningQuick'
  | 'modeShowReasoningControl'
  | 'modeShowOutputControl'
  | 'modeComposerPlaceholder'
  | 'modeSystemPromptPlaceholder'
  | 'onToggleComposerOutputMode'
  | 'modeOutputLocked'
  | 'setPendingStreamingMessage'
  | 'keyboardLift'
  | 'keyboardMotion'
  | 'composerPanel'
  | 'setComposerPanel'
  | 'collapseQuickTools'
  | 'setComposerHeight'
  | 'motion'
  | 'markChromeActive'
  | 'modelAccessSettings'
  | 'updateConversation'
  | 'setIntentDraft'
  | 'setPagerGestureLocked'
  | 'showOptions'
  | 'setShowOptions'
  | 'keyboardVisible'
  | 'setComposerFocused'
  | 'setChromeCollapsed'
  | 'onApplyStarter'
  | 'goKnowledge'
  | 'openWorkspaceReview'
>

export interface ChatActiveComposerDockProps extends ChatActiveComposerDockBaseProps {
  confirmSwitchModel: ChatActiveWorkspaceActions['confirmSwitchModel']
  rememberCommandReference: ChatActiveWorkspaceActions['rememberCommandReference']
  safeStopMessage: ChatActiveWorkspaceActions['safeStopMessage']
  scrollToLatestMessage: ScrollToLatestMessage
}

type ChatActiveComposerDockStateProps = Pick<ChatActiveComposerDockProps,
  | 'conversation'
  | 'runtimeRepairIntent'
  | 'intentDraft'
  | 'composerOutputMode'
  | 'setPendingStreamingMessage'
  | 'composerPanel'
  | 'setComposerPanel'
  | 'collapseQuickTools'
  | 'markChromeActive'
  | 'updateConversation'
  | 'setIntentDraft'
  | 'setPagerGestureLocked'
  | 'showOptions'
  | 'setShowOptions'
  | 'keyboardVisible'
  | 'setComposerFocused'
  | 'setChromeCollapsed'
  | 'onApplyStarter'
  | 'safeStopMessage'
  | 'scrollToLatestMessage'
> & { onReplyStartFailure?: (conversationId: string) => void }

function persistSystemPrompt(
  conversationId: string, baseValue: string, value: string,
  updateConversation: ChatActiveComposerDockStateProps['updateConversation'],
) {
  const save = () => {
    const current = useChatStore.getState().conversations.find(item => item.id === conversationId)
    // Applying a scene or deleting the conversation supersedes the local edit.
    if (current?.systemPrompt === baseValue) updateConversation(conversationId, { systemPrompt: value })
  }
  if (!isConversationLocked(conversationId)) return save()
  // The store ignores writes during compression. Keep only this edit until unlock,
  // even if the user has switched to another conversation in the meantime.
  const unsubscribe = subscribeConversationLocks(() => {
    if (isConversationLocked(conversationId)) return
    unsubscribe()
    save()
  })
}

export function useChatActiveComposerDockState({
  conversation: activeConversation,
  runtimeRepairIntent,
  intentDraft,
  composerOutputMode,
  setPendingStreamingMessage,
  composerPanel,
  setComposerPanel,
  collapseQuickTools,
  markChromeActive,
  updateConversation,
  setIntentDraft,
  setPagerGestureLocked,
  showOptions,
  setShowOptions,
  keyboardVisible,
  setComposerFocused,
  setChromeCollapsed,
  onApplyStarter,
  onReplyStartFailure,
  safeStopMessage,
  scrollToLatestMessage,
}: ChatActiveComposerDockStateProps) {
  const promptSource = useMemo(() => ({
    conversationId: activeConversation.id, value: activeConversation.systemPrompt,
  }), [activeConversation.id, activeConversation.systemPrompt])
  const [systemPromptDraft, setSystemPromptDraft] = useState(promptSource.value)
  const systemPromptDraftRef = useRef<{ source: typeof promptSource; baseValue: string; value: string } | null>(null)
  const systemPromptPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flushSystemPrompt = useCallback(() => {
    if (systemPromptPersistTimerRef.current) {
      clearTimeout(systemPromptPersistTimerRef.current)
      systemPromptPersistTimerRef.current = null
    }
    const pending = systemPromptDraftRef.current
    if (!pending || pending.baseValue === pending.value) return
    const { source, baseValue, value } = pending
    pending.baseValue = pending.value
    persistSystemPrompt(source.conversationId, baseValue, value, updateConversation)
  }, [updateConversation])

  useLayoutEffect(() => {
    systemPromptDraftRef.current = { source: promptSource, value: promptSource.value, baseValue: promptSource.value }
    setSystemPromptDraft(promptSource.value)
    return () => {
      flushSystemPrompt()
      systemPromptDraftRef.current = null
    }
  }, [promptSource, flushSystemPrompt])

  const closeRuntimeRepairOverlays = useCallback(() => {
    setComposerPanel(null)
    setShowOptions(false)
  }, [setComposerPanel, setShowOptions])
  const {
    runtimeRepairSubmission,
    visibleRuntimeRepairIntent,
    sendRuntimeRepairIntent,
    applyRuntimeRepairIntentDraft,
    dismissRuntimeRepairIntent,
  } = useRuntimeRepairIntentActions({
    closeOverlays: closeRuntimeRepairOverlays,
    conversationId: activeConversation.id,
    onApplyStarter,
    runtimeRepairIntent,
  })
  const {
    applyStreamingIntent,
    cancelStreamingIntent,
    submit,
    submitWhileStreaming,
  } = useChatStreamingSubmitActions({
    conversation: activeConversation,
    getLatestConversation: (conversationId) => useChatStore.getState().conversations.find((item) => item.id === conversationId),
    intentDraft,
    onReplyStartFailure,
    requestedOutput: composerOutputMode,
    scrollToLatestMessage,
    sendMessage,
    setIntentDraft,
    setPendingStreamingMessage,
    stopStreaming: safeStopMessage,
  })

  const pendingStreamingMessage = useContext(ChatWorkspaceDraftContext)?.pendingStreamingMessage ?? null
  const handleClearPending = useCallback(() => cancelPendingStreamingMessage({ pending: pendingStreamingMessage,
    onApplyStarter, setPendingStreamingMessage }), [pendingStreamingMessage, onApplyStarter, setPendingStreamingMessage])
  const handleInputBlur = useCallback(() => {
    flushSystemPrompt()
    setComposerFocused(false)
    setChromeCollapsed(false)
  }, [flushSystemPrompt, setChromeCollapsed, setComposerFocused])
  const handleInputFocus = useCallback(() => {
    collapseQuickTools()
    setComposerFocused(true)
    setChromeCollapsed(true)
    scrollToLatestMessage(false, 0, { replacePending: true })
  }, [collapseQuickTools, scrollToLatestMessage, setChromeCollapsed, setComposerFocused])
  const handleInteract = useCallback(() => {
    setPagerGestureLocked?.(true)
    if (showOptions) setShowOptions(false)
  }, [setPagerGestureLocked, setShowOptions, showOptions])
  const handleInteractEnd = useCallback(() => {
    if (!showOptions && !composerPanel && !keyboardVisible) setPagerGestureLocked?.(false)
  }, [composerPanel, keyboardVisible, setPagerGestureLocked, showOptions])
  const handleOpenModelPicker = useCallback(() => {
    if (isConversationLocked(activeConversation.id)) return
    markChromeActive()
    setComposerPanel(null)
    setShowOptions(true)
  }, [activeConversation.id, markChromeActive, setComposerPanel, setShowOptions])
  const handleReasoningChange = useCallback((reasoningEffort: ChatActiveWorkspaceProps['conversation']['reasoningEffort']) => {
    if (isConversationLocked(activeConversation.id)) return
    updateConversation(activeConversation.id, { reasoningEffort })
  }, [activeConversation.id, updateConversation])
  const handleSend = useCallback((...args: Parameters<typeof submit>) => {
    flushSystemPrompt()
    collapseQuickTools()
    return submit(...args)
  }, [collapseQuickTools, flushSystemPrompt, submit])
  const handleSendWhileStreaming = useCallback((...args: Parameters<typeof submitWhileStreaming>) => {
    flushSystemPrompt()
    collapseQuickTools()
    return submitWhileStreaming(...args)
  }, [collapseQuickTools, flushSystemPrompt, submitWhileStreaming])
  const handleStop = useCallback(() => safeStopMessage(activeConversation.id), [activeConversation.id, safeStopMessage])
  const handleSystemPromptChange = useCallback((systemPrompt: string) => {
    const draft = systemPromptDraftRef.current
    if (draft?.source !== promptSource || isConversationLocked(promptSource.conversationId)) return
    draft.value = systemPrompt
    setSystemPromptDraft(systemPrompt)
    if (systemPromptPersistTimerRef.current) clearTimeout(systemPromptPersistTimerRef.current)
    systemPromptPersistTimerRef.current = setTimeout(() => {
      systemPromptPersistTimerRef.current = null
      flushSystemPrompt()
    }, SYSTEM_PROMPT_PERSIST_DEBOUNCE_MS)
  }, [promptSource, flushSystemPrompt])

  return {
    applyRuntimeRepairIntentDraft,
    applyStreamingIntent,
    cancelStreamingIntent,
    dismissRuntimeRepairIntent,
    handleClearPending,
    handleInputBlur,
    handleInputFocus,
    handleInteract,
    handleInteractEnd,
    handleOpenModelPicker,
    handleReasoningChange,
    handleSend,
    handleSendWhileStreaming,
    handleStop,
    handleSystemPromptChange,
    systemPrompt: systemPromptDraft,
    runtimeRepairSubmission,
    sendRuntimeRepairIntent,
    visibleRuntimeRepairIntent,
  }
}
