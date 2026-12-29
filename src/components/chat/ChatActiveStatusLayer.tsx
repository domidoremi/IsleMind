import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'

import { useAppTheme } from '@/hooks/useAppTheme'
import { captureConversationFeedbackGuard, reportConversationStopFailure } from '@/presentation/features/conversations/conversationFeedback'
import { isConversationStoreRevisionCurrent } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore, type ChatErrorOwner } from '@/store/chatStore'
import { usageRouteIdentity } from '@/presentation/features/settings/usageNavigation'

import { CompressionBanner, ConversationHealthBanner } from './ChatStatusBanners'
import type { ChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'
import { renderCompressionDetails, type CompressionSummary } from './compressionSummary'
import { useAvailableConversationRevision, useChatMessageLifetime } from './useChatMessageLifetime'
import { pushChatSettingsRoute } from './chatSettingsRoutes'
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
  dialog: Pick<ChatActiveWorkspaceProps['dialog'], 'notice' | 'hasPendingDialogs'>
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
  dialog,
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
  const pendingCancellation = useRef<(() => boolean) | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const restoreRevision = useAvailableConversationRevision()
  const belongsHere = (owner?: ChatErrorOwner) => !owner ||
    (owner.conversationId === activeConversation.id && owner.restoreRevision === restoreRevision)
  const errorOwner = useChatStore(state => active ? state.errorOwner : undefined)
  const conversationError = useChatStore(state => active && belongsHere(state.errorOwner) ? state.error : null)
  const isProjectedError = Boolean(conversationError && isConversationErrorProjected(activeConversation, conversationError))
  const incomingProgramError = conversationError && !isProjectedError
    ? conversationError
    : null
  const [notice, setNotice] = useState(() => incomingProgramError ? { message: incomingProgramError, owner: errorOwner } : null)
  const noticeOwner = notice?.owner
  const programError = notice && belongsHere(noticeOwner) ? notice.message : null
  const showTaskCard = Boolean(primaryConversationTask && !programError)
  const showCompressionBanner = Boolean(latestCompression?.metadata) && !programError && !primaryConversationTask && !providerHealth?.code
  const compressionDetails = useMemo(
    () => showCompressionBanner && latestCompression ? renderCompressionDetails(latestCompression, t) : '',
    [showCompressionBanner, latestCompression, t],
  )

  useLayoutEffect(() => {
    setCancelling(false)
    return () => { pendingCancellation.current = null }
  }, [active, activeConversation.id, primaryConversationTask?.id, primaryConversationTask?.messageId, restoreRevision])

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
      setNotice(current => current?.message === conversationError && current.owner === errorOwner ? null : current)
      clearMatchingError(conversationError, errorOwner)
      return
    }
    if (incomingProgramError) setNotice(current => current?.message === incomingProgramError && current.owner === errorOwner
      ? current : { message: incomingProgramError, owner: errorOwner })
  }, [conversationError, incomingProgramError, isProjectedError, errorOwner])

  const currentDismiss = useRef<(() => void) | null>(null)
  const dismissProgramError = useCallback(function dismiss() {
    if (!active || !programError || currentDismiss.current !== dismiss) return
    setNotice(null)
    clearMatchingError(programError, noticeOwner)
  }, [active, programError, noticeOwner])

  // A queued press belongs only to the banner that was visible when it began.
  useLayoutEffect(() => {
    currentDismiss.current = dismissProgramError
    return () => { currentDismiss.current = null }
  }, [dismissProgramError])

  // A queued press belongs to one visible card. Progress updates keep the card
  // but can change whether Stop targets a stream or a task activity.
  const card = useMemo(() => ({}), [active, showTaskCard, activeConversation.id,
    primaryConversationTask?.id, primaryConversationTask?.messageId, restoreRevision])
  const currentCancel = useRef<{ card: object; run: () => Promise<void> } | null>(null)
  useLayoutEffect(() => {
    currentCancel.current = active && showTaskCard ? { card, run: cancelPrimaryConversationTask } : null
    return () => { currentCancel.current = null }
  })

  function requestCancellation() {
    const action = currentCancel.current
    if (action?.card !== card || restoreRevision === null || !isConversationStoreRevisionCurrent(restoreRevision)) return
    return action.run()
  }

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
      const owner = reportConversationStopFailure(activeConversation.id, message)
      setNotice({ message, owner })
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
          onCancel={requestCancellation}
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
            <ActiveCompressionBanner
              key={JSON.stringify([latestCompression.messageId, latestCompression.titleKey, compressionDetails])}
              active={active}
              conversationId={activeConversation.id}
              dialog={dialog}
              markChromeActive={markChromeActive}
              compression={latestCompression}
              details={compressionDetails}
              compactViewport={compactViewport}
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
              onConfigure={() => {
                const providerId = usageRouteIdentity(providerHealth.providerId)
                if (!providerId) return goSettings()
                pushChatSettingsRoute('/settings/providers', { providerId: encodeURIComponent(providerId), tab: 'connection' })
              }}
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

// A receipt can change during generation. Keep its notice through ordinary token updates,
// but retire it together with the visible banner on a version change or restore.
function ActiveCompressionBanner({ active, conversationId, dialog, markChromeActive, compression, details, compactViewport }:
  Pick<ChatActiveStatusLayerProps, 'dialog' | 'markChromeActive' | 'compactViewport'> & {
    active: boolean
    conversationId: string
    compression: CompressionSummary
    details: string
  }) {
  const { t } = useTranslation()
  const selected = useChatStore(state => state.currentId === conversationId)
  const lifetime = useChatMessageLifetime(active && selected, conversationId)
  function openDetails() {
    const { signal } = lifetime.controller
    if (signal.aborted || useChatStore.getState().currentId !== conversationId || dialog.hasPendingDialogs()) return
    markChromeActive()
    dialog.notice({ title: t(compression.titleKey), message: details, signal })
  }
  return <CompressionBanner compression={compression} onOpenDetails={openDetails} compact={compactViewport} />
}

function clearMatchingError(message: string, owner?: ChatErrorOwner) {
  const state = useChatStore.getState()
  if (state.error === message && state.errorOwner === owner) state.setError(null)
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
