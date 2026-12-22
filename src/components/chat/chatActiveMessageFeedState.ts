import { useCallback, useMemo } from 'react'
import { Platform } from 'react-native'
import { useTranslation } from 'react-i18next'

import type { MotionIntensity } from '@/theme/themeMotion'
import type { ConversationTaskActivityRecord } from '@/modules/tasks'

import {
  buildMessageListAccessibility,
  buildMessageListExtraData,
  resolveMessageListDrawDistance,
  resolveMessageListMotion,
} from './chatMessageListState'
import type { useChatMessageListScrollController } from './chatMessageListScrollState'
import type { useChatMessageSelectionController } from './chatMessageSelectionState'

type ChatMessageSelectionController = ReturnType<typeof useChatMessageSelectionController>
type ChatMessageListController = ReturnType<typeof useChatMessageListScrollController>

export interface ChatActiveMessageFeedStateInput {
  activeActionMessageId: string | null
  activityLabel: string
  displayedMessageCount: number
  isStreaming: boolean
  messageListController: ChatMessageListController
  messageSelectionController: ChatMessageSelectionController
  conversationTasks: ConversationTaskActivityRecord[]
  motion: MotionIntensity
  regenerableAssistantId?: string
  viewportHeight: number
}

export function useChatActiveMessageFeedState({
  activeActionMessageId,
  activityLabel,
  displayedMessageCount,
  isStreaming,
  messageListController,
  messageSelectionController,
  conversationTasks,
  motion,
  regenerableAssistantId,
  viewportHeight,
}: ChatActiveMessageFeedStateInput) {
  const { t } = useTranslation()
  const {
    editUserMessage,
    multiSelectActive,
    quoteMessage,
    selectedMessageIds,
    selectedMessageSignature,
    rewindingMessageIds,
    startMessageMultiSelect,
    toggleSelectedMessage,
  } = messageSelectionController
  const {
    assistantNavigationItems,
    handleListContentSizeChange,
    handleListLayout,
    handleListLoad,
    handleListMomentumScrollBegin,
    handleListMomentumScrollEnd,
    handleListScroll,
    handleListScrollBeginDrag,
    handleListScrollEndDrag,
    handleListTouchEnd,
    handleListTouchStart,
    handleMessageViewableItemsChanged,
    messageListMaintainVisibleContentPosition,
    messageListViewabilityConfig,
    requestMessageLayoutScroll,
    scrollToAssistantNavigationItem,
  } = messageListController
  const messageListDrawDistance = resolveMessageListDrawDistance(Platform.OS, viewportHeight)
  const messageListMotion = resolveMessageListMotion(displayedMessageCount, motion)
  const revealDisplayedAttempt = useCallback((messageId: string) => {
    const target = assistantNavigationItems.find(item => item.messageId === messageId)
    if (!target) return false
    scrollToAssistantNavigationItem(target, { animated: messageListMotion === 'full', settle: true })
    return true
  }, [assistantNavigationItems, messageListMotion, scrollToAssistantNavigationItem])
  const messageListExtraData = useMemo(() => buildMessageListExtraData({
    activeActionMessageId,
    isStreaming,
    messageListMotion,
    conversationTasks,
    multiSelectActive,
    regenerableAssistantId,
    selectedMessageSignature,
    rewindingMessageIds,
  }), [activeActionMessageId, conversationTasks, isStreaming, messageListMotion, multiSelectActive, regenerableAssistantId, rewindingMessageIds, selectedMessageSignature])
  const messageListAccessibility = useMemo(() => buildMessageListAccessibility({
    activityLabel,
    isStreaming,
    messageCount: displayedMessageCount,
    t,
  }), [activityLabel, displayedMessageCount, isStreaming, t])

  return {
    editUserMessage,
    handleListContentSizeChange,
    handleListLayout,
    handleListLoad,
    handleListMomentumScrollBegin,
    handleListMomentumScrollEnd,
    handleListScroll,
    handleListScrollBeginDrag,
    handleListScrollEndDrag,
    handleListTouchEnd,
    handleMessageViewableItemsChanged,
    handleListTouchStart,
    messageListAccessibility,
    messageListAccessibilityLabel: t('chat.messageListAccessibilityLabel'),
    messageListDrawDistance,
    messageListExtraData,
    messageListMaintainVisibleContentPosition,
    messageListMotion,
    messageListViewabilityConfig,
    multiSelectActive,
    quoteMessage,
    requestMessageLayoutScroll,
    revealDisplayedAttempt,
    selectedMessageIds,
    rewindingMessageIds,
    startMessageMultiSelect,
    toggleSelectedMessage,
  }
}

export type ChatActiveMessageFeedState = ReturnType<typeof useChatActiveMessageFeedState>
