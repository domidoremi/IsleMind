import { useMemo, useState } from 'react'
import { useChatMessageFocus } from './chatMessageFocus'
import { selectConversationDisplayMessages } from '@/modules/conversations'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { useTranslation } from 'react-i18next'

import { useChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import { useChatActiveWorkspaceLayoutState } from './chatActiveWorkspaceLayoutState'
import { useChatMessageListScrollController } from './chatMessageListScrollState'
import { useChatMessageSelectionController } from './chatMessageSelectionState'
import { useConversationTaskStatus } from './conversationTaskState'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'

export function useChatActiveWorkspaceControllers({
  conversation: activeConversation,
  active = true,
  focusMessageId,
  onDismissMessageFocus,
  providerHealth,
  composerPanel,
  showOptions,
  chromeCollapsed,
  autoStickToBottom,
  workspaceOverlayLocked,
  visualTopInset,
  topChromeInset,
  onApplyStarter,
  removeMessage,
  updateConversation,
  switchConversationModel,
  dialog,
  listRef,
  setShowOptions,
  setChromeCollapsed,
  setComposerPanel,
  restoreChrome,
  lastScrollOffset,
  messageListBottomPadding,
  setPagerGestureLocked,
  modelAccessSettings,
}: ChatActiveWorkspaceProps) {
  const { t, i18n } = useTranslation()
  const messageFocus = useChatMessageFocus(activeConversation, focusMessageId, onDismissMessageFocus)
  const displayMessages = useMemo(() => selectConversationDisplayMessages(activeConversation), [activeConversation.messages, activeConversation.answerVersionSelections])
  const { width: activeWindowWidth, height: activeWindowHeight, fontScale: activeFontScale } = useWorkspaceViewport()
  const {
    conversationTasks,
    activeConversationTasks,
    primaryConversationTask,
    primaryConversationTaskMessage,
  } = useConversationTaskStatus({ conversation: activeConversation })
  const [chromeHeight, setChromeHeight] = useState(0)
  const [activeActionMessageId, setActiveActionMessageId] = useState<string | null>(null)

  const activeActions = useChatActiveWorkspaceActions({
    active,
    activeConversation,
    dialog,
    modelAccessSettings,
    onApplyStarter,
    removeMessage,
    setShowOptions,
    switchConversationModel,
    t,
    updateConversation,
  })

  const messageSelectionController = useChatMessageSelectionController({
    active,
    conversation: activeConversation,
    dialog,
    language: i18n.language,
    onApplyStarter,
    safeStopMessage: activeActions.safeStopMessage,
    setActiveActionMessageId,
    t,
    updateConversation,
  })

  const layoutState = useChatActiveWorkspaceLayoutState({
    activeWindowWidth,
    activeWindowHeight,
    activeFontScale,
    chromeHeight,
    chromeCollapsed,
    composerPanel,
    providerHealth,
    setChromeCollapsed,
    setChromeHeight,
    setComposerPanel,
    setShowOptions,
    showOptions,
    topChromeInset,
    visualTopInset,
  })

  const messageListController = useChatMessageListScrollController({
    active,
    focusTarget: messageFocus.scrollTarget,
    activeActionMessageId,
    autoStickToBottom,
    chromeCollapsed,
    collapseChrome: layoutState.collapseChrome,
    restoreChrome,
    conversationId: activeConversation.id,
    lastScrollOffset,
    listRef,
    messageListBottomPadding,
    messageListTopInset: layoutState.messageListTopInset,
    messages: displayMessages,
    allMessages: activeConversation.messages,
    onCloseOverlays: layoutState.closeOptionsFromBackground,
    pagerGesturePersistentlyLocked: workspaceOverlayLocked,
    setActiveActionMessageId,
    setPagerGestureLocked,
  })

  return {
    messageFocus,
    activeActionMessageId,
    activeActions,
    activeConversationTasks,
    chromeHeight,
    layoutState,
    messageListController,
    messageSelectionController,
    conversationTasks,
    primaryConversationTask,
    primaryConversationTaskMessage,
    scrollToLatestMessage: messageListController.scrollToLatestMessage,
    setActiveActionMessageId,
    setChromeHeight,
  }
}
