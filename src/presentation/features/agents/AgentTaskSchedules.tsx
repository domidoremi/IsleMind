import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { isTerminalScheduleClaim, type AgentTaskExecutionPlan, type AgentTaskScheduleLatestOccurrence, type AgentTaskScheduleOccurrenceSnapshot,
  type AgentTaskSchedulerClaim } from '@/modules/tasks'
import type { AgentTaskSchedulePort } from './agentTaskSchedulePort'

const PAGE_SIZE = 20
const OPENABLE_STATES = new Set(['accepted', 'running', 'paused', 'awaiting-confirmation', 'succeeded', 'failed', 'cancelled'])
const SCHEDULE_STATES = new Set(['claimed', 'dispatching', 'accepted', 'needs-review'])
type Scope = { port: AgentTaskSchedulePort; conversationId?: string; afterId?: string }
type Page = {
  scope: Scope
  plans: readonly AgentTaskExecutionPlan[]
  latest: ReadonlyMap<string, AgentTaskScheduleLatestOccurrence>
  hasNext: boolean
  loaded: boolean
  loading: boolean
  loadFailed: boolean
  observationFailed: boolean
  changeFailed: boolean
}
type Owner = { scope: Scope; signal: AbortSignal; active: boolean; current(): boolean; refresh(): void
  retry(review: readonly AgentTaskSchedulerClaim[]): void; invalidate(): void }
type Pending = { owner: Owner; id: string }
type PlanCommand = 'toggle' | 'remove' | AgentTaskSchedulerClaim
type PlanReceipt = AgentTaskExecutionPlan | AgentTaskScheduleOccurrenceSnapshot | { removed: string }
function pageFor(page: Page | undefined, scope: Scope): Page {
  return page?.scope === scope ? page : { scope, plans: [], latest: new Map(), hasNext: false,
    loaded: false, loading: true, loadFailed: false, observationFailed: false, changeFailed: false }
}

// Claims reserve a run ID before dispatch, even if preparation never succeeds.
function canOpen(row: AgentTaskScheduleOccurrenceSnapshot) {
  return row.reason === null && OPENABLE_STATES.has(row.claim.state)
}

function needsReview(row: AgentTaskScheduleLatestOccurrence) {
  return row.claim.state === 'needs-review' || row.executionUnconfirmed === true
}

function latestForPlan(plan: AgentTaskExecutionPlan, row?: AgentTaskScheduleLatestOccurrence) {
  if (!row || row.occurrence.planRevision === plan.revision) return row
  // Edits reset the cursor to the first deadline. Only a pause or re-enable
  // can preserve an advanced cursor across revisions without a newer claim.
  if (row.occurrence.planRevision < plan.revision && plan.nextDueAt !== plan.firstDueAt) return row
}

function applyReceipt(page: Page, receipt: PlanReceipt): Page {
  if ('removed' in receipt) {
    const latest = new Map(page.latest)
    latest.delete(receipt.removed)
    return { ...page, plans: page.plans.filter(plan => plan.id !== receipt.removed), latest, changeFailed: false }
  }
  if ('claim' in receipt) {
    const { planId, id, revision } = receipt.claim
    const current = page.latest.get(planId)?.claim
    if (current?.id !== id || current.revision > revision) return page
    return { ...page, latest: new Map(page.latest).set(planId, receipt), changeFailed: false }
  }
  return { ...page, plans: page.plans.map(row => row.id === receipt.id && row.revision <= receipt.revision ? receipt : row),
    changeFailed: false }
}

/** A disposable view of saved intent and persisted observations, never an executor. */
export function AgentTaskSchedules({ port, conversationId, onOpenRun, onOpenSource, disabled = false }: {
  port: AgentTaskSchedulePort
  conversationId?: string
  onOpenRun(id: string): void
  onOpenSource?(conversationId: string): void
  disabled?: boolean
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const dialog = useIsleDialog()
  const [cursor, setCursor] = useState<Scope>()
  const afterId = cursor?.port === port && cursor.conversationId === conversationId ? cursor.afterId : undefined
  const scope = useMemo(() => ({ port, conversationId, afterId }), [port, conversationId, afterId])
  const [page, setPage] = useState<Page>()
  const [pending, setPending] = useState<Pending>()
  const [expandedRequest, setExpandedRequest] = useState<{ scope: Scope; id: string }>()
  const pendingRef = useRef<Pending | undefined>(undefined)
  const ownerRef = useRef<Owner | undefined>(undefined)
  const committed = useRef<{ scope: Scope; disabled: boolean; page: Page } | undefined>(undefined)
  const read = pageFor(page, scope)

  // Fence at commit, before an old focus effect's passive cleanup can run.
  useLayoutEffect(() => {
    committed.current = { scope, disabled, page: read }
    return () => { committed.current = undefined }
  }, [scope, disabled, read])

  useFocusEffect(useCallback(() => {
    if (disabled) return
    const controller = new AbortController()
    let generation = 0, reading = false, again = false, queued = false, recovering = false
    const current = () => owner.active && ownerRef.current === owner
      && committed.current?.scope === scope && !committed.current.disabled
    const update = (patch: Partial<Omit<Page, 'scope'>>) => {
      if (current()) setPage(previous => current() ? { ...pageFor(previous, scope), ...patch } : previous)
    }
    const load = async () => {
      if (!current()) return
      if (reading) { again = true; return }
      reading = true
      update({ loading: true })
      do {
        again = false
        const version = generation
        try {
          const options = { afterId: scope.afterId, limit: PAGE_SIZE + 1, signal: controller.signal }
          const rows = await (scope.conversationId === undefined ? scope.port.listAll(options)
            : scope.port.list({ ...options, conversationId: scope.conversationId }))
          if (!current() || version !== generation) continue
          const plans = rows.slice(0, PAGE_SIZE)
          const snapshots = plans.length ? await scope.port.listLatestOccurrences({
            planIds: plans.map(plan => plan.id), order: 'plan-revision', signal: controller.signal,
          }) : []
          // Plans and their observations replace the page together; partial reads retain old records.
          if (version === generation) update({ plans, latest: new Map(snapshots.map(snapshot => [snapshot.occurrence.planId, snapshot])),
            hasNext: rows.length > PAGE_SIZE, loaded: true, loadFailed: false, changeFailed: false,
            observationFailed: scope.port.observationRecovery?.needed() ?? false })
        } catch { if (version === generation) update({ loadFailed: true }) }
      } while (again && current())
      reading = false
      if (!recovering) update({ loading: false })
    }
    const refresh = () => {
      if (!current() || queued) return
      queued = true
      void Promise.resolve().then(() => {
        queued = false
        if (!current()) return
        generation++
        void load()
      })
    }
    const retry = async (review: readonly AgentTaskSchedulerClaim[]) => {
      if (!current() || reading || recovering) return
      const recovery = scope.port.observationRecovery
      if (!recovery || (!review.length && !recovery.needed())) return refresh()
      // A retry may await an entire tick. Keep commands single-flight, but let
      // subscriptions read each committed result while later plans prepare.
      recovering = true
      update({ loading: true })
      try { await recovery.retry(review, controller.signal) }
      catch {
        if (!reading && !queued) update({ loading: false, loadFailed: true })
        return
      } finally { recovering = false }
      refresh()
    }
    const owner: Owner = { scope, signal: controller.signal, active: true, current, refresh, retry, invalidate: () => { generation++ } }
    ownerRef.current = owner
    void load()
    const markPending = () => {
      if (!current() || !committed.current?.page.loaded) return
      // A read begun before backgrounding cannot clear this hint. The next
      // durable observation replaces it, including any still-unsettled leases.
      generation++
      setPage(previous => {
        if (!current() || previous?.scope !== scope) return previous
        const latest = new Map(previous.latest)
        for (const [id, row] of latest) {
          if (!isTerminalScheduleClaim(row.claim.state)) latest.set(id, { ...row, observationPending: true })
        }
        return { ...previous, latest }
      })
    }
    // Coalesce a notification emitted on return with the retry's final read.
    const unsubscribe = scope.port.subscribe(() => recovering ? Promise.resolve().then(refresh) : refresh(), markPending)
    return () => {
      owner.active = false
      controller.abort()
      unsubscribe()
      if (ownerRef.current === owner) ownerRef.current = undefined
      if (pendingRef.current?.owner === owner) {
        const command = pendingRef.current
        pendingRef.current = undefined
        setPending(previous => previous === command ? undefined : previous)
      }
      setPage(previous => previous?.scope === scope ? { ...previous, loading: false } : previous)
    }
  }, [scope, disabled]))

  const pendingId = pending?.owner.scope === scope && pending.owner.active ? pending.id : undefined
  const changePlan = async (plan: AgentTaskExecutionPlan, action: PlanCommand = 'toggle') => {
    const owner = ownerRef.current
    if (!owner || owner.scope !== scope || !owner.current() || pendingRef.current) return
    const current = committed.current!.page
    if (current.loading || current.loadFailed || current.changeFailed) return
    if (action === 'toggle' && plan.repeat === 'once' && plan.nextDueAt === null) return
    const command = { owner, id: plan.id }
    pendingRef.current = command
    setPending(command)
    try {
      if (action !== 'toggle') {
        const removing = action === 'remove'
        const confirmed = await dialog.confirm({ title: t(removing ? 'agentSchedules.removeTitle' : 'agentSchedules.withdrawTitle'),
          message: removing ? t('agentSchedules.removeMessage') : t('agentSchedules.withdrawMessage', { time: date(plan.firstDueAt, plan.timeZone) }),
          confirmLabel: t(removing ? 'agentSchedules.remove' : 'agentSchedules.withdraw'), cancelLabel: t('common.cancel'), tone: 'danger', signal: owner.signal })
        if (!confirmed || !owner.current() || pendingRef.current !== command) return
      }
      let receipt: PlanReceipt
      if (action === 'remove') {
        await port.remove(plan.id, plan.revision)
        receipt = { removed: plan.id }
      } else receipt = action === 'toggle' ? await port.setEnabled(plan.id, plan.revision, !plan.enabled)
        : await port.withdrawClaimedOnce(action)
      if (owner.current() && pendingRef.current === command) {
        // A read begun before this receipt must not restore the old CAS revision.
        owner.invalidate()
        setPage(previous => owner.current() && previous?.scope === scope ? applyReceipt(previous, receipt) : previous)
        owner.refresh()
      }
    } catch {
      if (owner.current() && pendingRef.current === command) {
        owner.invalidate()
        setPage(previous => owner.current() && previous?.scope === scope ? { ...previous, changeFailed: true } : previous)
      }
    } finally {
      if (pendingRef.current === command) {
        pendingRef.current = undefined
        setPending(previous => previous === command ? undefined : previous)
      }
    }
  }
  const withOwner = (action: () => void) => {
    const owner = ownerRef.current
    if (owner?.scope === scope && owner.current() && !pendingRef.current) action()
  }
  const locale = i18n?.resolvedLanguage ?? i18n?.language
  const date = (timestamp: number, timeZone: string) => new Date(timestamp).toLocaleString(locale, { timeZone })
  const reasonText = (reason: NonNullable<AgentTaskScheduleOccurrenceSnapshot['reason']>) =>
    t(reason === 'preparation-failed' ? 'agentTasks.activityState.notExecuted' : `agentSchedules.reason.${reason}`)
  const caption = [colors.design!.semantic.typography.caption, { color: colors.textSecondary }]
  const commandDisabled = disabled || pendingId !== undefined || read.loading || read.loadFailed || read.changeFailed
  const nextAfterId = read.hasNext ? read.plans.at(-1)?.id : undefined
  const refreshPage = () => ownerRef.current?.retry(read.plans.flatMap(plan => {
    const latest = latestForPlan(plan, read.latest.get(plan.id))
    return latest && needsReview(latest) && !latest.observationPending ? [latest.claim] : []
  }))

  return <View testID="agent-task-schedules-list" style={{ gap: 12, minWidth: 0 }}>
    <View style={styles.commands}>
      <IsleButton compact testID="agent-task-schedules-refresh" label={t('agentTasks.refresh')}
        onPress={() => withOwner(refreshPage)} busy={!disabled && read.loading} disabled={disabled || pendingId !== undefined} />
      {afterId ? <IsleButton compact testID="agent-task-schedules-first" label={t('agentTasks.firstPage')}
        onPress={() => withOwner(() => setCursor({ port, conversationId }))} disabled={disabled || pendingId !== undefined || read.loading} /> : null}
      {nextAfterId ? <IsleButton compact testID="agent-task-schedules-next" label={t('agentTasks.nextPage')}
        onPress={() => withOwner(() => setCursor({ port, conversationId, afterId: nextAfterId }))} disabled={commandDisabled} /> : null}
    </View>
    {!disabled && read.loading ? <Text testID="agent-task-schedules-loading" style={caption}>{t('agentTasks.loading')}</Text> : null}
    {read.loadFailed || read.observationFailed ? <View accessibilityRole="alert" style={{ gap: 4 }}>
      {read.loadFailed ? <Text style={[caption, { color: colors.ui.tone.danger.foreground }]}>{t('agentSchedules.loadFailed')}</Text> : null}
      {read.loaded ? <Text accessibilityLiveRegion="polite" style={caption}>{t('agentSchedules.stale')}</Text> : null}
    </View> : null}
    {read.changeFailed ? <Text accessibilityRole="alert" style={[caption, { color: colors.ui.tone.danger.foreground }]}>{t('agentSchedules.changeFailed')}</Text> : null}
    {read.loaded && !read.plans.length && !read.loadFailed ? <Text style={caption}>{t(afterId ? 'agentSchedules.emptyPage'
      : conversationId === undefined ? 'agentSchedules.emptyAll' : 'agentSchedules.empty')}</Text> : null}
    {read.plans.map(plan => {
      const requestExpanded = expandedRequest?.scope === scope && expandedRequest.id === plan.id
      const latest = latestForPlan(plan, read.latest.get(plan.id))
      const observed = read.latest.get(plan.id)
      const removable = !observed || isTerminalScheduleClaim(observed.claim.state)
      const consumedOnce = plan.repeat === 'once' && plan.nextDueAt === null
      const currentOnce = consumedOnce && plan.enabled && latest?.occurrence.planRevision === plan.revision
        && latest.occurrence.dueAt === plan.firstDueAt
      const withdrawable = currentOnce && latest.claim.state === 'claimed'
      const withdrawn = currentOnce && latest.claim.state === 'cancelled' && latest.reason === 'plan-unavailable'
      // The calendar advances on claim. A pending stop or waiting run still
      // blocks the next occurrence until the original run is settled.
      const onHold = plan.repeat !== 'once' && latest && (latest.cancellationPending || needsReview(latest)
        || latest.claim.state === 'paused' || latest.claim.state === 'awaiting-confirmation')
      const previous = latest?.previousResult
      const history = previous && [t('agentTasks.history'), date(previous.occurrence.dueAt, plan.timeZone),
        t(`agentTasks.status.${previous.claim.state}`), previous.reason && reasonText(previous.reason)].filter(Boolean).join(' · ')
      return <View key={plan.id} testID={`agent-task-schedule-${plan.id}`} style={[styles.row, { borderBottomColor: colors.ui.section.divider }]}>
        <Text numberOfLines={requestExpanded ? undefined : 3} selectable={requestExpanded}
          style={[colors.design!.semantic.typography.label, { color: colors.text }]}>{plan.text}</Text>
        <Text style={caption}>{[t(`agentSchedules.repeat.${plan.repeat}`), plan.analysisOnly ? t('agentSchedules.analysisOnly') : undefined].filter(Boolean).join(' · ')}</Text>
        <Text style={caption}>{t(consumedOnce ? 'agentSchedules.onceConsumed' : plan.enabled ? 'agentSchedules.enabled' : 'agentSchedules.disabled')}</Text>
        {plan.nextDueAt !== null ? <Text style={[caption, onHold ? { color: colors.ui.tone.danger.foreground } : undefined]}>
          {t('agentSchedules.nextDue', { time: date(plan.nextDueAt, plan.timeZone) })}{onHold ? ' · ' + t('agentTasks.status.paused') : null}
        </Text> : null}
        <Text style={caption}>{t('agentSchedules.timeZone', { zone: plan.timeZone })}</Text>
        {latest ? <View testID={`agent-task-schedule-latest-${plan.id}`} style={{ gap: 4 }}>
          <Text style={caption}>{t('agentSchedules.latestOccurrence')}</Text>
          <Text style={caption}>{t('agentSchedules.occurrenceAt', { time: date(latest.occurrence.dueAt, plan.timeZone) })}</Text>
          <Text accessibilityLiveRegion="polite" style={[caption, latest.cancellationPending || latest.executionUnconfirmed || latest.claim.state === 'failed' || latest.reason
            ? { color: colors.ui.tone.danger.foreground } : undefined]}>
            {latest.cancellationPending ? t('agentTasks.cancelling')
              : latest.executionUnconfirmed ? t('agentSchedules.state.needs-review')
              : !port.newRunsEnabled && latest.claim.state === 'claimed' ? t('agentSchedules.state.dispatchSuspended')
              : t(`${SCHEDULE_STATES.has(latest.claim.state) ? 'agentSchedules.state' : 'agentTasks.status'}.${latest.claim.state}`)}
          </Text>
          {latest.reason ? <Text style={caption}>{withdrawn ? t('agentSchedules.withdrawn') : reasonText(latest.reason)}</Text> : null}
          {latest.observationPending && !read.loadFailed && !read.observationFailed
            ? <Text accessibilityLiveRegion="polite" style={caption}>{t('agentSchedules.stale')}</Text> : null}
        </View> : <Text style={caption}>{t('agentSchedules.noOccurrence')}</Text>}
        <View style={styles.commands}>
          {onOpenSource ? <IsleButton compact testID={`agent-task-schedule-source-${plan.id}`} label={t('agentSchedules.openSource')}
            onPress={() => withOwner(() => onOpenSource(plan.conversationId))} disabled={disabled || pendingId !== undefined} /> : null}
          <IsleButton compact multiline testID={`agent-task-schedule-review-${plan.id}`}
            label={t(requestExpanded ? 'agentSchedules.collapseRequest' : 'agentSchedules.expandRequest')}
            accessibilityState={{ expanded: requestExpanded }} disabled={disabled || pendingId !== undefined}
            onPress={() => withOwner(() => setExpandedRequest(previous => previous?.scope === scope && previous.id === plan.id
              ? undefined : { scope, id: plan.id }))} />
          {!consumedOnce ? <IsleButton compact testID={`agent-task-schedule-toggle-${plan.id}`} label={t(plan.enabled ? 'agentSchedules.pause' : 'agentSchedules.enable')}
            onPress={() => { void changePlan(plan) }} busy={pendingId === plan.id} disabled={commandDisabled} /> : null}
          {withdrawable ? <IsleButton compact testID={`agent-task-schedule-withdraw-${plan.id}`} label={t('agentSchedules.withdraw')}
            onPress={() => { void changePlan(plan, latest.claim) }} busy={pendingId === plan.id} disabled={commandDisabled} /> : null}
          {removable ? <IsleButton compact testID={`agent-task-schedule-remove-${plan.id}`} label={t('agentSchedules.remove')}
            onPress={() => { void changePlan(plan, 'remove') }} busy={pendingId === plan.id} disabled={commandDisabled} /> : null}
          {latest && canOpen(latest) ? <IsleButton compact testID={`agent-task-schedule-open-${plan.id}`} label={t('agentTasks.openRun')}
            onPress={() => withOwner(() => onOpenRun(latest.claim.runId))} disabled={disabled || pendingId !== undefined} /> : null}
        </View>
        {previous && history ? canOpen(previous)
          ? <IsleButton compact multiline testID={`agent-task-schedule-open-previous-${plan.id}`} label={history}
            accessibilityLabel={t('agentTasks.openRun') + ' · ' + history} disabled={disabled || pendingId !== undefined}
            onPress={() => withOwner(() => onOpenRun(previous.claim.runId))} />
          : <Text style={caption}>{history}</Text> : null}
      </View>
    })}
  </View>
}

const styles = StyleSheet.create({
  commands: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  row: { gap: 6, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, minWidth: 0 },
})
