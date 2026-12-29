import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleInput, IsleToggle } from '@/components/ui/isle'
import { IsleEmptyState } from '@/components/ui/isle/EmptyState'
import { FeedbackGlyph } from '@/components/ui/FeedbackGlyph'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useActionFeedback } from '@/hooks/useActionFeedback'
import { ActionFeedback } from '@/components/ui/ActionFeedback'
import { writeClipboardText } from '@/presentation/app-shell/clipboardRuntime'
import type { AgentTaskPort } from './agentTaskPort'
import type { AssistantRun, PendingModelOperation } from '@/modules/assistant-runtime'
import { runBudgetTotals, type RunBudgetSnapshot } from '@/modules/assistant-runtime'
import { sanitizeTraceDisplayText, stripPrivateProtocolText } from '@/core'
import { agentConfirmationExpiry, agentConfirmationPreview, agentExecutionNeedsReview, agentRecoveryMode, agentRunDateLabel, agentRunStatusLabelKey, agentRunTone } from './agentRunPresentation'
import { AgentNotice } from './AgentNotice'
import { AgentOperationActivities } from './AgentOperationActivities'
import { AgentTaskEffects } from './AgentTaskEffects'
import { BUILT_IN_CAPABILITY_SERVER_ID } from '@/modules/integrations'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { AgentSection } from './AgentSection'

const PAGE = 6_000
type CommandFeedbackTarget = 'run' | 'confirmation' | 'output' | 'controls' | 'background' | 'steering'

function outputPageBoundary(output: string, offset: number): number {
  const previousCodePoint = output.codePointAt(offset - 1)
  return previousCodePoint !== undefined && previousCodePoint > 0xffff ? offset - 1 : offset
}

export function AgentRunScreen({ runtime, runId, onFreshRun, onOpenRun, onOpenConversation, onOpenDocument, loadWorkspaceEditReview }: {
  runtime: AgentTaskPort; runId: string; onFreshRun(conversationId: string): void; onOpenRun(id: string): void
  onOpenConversation?(conversationId: string, messageId?: string): void
  onOpenDocument?(id: string): void
  loadWorkspaceEditReview?: (pending: Pick<PendingModelOperation, 'operationId' | 'continuationState'>, signal: AbortSignal) => Promise<string | undefined>
}) {
  const { t, i18n } = useTranslation(); const { colors } = useAppTheme()
  const locale = i18n?.resolvedLanguage ?? i18n?.language
  const layout = useWorkspaceLayout()
  const [run, setRun] = useState<AssistantRun>(); const [budget, setBudget] = useState<RunBudgetSnapshot>()
  const [sources, setSources] = useState<Awaited<ReturnType<AgentTaskPort['sources']>>>([])
  const [loading, setLoading] = useState(true); const [failed, setFailed] = useState(false)
  const [detailsFailed, setDetailsFailed] = useState(false)
  const [busy, setBusy] = useState(false); const [feedback, setFeedback] = useState<{ key: string; detail?: string; target: CommandFeedbackTarget }>()
  const [now, setNow] = useState(() => Date.now())
  const [steering, setSteering] = useState(''); const [title, setTitle] = useState(''); const [page, setPage] = useState(0)
  const [savedDocument, setSavedDocument] = useState<{ runId: string; id: string; title: string; output: string }>()
  const [inputDocument, setInputDocument] = useState<{ id: string; title?: string; failed?: boolean }>()
  const [documentReadRevision, setDocumentReadRevision] = useState(0)
  const [background, setBackground] = useState(false)
  const refresh = useRef<(() => void) | undefined>(undefined)
  const latestSequence = useRef(-1)
  const locked = useRef<{ recheck: boolean } | undefined>(undefined); const lifetime = useRef(0)
  useEffect(() => () => { locked.current = undefined }, [])
  const loadedRunId = useRef<string | undefined>(undefined)
  const cancelling = run?.cancellationRequestedAt !== undefined
  const pending = run?.id === runId && !cancelling && run.status === 'awaiting-confirmation' ? run.pendingModelOperation : undefined
  const fileEdit = pending?.operationId === `builtin:${BUILT_IN_CAPABILITY_SERVER_ID}:edit_file`
  // Refreshes can replace the run object without changing the proposal being reviewed.
  const fileReviewScope = useMemo(() => fileEdit && pending ? { pending, load: loadWorkspaceEditReview } : undefined,
    [fileEdit, pending?.continuationToken, pending?.continuationDigest, loadWorkspaceEditReview])
  const [fileReviewAttempt, setFileReviewAttempt] = useState(0)
  const [fileReview, setFileReview] = useState<{ scope: NonNullable<typeof fileReviewScope>; attempt: number; diff?: string }>()
  useEffect(() => {
    if (!fileReviewScope) return
    const controller = new AbortController()
    async function read(scope: NonNullable<typeof fileReviewScope>) {
      let diff: string | undefined
      try { diff = await scope.load?.(scope.pending, controller.signal) } catch { /* Report an unavailable preview below. */ }
      if (!controller.signal.aborted) setFileReview({ scope, attempt: fileReviewAttempt, diff })
    }
    void read(fileReviewScope)
    return () => controller.abort()
  }, [fileReviewScope, fileReviewAttempt])
  const currentFileReview = fileReview?.scope === fileReviewScope ? fileReview : undefined
  const fileReviewLoading = currentFileReview?.attempt !== fileReviewAttempt
  const fileReviewDiff = fileReviewLoading ? undefined : currentFileReview?.diff
  useFocusEffect(useCallback(() => {
    const epoch = ++lifetime.current
    let readAttempt = 0; let awaitingSnapshot = false
    const accept = (value: AssistantRun | undefined) => {
      awaitingSnapshot = false
      latestSequence.current = value?.journalSequence ?? -1
      setRun(value); setBackground(runtime.backgroundEnabled(runId))
      setFailed(false); setLoading(false)
    }
    let reading = false; let again = false
    const loadDetails = async () => {
      if (reading) { again = true; return }
      reading = true
      do {
        again = false
        const [nextBudget, nextSources] = await Promise.allSettled([runtime.budget(runId), runtime.sources(runId)])
        if (epoch !== lifetime.current) return
        if (nextBudget.status === 'fulfilled') setBudget(nextBudget.value)
        if (nextSources.status === 'fulfilled') setSources(nextSources.value)
        setDetailsFailed(nextBudget.status === 'rejected' || nextSources.status === 'rejected')
      } while (again)
      reading = false
    }
    if (loadedRunId.current !== runId) {
      loadedRunId.current = runId
      latestSequence.current = -1
      locked.current = undefined; setBusy(false)
      setRun(undefined); setBudget(undefined); setSources([]); setPage(0)
      setFailed(false); setDetailsFailed(false)
      setSteering(''); setTitle(''); setSavedDocument(undefined); setInputDocument(undefined); setFeedback(undefined)
    }
    const unsubscribe = runtime.subscribe(({ run: value, journalEntry }) => {
      if (epoch !== lifetime.current || value.id !== runId || value.journalSequence < latestSequence.current) return
      if (awaitingSnapshot && value.journalSequence === latestSequence.current) return
      accept(value)
      // Token events carry the current output snapshot. They must not trigger
      // database reads for every fragment; only usage/citation/lifecycle do.
      if (journalEntry.type === 'stream.event' && !['usage', 'citation'].includes(String(journalEntry.data?.eventType))) return
      void loadDetails()
    })
    refresh.current = () => {
      setDocumentReadRevision(value => value + 1)
      const attempt = ++readAttempt
      awaitingSnapshot = true
      setLoading(true)
      const readFailed = () => {
        if (epoch === lifetime.current && attempt === readAttempt && awaitingSnapshot) { setFailed(true); setLoading(false) }
      }
      void runtime.get(runId).then(value => {
        if (epoch !== lifetime.current || attempt !== readAttempt) return
        // Compare journal positions, not arrival order: an in-flight read can
        // contain a terminal entry newer than an intermediate projection.
        if (!awaitingSnapshot && (!value || value.journalSequence <= latestSequence.current)) return
        if (value && value.journalSequence < latestSequence.current) return readFailed()
        accept(value)
      }).catch(readFailed)
      void loadDetails()
    }
    const unsubscribeChecks = runtime.subscribeExecutionCheck(id => {
      if (epoch !== lifetime.current || id !== runId) return
      // A local command can lose its receipt and signal the same check. Read
      // once after it settles, never replay the command or the original run.
      if (locked.current) locked.current.recheck = true
      else refresh.current?.()
    })
    // Notification navigation does only reads, after the app's bootstrap recovery barrier.
    refresh.current()
    return () => { ++lifetime.current; refresh.current = undefined; unsubscribe(); unsubscribeChecks() }
  }, [runtime, runId]))
  const snapshotId = run?.id === runId && run.agentDefinition && !run.parentRunId ? run.contextSnapshotId : undefined
  const sourceId = run?.conversationId
  useEffect(() => {
    if (!snapshotId || !sourceId || !runtime.inputDocumentTitle) return
    let current = true
    void runtime.inputDocumentTitle(snapshotId, sourceId).then(title => {
      if (current) setInputDocument({ id: snapshotId, title })
    }, () => { if (current) setInputDocument({ id: snapshotId, failed: true }) })
    return () => { current = false }
  }, [runtime, snapshotId, sourceId, documentReadRevision])
  // A visible confirmation deadline must not rely on a stale first render.
  const pendingRequestedAt = run?.pendingModelOperation?.requestedAt
  useEffect(() => {
    if (pendingRequestedAt === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [pendingRequestedAt])
  const typography = colors.design!.semantic.typography
  const body = [typography.body, { color: colors.textSecondary }]
  const row = { flexDirection: 'row' as const, flexWrap: 'wrap' as const, gap: 8 }
  async function command<T,>(work: () => Promise<T>, success?: string, target: CommandFeedbackTarget = 'run', onSuccess?: (result: T) => void) {
    if (locked.current) return
    const token = { recheck: false }
    locked.current = token; setBusy(true); setFeedback(undefined)
    try {
      const result = await work()
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
        const error = 'error' in result && result.error && typeof result.error === 'object' && 'message' in result.error ? result.error.message : undefined
        throw new Error(typeof error === 'string' ? error : 'Command rejected')
      }
      // A covered route still owns this result; a different run or unmount does not.
      if (locked.current === token) {
        onSuccess?.(result)
        setBackground(runtime.backgroundEnabled(runId))
        if (success) setFeedback({ key: success, target })
      }
    } catch (error) {
      // The facade message explains which guard refused the command; nothing is retried automatically.
      if (locked.current === token) {
        setFeedback({ key: 'failed', target, detail: error instanceof Error ? sanitizeTraceDisplayText(error.message, 400) : undefined })
        // A failed receipt can follow a durable transition without a projection.
        if (target === 'controls' || target === 'confirmation') token.recheck = true
      }
    } finally {
      // A result from a previously displayed run cannot unlock its successor.
      if (locked.current === token) {
        locked.current = undefined; setBusy(false)
        if (token.recheck) refresh.current?.()
      }
    }
  }
  const legacy = !!run && !run.engineVersion
  const agentOwned = !!run?.agentDefinition
  const terminal = !!run && ['succeeded', 'failed', 'cancelled'].includes(run.status)
  const preview = run ? agentConfirmationPreview(run) : undefined
  const expiry = run ? agentConfirmationExpiry(run, now) : undefined
  const recovery = run ? agentRecoveryMode(run) : undefined
  const totals = budget ? runBudgetTotals(budget, Date.now()) : undefined
  const rawOutput = run?.result?.outputText ?? run?.checkpoint?.outputText ?? ''
  const output = useMemo(() => stripPrivateProtocolText(rawOutput), [rawOutput])
  const copyIdentity = useMemo(() => ({ runtime, runId, output }), [runtime, runId, output])
  const outputCopy = useActionFeedback(copyIdentity)
  const lastOutputPage = Math.max(0, Math.ceil(output.length / PAGE) - 1)
  useEffect(() => {
    setPage(current => Math.min(current, lastOutputPage))
  }, [lastOutputPage])
  const hasOutput = Boolean(output.trim())
  const isPartialOutput = run?.status === 'failed' || run?.status === 'cancelled'
  const canSaveOutput = (isPartialOutput || run?.status === 'succeeded' && run.result !== undefined) && hasOutput
  const savedOutput = savedDocument?.runId === runId && savedDocument.title === title.trim() && savedDocument.output === output ? savedDocument : undefined
  const controlsAvailable = !!run && !legacy && !terminal && !run.parentRunId
  const executionUnconfirmed = !!run && agentExecutionNeedsReview(run, runtime.hasUnconfirmedExecution)
  const canAdjust = controlsAvailable && !executionUnconfirmed
  const canSteer = canAdjust && !cancelling && !run?.pendingModelOperation && !run?.lifecycleCheckpoint?.summaryRecovery
    && (run?.status === 'running' ? runtime.canSteerLiveRun(runId) : recovery === 'resumable')
  const phase = !legacy && !cancelling && run?.status === 'running' ? run.lifecycleCheckpoint?.phase : undefined
  const waiting = !terminal && !cancelling ? run?.lifecycleCheckpoint?.steering?.length : 0
  const needsConversation = !agentOwned && !!run && ['paused', 'awaiting-confirmation'].includes(run.status)
  const openConversation = run && onOpenConversation ? <IsleButton testID="agent-run-open-chat"
    label={t(needsConversation && run.responseMessageId ? 'taskExperience.continueInConversation' : 'taskExperience.openConversation')}
    tone={needsConversation ? 'primary' : 'soft'}
    onPress={() => onOpenConversation(run.conversationId, run.responseMessageId)} /> : null
  const needsCurrentRun = busy || loading || failed
  const refreshRun = <IsleButton label={t('agentTasks.refresh')} onPress={() => refresh.current?.()} busy={loading} disabled={busy || loading} />
  const offset = Math.min(page, lastOutputPage) * PAGE
  const outputPage = output.slice(outputPageBoundary(output, offset), outputPageBoundary(output, offset + PAGE))
  const feedbackTarget = feedback?.target === 'confirmation' && (!controlsAvailable || !pending)
    || feedback?.target === 'output' && !hasOutput
    || feedback?.target === 'controls' && !controlsAvailable
    || (feedback?.target === 'background' || feedback?.target === 'steering') && !canAdjust ? 'run' : feedback?.target
  const feedbackDetail = feedback?.detail ? <Text selectable accessibilityLiveRegion="polite" style={body}>{feedback.detail}</Text> : null
  const feedbackNotice = feedback ? ['controls', 'background', 'steering'].includes(feedbackTarget ?? '') ? <View
    accessibilityRole={feedback.key === 'failed' ? 'alert' : 'summary'} accessibilityLiveRegion="polite" style={{ gap: 8 }}>
    <Text style={[body, feedback.key === 'failed' && { color: colors.ui.tone.danger.foreground }]}>{t(`agentTasks.${feedback.key}`)}</Text>
    {feedbackDetail}
  </View> : <AgentNotice tone={feedback.key === 'failed' ? 'danger' : 'mint'} alert={feedback.key === 'failed'}
    label={t(feedback.key === 'failed' ? 'agentTasks.commandRefused' : 'agentTasks.commandDone')} body={t(`agentTasks.${feedback.key}`)}>
    {feedbackDetail}
  </AgentNotice> : null
  return <ScrollView testID="agent-run-detail" keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ flexGrow: 1, width: '100%', alignSelf: 'center', maxWidth: Math.min(layout.maxWidth, 960), padding: layout.gutter, paddingBottom: 32, gap: 20 }}>
    {loading ? <View accessibilityState={{ busy: true }} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <FeedbackGlyph phase="pending" label={t('agentTasks.loading')} />
      <Text style={body}>{t('agentTasks.loading')}</Text>
    </View> : null}
    {failed ? <View style={{ gap: 8, alignItems: 'flex-start' }}>
      <Text accessibilityRole="alert" style={body}>{t('agentTasks.failed')}</Text>
      {refreshRun}
    </View> : null}
    {!failed && run && detailsFailed ? <View style={{ gap: 8, alignItems: 'flex-start' }}>
      <Text accessibilityRole="alert" style={body}>{t('agentTasks.detailsLoadFailed')}</Text>
      {refreshRun}
    </View> : null}
    {!loading && !run && !failed ? <IsleEmptyState title={t('agentTasks.missing')} description={t('livelyUi.agentRunMissingHint')} icon="workflow" /> : null}
    {feedbackTarget === 'run' ? feedbackNotice : null}
    {run ? <>
      <AgentNotice testID="agent-run-status" tone={legacy ? 'default' : executionUnconfirmed ? 'amber' : agentRunTone(run)}
        pending={run.status === 'running' && !cancelling && !executionUnconfirmed}
        label={t(agentRunStatusLabelKey(run, executionUnconfirmed))}
        body={executionUnconfirmed ? t('agentTasks.executionUnconfirmed') : undefined}
        title={run.agentDefinition?.name ?? t(run.taskKind ? `agentTasks.kind.${run.taskKind}` : 'taskExperience.conversationRun')}>
        {executionUnconfirmed && !failed && !detailsFailed ? <View style={row}>{refreshRun}</View> : null}
        {phase === 'provider' || phase === 'operation' ? <Text style={body}>{t(`taskExperience.progress.${phase}`)}</Text> : null}
        {waiting ? <Text accessibilityLiveRegion="polite" style={body}>{t('taskExperience.waiting', { count: waiting })}</Text> : null}
        {/* Only resumable runs may invite the user to continue after a restart. */}
        {run.lifecycleCheckpoint?.waitingReason && !(recovery !== 'resumable' && run.lifecycleCheckpoint.waitingReason === 'process_restart')
          ? <Text accessibilityLiveRegion="polite" style={body}>{t(`agentTasks.reason.${run.lifecycleCheckpoint.waitingReason}`)}</Text> : null}
      </AgentNotice>
      {(run.status !== 'running' || cancelling) && run.lifecycleCheckpoint?.effectCertainty === 'uncertain' || recovery === 'reconciliation' ? <AgentNotice testID="agent-run-recovery" tone="amber" alert
        label={t('agentTasks.needsReview')} title={t('agentTasks.recoveryTitle')} body={t('agentTasks.uncertain')}>
        {recovery === 'reconciliation' && !legacy && !run.parentRunId ? <Text style={body}>{t('agentTasks.recoveryReconcile')}</Text> : null}
      </AgentNotice> : null}
      {run.failure ? <AgentNotice testID="agent-run-error" tone="danger" alert label={t('agentTasks.runError')} body={t('agentTasks.runErrorHint')}>
        <Text selectable style={body}>{sanitizeTraceDisplayText(run.failure.message, 2400)}</Text>
      </AgentNotice> : null}
      {needsConversation ? <View style={row}>{openConversation}</View> : null}
      {controlsAvailable ? <>
        {pending ? <AgentNotice testID="agent-run-confirmation" tone={expiry?.expired ? 'danger' : 'amber'}
          label={t(expiry?.expired ? 'agentTasks.confirmationExpired' : 'agentTasks.status.awaiting-confirmation')} title={t('agentTasks.confirmation')}
          body={t('agentTasks.confirmationScope')}>
          {expiry ? <Text accessibilityLiveRegion="polite" style={body}>{expiry.expired ? t('agentTasks.confirmationExpiredHint')
            : t('agentTasks.confirmationExpires', { time: new Date(expiry.expiresAt).toLocaleTimeString(locale) })}</Text> : null}
          {preview ? <>
            <Text selectable style={[typography.label, { color: colors.text }]}>{preview.operation}</Text>
            {preview.total ? <Text style={body}>{t('agentTasks.queuePosition', { position: preview.position, total: preview.total })}</Text> : null}
            <Text style={body}>{t('agentTasks.operationInput')}</Text>
            {fileEdit ? <>
              {fileReviewDiff ? <Text selectable style={body}>{fileReviewDiff}</Text>
                : fileReviewLoading ? <Text accessibilityLiveRegion="polite" style={body}>{t('common.loading')}</Text>
                  : <Text accessibilityRole="alert" style={body}>{t('chat.workspacePreviewUnavailable')}</Text>}
              {currentFileReview && !currentFileReview.diff && fileReviewScope?.load ? <View style={row}>
                <IsleButton label={t('common.retry')} busy={fileReviewLoading} disabled={fileReviewLoading || busy}
                  onPress={() => setFileReviewAttempt(attempt => attempt + 1)} />
              </View> : null}
            </> : <Text selectable style={body}>{preview.parameters}</Text>}
          </> : <Text style={body}>{t('agentTasks.unavailablePreview')}</Text>}
          {feedbackTarget === 'confirmation' ? feedbackNotice : null}
          {agentOwned ? <View style={row}>{[false, true].map((approved) => <IsleButton key={String(approved)}
            label={t(approved ? expiry?.expired ? 'agentTasks.returnExpired' : 'agentTasks.approve' : 'agentTasks.decline')}
            tone={approved && !expiry?.expired ? 'primary' : 'soft'}
            disabled={needsCurrentRun || approved && (!preview || fileEdit && !fileReviewDiff)} onPress={() => {
              // An expired approval is converted by the Harness into a not-executed receipt.
              void command(() => runtime.approve(runId, approved, { continuationToken: pending.continuationToken, continuationDigest: pending.continuationDigest }), undefined, 'confirmation')
            }} />)}</View> : <Text style={body}>{t('taskExperience.confirmInConversation')}</Text>}
        </AgentNotice> : null}
        {feedbackTarget === 'controls' ? feedbackNotice : null}
        <View style={row}>
          {run.status === 'running' && !cancelling && !executionUnconfirmed ? <IsleButton label={t('agentTasks.pause')} disabled={busy} onPress={() => { void command(() => runtime.pause(runId), undefined, 'controls') }} /> : null}
          {recovery === 'resumable' && agentOwned && !cancelling ? <IsleButton label={t('agentTasks.resume')} disabled={needsCurrentRun}
            onPress={() => { void command(() => runtime.resume(runId, run.journalSequence), undefined, 'controls') }} /> : null}
          <IsleButton label={t('agentTasks.cancel')} disabled={busy} onPress={() => { void command(() => runtime.cancel(runId), undefined, 'controls') }} />
        </View>
        {canAdjust ? <AgentSection title={t('taskExperience.adjustExecution')} testID="agent-run-adjust"
          collapsedFeedback={feedbackTarget === 'background' || feedbackTarget === 'steering' ? feedbackNotice : null}>
          {feedbackTarget === 'background' || feedbackTarget === 'steering' && !canSteer ? feedbackNotice : null}
          <IsleToggle title={t('agentTasks.background')} description={t('agentTasks.backgroundHint')} active={background} disabled={needsCurrentRun}
            onPress={() => { void command(() => runtime.setBackground(runId, !background), undefined, 'background') }} />
        {canSteer ? <>
          <IsleInput label={t('agentTasks.steer')} accessibilityLabel={t('agentTasks.steer')} value={steering} onChangeText={setSteering} maxLength={8_000} multiline editable={!busy} />
          {feedbackTarget === 'steering' ? feedbackNotice : null}
          <IsleButton label={t('agentTasks.sendSteering')} disabled={needsCurrentRun || !steering.trim()} onPress={() => {
            void command(() => runtime.steer(runId, steering), 'steered', 'steering', () => setSteering(''))
          }} />
        </> : null}
        </AgentSection> : null}
      </> : null}
      {hasOutput ? <WorkspaceSurface role="reading" testID="agent-run-output" style={{ gap: 12 }}>
        <View style={[row, { alignItems: 'center', justifyContent: 'space-between' }]}>
          <Text style={[typography.label, { color: colors.text }]}>{t('agentTasks.output')}</Text>
          <IsleButton key={runId} compact testID="agent-run-copy-output" label={t(outputCopy.phase === 'success' ? 'common.copied' : 'agentTasks.copyOutput')}
            busy={outputCopy.phase === 'pending'} disabled={outputCopy.phase === 'pending'} onPress={() => {
              if (refresh.current && run.id === runId) void outputCopy.run(() => writeClipboardText(output))
            }} />
        </View>
        {isPartialOutput || !canSaveOutput ? <Text style={body}>{t(isPartialOutput ? 'agentTasks.partialOutputSaveHint' : 'agentTasks.partialOutputHint')}</Text> : null}
        <ActionFeedback phase={outputCopy.phase} successLabel={t('common.copied')} errorLabel={t('chat.clipboardUnavailable')} />
        <Text selectable style={[typography.body, { color: colors.text }]}>{outputPage}</Text>
        {offset > 0 || offset + PAGE < output.length ? <View style={row}>
          {offset > 0 ? <IsleButton label={t('agentTasks.previousPage')} onPress={() => setPage((n) => Math.max(0, n - 1))} /> : null}
          {offset + PAGE < output.length ? <IsleButton label={t('agentTasks.nextPage')} onPress={() => setPage((n) => n + 1)} /> : null}
        </View> : null}
        {!canSaveOutput && feedbackTarget === 'output' ? feedbackNotice : null}
        {canSaveOutput ? <AgentSection key={run.id} title={t(isPartialOutput ? 'agentTasks.savePartialDocument' : 'agentTasks.saveDocument')} testID="agent-run-save"
          collapsedFeedback={feedbackTarget === 'output' ? feedbackNotice : null}>
          <IsleInput label={t('agentTasks.documentTitle')} accessibilityLabel={t('agentTasks.documentTitle')} value={title} onChangeText={setTitle} maxLength={200} editable={!busy} />
          {feedbackTarget === 'output' ? feedbackNotice : null}
          <IsleButton label={t('common.save')} disabled={busy || !title.trim() || !!savedOutput} onPress={() => {
            if (!refresh.current || loadedRunId.current !== runId || savedOutput || !title.trim()) return
            void command(() => runtime.saveDocument(runId, title), 'saved', 'output', document => {
              setSavedDocument({ runId, id: document.id, title: title.trim(), output })
            })
          }} />
        </AgentSection> : null}
        {savedOutput && onOpenDocument ? <IsleButton testID="agent-run-open-document" label={t('agentTasks.openDocument')} onPress={() => {
          if (refresh.current && loadedRunId.current === runId) onOpenDocument(savedOutput.id)
        }} /> : null}
      </WorkspaceSurface> : null}
      <View style={row}>
        {!needsConversation ? openConversation : null}
        <IsleButton label={t('agentTasks.newRun')} onPress={() => onFreshRun(run.conversationId)} disabled={busy} />
      </View>
      <AgentOperationActivities key={run.id} runtime={runtime} run={run} executionUnconfirmed={executionUnconfirmed} />
      <AgentTaskEffects key={`effects:${run.id}`} runtime={runtime} runId={run.id} />
      {sources.length ? <AgentSection title={t('agentTasks.sources')} testID="agent-run-sources"
        summary={t('taskExperience.sourceCount', { count: sources.length })}>
        {sources.map(source => <Text key={source.citationId} selectable style={body}>
          {`[${source.citationId}] ${source.title ?? ''}${source.url ? `\n${source.url}` : ''}`}
        </Text>)}
      </AgentSection> : null}
      {run.parentRunId ? <IsleButton label={t('agentTasks.parent')} onPress={() => onOpenRun(run.parentRunId!)} /> : null}
      {run.delegation?.children.length ? <AgentSection title={t('agentTasks.children')} testID="agent-run-children"
        summary={t('taskExperience.childCount', { count: run.delegation.children.length })}>
        {run.delegation.children.map(child => <IsleButton key={child.runId} label={`${t(`taskExperience.${child.role}`)} · ${child.agentId}`}
          onPress={() => onOpenRun(child.runId)} />)}
      </AgentSection> : null}
      <AgentSection title={t('taskExperience.executionDetails')} testID="agent-run-metadata">
        <Text selectable style={body}>{run.id}</Text>
        <Text style={body}>{agentRunDateLabel(run.createdAt, locale)}</Text>
        <Text selectable style={body}>{run.providerId} · {run.model}</Text>
        {inputDocument && inputDocument.id === snapshotId && (inputDocument.failed || inputDocument.title) ? <Text style={body}>
          {inputDocument.failed ? t('taskScope.inputUnavailable') : t('taskScope.inputDocument', { title: inputDocument.title })}
        </Text> : null}
        {run.failure?.code ? <Text selectable style={body}>{sanitizeTraceDisplayText(run.failure.code, 120)}</Text> : null}
        {totals && budget ? <WorkspaceSurface role="support" style={{ gap: 8 }}>
          <Text style={body}>{t('agentTasks.budget', { models: totals.modelRequests, modelLimit: budget.limits.modelRequests,
            tools: totals.tools, toolLimit: budget.limits.tools, tokens: totals.chargedTokens, tokenLimit: budget.limits.tokens })}</Text>
          <Text style={body}>{t('agentTasks.usage', { actual: totals.actualTokens, estimated: totals.estimatedTokens, reserved: totals.reservedTokens,
            minutes: Math.ceil(totals.activeMs / 60_000), limit: Math.ceil(budget.limits.activeMs / 60_000) })}</Text>
          <Text style={body}>{t('agentTasks.priceUnknown')}</Text>
        </WorkspaceSurface> : null}
        {!executionUnconfirmed && !failed && !detailsFailed ? <View style={row}>{refreshRun}</View> : null}
      </AgentSection>
    </> : null}
  </ScrollView>
}
