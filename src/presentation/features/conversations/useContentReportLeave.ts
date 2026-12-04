import { useEffect, useRef } from 'react'
import { useNavigation } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { useTranslation } from 'react-i18next'
import { useIsleDialog } from '@/components/ui/isle'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'

/** Consent applies to this exact local draft, including changes made and undone. */
export function useContentReportLeave(blocked: boolean, snapshot: object, discard: () => void) {
  const navigation = useNavigation()
  const dialog = useIsleDialog()
  const { t } = useTranslation()
  const current = useRef({ blocked, snapshot, discard })
  current.current = { blocked, snapshot, discard }
  const confirming = useRef(false)
  const approved = useRef<object | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])
  useAppUpdateBlocker(blocked, 'content-report')
  async function leave(action: () => void, stageApproval?: StageBrowserApproval) {
    const signal = lifetime.current?.signal
    if (signal?.aborted) return
    const reviewed = current.current
    const isCurrent = () => !signal?.aborted && current.current.snapshot === reviewed.snapshot
    if (!reviewed.blocked || approved.current === reviewed.snapshot) { stageApproval?.(isCurrent); action(); return }
    if (confirming.current) return
    confirming.current = true
    try {
      const accepted = await dialog.confirm({ title: t('contentReport.discardTitle'), message: t('contentReport.leaveNotice'),
        confirmLabel: t('contentReport.discard'), cancelLabel: t('contentReport.keepEditing'), tone: 'danger', signal }).catch(() => false)
      if (!accepted || !isCurrent()) return
      if (stageApproval) stageApproval(isCurrent)
      else { approved.current = reviewed.snapshot; reviewed.discard() }
      action()
    } finally { confirming.current = false }
  }
  usePreventRemove(blocked, ({ data }) => { void leave(() => navigation.dispatch(data.action)) })
  useBrowserLeaveGuard(blocked, leave)
  return leave
}
