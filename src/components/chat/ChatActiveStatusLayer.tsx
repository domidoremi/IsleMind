import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'

import { useAppTheme } from '@/hooks/useAppTheme'
import { captureConversationFeedbackGuard } from '@/presentation/features/conversations/conversationFeedback'
import { getConversationStoreRestoreRevision } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'

import { CompressionBanner, ConversationHealthBanner } from './ChatStatusBanners'
import type { ChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'
import { ProgramErrorBanner } from './ProgramErrorBanner'
import { ConversationTaskStatusCard } from './ConversationTaskStatusCard'
import { cancelConversationTask, type ConversationTaskStatusState } from './conversationTaskState'

export type ChatActiveStatusLayerProps = Pick<
  ChatActiveWorkspaceProps,
  | 'active'
  | 'conversation'
  | 'providerHealth'
  | 'latestCompression'
  | 'compactViewport'
  | 'goSettings'
  | 'markChromeActive'
  | 'setShowOptions'
  | 'setComposerPanel'
> & {
  activeConversationTaskCount: number
  chromeAwareTopOffset: number
  taskCardTopOffset: number
  onTaskCardHeight: (height: number) => void
  primaryConversationTask: ConversationTaskStatusState['primaryConversationTask']
  primaryConversationTaskMessage: ConversationTaskStatusState['primaryConversationTaskMessage']
  providerHealthTopOffset: number
  onProviderHealthHeight: (height: number) => void
  onNoticeHeight: (height: number) => void
  confirmActionFromMessage: ChatActiveWorkspaceActions['confirmActionFromMessage']
  repairAgentEvidenceFromMessage: ChatActiveWorkspaceActions['repairAgentEvidenceFromMessage']
  safeStopMessage: ChatActiveWorkspaceActions['safeStopMessage']
}

export function ChatActiveStatusLayer({
  active = true,
  conversation: activeConversation,
  providerHealth,
  latestCompression,
  compactViewport,
  goSettings,
  markChromeActive,
  setShowOptions,
  setComposerPanel,
  activeConversationTaskCount,
  chromeAwareTopOffset,
  taskCardTopOffset,
  onTaskCardHeight,
  primaryConversationTask,
  primaryConversationTaskMessage,
  providerHealthTopOffset,
  onProviderHealthHeight,
  onNoticeHeight,
  confirmActionFromMessage,
  repairAgentEvidenceFromMessage,
  safeStopMessage,
}: ChatActiveStatusLayerProps) {
  const { t } = useTranslation()
  const { isLiquidGlass } = useAppTheme()
  const conversationError = useChatStore((state) => active ? state.error : null)
  const setError = useChatStore((state) => state.setError)
  const pendingCancellation = useRef<(() => boolean) | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const restoreRevision = getConversationStoreRestoreRevision()
  const isProjectedError = Boolean(conversationError && isConversationErrorProjected(activeConversation, conversationError))
  const incomingProgramError = conversationError && !isProjectedError
    ? conversationError
    : null
  const [programError, setProgramError] = useState<string | null>(incomingProgramError)
  const showTaskCard = Boolean(primaryConversationTask && !programError)
  const showCompressionBanner = Boolean(latestCompression?.metadata) && !programError && !primaryConversationTask && !providerHealth?.code

  useLayoutEffect(() => {
    setCancelling(false)
    return () => { pendingCancellation.current = null }
  }, [active, activeConversation.id, primaryConversationTask?.id, restoreRevision])

  useLayoutEffect(() => {
    if (!showTaskCard) onTaskCardHeight(0)
  }, [showTaskCard, onTaskCardHeight])

  useLayoutEffect(() => {
    if (!providerHealth?.code || programError) onProviderHealthHeight(0)
  }, [providerHealth?.code, programError, onProviderHealthHeight])

  useLayoutEffect(() => {
    if (!programError && !showCompressionBanner) onNoticeHeight(0)
  }, [programError, showCompressionBanner, onNoticeHeight])

  useEffect(() => {
    if (conversationError && isProjectedError) {
      // The message now owns this failure and its recovery. Retaining the global
      // copy would resurrect it as a program error when retry removes the message.
      setProgramError((current) => current === conversationError ? null : current)
      if (useChatStore.getState().error === conversationError) setError(null)
      return
    }
    if (incomingProgramError) setProgramError(incomingProgramError)
  }, [conversationError, incomingProgramError, isProjectedError, setError])

  const currentDismiss = useRef<(() => void) | null>(null)
  const dismissProgramError = useCallback(function dismiss() {
    if (!active || !programError || currentDismiss.current !== dismiss) return
    setProgramError(null)
    if (useChatStore.getState().error === programError) setError(null)
  }, [active, programError, setError])

  // A queued press belongs only to the banner that was visible when it began.
  useLayoutEffect(() => {
    currentDismiss.current = dismissProgramError
    return () => { currentDismiss.current = null }
  }, [dismissProgramError])

  async function cancelPrimaryConversationTask() {
    const task = primaryConversationTask
    if (!active || !task || pendingCancellation.current) return
    const canReport = captureConversationFeedbackGuard(activeConversation.id)
    if (!canReport()) return

    pendingCancellation.current = canReport
    setCancelling(true)
    let failed: boolean
    let superseded = false
    try {
      const outcome = await cancelConversationTask({
        conversation: activeConversation,
        stopStreaming: id => safeStopMessage(id, () => { superseded = true }),
        task,
      })
      failed = outcome === 'failed'
    } catch {
      failed = true
    }
    if (pendingCancellation.current !== canReport) return
    pendingCancellation.current = null
    setCancelling(false)
    if (failed && !superseded && canReport()) {
      const message = t('chat.stopFailedMessage')
      setProgramError(message)
      if (useChatStore.getState().error !== message) setError(message)
    }
  }

  return (
    <>
      {programError ? (
        <ProgramErrorBanner
          title={t('chat.programErrorTitle')}
          message={programError}
          topOffset={providerHealthTopOffset}
          compact={compactViewport}
          onHeightChange={onNoticeHeight}
          onDismiss={dismissProgramError}
        />
      ) : null}

      {primaryConversationTask && showTaskCard ? (
        <ConversationTaskStatusCard
          task={primaryConversationTask}
          taskCount={activeConversationTaskCount}
          message={primaryConversationTaskMessage}
          topOffset={taskCardTopOffset}
          onHeightChange={onTaskCardHeight}
          compact={compactViewport}
          cancelling={cancelling}
          onCancel={cancelPrimaryConversationTask}
          onRepairAgentEvidence={repairAgentEvidenceFromMessage}
          onConfirmAction={confirmActionFromMessage}
        />
      ) : null}

      {showCompressionBanner && latestCompression ? (
        <View
          testID="chat-compression-banner"
          onLayout={event => onNoticeHeight(Math.ceil(event.nativeEvent.layout.height))}
          pointerEvents="box-none"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: chromeAwareTopOffset,
            zIndex: 43,
            elevation: isLiquidGlass ? 0 : 2,
            paddingHorizontal: 14,
          }}
        >
          <View style={{ width: '100%', maxWidth: 520, alignSelf: 'center' }}>
            <CompressionBanner
              compression={latestCompression}
              onOpenDetails={markChromeActive}
              compact={compactViewport}
            />
          </View>
        </View>
      ) : null}

      {providerHealth?.code && !programError ? (
        <View
          testID="chat-provider-health-banner"
          onLayout={event => onProviderHealthHeight(Math.ceil(event.nativeEvent.layout.height))}
          pointerEvents="box-none"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: providerHealthTopOffset,
            zIndex: 44,
            elevation: isLiquidGlass ? 0 : 3,
            paddingHorizontal: 14,
          }}
        >
          <View style={{ width: '100%', maxWidth: 520, alignSelf: 'center' }}>
            <ConversationHealthBanner
              health={providerHealth}
              onConfigure={goSettings}
              onSwitch={() => {
                markChromeActive()
                setComposerPanel(null)
                setShowOptions(true)
              }}
              compact
            />
          </View>
        </View>
      ) : null}
    </>
  )
}

function isConversationErrorProjected(
  conversation: ChatActiveWorkspaceProps['conversation'],
  error: string,
): boolean {
  const normalizedError = error.trim()
  if (!normalizedError) return false
  return conversation.messages.some((message) => {
    if (message.role !== 'assistant' || (message.status !== 'error' && message.status !== 'cancelled')) return false
    return [message.content, message.responseText]
      .some((value) => value?.trim() === normalizedError)
  })
}
