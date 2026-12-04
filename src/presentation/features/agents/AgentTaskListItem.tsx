import { StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { AssistantRunSummary } from '@/modules/assistant-runtime'
import { agentStateTone } from './agentRunPresentation'

export function AgentTaskListItem({ run, onOpen }: { run: AssistantRunSummary; onOpen(): void }) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const type = run.taskKind ? t(`agentTasks.kind.${run.taskKind}`) : t('taskExperience.conversationRun')
  const status = run.engineVersion ? t(`agentTasks.status.${run.status}`) : t('agentTasks.legacy')
  const title = run.agentName ?? type
  const date = new Date(run.createdAt).toLocaleDateString(i18n?.resolvedLanguage ?? i18n?.language)
  const tone = agentStateTone(run.status)
  return <IslePressable testID={`agent-task-${run.id}`} haptic accessibilityRole="button"
    accessibilityLabel={`${title} · ${status} · ${date}`} onPress={onOpen} style={[styles.row, { borderBottomColor: colors.ui.section.divider }]}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={2} style={[colors.design!.semantic.typography.label, { color: colors.text }]}>{title}</Text>
        <Text style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>
          {[run.agentName ? type : undefined, date, run.parentRunId ? t('taskExperience.childRun') : undefined].filter(Boolean).join(' · ')}
        </Text>
      </View>
      <Text numberOfLines={2} style={[colors.design!.semantic.typography.caption, { maxWidth: '40%', color: tone === 'danger' ? colors.ui.tone.danger.foreground : tone === 'amber' ? colors.ui.tone.warning.foreground : colors.textSecondary }]}>{status}</Text>
      <AppIcon name="back-next" size={16} color={colors.textTertiary} />
  </IslePressable>
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', minWidth: 0, minHeight: 60, gap: 10, paddingHorizontal: 8, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
})
