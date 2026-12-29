import { useCallback, useEffect, useEffectEvent, useRef } from 'react'
import { BackHandler, Platform } from 'react-native'
import { useFocusEffect, useNavigation } from 'expo-router'
import { usePreventRemove, type NavigationAction } from 'expo-router/react-navigation'
import { useTranslation } from 'react-i18next'
import { useIsleDialog } from '@/components/ui/isle'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'

/** Discard consent applies only to the reviewed local edit, never the saved Native Core draft. */
export function useDesktopDraftLeave(read: () => { blocked: boolean; snapshot: object }, discard: () => void, onClose: () => void) {
  const navigation = useNavigation()
  const dialog = useIsleDialog()
  const { t } = useTranslation()
  const { blocked } = read()
  const latest = useRef({ read, discard, onClose })
  latest.current = { read, discard, onClose }
  const focused = useRef(false)
  const confirming = useRef(false)
  const approved = useRef<object | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  const confirmation = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => { controller.abort(); confirmation.current?.abort() }
  }, [])
  useFocusEffect(useCallback(() => {
    focused.current = true
    return () => { focused.current = false; confirmation.current?.abort(); confirming.current = false }
  }, []))
  useAppUpdateBlocker(blocked, 'desktop-session-draft')
  async function leave(action: () => void, stageApproval?: StageBrowserApproval) {
    const signal = lifetime.current?.signal
    if (!focused.current || signal?.aborted) return
    const reviewed = latest.current.read()
    const needsConsent = reviewed.blocked && approved.current !== reviewed.snapshot
    if (confirming.current && needsConsent) return
    confirmation.current?.abort()
    const controller = new AbortController()
    confirmation.current = controller
    const isCurrent = () => focused.current && !signal?.aborted && !controller.signal.aborted && latest.current.read().snapshot === reviewed.snapshot
    if (!needsConsent) { confirming.current = false; stageApproval?.(isCurrent); action(); return }
    confirming.current = true
    try {
      const accepted = await dialog.confirm({ title: t('desktopAgent.discardDraftTitle'), message: t('desktopAgent.discardDraftMessage'),
        confirmLabel: t('desktopAgent.discardDraft'), cancelLabel: t('desktopAgent.keepEditing'), tone: 'danger', signal: controller.signal }).catch(() => false)
      if (!accepted || !isCurrent()) return
      if (stageApproval) stageApproval(isCurrent)
      else { approved.current = reviewed.snapshot; latest.current.discard() }
      action()
    } finally { if (confirmation.current === controller) confirming.current = false }
  }
  usePreventRemove(blocked, ({ data }) => { void leave(() => navigation.dispatch(data.action)) })
  const guardPendingAndroidEdit = useEffectEvent((action: NavigationAction, preventDefault: () => void) => {
    if (blocked || !latest.current.read().blocked) return
    preventDefault()
    void leave(() => navigation.dispatch(action))
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    return navigation.addListener('beforeRemove', event => {
      if (!event.defaultPrevented) guardPendingAndroidEdit(event.data.action, event.preventDefault)
    })
  }, [navigation])
  const handleAndroidLeafBack = useEffectEvent(() => {
    if (!navigation.isFocused() || navigation.canGoBack() || !latest.current.read().blocked) return false
    // Direct links can exit without emitting a route removal event.
    void leave(() => latest.current.onClose())
    return true
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => handleAndroidLeafBack())
    return () => subscription.remove()
  }, [navigation])
  useBrowserLeaveGuard(blocked, leave, () => latest.current.read().blocked)
  return leave
}
