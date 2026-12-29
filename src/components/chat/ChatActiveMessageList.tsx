import { useEffect, useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { RetainedWebContent } from '@/components/ui/RetainedWebContent'
import { AppIcon } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IsleButton } from '@/components/ui/isle'

import { ChatActiveMessageFeed, type ChatActiveMessageFeedProps } from './ChatActiveMessageFeed'
import { ChatActiveNavigationRail } from './ChatActiveNavigationRail'
import { useChatSpeechStop } from './useChatMessageSpeech'

const MOBILE_MESSAGE_LIST_CONTENT_END_GAP = 8
// The dock sits 18px above the composer clearance, with 8px of reading space.
const MOBILE_NAVIGATION_READING_GAP = 26

export interface ChatActiveMessageListProps extends ChatActiveMessageFeedProps {
  active?: boolean
  messageListTopInset: number
  messageListClipTop: number
  visualTopInset: number
  closeOptionsFromBackground: () => void
}

export function ChatActiveMessageList(props: ChatActiveMessageListProps) {
  const { t } = useTranslation()
  const {
    closeOptionsFromBackground,
    messageListBottomPadding,
    messageListController,
    messageListLayout,
    messageListTopInset,
    messageListClipTop,
    visualTopInset,
  } = props
  const [mobileNavigationExpanded, setMobileNavigationExpanded] = useState(false)
  const [navigationHeight, setNavigationHeight] = useState(0)
  const [speechControlHeight, setSpeechControlHeight] = useState(0)
  const stopReading = useChatSpeechStop(props.conversation.id, props.getMessageActionSignal)
  const showSpeechControl = (props.active ?? true) && !props.messageSelectionController.multiSelectActive && !!stopReading
  // A recycled message row can keep speaking. Reserve an always-reachable control outside the recycler.
  const speechControlClearance = showSpeechControl ? Math.max(ISLE_MIN_TOUCH_TARGET, speechControlHeight) + 8 : 0
  const readingClipTop = messageListClipTop + speechControlClearance
  const mobileConversationNavigationEnabled =
    messageListLayout.conversationNavigationDockClearance > 0 &&
    messageListController.assistantNavigationVisible
  const expandedMobileNavigationVisible =
    mobileConversationNavigationEnabled &&
    messageListController.assistantNavigationFloatingVisible &&
    mobileNavigationExpanded
  // Clip the visible dock while the equal inner margin retains list geometry.
  // Measure its height so theme typography and larger text stay outside the reader.
  const conversationNavigationViewportClearance = mobileConversationNavigationEnabled && messageListController.assistantNavigationFloatingVisible
    ? Math.max(messageListLayout.conversationNavigationDockClearance, navigationHeight + MOBILE_NAVIGATION_READING_GAP)
    : 0
  const messageListClipBottom = messageListBottomPadding + conversationNavigationViewportClearance
  const messageListContentBottomPadding = mobileConversationNavigationEnabled
    ? messageListBottomPadding + (expandedMobileNavigationVisible ? conversationNavigationViewportClearance + MOBILE_MESSAGE_LIST_CONTENT_END_GAP : 0)
    : messageListBottomPadding

  useEffect(() => {
    if (mobileConversationNavigationEnabled && messageListController.assistantNavigationFloatingVisible) return
    setMobileNavigationExpanded(false)
  }, [
    messageListController.assistantNavigationFloatingVisible,
    mobileConversationNavigationEnabled,
  ])

  useEffect(() => {
    // The mobile viewport contracts around the composer and navigation dock.
    // Re-apply only the existing auto-follow policy; historical readers stay
    // anchored because the controller refuses to follow while away from the
    // latest message.
    if (!mobileConversationNavigationEnabled) return
    messageListController.requestMessageLayoutScroll()
  }, [
    messageListController.requestMessageLayoutScroll,
    messageListContentBottomPadding,
    mobileConversationNavigationEnabled,
  ])

  return (
    <View onTouchStart={closeOptionsFromBackground} style={{ flex: 1 }}>
      <View testID="chat-reading-clip" {...messageListController.webScrollIntent} style={{ flex: 1, minWidth: 0, minHeight: 0, marginTop: readingClipTop, marginBottom: messageListClipBottom, overflow: 'hidden' }}>
        {/* Keep the list's original frame and scroll coordinates beneath the clip. */}
        <View testID="chat-reading-frame" style={{ flex: 1, minHeight: 0, marginTop: -readingClipTop, marginBottom: -messageListClipBottom }}>
          <RetainedWebContent active={props.active ?? true}>
            <ChatActiveMessageFeed
              {...props}
              messageListBottomPadding={messageListContentBottomPadding}
            />
          </RetainedWebContent>
        </View>
      </View>
      {showSpeechControl ? <View testID="chat-speech-control" pointerEvents="box-none"
        onLayout={event => setSpeechControlHeight(Math.ceil(event.nativeEvent.layout.height))}
        style={{ position: 'absolute', top: messageListClipTop, left: 14, right: 14, zIndex: 38, alignItems: 'flex-end' }}>
        <IsleButton compact multiline label={t('messageBubble.stopSpeaking')} onPress={stopReading}
          icon={color => <AppIcon name="stop" size={16} color={color} />}
          style={{ maxWidth: '100%', minHeight: ISLE_MIN_TOUCH_TARGET }} />
      </View> : null}
      <ChatActiveNavigationRail
        mobileNavigationExpanded={mobileNavigationExpanded}
        messageListBottomPadding={messageListBottomPadding}
        messageListController={messageListController}
        messageListTopInset={messageListTopInset + speechControlClearance}
        onMobileNavigationExpandedChange={setMobileNavigationExpanded}
        onNavigationHeight={setNavigationHeight}
        visualTopInset={visualTopInset}
      />
    </View>
  )
}
