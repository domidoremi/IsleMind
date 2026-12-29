import { useCallback, useEffect, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { IsleButton, useIsleDialog } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { PortableImportRecoveryPendingError } from '@/modules/data-management'
import { deleteAllConversations } from '@/presentation/features/conversations/conversationHistoryMaintenanceCommand'
import { useChatStore } from '@/store/chatStore'

export function DeleteAllConversationsButton({ compact = false, disabled = false, onBusyChange }: {
  compact?: boolean; disabled?: boolean; onBusyChange?: (busy: boolean) => void
}) {
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const hasConversations = useChatStore(state => state.historyHasMore || state.historyRows.length > 0
    || state.conversations.some(conversation => !state.draftConversationIds.has(conversation.id)))
  const loading = useChatStore(state => state.isLoading)
  const [deleting, setDeleting] = useState(false)
  const lifetime = useRef<AbortController | undefined>(undefined)
  const confirmationLifetime = useRef<AbortController | undefined>(undefined)
  const locked = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])
  useFocusEffect(useCallback(() => {
    const controller = new AbortController()
    confirmationLifetime.current = controller
    return () => controller.abort()
  }, []))

  async function removeAll() {
    const signal = lifetime.current?.signal
    const confirmationSignal = confirmationLifetime.current?.signal
    if (disabled || locked.current || !hasConversations || loading || !signal || signal.aborted
      || !confirmationSignal || confirmationSignal.aborted) return
    locked.current = true
    onBusyChange?.(true)
    let confirmed = false
    try {
      confirmed = await dialog.confirm({
        title: t('conversation.deleteAll.title'),
        message: t('conversation.deleteAll.confirm'),
        confirmLabel: t('conversation.deleteAll.title'),
        cancelLabel: t('common.cancel'),
        tone: 'danger',
        signal: confirmationSignal,
      })
      if (!confirmed || signal.aborted || confirmationSignal.aborted) return
      setDeleting(true)
      await deleteAllConversations(signal)
      if (!signal.aborted) dialog.toast({ title: t('conversation.deleteAll.done'), tone: 'mint' })
    } catch (error) {
      if (!signal.aborted && (confirmed || !confirmationSignal.aborted)) dialog.toast({
        title: t('conversation.deleteAll.failed'),
        message: t(error instanceof PortableImportRecoveryPendingError
          ? 'conversation.deleteAll.recoveryPending'
          : 'conversation.deleteAll.retryHint'),
        tone: 'danger',
      })
    } finally {
      locked.current = false
      if (!signal.aborted) { setDeleting(false); onBusyChange?.(false) }
    }
  }

  const unavailable = disabled || !hasConversations || loading || deleting

  return <IsleButton compact={compact} tone="danger"
    label={t(compact ? 'conversation.deleteAll.short' : 'conversation.deleteAll.title')}
    accessibilityLabel={t('conversation.deleteAll.title')}
    icon={foreground => <AppIcon name="delete" color={foreground} size={16} />}
    busy={deleting} disabled={unavailable} onPress={() => void removeAll()} />
}
