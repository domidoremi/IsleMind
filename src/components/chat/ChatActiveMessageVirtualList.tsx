import { useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { View } from 'react-native'
import type { ChatMessageFocus } from './chatMessageFocus'
import { ChatMessageFocusNotice } from './ChatMessageFocusNotice'
import type { ConversationDisplay } from '@/modules/conversations'
import { FlashList, type FlashListRef } from '@shopify/flash-list'

import type { useIsleDialog } from '@/components/ui/isle'
import type { ChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import type { ProductMobileMessageListLayout } from '@/presentation/layout/productMobileLayout'
import type { Attachment, Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

import { ChatActiveMessageEmptyState } from './ChatActiveMessageEmptyState'
import { ChatActiveMessageItem } from './ChatActiveMessageItem'
import { ChatReplyFallbackNotice } from './ChatReplyFallbackNotice'
import type { ChatBoundaryMemoryStatus } from './ChatEmptyState'
import type { ChatActiveMessageFeedState } from './chatActiveMessageFeedState'
import type { ChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import { renderConversationHeaderSpacer } from './chatScreenFrame'
import type { ComposerPanel } from './FloatingComposer'
import { getMessageItemType } from './messageListNavigation'
import { useChatSpeechVisibility } from './useChatMessageSpeech'
import { useAppScrollIndicatorStyle } from '@/hooks/useAppScrollIndicatorStyle'

type ApplyStarterDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void

export interface ChatActiveMessageVirtualListProps {
  conversation: Conversation
  display: ConversationDisplay<Message>
  messageFocus?: ChatMessageFocus
  provider: AIProvider | undefined
  multimodalPolicy: ChatMultimodalPolicy
  memoryStatus: ChatBoundaryMemoryStatus
  modeEmptyTitle: string
  modeEmptyDescription: string
  regenerableAssistantId?: string
  viewportHeight: number
  messageListBottomPadding: number
  messageListLayout: ProductMobileMessageListLayout
  emptyConversationTopPadding: number
  conversationHeaderTopPadding: number
  listRef: RefObject<FlashListRef<Message> | null>
  dialog: ReturnType<typeof useIsleDialog>
  onApplyStarter: ApplyStarterDraft
  refreshSkills: () => Promise<void>
  deleteMessage: ChatActiveWorkspaceActions['deleteMessage']
  getMessageActionSignal: ChatActiveWorkspaceActions['getMessageActionSignal']
  openAgentWorkflowSettings: (message: Message) => void
  goProviders: () => void
  goMemoryReview: () => void
  setComposerPanel: Dispatch<SetStateAction<ComposerPanel>>
  activeActionMessageId: string | null
  setActiveActionMessageId: Dispatch<SetStateAction<string | null>>
  repairAgentEvidenceFromMessage: ChatActiveWorkspaceActions['repairAgentEvidenceFromMessage']
  confirmActionFromMessage: ChatActiveWorkspaceActions['confirmActionFromMessage']
  feedState: ChatActiveMessageFeedState
}

export function ChatActiveMessageVirtualList({
  conversation,
  display,
  messageFocus,
  provider,
  multimodalPolicy,
  memoryStatus,
  modeEmptyTitle,
  modeEmptyDescription,
  regenerableAssistantId,
  viewportHeight,
  messageListBottomPadding,
  messageListLayout,
  emptyConversationTopPadding,
  conversationHeaderTopPadding,
  listRef,
  dialog,
  onApplyStarter,
  refreshSkills,
  deleteMessage,
  getMessageActionSignal,
  openAgentWorkflowSettings,
  goProviders,
  goMemoryReview,
  setComposerPanel,
  activeActionMessageId,
  setActiveActionMessageId,
  repairAgentEvidenceFromMessage,
  confirmActionFromMessage,
  feedState,
}: ChatActiveMessageVirtualListProps) {
  const scrollIndicatorStyle = useAppScrollIndicatorStyle()
  const { messages, groupsBySelectedId } = display
  const scrollTarget = messageFocus?.scrollTarget
  // Seed the recycler once per conversation, using displayed rows rather than
  // raw answer versions. The controller handles exact alignment after layout.
  const { current: initialScrollIndex } = useRef(scrollTarget
    ? scrollTarget.index ?? undefined
    : messages.length ? messages.length - 1 : undefined)
  const answerBusy = conversation.messages.some(message => message.status === 'streaming' || message.status === 'sending')
  const {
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
    handleListTouchStart,
    handleMessageViewableItemsChanged,
    messageListAccessibility,
    messageListAccessibilityLabel,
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
  } = feedState
  useChatSpeechVisibility(conversation.id, display, getMessageActionSignal, multiSelectActive)
  const emptyConversationMinHeight = Math.max(
    0,
    viewportHeight - emptyConversationTopPadding - messageListBottomPadding,
  )
  const readingColumnStyle = useMemo(() => ({
    width: '100%' as const,
    minWidth: 0,
    maxWidth: Math.max(0, messageListLayout.readingColumnMaxWidth - messageListLayout.horizontalPadding * 2),
    alignSelf: 'center' as const,
  }), [messageListLayout.horizontalPadding, messageListLayout.readingColumnMaxWidth])
  const messageListRenderExtraData = useMemo(() => ({
    feed: messageListExtraData,
    focus: messageFocus?.target?.key,
    providerId: provider?.id ?? null,
    modelId: conversation.model,
  }), [conversation.model, messageListExtraData, provider?.id, messageFocus?.target?.key])

  return (
    <FlashList indicatorStyle={scrollIndicatorStyle}
      ref={listRef}
      style={{ flex: 1 }}
      data={messages}
      initialScrollIndex={initialScrollIndex !== undefined && initialScrollIndex < messages.length ? initialScrollIndex : undefined}
      extraData={messageListRenderExtraData}
      keyExtractor={(item) => groupsBySelectedId.get(item.id)?.rootId ?? item.id}
      accessibilityRole="list"
      accessibilityLabel={messageListAccessibilityLabel}
      accessibilityValue={{ text: messageListAccessibility.value }}
      accessibilityState={messageListAccessibility.state}
      keyboardShouldPersistTaps="handled"
      onLayout={handleListLayout}
      onLoad={handleListLoad}
      onContentSizeChange={handleListContentSizeChange}
      onTouchStart={handleListTouchStart}
      onTouchEnd={handleListTouchEnd}
      onTouchCancel={handleListTouchEnd}
      onScroll={handleListScroll}
      onScrollBeginDrag={handleListScrollBeginDrag}
      onScrollEndDrag={handleListScrollEndDrag}
      onMomentumScrollBegin={handleListMomentumScrollBegin}
      onMomentumScrollEnd={handleListMomentumScrollEnd}
      viewabilityConfig={messageListViewabilityConfig}
      onViewableItemsChanged={handleMessageViewableItemsChanged}
      maintainVisibleContentPosition={messageListMaintainVisibleContentPosition}
      scrollEventThrottle={16}
      drawDistance={messageListDrawDistance}
      // Far message jumps can briefly measure many rows. Retain a small reuse
      // pool so those offscreen message trees do not join every theme update.
      maxItemsInRecyclePool={24}
      // Theme remeasurement may briefly shift the visible range before reading
      // restoration. Keep the linked preview out of ordinary-row recycling so
      // its selection and expanded controls survive that correction.
      getItemType={(item) => messageFocus?.target?.rowId === item.id
        ? `linked:${groupsBySelectedId.get(item.id)?.rootId ?? item.id}`
        : getMessageItemType(item)}
      contentContainerStyle={{
        minWidth: 0,
        paddingLeft: messageListLayout.horizontalPadding,
        paddingRight: messageListLayout.horizontalPadding,
        paddingTop: conversation.messages.length ? 0 : emptyConversationTopPadding,
        paddingBottom: messageListBottomPadding,
      }}
      ListHeaderComponent={<View style={readingColumnStyle}>
        {conversation.messages.length ? renderConversationHeaderSpacer(conversationHeaderTopPadding) : null}
        {messageFocus?.missing ? <ChatMessageFocusNotice missing onDismiss={messageFocus.dismiss} /> : null}
      </View>}
      ListFooterComponent={<View style={readingColumnStyle}>
        <ChatReplyFallbackNotice conversation={conversation} displayMessages={messages} />
      </View>}
      renderItem={({ item: message, index }) => (
        <View testID={`chat-reading-row-${message.id}`} style={readingColumnStyle}>
        <ChatActiveMessageItem
          conversationId={conversation.id}
          message={message}
          answerGroup={groupsBySelectedId.get(message.id)}
          onRevealDisplayedAttempt={messages[index + 1] && messages[index + 1] === groupsBySelectedId.get(message.id)?.messages.at(-1)
            ? revealDisplayedAttempt : undefined}
          answerBusy={answerBusy}
          linkedMessage={messageFocus?.target?.rowId === message.id ? messageFocus.target.message : undefined}
          searchMatch={messageFocus?.target?.rowId === message.id ? messageFocus.target.match : undefined}
          onDismissLink={messageFocus?.target?.match && messageFocus.target.rowId !== message.id ? undefined : messageFocus?.dismiss}
          index={index}
          motion={messageListMotion}
          viewportHeight={viewportHeight}
          provider={provider}
          modelId={conversation.model ?? ''}
          regenerableAssistantId={regenerableAssistantId}
          activeActionMessageId={activeActionMessageId === message.id ||
            groupsBySelectedId.get(message.id)?.messages.some(item => item.id === activeActionMessageId)
            ? activeActionMessageId : null}
          onActionMessageChange={setActiveActionMessageId}
          multiSelectActive={multiSelectActive}
          selectedMessageIds={selectedMessageIds}
          onToggleSelected={toggleSelectedMessage}
          onLayoutChangeRequest={requestMessageLayoutScroll}
          dialog={dialog}
          onApplyStarter={onApplyStarter}
          refreshSkills={refreshSkills}
          deleteMessage={deleteMessage}
          getMessageActionSignal={getMessageActionSignal}
          openAgentWorkflowSettings={openAgentWorkflowSettings}
          repairAgentEvidenceFromMessage={repairAgentEvidenceFromMessage}
          confirmActionFromMessage={confirmActionFromMessage}
          quoteMessage={quoteMessage}
          editUserMessage={editUserMessage}
          startMessageMultiSelect={startMessageMultiSelect}
          isRewinding={rewindingMessageIds.has(message.id)}
        />
        </View>
      )}
      ListEmptyComponent={(
        <View style={readingColumnStyle}>
        <ChatActiveMessageEmptyState
          multimodalPolicy={multimodalPolicy}
          memoryStatus={memoryStatus}
          modeEmptyTitle={modeEmptyTitle}
          modeEmptyDescription={modeEmptyDescription}
          goProviders={goProviders}
          goMemoryReview={goMemoryReview}
          setComposerPanel={setComposerPanel}
          onApplyStarter={onApplyStarter}
          minHeight={emptyConversationMinHeight}
        />
        </View>
      )}
    />
  )
}
