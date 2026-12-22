import { useEffect, useRef, useState } from 'react'
import { AppState, KeyboardAvoidingView, Linking, Platform, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleInput, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { AppIcon } from '@/components/ui/AppIcon'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { useReadingChrome } from '@/presentation/layout/useReadingChrome'
import { NavigationLeaveBoundary } from '@/presentation/app-shell/AppNavigationContext'
import { useContentReportLeave } from './useContentReportLeave'
import { CONTENT_REPORT_EXCERPT_LIMIT, CONTENT_REPORT_NOTE_LIMIT, CONTENT_REPORT_REASONS, ContentReportError,
  contentReportExcerpt, type ContentReport, type ContentReportReason, type ContentReporting } from '@/modules/conversations'

type ReportState = {
  excerpt: string
  note: string
  reason: ContentReportReason
  report: Readonly<ContentReport> | null
  status: 'editing' | 'review' | 'sending' | 'received'
}

/** source is a single visible terminal answer; undefined = loading, null = unavailable. */
export function ContentReportScreen({ source, reporting, onClose, loadFailed = false, onRetry }: {
  source: string | null | undefined
  reporting: ContentReporting
  onClose: () => void
  loadFailed?: boolean
  onRetry?: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const { width, fontScale } = useWorkspaceViewport()
  const compact = width / fontScale < 430
  const typography = colors.design!.semantic.typography
  const [state, setState] = useState<ReportState>({ excerpt: '', note: '', reason: 'other', report: null, status: 'editing' })
  const latest = useRef(state)
  const { excerpt, note, reason, report, status } = state
  const [error, setError] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [details, setDetails] = useState(false)
  const [metadata, setMetadata] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const mounted = useRef(true)
  const initialized = useRef(false)
  const baseline = useRef('')
  const scroll = useRef<ScrollView>(null)
  const configuration = reporting.configuration
  const showEditor = status === 'editing' && !!configuration && typeof source === 'string'
  const showReview = status !== 'editing' && report !== null
  const hasForm = showEditor || showReview
  const textStyle = { ...typography.body, color: colors.text }
  const captionStyle = { ...typography.caption, color: colors.textSecondary }
  const headingStyle = { ...typography.title, color: colors.text }
  const readingChrome = useReadingChrome(status)
  function update(patch: Partial<ReportState>) {
    const previous = latest.current
    const next = { ...previous, ...patch }
    if (next.excerpt === previous.excerpt && next.note === previous.note && next.reason === previous.reason
      && next.report === previous.report && next.status === previous.status) return
    // Input and navigation events may arrive before React commits either update.
    latest.current = next
    setState(next)
  }
  const readLeaveState = () => {
    const snapshot = latest.current
    return { snapshot, blocked: snapshot.status !== 'received'
      && (snapshot.excerpt !== baseline.current || snapshot.note !== '' || snapshot.reason !== 'other' || snapshot.report !== null) }
  }
  const leave = useContentReportLeave(readLeaveState, () => {
    pending.current?.abort()
    pending.current = null
    update({ excerpt: baseline.current, note: '', reason: 'other', report: null, status: 'editing' }); setError(null)
  }, onClose)

  useEffect(() => {
    if (!initialized.current && typeof source === 'string') {
      initialized.current = true
      baseline.current = contentReportExcerpt(source)
      update({ excerpt: baseline.current })
    }
  }, [source])
  useEffect(() => {
    mounted.current = true
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') pending.current?.abort() })
    return () => { mounted.current = false; pending.current?.abort(); subscription.remove() }
  }, [])
  useEffect(() => { scroll.current?.scrollTo({ y: 0, animated: false }) }, [status === 'editing', status === 'received'])

  function review() {
    if (pending.current || !configuration || typeof source !== 'string') return
    const { excerpt, reason, note } = latest.current
    try {
      update({ report: reporting.prepare({ excerpt, reason, note }), status: 'review' })
      setError(null); setAttempted(false)
    } catch (failure) { setError(failure instanceof ContentReportError ? failure.code : 'failed') }
  }
  async function submit() {
    const { report, status } = latest.current
    if (pending.current || !report || !configuration || status === 'received') return
    const controller = new AbortController()
    pending.current = controller
    setError(null); setAttempted(true); update({ status: 'sending' })
    try {
      await reporting.submit(report, controller.signal)
      if (mounted.current && pending.current === controller) {
        // Cancellation cannot retract a received request, but must not announce
        // a late success after the user asked to stop waiting.
        update({ status: controller.signal.aborted ? 'review' : 'received' })
        if (controller.signal.aborted) setError('cancelled')
      }
    } catch (failure) {
      if (mounted.current && pending.current === controller) { setError(failure instanceof ContentReportError ? failure.code : 'failed'); update({ status: 'review' }) }
    } finally { if (pending.current === controller) pending.current = null }
  }
  function close() { void leave(onClose) }
  async function openPrivacyPolicy() {
    if (!configuration) return
    try { await Linking.openURL(configuration.privacyPolicyUrl) }
    catch { if (mounted.current) setError('privacyOpenFailed') }
  }
  const actionError = error && error !== 'privacyOpenFailed'
    ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[textStyle, { color: colors.ui.tone.danger.foreground }]}>{t(`contentReport.errors.${error}`)}</Text>
    : null

  return <NavigationLeaveBoundary leave={leave}><ThemeDetailFrame kind="report" title={t('contentReport.title')}
    contextLabel={hasForm ? t(showEditor ? 'contentReport.stepEdit' : status === 'received' ? 'contentReport.received' : 'contentReport.stepReview') : undefined}
    scrolled={readingChrome.scrolled} backLabel={t('common.back')} onBack={close}>
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView ref={scroll} testID="content-report-scroll" keyboardShouldPersistTaps="handled" contentInsetAdjustmentBehavior="automatic"
      onScroll={readingChrome.onScroll} scrollEventThrottle={64}
      contentContainerStyle={{ padding: compact ? 14 : 20, paddingBottom: 48, gap: 18, width: '100%', maxWidth: 760, alignSelf: 'center' }}>
      {configuration && source === undefined ? <Text accessibilityLiveRegion="polite" style={textStyle}>{t('common.loading')}</Text> : null}
      {source === null && (configuration || loadFailed) ? <WorkspaceSurface role="support" style={{ gap: 12 }}>
        <Text accessibilityRole="alert" style={textStyle}>{t(loadFailed ? 'contentReport.loadFailed' : 'contentReport.sourceUnavailable')}</Text>
        {loadFailed && onRetry ? <IsleButton label={t('common.retry')} onPress={onRetry} /> : null}
      </WorkspaceSurface> : null}
      {!configuration ? <WorkspaceSurface role="support" style={{ gap: 14 }}>
        <AppIcon name="shield" size={24} color={colors.ui.icon.accentForeground} />
        <Text accessibilityRole="alert" style={textStyle}>{t('contentReport.unavailable')}</Text>
      </WorkspaceSurface> : <WorkspaceSurface role="support" testID="report-recipient" style={{ gap: 10 }}>
        <Text style={headingStyle}>{t('contentReport.recipient', { operator: configuration.operator })}</Text>
        <Text selectable style={captionStyle}>{configuration.endpoint}</Text>
        <Text style={textStyle}>{t('contentReport.scopeSummary')}</Text>
        {status !== 'editing' || details ? <>
          <Text style={captionStyle}>{t('contentReport.disclosure')}</Text>
          <Text selectable style={captionStyle}>{configuration.privacyPolicyUrl}</Text>
        </> : null}
        {status === 'editing' ? <IslePressable accessibilityRole="button" accessibilityLabel={t('contentReport.disclosureDetails')}
          accessibilityState={{ expanded: details }} onPress={() => setDetails(value => !value)}
          style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <AppIcon name={details ? 'collapse' : 'back-next'} size={18} color={colors.textSecondary} />
          <Text style={captionStyle}>{t('contentReport.disclosureDetails')}</Text>
        </IslePressable> : null}
        <IsleButton tone="soft" label={t('contentReport.privacyPolicy')} onPress={() => void openPrivacyPolicy()} disabled={status === 'sending'} />
      </WorkspaceSurface>}
      {error === 'privacyOpenFailed' ? <WorkspaceSurface role="support">
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={textStyle}>{t(`contentReport.errors.${error}`)}</Text>
      </WorkspaceSurface> : null}
      {showEditor ? <>
        <WorkspaceSurface role="reading" style={{ gap: 12, padding: compact ? 14 : 20 }}>
          <Text style={captionStyle}>{t('contentReport.editNotice', { limit: CONTENT_REPORT_EXCERPT_LIMIT })}</Text>
          <IsleInput label={t('contentReport.excerpt')} accessibilityLabel={t('contentReport.excerpt')} value={excerpt}
            onChangeText={value => update({ excerpt: value })} multiline maxLength={CONTENT_REPORT_EXCERPT_LIMIT} textAlignVertical="top" inputStyle={{ minHeight: 160 }} />
          <Text style={captionStyle}>{t('contentReport.characterCount', { count: excerpt.length, limit: CONTENT_REPORT_EXCERPT_LIMIT })}</Text>
        </WorkspaceSurface>
        <View style={{ gap: 12 }}>
          <Text accessibilityRole="header" style={headingStyle}>{t('contentReport.reason')}</Text>
          <View accessibilityRole="radiogroup" accessibilityLabel={t('contentReport.reason')} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {CONTENT_REPORT_REASONS.map(value => <WorkspaceChoice key={value} role="radio" selected={reason === value}
              label={t(`contentReport.reasons.${value}`)} onPress={() => update({ reason: value })}
              style={{ width: width / fontScale < 360 ? '100%' : '48%' }} />)}
          </View>
        </View>
        <IsleInput label={t('contentReport.note')} accessibilityLabel={t('contentReport.note')} value={note}
          onChangeText={value => update({ note: value })} multiline maxLength={CONTENT_REPORT_NOTE_LIMIT} textAlignVertical="top" inputStyle={{ minHeight: 96 }} />
        {actionError}
        <IsleButton label={t('contentReport.review')} tone="primary" disabled={!excerpt.trim()} onPress={review} />
      </> : null}
      {showReview ? <>
        <WorkspaceSurface role="reading" testID="report-review" style={{ gap: 14, padding: compact ? 14 : 20 }}>
          <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={headingStyle}>{t(status === 'received' ? 'contentReport.received' : 'contentReport.preview')}</Text>
          {status === 'received' ? <Text style={textStyle}>{t('contentReport.receivedNotice')}</Text> : null}
          <Text style={textStyle}>{t('contentReport.reason')}: {t(`contentReport.reasons.${report.reason}`)}</Text>
          <Text style={captionStyle}>{t('contentReport.excerpt')}</Text>
          <Text selectable style={textStyle}>{report.excerpt}</Text>
          <Text style={captionStyle}>{t('contentReport.note')}</Text>
          <Text selectable style={textStyle}>{report.note || t('contentReport.noNote')}</Text>
          <IslePressable accessibilityRole="button" accessibilityLabel={t('contentReport.recordDetails')}
            accessibilityState={{ expanded: metadata }} onPress={() => setMetadata(value => !value)}
            style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <AppIcon name={metadata ? 'collapse' : 'back-next'} size={18} color={colors.textSecondary} />
            <Text style={captionStyle}>{t('contentReport.recordDetails')}</Text>
          </IslePressable>
          {metadata ? <Text selectable style={captionStyle}>{t('contentReport.metadata', { version: report.appVersion, id: report.reportId, schema: report.schemaVersion })}</Text> : null}
        </WorkspaceSurface>
        {status !== 'received' ? <>
          <Text style={textStyle}>{t('contentReport.confirmNotice')}</Text>
          {actionError}
          <IsleButton label={t(attempted && status !== 'sending' ? 'contentReport.retry' : 'contentReport.send')} tone="primary" busy={status === 'sending'}
            disabled={status === 'sending'} onPress={() => void submit()} />
          {status === 'sending' ? <IsleButton label={t('contentReport.stopWaiting')} onPress={() => pending.current?.abort()} />
            : <IsleButton label={t('common.edit')} onPress={() => { update({ report: null, status: 'editing' }); setError(null) }} />}
        </> : null}
      </> : null}
      {hasForm && status !== 'received' ? <Text style={captionStyle}>{t('contentReport.leaveNotice')}</Text> : null}
      <IsleButton label={t('common.close')} onPress={close} />
    </ScrollView>
    </KeyboardAvoidingView>
  </ThemeDetailFrame></NavigationLeaveBoundary>
}
