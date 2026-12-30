import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useFocusEffect } from 'expo-router'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleProgress, IsleToggle, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import { beginManualApkUpdateCheck } from '@/presentation/features/settings/apkUpdateInteraction'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { ApkAutomaticDownloadConsent } from './ApkAutomaticDownloadConsent'
import type { ApkDeliverySnapshot } from './apkUpdateDeliveryCoordinator'
import { APK_PROGRESS_LABEL, apkUpdateDeliverySession } from './apkUpdateDeliverySession'
import { ApkUpdateReleaseNotes, formatApkSize, useApkUpdatePrompt } from './useApkUpdatePrompt'

function readableNotesTarget(snapshot: ApkDeliverySnapshot) {
  return ['preparing', 'prepared', 'waiting', 'validating'].includes(snapshot.stage) ? snapshot.target : undefined
}

export function ApkUpdateDeliverySettings() {
  const settings = useSettingsStore((state) => state.settings)
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const prompt = useApkUpdatePrompt()
  const snapshot = useSyncExternalStore(apkUpdateDeliverySession.subscribe,
    apkUpdateDeliverySession.getSnapshot, apkUpdateDeliverySession.getSnapshot)
  const review = useRef<{ controller: AbortController; approved: boolean; snapshot: typeof snapshot } | undefined>(undefined)
  const notesTarget = readableNotesTarget(snapshot)
  const notesRequest = useRef<AbortController | undefined>(undefined)
  const downloadConsent = useRef<AbortSignal | undefined>(undefined)
  const [reviewing, setReviewing] = useState(false)
  const focus = useRef<AbortSignal | undefined>(undefined)
  useFocusEffect(useCallback(() => {
    const controller = new AbortController()
    focus.current = controller.signal
    setReviewing(false)
    return () => {
      focus.current = undefined
      controller.abort()
      downloadConsent.current = undefined
      if (!review.current?.approved) review.current?.controller.abort()
      review.current = undefined
    }
  }, []))
  useFocusEffect(useCallback(() => () => {
    notesRequest.current?.abort()
    notesRequest.current = undefined
  }, [notesTarget]))
  useEffect(() => {
    const request = review.current
    if (!request || request.snapshot === snapshot) return
    if (!request.approved) request.controller.abort()
    review.current = undefined
    setReviewing(false)
  }, [snapshot])
  const toggleDownload = async () => {
    const signal = focus.current
    if (!signal || downloadConsent.current) return
    const enable = useSettingsStore.getState().settings.autoApkDownloadEnabled !== true
    downloadConsent.current = signal
    try {
      if (enable && !await dialog.confirm({
        title: t('updates.autoDownloadTitle'), message: t('updates.autoDownloadConsent'), signal,
        renderBody: () => <ApkAutomaticDownloadConsent />,
        confirmLabel: t('updates.enableAutoDownload'), cancelLabel: t('updates.notNow'), tone: 'amber',
      })) return
      if (signal.aborted) return
      useSettingsStore.getState().updateSettings({ autoApkDownloadEnabled: enable })
      await flushPersistedSettings().catch(() => {
        if (!signal.aborted) dialog.toast({ title: t('settingsWorkspace.saveFailed'), tone: 'danger' })
      })
    } finally {
      if (downloadConsent.current === signal) downloadConsent.current = undefined
    }
  }
  const reviewPrepared = async () => {
    const signal = focus.current
    if (!signal || review.current || snapshot.stage !== 'prepared' || !snapshot.target) return
    const request = { controller: new AbortController(), approved: false, snapshot }
    review.current = request
    setReviewing(true)
    const finish = beginManualApkUpdateCheck(request.controller.signal)
    try {
      const native = await import('@/platform/native/androidApkUpdates')
      if (request.controller.signal.aborted || apkUpdateDeliverySession.getSnapshot() !== snapshot) return
      const target = await prompt(snapshot.target, native.getVersionSnapshot(), {
        signal: request.controller.signal, cancelMeansIgnore: false, onApproved: () => { request.approved = true },
      })
      finish()
      if (target && apkUpdateDeliverySession.getSnapshot() === snapshot) await apkUpdateDeliverySession.install(target)
    } catch {
      if (!signal.aborted && !request.controller.signal.aborted) dialog.notice({ title: t('settings.apkUpdateFailed'), tone: 'danger' })
    } finally {
      finish()
      if (review.current === request) { review.current = undefined; setReviewing(false) }
    }
  }
  const readNotes = async () => {
    // Progress publishes new snapshots without replacing the frozen delivery target.
    const target = notesTarget
    const isCurrent = () => readableNotesTarget(apkUpdateDeliverySession.getSnapshot()) === target
    if (!focus.current || !target || !isCurrent()) return
    notesRequest.current?.abort()
    notesRequest.current = new AbortController()
    const { signal } = notesRequest.current
    try {
      const native = await import('@/platform/native/androidApkUpdates')
      if (signal.aborted || !isCurrent()) return
      const baseline = native.getVersionSnapshot()
      dialog.notice({ title: t('updates.releaseNotes'), message: t('updates.preparedNotInstalled'), signal,
        renderBody: () => <ApkUpdateReleaseNotes release={target}
          installedVersion={baseline.appVersion} installedBuildVersion={baseline.buildVersion} /> })
    } catch {
      if (!signal.aborted && isCurrent()) dialog.notice({ title: t('settings.apkUpdateFailed'), tone: 'danger', signal })
    }
  }
  const pending = snapshot.target && (notesTarget || snapshot.stage === 'cancelling' || snapshot.stage === 'opening')
  const { progress } = snapshot
  const formatSize = (bytes?: number) => bytes === undefined ? t('updates.unknown') : formatApkSize(bytes)
  const progressDetail = progress && (progress.stage === 'downloading'
    ? t('settings.apkUpdateDownloadProgressDetail', {
        stage: t(APK_PROGRESS_LABEL[progress.stage]), name: progress.release.apkName,
        progress: `${formatSize(progress.bytesWritten)} / ${formatSize(progress.bytesExpected ?? progress.release.sizeBytes)}`,
      })
    : t('settings.apkUpdateProgressDetail', {
        stage: t(APK_PROGRESS_LABEL[progress.stage]),
        name: progress.release.apkName, size: formatSize(progress.release.sizeBytes),
      }))
  return <View style={{ gap: 12 }} testID="apk-update-delivery-settings">
    {pending ? <View style={{ gap: 8 }} testID="apk-update-pending">
      <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 14, fontWeight: '700' }}>
        {t(`updates.deliveryStage.${snapshot.stage}`)} · v{snapshot.target?.version}
      </Text>
      <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t('updates.preparedNotInstalled')}</Text>
      {progress ? <>
        <Text accessible={false} style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{progressDetail}</Text>
        <IsleProgress size="small" percent={progress.percent ?? 0}
          indeterminate={progress.percent === undefined} accessibilityLabel={progressDetail} />
      </> : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {snapshot.stage === 'prepared' ? <IsleButton label={t('updates.reviewPrepared')} disabled={reviewing}
          onPress={() => void reviewPrepared()} /> : null}
        {notesTarget ? <IsleButton tone="soft" label={t('updates.releaseNotes')}
          onPress={() => void readNotes()} /> : null}
        {snapshot.stage !== 'opening' ? <IsleButton tone="soft" disabled={snapshot.stage === 'cancelling'}
          label={t(snapshot.stage === 'cancelling' ? 'updates.cancelling' : 'updates.cancelPending')}
          onPress={() => { review.current?.controller.abort(); apkUpdateDeliverySession.cancel() }} /> : null}
      </View>
    </View> : null}
    <IsleToggle title={t('updates.autoDownload')} description={t('updates.autoDownloadDescription')}
      active={settings.autoApkDownloadEnabled === true} onPress={() => void toggleDownload()} />
    <IsleToggle title={t('updates.progressBanner')} description={t('updates.progressBannerDescription')}
      active={settings.apkUpdateBannerEnabled !== false}
      onPress={() => useSettingsStore.getState().updateSettings({ apkUpdateBannerEnabled: settings.apkUpdateBannerEnabled === false })} />
  </View>
}
