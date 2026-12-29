import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { MotiView } from 'moti'
import { Easing } from 'react-native-reanimated'
import { useTranslation } from 'react-i18next'
import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { resolveThemeComponentExpression, type ThemeMotionGrammar } from '@/theme/themeExpression'
import type { MotionIntensity } from '@/theme/themeMotion'
import type { ResponseLifecycleStage } from '@/types/chatContracts'
import { formatDuration } from './tracePresentation'
import { messageActivityLabel, type MessageActivityRow } from './messageActivityRows'

export function MessageActivityTimeline({ rows, notice, maxHeight, motion, active = false, replyStarted = false, onLayoutChangeRequest }: {
  rows: MessageActivityRow[]
  notice?: string
  maxHeight: number
  motion: MotionIntensity
  active?: boolean
  replyStarted?: boolean
  onLayoutChangeRequest?: (options?: { force?: boolean }) => void
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const paused = rows.some(row => row.state === 'paused')
  const current = paused ? undefined : rows.findLast(row => row.state === 'running')
  const busy = !paused && (active || !!current)
  // Receipts stay visible and own their details. Never offer a toggle that reveals nothing.
  const attention = rows.filter(row => row.androidHandoff || row.fileResult || row.fileReview || row.state === 'error' || row.state === 'waiting' || row.state === 'incomplete' || row.state === 'paused')
  const hasDetails = attention.length < rows.length && (rows.length > 1 || rows[0].details.length > 0)
  const cancelled = rows.some(row => row.state === 'cancelled')
  const unfinished = rows.some(row => ['pending', 'incomplete', 'skipped'].includes(row.state))
  const label = paused ? t('agentTasks.status.paused')
    : current ? current.kind === 'command' ? t('messageBubble.activity.runningCommand') : messageActivityLabel(current, t)
    : rows.some(row => row.state === 'error') ? t('messageBubble.activity.state.error')
      : rows.some(row => row.state === 'waiting') ? t('messageBubble.activity.state.waiting')
        : cancelled ? t('messageBubble.activity.state.cancelled')
          : unfinished ? t('messageBubble.activity.state.incomplete')
            : active ? t(`messageBubble.activity.${replyStarted ? 'generating' : 'working'}.active`)
              : t('messageBubble.activityTitle')
  const visibleRows = expanded ? rows : hasDetails ? attention : rows.filter(row => row.androidHandoff || row.fileResult || row.state !== 'done')
  const grammar = resolveThemeComponentExpression(canonicalThemeId, 'aiResponse').motion
  if (!hasDetails && !visibleRows.length && !notice && !busy) return null
  return (
    <View testID="message-activity-timeline" onLayout={() => onLayoutChangeRequest?.()} style={{ width: '100%', minWidth: 0, marginBottom: 8, gap: 2 }}>
      {hasDetails ? <IslePressable testID="message-activity-toggle" haptic accessibilityRole="button"
        accessibilityLabel={expanded ? t('messageBubble.activityTitle') : label}
        accessibilityHint={t(expanded ? 'messageBubble.activity.collapseHistory' : 'messageBubble.activity.expandHistory')}
        accessibilityState={{ expanded, busy }} accessibilityLiveRegion="polite"
        onPress={() => { setExpanded(value => !value); onLayoutChangeRequest?.({ force: !expanded }) }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: ISLE_MIN_TOUCH_TARGET }}>
        <AnimatedProcessStatusText label={expanded ? t('messageBubble.activityTitle') : label} active={Boolean(current) && !expanded} tone={colors.textSecondary}
          icon={current ? 'loader' : paused ? 'stop' : attention.some(row => !row.androidHandoff && !row.fileResult) ? 'warning' : cancelled ? 'stop' : 'history'} motion={motion} grammar={grammar}
          statusMotionPhase={current?.kind === 'thinking' ? 'thinking' : 'active-stage'} />
        <AppIcon name={expanded ? 'collapse' : 'back-next'} color={colors.textTertiary} size={14} />
      </IslePressable> : busy && !current ? <View accessible accessibilityLabel={label} accessibilityState={{ busy }} accessibilityLiveRegion="polite">
        <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 16 }}>{label}</Text>
      </View> : null}
      {visibleRows.map(row => (
        <MessageActivityItem key={row.id} row={row} maxHeight={maxHeight} motion={motion} onLayoutChangeRequest={onLayoutChangeRequest} />
      ))}
      {notice ? (
        <View accessibilityLiveRegion="polite" style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 8 }}>
          <AppIcon name="shield" color={colors.textSecondary} size={14} />
          <Text style={{ flex: 1, color: colors.textSecondary, fontSize: 12, lineHeight: 18, fontWeight: '700' }}>{notice}</Text>
        </View>
      ) : null}
    </View>
  )
}

function MessageActivityItem({ row, maxHeight, motion, onLayoutChangeRequest }: {
  row: MessageActivityRow
  maxHeight: number
  motion: MotionIntensity
  onLayoutChangeRequest?: (options?: { force?: boolean }) => void
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const grammar = resolveThemeComponentExpression(canonicalThemeId, 'aiResponse').motion
  const active = row.state === 'running'
  const canExpand = !!row.fileReview || row.details.length > 0
  const label = messageActivityLabel(row, t)
  const warning = row.state === 'error' || !!row.fileReview
  const tone = warning ? colors.error : active || row.androidHandoff || row.fileResult ? colors.textSecondary : colors.textTertiary
  const icon: AppIconName = row.androidHandoff ? 'external-link' : warning ? 'warning'
    : row.fileResult ? row.fileResult.applied ? 'check' : 'stop'
    : row.state === 'cancelled' || row.state === 'skipped' || row.state === 'incomplete' || row.state === 'paused' ? 'stop'
      : row.state === 'waiting' ? 'shield'
        : row.kind === 'thinking' ? 'reasoning'
          : row.kind === 'command' ? 'command'
            : row.kind === 'edit' ? 'edit'
              : row.kind === 'search' ? 'search'
                : row.state === 'done' ? 'check' : 'loader'
  const phase = ['command', 'edit', 'search', 'retrieval', 'tool', 'tool_request'].includes(row.kind)
    ? 'active-stage' : row.kind as ResponseLifecycleStage
  const durationMs = row.durationMs ?? (row.completedAt !== undefined && row.startedAt !== undefined
    ? Math.max(0, row.completedAt - row.startedAt) : undefined)
  const header = (
    <>
      <AnimatedProcessStatusText active={active} label={label} tone={tone} icon={icon} motion={motion} grammar={grammar}
        statusMotionPhase={phase} stageStartedAt={active ? row.startedAt : undefined} />
      {!active && durationMs !== undefined && durationMs > 0 ? (
        <Text accessible={false} style={{ color: colors.textTertiary, fontSize: 10, fontVariant: ['tabular-nums'] }}>{formatDuration(durationMs)}</Text>
      ) : null}
      {canExpand ? <AppIcon name={expanded ? 'collapse' : 'back-next'} color={colors.textTertiary} size={14} /> : null}
    </>
  )
  const headerStyle = { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 6, minWidth: 0, minHeight: canExpand ? ISLE_MIN_TOUCH_TARGET : 28, paddingVertical: 4 }
  return (
    <View testID={`message-activity-row-${row.id}`} style={{ minWidth: 0, width: '100%' }}>
      {canExpand ? (
        <IslePressable haptic accessibilityRole="button" accessibilityLabel={label}
          accessibilityHint={t(expanded ? 'messageBubble.activity.collapse' : 'messageBubble.activity.expand')}
          accessibilityState={{ expanded, busy: active }} accessibilityLiveRegion="polite" style={headerStyle}
          onPress={() => { setExpanded(value => !value); onLayoutChangeRequest?.({ force: !expanded }) }}>
          {header}
        </IslePressable>
      ) : (
        <View accessible accessibilityLabel={label} accessibilityState={{ busy: active }} accessibilityLiveRegion="polite" style={headerStyle}>{header}</View>
      )}
      {!expanded && row.state === 'error' && row.details.some(detail => detail.kind === 'output') ? (
        <Text selectable numberOfLines={3} style={{ color: colors.error, fontSize: 12, lineHeight: 18, marginLeft: 20, marginBottom: 6 }}>
          {row.details.find(detail => detail.kind === 'output')!.text}
        </Text>
      ) : null}
      {expanded && canExpand ? (
        <ScrollView testID={`message-activity-details-${row.id}`} nestedScrollEnabled style={{
          maxHeight, marginLeft: 20, marginBottom: 8, borderLeftWidth: grammar === 'material' ? 2 : StyleSheet.hairlineWidth,
          borderColor: colors.ui.semantic.chrome.border, paddingHorizontal: 10,
        }}>
          {row.fileReview ? (
            <Text selectable style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18, paddingVertical: 6 }}>
              {t(row.fileReview.permissionRequired ? 'messageBubble.activity.fileReview.permission' : 'messageBubble.activity.fileReview.nextStep')}
            </Text>
          ) : null}
          {row.details.map(detail => (
            <View key={detail.kind} style={{ gap: 4, paddingVertical: 6 }}>
              <Text style={{ color: colors.textSecondary, fontSize: 11, lineHeight: 16, fontWeight: '700' }}>{t(`messageBubble.activity.detail.${detail.kind}`)}</Text>
              <Text selectable style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18 }}>{detail.text}</Text>
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  )
}

type StreamingStatusPhase = ResponseLifecycleStage | 'thinking-done' | 'active-stage'

function AnimatedProcessStatusText({ active, label, tone, icon, motion, grammar, statusMotionPhase, stageStartedAt, previewText }: { active: boolean; label: string; tone: string; icon: AppIconName; motion: MotionIntensity; grammar: ThemeMotionGrammar; statusMotionPhase?: StreamingStatusPhase; stageStartedAt?: number; previewText?: string }) {
  const { colors } = useAppTheme()
  const [dotCount, setDotCount] = useState(1)
  // Reasoning keeps the full existing status motion with a live elapsed counter;
  // generating drops the shimmer for a lighter dots-only cadence, and a settled
  // thinking stage goes fully static instead of looping.
  const phaseShimmerEnabled = !statusMotionPhase ||
    statusMotionPhase === 'thinking' ||
    statusMotionPhase === 'active-stage' ||
    statusMotionPhase === 'preparing' ||
    statusMotionPhase === 'sending' ||
    statusMotionPhase === 'waiting' ||
    statusMotionPhase === 'working' ||
    statusMotionPhase === 'tool_calling'
  const shimmer = active && motion === 'full' && grammar !== 'precision' && phaseShimmerEnabled
  const dotsEnabled = active && (
    !statusMotionPhase ||
    statusMotionPhase === 'generating' ||
    statusMotionPhase === 'active-stage' ||
    statusMotionPhase === 'preparing' ||
    statusMotionPhase === 'sending' ||
    statusMotionPhase === 'waiting' ||
    statusMotionPhase === 'working' ||
    statusMotionPhase === 'tool_calling' ||
    statusMotionPhase === 'tool_result' ||
    (statusMotionPhase === 'thinking' && stageStartedAt === undefined)
  )
  const baseLabel = label.replace(/[.\u2026]+$/u, '').trimEnd()
  const displayLabel = dotsEnabled
    ? `${baseLabel}${'.'.repeat(motion === 'full' ? dotCount : 3)}`
    : statusMotionPhase === 'thinking' ? baseLabel : label
  const cycleMs = grammar === 'organic' ? 520 : grammar === 'fluid' ? 420 : 360
  const shimmerDuration = grammar === 'organic' ? 1800 : grammar === 'fluid' ? 1380 : 980
  const shimmerWidth = grammar === 'organic' ? 42 : grammar === 'fluid' ? 30 : 24
  const shimmerOpacity = grammar === 'organic' ? 0.1 : grammar === 'fluid' ? 0.18 : 0.12

  useEffect(() => {
    if (!dotsEnabled || motion !== 'full') {
      setDotCount(3)
      return
    }
    setDotCount(1)
    const timer = setInterval(() => {
      setDotCount((current) => current >= 3 ? 1 : current + 1)
    }, cycleMs)
    return () => clearInterval(timer)
  }, [cycleMs, dotsEnabled, motion])

  return (
    <View testID={`message-thinking-status-${grammar}`} style={{ flex: 1, flexShrink: 1, minWidth: 0, minHeight: 16, justifyContent: 'center', overflow: 'hidden' }}>
      <View
        key={label}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}
      >
        <AppIcon name={icon} color={tone} size={14} strokeWidth={appIconStroke.strong} />
        <Text
          accessibilityLabel={label}
          style={{ flexShrink: 1, color: tone, fontSize: 12, lineHeight: 16, fontWeight: '800', includeFontPadding: false }}
        >
          {displayLabel}
        </Text>
        {stageStartedAt !== undefined ? <LifecycleElapsedText startedAt={stageStartedAt} /> : null}
        {previewText ? (
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            accessible={false}
            style={{ flexShrink: 2, minWidth: 0, color: colors.textTertiary, fontSize: 11, lineHeight: 15, fontWeight: '500', opacity: 0.86 }}
          >
            {previewText}
          </Text>
        ) : null}
      </View>
      {shimmer ? <MotiView
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        from={{ translateX: -shimmerWidth, opacity: 0 }}
        animate={shimmer ? { translateX: 320, opacity: shimmerOpacity } : { translateX: -shimmerWidth, opacity: 0 }}
        transition={{ loop: shimmer, type: 'timing', duration: shimmer ? shimmerDuration : 1, easing: grammar === 'organic' ? Easing.inOut(Easing.sin) : Easing.inOut(Easing.cubic) }}
        style={{ position: 'absolute', top: -6, bottom: -6, left: 0, width: shimmerWidth, borderRadius: grammar === 'material' ? 2 : 12, backgroundColor: tone, transform: [{ rotate: grammar === 'material' ? '0deg' : '12deg' }] }}
      /> : null}
    </View>
  )
}

function LifecycleElapsedText({ startedAt }: { startedAt: number }) {
  const { colors } = useAppTheme()
  // The lifecycle timestamp is durable. This interval only refreshes its
  // elapsed projection, so rerenders never invent or reset work time.
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - startedAt))

  useEffect(() => {
    setElapsedMs(Math.max(0, Date.now() - startedAt))
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt))
    }, 1000)
    return () => clearInterval(timer)
  }, [startedAt])

  return (
    <Text
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{ color: colors.textTertiary, fontSize: 11, lineHeight: 15, fontWeight: '600', fontVariant: ['tabular-nums'], minWidth: 44 }}
    >
      {`· ${formatThinkingElapsed(elapsedMs)}`}
    </Text>
  )
}

function formatThinkingElapsed(ms: number): string {
  if (ms < 60000) {
    return `${Math.floor(ms / 1000)}s`
  }
  return formatDuration(ms)
}
