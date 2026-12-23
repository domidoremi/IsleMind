import type { ReactNode } from 'react'
import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { StyleSheet, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'

import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import type { ConversationTaskActivityRecord } from '@/modules/tasks'
import { getWorkflowEvidenceRepairActionFromMessage, getWorkflowPendingActionFromMessage } from '@/presentation/features/conversations/workflowMessageActionSelectors'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import type { Message } from '@/types/chatContracts'
import type { CanonicalThemeId } from '@/types/settingsContracts'

import { collectVisibleProcessTraces, getActiveTraceStageLabel, getActiveTraceTitle } from './tracePresentation'

const QUICK_TOOL_HIT_SLOP = { top: 8, right: 6, bottom: 8, left: 6 }

type TaskStatusCardProps = {
  task: ConversationTaskActivityRecord
  taskCount: number
  message?: Message
  topOffset: number
  onHeightChange: (height: number) => void
  compact: boolean
  cancelling: boolean
  onCancel: () => void
  onRepairAgentEvidence?: (message: Message) => void
  onConfirmAction?: (message: Message) => void
}

function TaskCardFrame({ topOffset, onHeightChange, elevation, children }: Pick<TaskStatusCardProps, 'topOffset' | 'onHeightChange'> & {
  elevation: number
  children: ReactNode
}) {
  return (
    <View
      testID="chat-task-status-card"
      pointerEvents="box-none"
      onLayout={event => onHeightChange(Math.ceil(event.nativeEvent.layout.height))}
      style={{ position: 'absolute', top: topOffset, left: 14, right: 14, zIndex: 44, elevation }}
    >
      {children}
    </View>
  )
}

export function ConversationTaskStatusCard(props: TaskStatusCardProps) {
  const { colors, canonicalThemeId } = useAppTheme()
  if (canonicalThemeId !== 'minimal' && props.compact) return <CanonicalTaskStatusCard {...props} family={canonicalThemeId} />
  if (props.compact && colors.ui.family === 'monet') return <MonetTaskStatusCard {...props} />
  if (props.compact && colors.ui.family === 'material') return <MaterialTaskStatusCard {...props} />
  if (props.compact) return <MinimalTaskStatusCard {...props} />
  return <SharedTaskStatusCard {...props} family={canonicalThemeId} />
}

function CanonicalTaskStatusCard(props: TaskStatusCardProps & { family: Exclude<CanonicalThemeId, 'minimal'> }) {
  const projection = useTaskStatusProjection(props)
  const { colors, design } = useAppTheme()
  const tone = colors.ui.tone.warning
  const glass = props.family === 'liquid-glass'
  return (
    <TaskCardFrame topOffset={props.topOffset} onHeightChange={props.onHeightChange} elevation={glass ? 0 : 4}>
      <View testID={`chat-task-experience-${props.family}`} style={{ width: '100%', maxWidth: 520, alignSelf: 'center', padding: glass ? 8 : 0 }}>
        <View accessibilityRole="summary" accessibilityLabel={projection.t('chat.taskCardAccessibilityLabel')} style={{ minHeight: 62, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 9, borderRadius: glass || props.family === 'material' ? design.semantic.radius.extraLarge : design.semantic.radius.large, backgroundColor: glass ? colors.ui.semantic.chrome.background : props.family === 'material' ? colors.ui.semantic.surface.muted : colors.ui.semantic.surface.base, borderWidth: 1, borderColor: tone.border, ...(glass ? glassShadowStyle(colors) : {}) }}>
          <View style={{ width: 32, height: 32, borderRadius: props.family === 'material' ? design.semantic.radius.medium : design.semantic.radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: tone.background }}><AppIcon name="workflow" color={tone.foreground} size={15} strokeWidth={appIconStroke.strong} /></View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.text, fontSize: design.semantic.typography.label.fontSize, lineHeight: design.semantic.typography.label.lineHeight, fontWeight: '700' }}>{projection.title}</Text>
              {projection.taskCount > 1 ? <Text style={{ color: tone.foreground, fontSize: 9, fontWeight: '800' }}>{projection.t('chat.taskCardCount', { count: projection.taskCount })}</Text> : null}
            </View>
            <Text numberOfLines={1} style={{ marginTop: 2, color: colors.textSecondary, fontSize: design.semantic.typography.caption.fontSize, lineHeight: design.semantic.typography.caption.lineHeight }}>{projection.statusDetail}</Text>
            <TaskAttentionRow projection={projection} compact onRepairAgentEvidence={props.onRepairAgentEvidence} onConfirmAction={props.onConfirmAction} />
          </View>
          <TaskCancelButton onCancel={props.onCancel} compact cancelling={props.cancelling} />
        </View>
      </View>
    </TaskCardFrame>
  )
}

function SharedTaskStatusCard({
  task,
  taskCount,
  message,
  topOffset,
  onHeightChange,
  compact,
  cancelling,
  onCancel,
  onRepairAgentEvidence,
  onConfirmAction,
  family = 'minimal',
}: TaskStatusCardProps & {
  family?: CanonicalThemeId
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const projection = useTaskStatusProjection({ task, taskCount, message, onRepairAgentEvidence, onConfirmAction })
  const { t, title, statusDetail } = projection
  const backgroundColor = family === 'liquid-glass' ? colors.ui.semantic.chrome.background : family === 'material' ? colors.ui.semantic.surface.muted : family === 'monet' ? colors.ui.semantic.surface.muted : isLiquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base
  const borderColor = family === 'liquid-glass' ? colors.ui.semantic.chrome.border : colors.ui.semantic.chrome.border
  const tone = colors.ui.tone.warning
  return (
    <TaskCardFrame topOffset={topOffset} onHeightChange={onHeightChange} elevation={isLiquidGlass ? 0 : 6}>
      <View
        style={{ width: '100%', maxWidth: 520, alignSelf: 'center' }}
      >
        <View
          accessibilityRole="summary"
          accessibilityLabel={t('chat.taskCardAccessibilityLabel')}
          style={{
            borderRadius: colors.ui.radius.panel,
            paddingHorizontal: compact ? 9 : 10,
            paddingVertical: compact ? 7 : 8,
            backgroundColor,
            borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
            borderColor,
            shadowColor: colors.shadowTint,
            shadowOpacity: colors.ui.monet ? 0.06 : 0,
            shadowRadius: 10,
            shadowOffset: { width: 0, height: 4 },
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View
              accessibilityElementsHidden
              importantForAccessibility="no"
              style={{
                width: compact ? 27 : 29,
                height: compact ? 27 : 29,
                borderRadius: colors.ui.radius.controlMiddle,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: tone.background,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: tone.border,
              }}
            >
              <AppIcon name="workflow" color={tone.foreground} size={compact ? 13 : 14} strokeWidth={appIconStroke.strong} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.text, fontSize: compact ? 12 : 13, lineHeight: compact ? 15 : 17, fontWeight: '900', includeFontPadding: false }}>
                  {title}
                </Text>
                {taskCount > 1 ? (
                  <Text numberOfLines={1} style={{ color: tone.foreground, fontSize: 10, lineHeight: 12, fontWeight: '900', includeFontPadding: false }}>
                    {t('chat.taskCardCount', { count: taskCount })}
                  </Text>
                ) : null}
              </View>
              <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: compact ? 10 : 10.5, lineHeight: compact ? 13 : 14, fontWeight: '800', includeFontPadding: false, marginTop: 2 }}>
                {statusDetail}
              </Text>
              <TaskAttentionRow projection={projection} compact={compact} onRepairAgentEvidence={onRepairAgentEvidence} onConfirmAction={onConfirmAction} />
            </View>
            <TaskCancelButton onCancel={onCancel} compact={compact} cancelling={cancelling} />
          </View>
        </View>
      </View>
    </TaskCardFrame>
  )
}

function useTaskStatusProjection({ task, taskCount, message, onRepairAgentEvidence, onConfirmAction }: Pick<TaskStatusCardProps, 'task' | 'taskCount' | 'message' | 'onRepairAgentEvidence' | 'onConfirmAction'>) {
  const { t } = useTranslation()
  const traces = message ? collectVisibleProcessTraces(message) : []
  const activeTraceTitle = message ? getActiveTraceTitle(traces, message.status) : ''
  const activeTraceStage = message ? getActiveTraceStageLabel(traces, message.status) : ''
  const pendingWorkflowAction = message ? getWorkflowPendingActionFromMessage(message) : undefined
  const evidenceRepairAction = message ? getWorkflowEvidenceRepairActionFromMessage(message) : undefined
  const canRepairEvidence = !!message && !!evidenceRepairAction && !!onRepairAgentEvidence
  const canConfirmAction = !!message && !!pendingWorkflowAction?.confirmable && !!pendingWorkflowAction.resumeToolRequest && !!onConfirmAction
  const progressPercent = typeof task.progress === 'number' ? Math.round(task.progress * 100) : undefined
  const statusLabel = task.status === 'queued' ? t('chat.taskCardQueued') : t('chat.taskCardRunning')
  const title = task.kind === 'chat-workflow' ? t('chat.taskCardTitle') : task.title || t('chat.taskCardTitle')
  const detail = activeTraceTitle || activeTraceStage
  const statusDetail = progressPercent === undefined
    ? detail ? `${statusLabel} · ${detail}` : statusLabel
    : `${statusLabel} · ${t('chat.taskCardProgress', { percent: progressPercent })}`
  return {
    t,
    title,
    taskCount,
    statusDetail,
    evidenceRepairAction,
    pendingWorkflowAction,
    canRepairEvidence,
    canConfirmAction,
    message,
  }
}

function MinimalTaskStatusCard(props: TaskStatusCardProps) {
  const { colors, isLiquidGlass } = useAppTheme()
  const projection = useTaskStatusProjection(props)
  const tone = colors.ui.tone.warning
  return (
    <TaskCardFrame topOffset={props.topOffset} onHeightChange={props.onHeightChange} elevation={6}>
      <View
        testID="chat-task-experience-minimal"
        style={{ width: '100%', maxWidth: 520, alignSelf: 'center' }}
      >
        <View accessibilityRole="summary" accessibilityLabel={projection.t('chat.taskCardAccessibilityLabel')} style={{ minHeight: 57, paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 9, borderLeftWidth: 3, borderLeftColor: tone.foreground, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: tone.border, backgroundColor: isLiquidGlass ? colors.ui.semantic.surface.overlay : colors.ui.semantic.surface.base }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: tone.foreground }} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.text, fontSize: 12, lineHeight: 15, fontWeight: '900' }}>{projection.title}</Text>
              {projection.taskCount > 1 ? <Text style={{ color: tone.foreground, fontSize: 9, lineHeight: 11, fontWeight: '900' }}>{projection.t('chat.taskCardCount', { count: projection.taskCount })}</Text> : null}
            </View>
            <Text numberOfLines={1} style={{ marginTop: 2, color: colors.textSecondary, fontSize: 9.5, lineHeight: 12, fontWeight: '700' }}>{projection.statusDetail}</Text>
            <TaskAttentionRow projection={projection} compact onRepairAgentEvidence={props.onRepairAgentEvidence} onConfirmAction={props.onConfirmAction} />
          </View>
          <TaskCancelButton onCancel={props.onCancel} compact cancelling={props.cancelling} />
        </View>
      </View>
    </TaskCardFrame>
  )
}

function MonetTaskStatusCard(props: TaskStatusCardProps) {
  const { colors } = useAppTheme()
  const projection = useTaskStatusProjection(props)
  const tone = colors.ui.tone.warning
  return (
    <TaskCardFrame topOffset={props.topOffset} onHeightChange={props.onHeightChange} elevation={6}>
      <View
        testID="chat-task-experience-monet"
        style={{ width: '100%', maxWidth: 520, alignSelf: 'center' }}
      >
        <View accessibilityRole="summary" accessibilityLabel={projection.t('chat.taskCardAccessibilityLabel')} style={{ minHeight: 60, paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 9, borderLeftWidth: 3, borderLeftColor: tone.foreground, borderBottomWidth: 1, borderBottomColor: colors.material.stroke, backgroundColor: colors.ui.semantic.surface.base }}>
          <View style={{ width: 12, height: 12, borderRadius: 6, borderWidth: 3, borderColor: tone.foreground, backgroundColor: colors.ui.semantic.surface.base }} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.text, fontSize: 13, lineHeight: 16, fontWeight: '900' }}>{projection.title}</Text>
              {projection.taskCount > 1 ? <Text style={{ color: tone.foreground, fontSize: 9, lineHeight: 11, fontWeight: '900' }}>{projection.t('chat.taskCardCount', { count: projection.taskCount })}</Text> : null}
            </View>
            <Text numberOfLines={1} style={{ marginTop: 2, color: colors.textSecondary, fontSize: 9.5, lineHeight: 12, fontWeight: '700' }}>{projection.statusDetail}</Text>
            <TaskAttentionRow projection={projection} compact onRepairAgentEvidence={props.onRepairAgentEvidence} onConfirmAction={props.onConfirmAction} />
          </View>
          <TaskCancelButton onCancel={props.onCancel} compact cancelling={props.cancelling} />
        </View>
      </View>
    </TaskCardFrame>
  )
}

function MaterialTaskStatusCard(props: TaskStatusCardProps) {
  const { colors } = useAppTheme()
  const projection = useTaskStatusProjection(props)
  const tone = colors.ui.tone.warning
  return (
    <TaskCardFrame topOffset={props.topOffset} onHeightChange={props.onHeightChange} elevation={6}>
      <View
        testID="chat-task-experience-material"
        style={{ width: '100%', maxWidth: 520, alignSelf: 'center' }}
      >
        <View accessibilityRole="summary" accessibilityLabel={projection.t('chat.taskCardAccessibilityLabel')} style={{ minHeight: 60, paddingHorizontal: 11, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8, borderLeftWidth: 2, borderLeftColor: tone.foreground, borderBottomWidth: 1, borderBottomColor: colors.material.stroke, backgroundColor: colors.ui.semantic.surface.base }}>
          <AppIcon name="workflow" color={tone.foreground} size={13} strokeWidth={appIconStroke.strong} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.text, fontSize: 12, lineHeight: 15, fontWeight: '800' }}>{projection.title}</Text>
              {projection.taskCount > 1 ? <Text style={{ color: tone.foreground, fontSize: 9, lineHeight: 11, fontWeight: '900' }}>{projection.t('chat.taskCardCount', { count: projection.taskCount })}</Text> : null}
            </View>
            <Text numberOfLines={1} style={{ marginTop: 2, color: colors.textSecondary, fontSize: 9.5, lineHeight: 12, fontWeight: '600' }}>{projection.statusDetail}</Text>
            <TaskAttentionRow projection={projection} compact onRepairAgentEvidence={props.onRepairAgentEvidence} onConfirmAction={props.onConfirmAction} />
          </View>
          <TaskCancelButton onCancel={props.onCancel} compact cancelling={props.cancelling} />
        </View>
      </View>
    </TaskCardFrame>
  )
}

function TaskAttentionRow({ projection, compact, onRepairAgentEvidence, onConfirmAction }: { projection: ReturnType<typeof useTaskStatusProjection>; compact: boolean; onRepairAgentEvidence?: (message: Message) => void; onConfirmAction?: (message: Message) => void }) {
  const { t, message, pendingWorkflowAction, canConfirmAction, evidenceRepairAction, canRepairEvidence } = projection
  if (!message || (!pendingWorkflowAction && !evidenceRepairAction)) return null
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5, marginTop: 5 }}>
      {pendingWorkflowAction ? <TaskAttentionChip label={t(canConfirmAction ? 'chat.taskCardConfirmAction' : 'chat.taskCardActionPending')} compact={compact}
        accessibilityHint={canConfirmAction ? t('chat.taskCardConfirmActionHint') : undefined}
        onPress={canConfirmAction ? () => onConfirmAction?.(message) : undefined} /> : null}
      {evidenceRepairAction ? <TaskAttentionChip label={t(canRepairEvidence ? 'chat.taskCardRepairEvidence' : 'chat.taskCardEvidenceNeeded')} compact={compact}
        accessibilityHint={canRepairEvidence ? t('chat.taskCardRepairEvidenceHint') : undefined}
        onPress={canRepairEvidence ? () => onRepairAgentEvidence?.(message) : undefined} /> : null}
    </View>
  )
}

function TaskCancelButton({ onCancel, compact, cancelling }: { onCancel: () => void; compact: boolean; cancelling: boolean }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const size = compact ? 34 : 36
  const tone = colors.ui.tone.danger
  return (
    <IslePressable
      haptic={!cancelling}
      disabled={cancelling}
      accessibilityRole="button"
      accessibilityLabel={t('chat.taskCardCancel')}
      accessibilityHint={t('chat.taskCardCancelHint')}
      accessibilityState={cancelling ? { busy: true, disabled: true } : undefined}
      onPress={onCancel}
      style={{ width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, alignSelf: 'center', alignItems: 'center', justifyContent: 'center' }}
    >
      <View style={{ width: size, height: size, borderRadius: colors.ui.radius.controlLarge, alignItems: 'center', justifyContent: 'center', backgroundColor: tone.background, borderWidth: StyleSheet.hairlineWidth, borderColor: tone.border }}>
        {cancelling ? (
          <AppLoadingIndicator color={tone.foreground} size="small" />
        ) : (
          <AppIcon name="stop" color={tone.foreground} size={compact ? 11 : 12} strokeWidth={appIconStroke.bold} fill={tone.foreground} />
        )}
      </View>
    </IslePressable>
  )
}

function TaskAttentionChip({
  label,
  compact,
  accessibilityHint,
  onPress,
}: {
  label: string
  compact: boolean
  accessibilityHint?: string
  onPress?: () => void
}) {
  const { colors } = useAppTheme()
  const { foreground, background, border } = colors.ui.tone.warning
  const chipStyle = {
    maxWidth: '100%' as const,
    minHeight: onPress ? ISLE_MIN_TOUCH_TARGET : compact ? 22 : 24,
    borderRadius: 999,
    paddingHorizontal: compact ? 6 : 7,
    paddingVertical: compact ? 4 : 5,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 4,
    backgroundColor: background,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: border,
  }
  const content = (
    <>
      <AppIcon name="shield" color={foreground} size={12} strokeWidth={appIconStroke.strong} />
      <Text style={{ flexShrink: 1, color: foreground, fontSize: 11, lineHeight: 15, fontWeight: '800', includeFontPadding: false }}>
        {label}
      </Text>
    </>
  )
  if (onPress) {
    return (
      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={accessibilityHint}
        hitSlop={QUICK_TOOL_HIT_SLOP}
        onPress={onPress}
        style={chipStyle}
      >
        {content}
      </IslePressable>
    )
  }
  return (
    <View style={chipStyle}>
      {content}
    </View>
  )
}
