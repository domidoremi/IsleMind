import { useState } from 'react'
import { StyleSheet, View, type GestureResponderEvent } from 'react-native'
import type { Href } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { redactSensitiveText } from '@/core'
import type { UsageRecord, UsageRequestSummary } from '@/modules/diagnostics'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { usageRouteIdentity } from '@/presentation/features/settings/usageNavigation'
import { mapUsageExecutionRequest, usageAttemptFields, usageCount, usageCredentialGroupName, usageDateTime, usageDuration, usagePresentationStatus, usageResultLabel } from '@/presentation/features/settings/usageExecutionPresentation'
import { useSettingsStore } from '@/store/settingsStore'
import { UsageRequestDetail } from './UsageRequestDetail'

/** The ledger owns identities and outcomes; the card only presents its recorded sequence. */
export function UsageExecutionRequestCard({ request, attempts, dateTimeOptions, onNavigate }: {
  request: UsageRequestSummary
  attempts: readonly UsageRecord[]
  dateTimeOptions?: Intl.DateTimeFormatOptions
  onNavigate: (href: Href, event: GestureResponderEvent) => void
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const typography = colors.design!.semantic.typography
  const secondary = [typography.body, { color: colors.textSecondary }]
  const conversationId = usageRouteIdentity(request.conversationId)
  const messageId = usageRouteIdentity(request.messageId)
  const identity = `${request.reference.kind}-${request.reference.id}`
  const name = (id: string) => attempts.find(attempt => attempt.providerId === id)?.providerName ?? id
  const statusColor = request.status === 'success' ? colors.ui.tone.success.foreground
    : request.status === 'cancelled' ? colors.textSecondary : colors.ui.tone.warning.foreground
  return <WorkspaceSurface role="task" testID={`usage-request-${identity}`} style={styles.card}>
    <View style={styles.line}>
      <Text accessibilityRole="header" style={[typography.label, { color: statusColor }]}>{usageResultLabel(request.status, t)}</Text>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{usageDateTime(request.occurredAt, i18n.language, dateTimeOptions)}</Text>
    </View>
    <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('usage.originalModel')}</Text>
    <Text selectable style={[typography.title, { color: colors.text }]}>{redactSensitiveText(request.originalModel)}</Text>
    <Text selectable style={secondary}>{redactSensitiveText(name(request.originalProviderId))}</Text>
    <View style={[styles.readings, { borderColor: colors.ui.section.divider }]}>
      <View style={styles.reading}>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('usage.knownTokens')}</Text>
        <Text style={[typography.title, { color: colors.text }]}>{usageCount(request.summary.totalTokens, i18n.language)}</Text>
      </View>
      <View style={styles.reading}>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(request.reference.kind === 'attempt' ? 'usage.attemptDuration' : 'usage.requestDuration')}</Text>
        <Text style={[typography.title, { color: colors.text }]}>{usageDuration(request.durationMs ?? (request.reference.kind === 'attempt' ? request.summary.averageDurationMs : undefined))}</Text>
      </View>
    </View>
    {conversationId ? <IsleButton testID={`usage-open-message-${identity}`} label={t(messageId ? 'usage.openOriginalMessage' : 'usage.openConversation')}
      onPress={event => onNavigate({ pathname: '/chat/[id]', params: {
        id: encodeConversationRouteParam(conversationId), ...(messageId ? { messageId: encodeURIComponent(messageId) } : {}), returnTo: 'settings',
      } }, event)} /> : null}
    <Text accessibilityRole="header" style={[typography.label, { color: colors.text }]}>{t('usage.attemptTimeline')}</Text>
    {attempts.map((record, index) => <UsageAttempt key={record.id} record={record} position={index + 1}
      last={index === attempts.length - 1} dateTimeOptions={dateTimeOptions} />)}
    <Text style={secondary}>{t('usage.recordedAttemptsHint')}</Text>
    <IslePressable testID={`usage-request-details-${identity}`} accessibilityRole="button" accessibilityState={{ expanded: detailsOpen }}
      accessibilityLabel={t('usage.executionDetails')} onPress={() => setDetailsOpen(value => !value)} style={styles.disclosure}>
      <Text style={[typography.label, { color: colors.text, flex: 1 }]}>{t('usage.executionDetails')}</Text>
      <AppIcon name={detailsOpen ? 'collapse' : 'back-next'} color={colors.textSecondary} size={16} />
    </IslePressable>
    {detailsOpen ? <View style={styles.details}>
      <UsageRequestDetail detail={mapUsageExecutionRequest(request, t, i18n.language, name, dateTimeOptions)}
        redactedLabel={t('usage.redacted')} statusColor={statusColor} />
      <View style={styles.actions}>
        <IsleButton label={t('usage.openConnection')} onPress={event => onNavigate({ pathname: '/settings/providers', params: { providerId: encodeURIComponent(request.providerId), tab: 'connection', returnTo: 'settings' } }, event)} />
        <IsleButton label={t('usage.connectionUsage')} onPress={event => onNavigate({ pathname: '/settings/usage', params: { providerId: encodeURIComponent(request.providerId), view: 'requests', returnTo: 'settings' } }, event)} />
        {conversationId ? <>
          <IsleButton label={t('usage.conversationUsage')} onPress={event => onNavigate({ pathname: '/settings/usage', params: { conversationId: encodeURIComponent(conversationId), view: 'requests', returnTo: 'settings' } }, event)} />
          <IsleButton label={t('usage.contextSettings')} onPress={event => onNavigate({ pathname: '/settings/context', params: { conversationId: encodeURIComponent(conversationId), returnTo: 'settings' } }, event)} />
        </> : null}
      </View>
    </View> : null}
  </WorkspaceSurface>
}

function UsageAttempt({ record, position, last, dateTimeOptions }: {
  record: UsageRecord; position: number; last: boolean; dateTimeOptions?: Intl.DateTimeFormatOptions
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const [open, setOpen] = useState(false)
  const credentialGroupName = useSettingsStore(state => open ? usageCredentialGroupName(record, state.providers) : undefined)
  const typography = colors.design!.semantic.typography
  const statusColor = record.status === 'success' ? colors.ui.tone.success.foreground
    : record.status === 'cancelled' ? colors.textSecondary : colors.ui.tone.warning.foreground
  return <View testID={`usage-attempt-record-${record.id}`} style={styles.attempt}>
    <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.track}>
      <View style={[styles.dot, { backgroundColor: statusColor }]} />
      {!last ? <View style={[styles.connector, { backgroundColor: colors.ui.section.divider }]} /> : null}
    </View>
    <View style={styles.attemptBody}>
      <IslePressable testID={`usage-attempt-${position}`} accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={`${position}. ${redactSensitiveText(record.providerName)} · ${redactSensitiveText(record.upstreamModel)} · ${usageResultLabel(record.status, t)}`}
        onPress={() => setOpen(value => !value)} style={styles.attemptHeading}>
        <View style={styles.attemptTitle}>
          <Text style={[typography.label, { color: colors.text }]}>{position}. {redactSensitiveText(record.upstreamModel)}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{redactSensitiveText(record.providerName)}</Text>
          <Text style={[typography.caption, { color: statusColor }]}>{t(`usage.attemptReason.${record.attemptReason}`)} · {usageResultLabel(record.status, t)} · {usageDuration(record.durationMs)}</Text>
          {record.errorCode ? <Text style={[typography.caption, { color: colors.ui.tone.warning.foreground }]}>{redactSensitiveText(record.errorCode)}</Text> : null}
        </View>
        <AppIcon name={open ? 'collapse' : 'back-next'} color={colors.textSecondary} size={16} />
      </IslePressable>
      {open ? <UsageRequestDetail detail={{ requestId: record.id, title: t('usage.attempts'), status: usagePresentationStatus(record.status),
        statusLabel: usageResultLabel(record.status, t), fields: usageAttemptFields(record, t, i18n.language, credentialGroupName, dateTimeOptions) }}
        redactedLabel={t('usage.redacted')} statusColor={statusColor} /> : null}
    </View>
  </View>
}

const styles = StyleSheet.create({
  card: { minWidth: 0, gap: 12 },
  line: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  readings: { flexDirection: 'row', flexWrap: 'wrap', gap: 16, paddingVertical: 14, borderTopWidth: StyleSheet.hairlineWidth },
  reading: { minWidth: 0, flexBasis: 110, flexGrow: 1, gap: 4 },
  attempt: { flexDirection: 'row', minWidth: 0, gap: 10 },
  track: { width: 10, alignItems: 'center', paddingTop: 16 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  connector: { width: StyleSheet.hairlineWidth, flex: 1, marginTop: 5, marginBottom: -15 },
  attemptBody: { flex: 1, minWidth: 0, gap: 10 },
  attemptHeading: { minHeight: 44, minWidth: 0, flexDirection: 'row', gap: 8, alignItems: 'center', paddingVertical: 8 },
  attemptTitle: { minWidth: 0, flex: 1, gap: 4 },
  disclosure: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10 },
  details: { minWidth: 0, gap: 18 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
})
