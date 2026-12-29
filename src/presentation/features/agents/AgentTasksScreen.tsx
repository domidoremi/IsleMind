import { useRef, type ComponentType, type RefObject } from 'react'
import { Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { FlatList } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { FeedbackAnnouncement } from '@/components/ui/FeedbackGlyph'
import { useTranslation } from 'react-i18next'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IsleInput, IslePressable, IsleSelect, IsleToggle } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { AgentTaskPort } from './agentTaskPort'
import type { AgentTaskSchedulePort } from './agentTaskSchedulePort'
import { resolveAgentTaskScope, type AgentTaskDocument, type AssistantRunSummary } from '@/modules/assistant-runtime'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { WORKSPACE_LIST_MAX_WIDTH } from '@/presentation/layout/workspaceLayout'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { AgentTaskListItem } from './AgentTaskListItem'
import { agentExecutionNeedsReview } from './agentRunPresentation'
import { AgentTaskPlans } from './AgentTaskPlans'
import { AGENT_TASK_FILTERS, filterAgentTaskPage } from './agentTaskListPresentation'
import { useAgentTaskLaunch } from './useAgentTaskLaunch'
import { useAgentTaskBrowse } from './useAgentTaskBrowse'
import { AgentSection } from './AgentSection'
import { AgentTaskSchedules } from './AgentTaskSchedules'
import { parseAgentTaskScheduleLocalTime } from './agentTaskScheduleTime'

export type AgentTaskSource = { phase: 'loading' | 'missing' | 'failed' } | { phase: 'ready'; title: string }

/** Task commands are injected; this screen never owns an executor or a polling loop. */
export function AgentTasksScreen({ runtime, scheduling, conversationId, source, pageHeadingRef, DocumentPicker, onRetrySource, onNewTask, onOpenRun, onOpenScheduleSource, onManageAgents, onOpenConversation, onOpenDesktop }: {
  runtime: AgentTaskPort; conversationId?: string; source?: AgentTaskSource; onRetrySource?(): void; onNewTask?(): void;
  scheduling?: AgentTaskSchedulePort;
  onOpenScheduleSource?(conversationId: string): void;
  DocumentPicker?: ComponentType<{ onClose(): void; onSelectRevision(document: AgentTaskDocument): void }>;
  pageHeadingRef?: RefObject<View | null>;
  onOpenRun(id: string): void; onManageAgents(): void; onOpenConversation?(): void; onOpenDesktop?(): void
}) {
  const { t } = useTranslation(); const { colors } = useAppTheme()
  const layout = useWorkspaceLayout()
  const launch = useAgentTaskLaunch(runtime, conversationId, onOpenRun)
  const { agentId, text, taskKind, background, document, analysisOnly } = launch.draft
  const { busy, acceptAgents } = launch
  const browse = useAgentTaskBrowse(runtime, conversationId, acceptAgents)
  const { agents, nextAgentPageAfter, runs, nextHistoryPageBefore, catalogLoading, catalogError, historyLoading, historyError } = browse
  const { pageAfter, before, query, filter } = browse.state
  const list = useRef<FlatList<AssistantRunSummary>>(null)
  const typography = colors.design!.semantic.typography
  const body = [typography.body, { color: colors.textSecondary }]
  const sourceReady = !source || source.phase === 'ready'
  const selectedAgent = agents.find(agent => agent.id === agentId)
  const scope = selectedAgent && resolveAgentTaskScope(selectedAgent, launch.draft)
  const refreshing = catalogLoading || historyLoading
  const canStart = sourceReady && !busy && !catalogLoading && !catalogError && !!selectedAgent && !scope?.blocked && !!text.trim()
  const canSchedule = canStart && !document && !analysisOnly
  const scheduledDueAt = parseAgentTaskScheduleLocalTime(launch.draft.scheduleTime, Date.now())
  const scheduleRetryable = sourceReady && !busy && launch.scheduleRetryable
  const savedMessage = launch.scheduledPlanId
    ? t(scheduling?.newRunsEnabled ? 'agentSchedules.created' : 'agentSchedules.savedWhileSuspended') : undefined
  const scheduleFeedback = launch.scheduleUnconfirmed || launch.scheduleNotSaved || launch.scheduleRetired
    ? <Text accessibilityRole="alert" style={body}>{t(launch.scheduleRetired ? 'agentSchedules.retired'
      : launch.scheduleNotSaved ? 'agentSchedules.notSaved' : 'agentSchedules.unconfirmed')}</Text>
    : undefined
  const scheduleTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const createSchedule = () => {
    if (!scheduling || !sourceReady || busy) return
    if (launch.scheduleRetryable) { void launch.retrySchedule(scheduling); return }
    const firstDueAt = parseAgentTaskScheduleLocalTime(launch.draft.scheduleTime, Date.now())
    if (!canSchedule || !selectedAgent || firstDueAt === null) {
      if (firstDueAt === null) launch.change({ scheduleTime: launch.draft.scheduleTime })
      return
    }
    void launch.schedule(scheduling, selectedAgent, { firstDueAt, repeat: launch.draft.scheduleRepeat,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, analysisOnly: launch.draft.scheduleAnalysisOnly })
  }
  const sourceTitle = source?.phase === 'ready' ? source.title.trim() || t('conversation.untitled') : undefined
  const unconfirmed = new Set(runs.filter(run => agentExecutionNeedsReview(run, runtime.hasUnconfirmedExecution)).map(run => run.id))
  const visibleRuns = filterAgentTaskPage(runs, filter, query, unconfirmed)
  const emptyMessage = t(runs.length || before || filter !== 'all' ? 'taskExperience.noMatches' : 'agentTasks.empty')
  const resultMessage = historyLoading || historyError ? undefined : visibleRuns.length
    ? t('taskExperience.pageCount', { shown: visibleRuns.length, count: runs.length }) : emptyMessage
  const showSearch = runs.length > 0 || !!before || !!query || filter !== 'all'
  const changePage = (event: GestureResponderEvent, cursor?: NonNullable<typeof before>) => {
    if (Platform.OS === 'web' && pageHeadingRef?.current) {
      const button = event.currentTarget as unknown as HTMLElement | null
      // The new page removes its paging buttons while loading. Move focus before that commit.
      if (button && button.ownerDocument.activeElement === button) {
        (pageHeadingRef.current as unknown as HTMLElement).focus({ preventScroll: true })
      }
    }
    browse.change({ before: cursor })
    list.current?.scrollToOffset({ offset: 0, animated: false })
  }
  return <><FlatList ref={list} testID="agent-task-list" data={visibleRuns} keyExtractor={run => run.id}
    initialNumToRender={12} maxToRenderPerBatch={12} windowSize={7} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ flexGrow: 1, width: '100%', alignSelf: 'center', maxWidth: WORKSPACE_LIST_MAX_WIDTH, paddingHorizontal: layout.gutter, paddingBottom: 24 }}
    ListHeaderComponent={<View style={{ gap: 8, paddingBottom: 8 }}>
    <FeedbackAnnouncement message={resultMessage} testID="agent-task-result-announcement" />
    <View style={styles.commands}>
      {onNewTask && !conversationId ? <IsleButton compact testID="agent-tasks-new" label={t('taskExperience.newTask')}
        tone="primary" icon={color => <AppIcon name="add" size={16} color={color} />} onPress={onNewTask} /> : null}
      {onOpenDesktop ? <IsleButton compact label={t('desktopAgent.title')} onPress={onOpenDesktop} /> : null}
      <View style={{ flex: 1 }} />
      <IslePressable accessibilityRole="button" accessibilityLabel={t('agentTasks.refresh')}
        accessibilityState={{ busy: refreshing, disabled: busy || refreshing }} disabled={busy || refreshing}
        onPress={() => { launch.refresh(); browse.refresh() }} style={styles.iconAction}>
        <AppIcon name="refresh" size={18} color={colors.textSecondary} />
      </IslePressable>
    </View>
    {conversationId ? <View testID="agent-task-compose" style={{ gap: 8, paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.ui.section.divider }}>
      <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('taskExperience.newTask')}</Text>
      {sourceTitle ? <Text testID="agent-task-source-title" style={body}>{t('taskExperience.sourceTitle', { title: sourceTitle })}</Text>
        : source?.phase === 'loading' ? <Text accessibilityLiveRegion="polite" style={body}>{t('agentTasks.loading')}</Text>
          : !sourceReady ? <View style={{ alignItems: 'flex-start', gap: 6 }}>
            <Text accessibilityRole="alert" style={body}>{t(source?.phase === 'missing' ? 'taskExperience.sourceMissing' : 'taskExperience.sourceReadFailed')}</Text>
            {source?.phase === 'failed' && onRetrySource ? <IsleButton compact label={t('common.retry')} onPress={onRetrySource} /> : null}
          </View> : null}
      {catalogError ? <Text accessibilityRole="alert" style={body}>{t('agentTasks.catalogLoadFailed')}</Text> : null}
      {catalogLoading ? <Text style={body}>{t('agentTasks.loading')}</Text> : agents.length ? <IsleSelect value={selectedAgent?.id} testID="agent-task-agent" accessibilityLabel={t('agentTasks.selectAgent')} disabled={busy}
        options={agents.map((a) => ({ label: a.name, value: a.id }))} onChange={(id) => launch.change({ agentId: id })} />
        : !catalogError ? <View style={{ alignItems: 'flex-start', gap: 6 }}>
          <Text style={body}>{t('agentTasks.noAgents')}</Text>
          <IsleButton compact label={t('taskExperience.setUpAssistant')} onPress={onManageAgents} disabled={busy} />
        </View> : null}
      {pageAfter || nextAgentPageAfter ?
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {pageAfter ? <IsleButton label={t('agentTasks.firstPage')} onPress={() => browse.change({ pageAfter: '' })} disabled={busy} /> : null}
        {nextAgentPageAfter ? <IsleButton label={t('agentTasks.nextPage')} onPress={() => browse.change({ pageAfter: nextAgentPageAfter })} disabled={busy} /> : null}
      </View> : null}
      <Text style={body}>{t('taskExperience.scope')}</Text>
      <IsleInput placeholder={t('agentTasks.request')} accessibilityLabel={t('agentTasks.request')} value={text}
        onChangeText={value => launch.change({ text: value })} multiline numberOfLines={3} maxLength={32_000} editable={!busy} />
      {sourceReady && DocumentPicker ? document ? <View style={{ gap: 6 }}>
        <Text style={body} testID="agent-task-document">{t('taskScope.selected', { title: document.title })}</Text>
        <IsleButton compact testID="agent-task-remove-document" label={t('taskScope.remove')} disabled={busy}
          onPress={() => launch.change({ document: undefined })} />
      </View> : <IsleButton compact testID="agent-task-pick-document" label={t('taskScope.choose')} disabled={busy} onPress={launch.pickDocument} /> : null}
      {scope?.blocked ? <Text accessibilityRole="alert" style={body}>{t('taskScope.requiresReview')}</Text>
        : scope ? <Text accessibilityLiveRegion="polite" testID="agent-task-scope" style={body}>
          {t('taskScope.model', { model: scope.definition.modelBinding.modelId, skills: scope.definition.skillIds.length })}
          {' · '}{scope.isolated ? t('taskScope.isolated') : t('taskScope.limit', { tools: scope.tools, delegates: scope.delegates })}
          {scope.definition.reviewerPolicy.mode !== 'off' ? ' · ' + t('taskScope.review') : ''}
        </Text> : null}
      {sourceReady && runtime.plans ? <AgentTaskPlans key={conversationId} plans={runtime.plans} conversationId={conversationId}
        text={text} hasDocument={!!document} disabled={busy} onLoad={launch.loadPlan} /> : null}
      <AgentSection testID="agent-task-options" title={t('taskExperience.taskOptions')}
        summary={[taskKind !== 'chat' ? t(`agentTasks.kind.${taskKind}`) : '', background ? t('taskExperience.backgroundAllowed') : ''].filter(Boolean).join(' · ')}>
        <IsleSelect value={taskKind} testID="agent-task-kind" accessibilityLabel={t('taskExperience.taskKind')} disabled={busy}
          options={(['chat', 'research', 'artifact'] as const).map(value => ({ value, label: t(`agentTasks.kind.${value}`) }))}
          onChange={value => launch.change({ taskKind: value as typeof taskKind })} />
        <IsleToggle title={t('taskScope.analysisOnly')} description={t(document ? 'taskScope.hint' : 'taskScope.isolated')}
          active={!!document || !!analysisOnly} disabled={busy || !!document} onPress={() => launch.change({ analysisOnly: !analysisOnly })} />
        <IsleToggle title={t('agentTasks.background')} description={t('agentTasks.backgroundHint')} active={background} disabled={busy}
          onPress={() => launch.change({ background: !background })} />
      </AgentSection>
      {launch.error !== undefined ? <View accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ gap: 8 }}>
        <Text style={[body, { color: colors.ui.tone.danger.foreground }]}>{t('agentTasks.failed')}</Text>
        {launch.error ? <Text selectable style={body}>{launch.error}</Text> : null}
      </View> : null}
      <View style={styles.commands}>
        <IsleButton label={t('agentTasks.start')} tone="primary" onPress={() => { if (canStart && selectedAgent) void launch.start(selectedAgent) }}
          busy={launch.startingBusy} disabled={!canStart} />
        {sourceReady && onOpenConversation ? <IsleButton compact testID="agent-tasks-open-chat" label={t('taskExperience.openConversation')} onPress={onOpenConversation} disabled={busy} /> : null}
      </View>
      {launch.startedRunId ? <IsleButton label={t('taskExperience.openStartedTask')} onPress={() => onOpenRun(launch.startedRunId!)} /> : null}
      {scheduling ? <AgentSection testID="agent-task-schedules" title={t('agentSchedules.title')}
        summary={savedMessage ?? t(scheduling.newRunsEnabled ? 'agentSchedules.summary' : 'agentSchedules.runsSuspended')}
        collapsedFeedback={scheduleFeedback}>
        <Text style={body}>{t(scheduling.newRunsEnabled ? 'agentSchedules.foregroundOnly' : 'agentSchedules.runsSuspendedHint')}</Text>
        <IsleInput testID="agent-task-schedule-time" label={t('agentSchedules.firstTime')} accessibilityLabel={t('agentSchedules.firstTime')}
          placeholder={t('agentSchedules.firstTimeHint')} value={launch.draft.scheduleTime} maxLength={16}
          editable={!busy} onChangeText={scheduleTime => launch.change({ scheduleTime })} />
        {launch.draft.scheduleTime && scheduledDueAt === null && !launch.scheduleRetryable
          ? <Text accessibilityLiveRegion="polite" style={body}>{t('agentSchedules.invalidTime')}</Text> : null}
        <Text style={[typography.label, { color: colors.text }]}>{t('agentSchedules.repeatLabel')}</Text>
        <IsleSelect testID="agent-task-schedule-repeat" accessibilityLabel={t('agentSchedules.repeatLabel')}
          value={launch.draft.scheduleRepeat} disabled={busy}
          options={(['once', 'daily', 'weekly'] as const).map(value => ({ value, label: t(`agentSchedules.repeat.${value}`) }))}
          onChange={value => launch.change({ scheduleRepeat: value as typeof launch.draft.scheduleRepeat })} />
        <Text style={body}>{t('agentSchedules.timeZone', { zone: scheduleTimeZone })}</Text>
        <IsleToggle title={t('agentSchedules.analysisOnly')}
          description={t('agentSchedules.analysisOnlyHint')} active={launch.draft.scheduleAnalysisOnly} disabled={busy}
          onPress={() => launch.change({ scheduleAnalysisOnly: !launch.draft.scheduleAnalysisOnly })} />
        {scheduleFeedback}
        {document || analysisOnly ? <Text accessibilityLiveRegion="polite" style={body}>{t('taskScope.scheduleInputUnsupported')}</Text> : null}
        <IsleButton testID="agent-task-schedule-create" label={t(launch.scheduleRetryable ? 'agentSchedules.retryCreate'
          : scheduling.newRunsEnabled ? 'agentSchedules.create' : 'agentSchedules.savePlan')}
          onPress={createSchedule} busy={launch.schedulingBusy} disabled={!scheduleRetryable && (!canSchedule || scheduledDueAt === null)} />
        {savedMessage ? <Text testID="agent-task-schedule-created" accessibilityLiveRegion="polite" style={body}>{savedMessage}</Text> : null}
        <AgentTaskSchedules port={scheduling} conversationId={conversationId} onOpenRun={onOpenRun} disabled={busy} />
      </AgentSection> : null}
    </View> : null}
    {!conversationId && scheduling ? <AgentSection testID="agent-task-schedules" title={t('agentSchedules.allTitle')}
      summary={t('agentSchedules.allSummary')}>
      {!scheduling.newRunsEnabled ? <Text style={body}>{t('agentSchedules.runsSuspended')}</Text> : null}
      <AgentTaskSchedules port={scheduling} onOpenRun={onOpenRun} onOpenSource={onOpenScheduleSource} disabled={busy} />
    </AgentSection> : null}
    {conversationId ? <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('agentTasks.history')}</Text> : null}
    {historyError ? <Text accessibilityRole="alert" style={body}>{t('agentTasks.historyLoadFailed')}</Text> : null}
    {showSearch ? <><IsleInput testID="agent-task-search" placeholder={t('taskExperience.search')} accessibilityLabel={t('taskExperience.search')}
      value={query} onChangeText={query => browse.change({ query })} />
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
      {AGENT_TASK_FILTERS.map(value => <WorkspaceChoice key={value} testID={`agent-task-filter-${value}`}
        label={t(`taskExperience.filter.${value}`)} selected={value === filter} onPress={() => browse.change({ filter: value, before: undefined })} />)}
    </View></> : null}
    </View>}
    ListEmptyComponent={!historyError ? <Text accessibilityLiveRegion={historyLoading ? 'polite' : undefined} style={[body, styles.empty]}>
      {historyLoading ? t('agentTasks.loading') : emptyMessage}
    </Text> : null}
    renderItem={({ item }) => <AgentTaskListItem run={item} executionUnconfirmed={unconfirmed.has(item.id)} onOpen={() => onOpenRun(item.id)} />}
    ListFooterComponent={before || nextHistoryPageBefore ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingTop: 12 }}>
        {before ? <IsleButton testID="agent-tasks-latest" label={t('taskExperience.latest')} onPress={event => changePage(event)} /> : null}
        {nextHistoryPageBefore ? <IsleButton testID="agent-tasks-older" label={t('taskExperience.older')} disabled={historyLoading}
          onPress={event => changePage(event, nextHistoryPageBefore)} /> : null}
    </View> : null} />
    {DocumentPicker && sourceReady && launch.documentPicker ? <DocumentPicker key={conversationId} {...launch.documentPicker} /> : null}
  </>
}

const styles = StyleSheet.create({
  commands: { minWidth: 0, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  iconAction: { width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  empty: { paddingVertical: 28, textAlign: 'center' },
})
