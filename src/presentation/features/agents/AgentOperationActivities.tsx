import { useCallback, useState } from 'react'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleChip, IslePanel, IslePressable, ISLE_MIN_TOUCH_TARGET } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { sanitizeTraceDisplayText } from '@/core'
import type { AssistantRun, OperationActivityPage } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import { agentActivitySummary, agentStateTone } from './agentRunPresentation'
import { useAgentReceiptPage } from './useAgentReceiptPage'

const emptyPage: OperationActivityPage = { entries: [] }

/** Bounded, receipt-owned list; execution never depends on whether this view is mounted. */
export function AgentOperationActivities({ runtime, run, executionUnconfirmed }: { runtime: AgentTaskPort; run: AssistantRun; executionUnconfirmed: boolean }) {
  const { t } = useTranslation(); const { colors } = useAppTheme()
  const runId = run.id
  const [before, setBefore] = useState<number>()
  const [expanded, setExpanded] = useState(false)
  const read = useCallback(() => runtime.activities(runId, before), [runtime, runId, before])
  const subscribe = useCallback((reload: () => void) => runtime.subscribe(({ run: value, journalEntry }) => {
    if (value.id === runId && (journalEntry.type === 'model-operation.selected'
      || journalEntry.type === 'run.awaiting-confirmation'
      || journalEntry.type === 'run.checkpointed' && journalEntry.data?.operation)) reload()
  }), [runtime, runId])
  const { page = emptyPage, loading, failed, retry } = useAgentReceiptPage(read, subscribe)
  const typography = colors.design!.semantic.typography
  const body = [typography.body, { color: colors.textSecondary }]
  // The bounded read is needed to surface failures even if the overall run
  // succeeded. Empty capability panels and normal receipt bodies stay absent.
  if (!failed && !page.entries.length && !page.before && !before) return null
  const visibleEntries = page.entries.map(({ trace }) => ({ trace, ...agentActivitySummary(trace, run, executionUnconfirmed) }))
    .filter(({ state }) => expanded || (state !== 'done' && state !== 'skipped'))
  return <View style={{ gap: 10 }}>
    <IslePressable testID="agent-activities-toggle" accessibilityRole="button" accessibilityLabel={t('agentTasks.activities')}
      accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text style={[typography.label, { flex: 1, color: colors.text }]}>{t('agentTasks.activities')}</Text>
      <AppIcon name={expanded ? 'collapse' : 'back-next'} color={colors.textSecondary} size={16} />
    </IslePressable>
    {loading ? <Text style={body}>{t('agentTasks.loading')}</Text> : null}
    {failed ? <>
      <Text accessibilityRole="alert" style={body}>{t('agentTasks.activityLoadFailed')}</Text>
      <IsleButton label={t('agentTasks.refreshActivities')} onPress={retry} />
    </> : null}
    {visibleEntries.map(({ trace, state, titleKey, hint, code }) => <IslePanel key={trace.id} contentStyle={{ padding: 14, gap: 8 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Text selectable style={[typography.label, { flexShrink: 1, color: colors.text }]}>{titleKey ? t(titleKey) : trace.title}</Text>
        <IsleChip tone={agentStateTone(state)}>{t(`agentTasks.activityState.${state}`)}</IsleChip>
      </View>
      {hint ? <Text accessibilityLiveRegion="polite" style={body}>{t(hint)}</Text> : null}
      {expanded && titleKey ? <Text selectable style={[typography.code, { color: colors.textTertiary }]}>{trace.title}</Text> : null}
      {expanded && trace.metadata?.inputSummary ? <>
        <Text style={body}>{t('agentTasks.operationInput')}</Text>
        <Text selectable style={body}>{sanitizeTraceDisplayText(trace.metadata.inputSummary, 2400)}</Text>
      </> : null}
      {expanded && trace.content ? <>
        <Text style={body}>{t('agentTasks.operationResult')}</Text>
        <Text selectable style={body}>{trace.content}</Text>
      </> : null}
      {expanded && code ? <Text selectable style={[typography.code, { color: colors.textTertiary }]}>{code.raw}</Text> : null}
    </IslePanel>)}
    {expanded ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {page.before ? <IsleButton label={t('agentTasks.olderActivities')} disabled={loading}
        onPress={() => setBefore(page.before)} /> : null}
      {before ? <IsleButton label={t('agentTasks.latestActivities')}
        onPress={() => setBefore(undefined)} /> : null}
    </View> : null}
  </View>
}
