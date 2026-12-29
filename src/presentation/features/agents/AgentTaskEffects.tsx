import { useCallback, useState } from 'react'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleChip, IslePanel, IslePressable, ISLE_MIN_TOUCH_TARGET } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { sanitizeTraceDisplayText } from '@/core'
import type { TaskEffectCursor, TaskEffectPage } from '@/modules/tasks'
import type { AgentTaskPort } from './agentTaskPort'
import { agentEffectApplied, agentEffectNeedsReview, agentEffectRows, agentStateTone } from './agentRunPresentation'
import { useAgentReceiptPage } from './useAgentReceiptPage'

const emptyPage: TaskEffectPage = { entries: [] }

/** Actual local effects have their own journal; run completion is not a receipt. */
export function AgentTaskEffects({ runtime, runId }: { runtime: AgentTaskPort; runId: string }) {
  const { t } = useTranslation(); const { colors } = useAppTheme()
  const [before, setBefore] = useState<TaskEffectCursor>()
  const [expanded, setExpanded] = useState(false)
  const read = useCallback(() => runtime.effects.list(runId, before), [runtime, runId, before])
  const subscribe = useCallback((reload: () => void) =>
    runtime.effects.subscribe(id => { if (id === runId) reload() }), [runtime, runId])
  const { page = emptyPage, loading, failed, retry } = useAgentReceiptPage(read, subscribe)
  const typography = colors.design!.semantic.typography
  const body = [typography.body, { color: colors.textSecondary }]
  if (!failed && !page.entries.length && !page.before && !before) return null
  const visibleEntries = expanded ? page.entries : page.entries.filter(entry => agentEffectApplied(entry) || agentEffectNeedsReview(entry)
    || entry.state === 'failed' || entry.state === 'cancelled')
  return <View style={{ gap: 10 }}>
    <IslePressable testID="agent-effects-toggle" accessibilityRole="button" accessibilityLabel={t('agentTasks.localEffects')}
      accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text style={[typography.label, { flex: 1, color: colors.text }]}>{t('agentTasks.localEffects')}</Text>
      <AppIcon name={expanded ? 'collapse' : 'back-next'} color={colors.textSecondary} size={16} />
    </IslePressable>
    {expanded || visibleEntries.length ? <Text style={body}>{t('agentTasks.localEffectsHint')}</Text> : null}
    {loading ? <Text style={body}>{t('agentTasks.loading')}</Text> : null}
    {failed ? <>
      <Text accessibilityRole="alert" style={body}>{t('agentTasks.effectLoadFailed')}</Text>
      <IsleButton label={t('agentTasks.refreshActivities')} onPress={retry} />
    </> : null}
    {visibleEntries.map(entry => <IslePanel key={`${entry.taskId}:${entry.intent.id}`} contentStyle={{ padding: 14, gap: 8 }}>
      <View testID={`agent-effect-${entry.intent.id}`} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Text style={[typography.label, { flexShrink: 1, color: colors.text }]}>{t(`agentTasks.fileAction.${entry.intent.action}`)}</Text>
        {expanded || !agentEffectApplied(entry) ? <IsleChip tone={agentStateTone(entry.state)}>{t(`agentTasks.effectState.${entry.state}`)}</IsleChip> : null}
        {entry.receipt ? <IsleChip tone={entry.receipt.effect === 'none' ? 'default' : agentEffectApplied(entry) ? 'mint' : 'amber'}>
          {t(`agentTasks.fileEffect.${entry.receipt.effect}`)}</IsleChip> : null}
      </View>
      {entry.receipt ? null : <Text accessibilityRole="alert" style={body}>{t('agentTasks.effectMissing')}</Text>}
      {entry.receipt && agentEffectNeedsReview(entry) ? <Text accessibilityRole="alert" style={body}>{t('agentTasks.effectReview')}</Text> : null}
      {agentEffectRows(entry, expanded).map(row => <View key={row.label} style={{ gap: 2 }}>
        {expanded ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(`agentTasks.effectField.${row.label}`)}</Text> : null}
        <Text selectable numberOfLines={expanded ? undefined : 2} style={[body, { color: colors.text }]}>{row.value}</Text>
      </View>)}
      {expanded ? <Text selectable style={[typography.code, { color: colors.textTertiary }]}>{sanitizeTraceDisplayText(`${entry.taskId} · ${entry.intent.id}`, 390)}</Text> : null}
    </IslePanel>)}
    {expanded ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {page.before ? <IsleButton label={t('agentTasks.olderActivities')} disabled={loading} onPress={() => setBefore(page.before)} /> : null}
      {before ? <IsleButton label={t('agentTasks.latestActivities')} onPress={() => setBefore(undefined)} /> : null}
    </View> : null}
  </View>
}
