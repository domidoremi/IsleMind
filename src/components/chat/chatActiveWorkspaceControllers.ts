import { useState } from 'react'
import { useChatMessageFocus } from './chatMessageFocus'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { useTranslation } from 'react-i18next'

import { useChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import { useChatActiveWorkspaceLayoutState } from './chatActiveWorkspaceLayoutState'
import { useChatMessageListScrollController } from './chatMessageListScrollState'
import { useChatMessageSelectionController } from './chatMessageSelectionState'
import { useConversationTaskStatus } from './conversationTaskState'
import { MESSAGE_MULTI_SELECT_GAP, MESSAGE_MULTI_SELECT_MIN_HEIGHT } from './MessageMultiSelectBar'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'

export function useChatActiveWorkspaceControllers({
  conversation: activeConversation,
  display,
  active = true,
  focusMessageId,
  onDismissMessageFocus,
  messageSearch,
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
  composerBottomInset,
  keyboardLift,
  messageListBottomPadding: baseMessageListBottomPadding,
  setPagerGestureLocked,
  modelAccessSettings,
}: ChatActiveWorkspaceProps) {
  const { t, i18n } = useTranslation()
  const messageFocus = useChatMessageFocus(activeConversation, focusMessageId, onDismissMessageFocus, display, messageSearch)
  const { width: activeWindowWidth, height: activeWindowHeight, fontScale: activeFontScale } = useWorkspaceViewport()
  const {
    conversationTasks,
    activeConversationTasks,
    primaryConversationTask,
    primaryConversationTaskMessage,
  } = useConversationTaskStatus({ conversation: activeConversation })
  const [chromeHeight, setChromeHeight] = useState(0)
  const [multiSelectBarHeight, setMultiSelectBarHeight] = useState(0)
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

  // Leave the same gap above and below the floating toolbar, including when its actions wrap.
  const messageListBottomPadding = messageSelectionController.multiSelectActive
    ? Math.max(baseMessageListBottomPadding, composerBottomInset + keyboardLift
        + Math.max(MESSAGE_MULTI_SELECT_MIN_HEIGHT, multiSelectBarHeight) + 2 * MESSAGE_MULTI_SELECT_GAP)
    : baseMessageListBottomPadding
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
    messages: display.messages,
    groupsBySelectedId: display.groupsBySelectedId,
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
    messageListBottomPadding,
    messageListController,
    messageSelectionController,
    conversationTasks,
    primaryConversationTask,
    primaryConversationTaskMessage,
    scrollToLatestMessage: messageListController.scrollToLatestMessage,
    setActiveActionMessageId,
    setChromeHeight,
    setMultiSelectBarHeight,
  }
}
