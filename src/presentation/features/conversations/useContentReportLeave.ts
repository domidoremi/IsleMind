import { useCallback, useEffect, useEffectEvent, useRef } from 'react'
import { BackHandler, Platform } from 'react-native'
import { useFocusEffect, useNavigation } from 'expo-router'
import { usePreventRemove, type NavigationAction } from 'expo-router/react-navigation'
import { useTranslation } from 'react-i18next'
import { useIsleDialog } from '@/components/ui/isle'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'

/** Consent applies to this exact local draft, including changes made and undone. */
export function useContentReportLeave(read: () => { blocked: boolean; snapshot: object }, discard: () => void, onClose: () => void) {
  const navigation = useNavigation()
  const dialog = useIsleDialog()
  const { t } = useTranslation()
  const { blocked } = read()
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
    const retire = () => { confirmation.current?.abort(); confirming.current = false }
    retire()
    return retire
  }, []))
  useAppUpdateBlocker(blocked, 'content-report')
  async function leave(action: () => void, stageApproval?: StageBrowserApproval) {
    const signal = lifetime.current?.signal
    if (signal?.aborted) return
    const reviewed = read()
    const needsConsent = reviewed.blocked && approved.current !== reviewed.snapshot
    if (confirming.current && needsConsent) return
    confirmation.current?.abort()
    const controller = new AbortController()
    confirmation.current = controller
    const isCurrent = () => !signal?.aborted && !controller.signal.aborted && read().snapshot === reviewed.snapshot
    if (!needsConsent) { confirming.current = false; stageApproval?.(isCurrent); action(); return }
    confirming.current = true
    try {
      const accepted = await dialog.confirm({ title: t('contentReport.discardTitle'), message: t('contentReport.leaveNotice'),
        confirmLabel: t('contentReport.discard'), cancelLabel: t('contentReport.keepEditing'), tone: 'danger', signal: controller.signal }).catch(() => false)
      if (!accepted || !isCurrent()) return
      if (stageApproval) stageApproval(isCurrent)
      else { approved.current = reviewed.snapshot; discard() }
      action()
    } finally { if (confirmation.current === controller) confirming.current = false }
  }
  usePreventRemove(blocked, ({ data }) => { void leave(() => navigation.dispatch(data.action)) })
  const guardPendingAndroidEdit = useEffectEvent((action: NavigationAction, preventDefault: () => void) => {
    if (blocked || !read().blocked) return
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
    if (!navigation.isFocused() || navigation.canGoBack() || !read().blocked) return false
    // Direct links have no navigation removal event before Android exits.
    void leave(onClose)
    return true
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => handleAndroidLeafBack())
    return () => subscription.remove()
  }, [navigation])
  useBrowserLeaveGuard(blocked, leave, () => read().blocked)
  return leave
}
