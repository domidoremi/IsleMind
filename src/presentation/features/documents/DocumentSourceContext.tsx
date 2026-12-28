import { useLayoutEffect, useRef, useState } from 'react'
import { Platform, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { router } from 'expo-router'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { focusedWebPressTarget } from '@/hooks/useWebRevealFocus'
import type { DocumentDraft } from '@/modules/documents'
import { encodeDynamicRouteParam } from '@/presentation/app-shell/routeParams'
import type { DocumentSourceTab } from './documentEditorViewState'
import { documentDateLabel } from './documentDatePresentation'
import { DocumentRevisionComparison } from './DocumentRevisionComparison'

export function DocumentSourceContext({ draft, tab, busy, onRestoreReview, onRemoveReview }: {
  draft: DocumentDraft
  tab: DocumentSourceTab
  busy: boolean
  onRestoreReview?: () => Promise<boolean>
  onRemoveReview: () => void
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const origin = draft.origin
  const review = draft.reviewContext
  const changed = review && (draft.title !== review.title || draft.body !== review.body)
  const status = useRef<Text>(null)
  const pendingFocus = useRef<HTMLElement | null>(null)
  const [focusRequest, setFocusRequest] = useState(0)
  useLayoutEffect(() => {
    // The confirmation temporarily owns focus. Only replace the departed keyboard trigger.
    const trigger = pendingFocus.current
    pendingFocus.current = null
    const target = status.current as unknown as HTMLElement | null
    if (!trigger || trigger.isConnected || !target?.isConnected || trigger.ownerDocument !== target.ownerDocument) return
    const { activeElement, body } = trigger.ownerDocument
    if (!activeElement || activeElement === body || activeElement === trigger) target.focus()
  }, [focusRequest])
  const body = { ...typography.body, color: colors.text }
  const secondary = { ...typography.caption, color: colors.textSecondary }

  if (tab === 'review') return review ? <View testID="document-review-context" style={{ gap: 14 }}>
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('documents.review.title')}</Text>
    <Text selectable style={secondary}>{t('documents.review.notice')}</Text>
    <Text selectable style={secondary}>{t('documents.review.acceptedAt', { time: documentDateLabel(review.acceptedAt, i18n.language) })}</Text>
    <Text selectable accessibilityLiveRegion="polite" style={secondary}
      {...(!changed && Platform.OS === 'web' ? { ref: status, tabIndex: -1 as const } : undefined)}>
      {t(changed ? 'documents.review.changed' : 'documents.review.matches')}
    </Text>
    <DocumentRevisionComparison source="review" before={review.body} proposed={draft.body}
      titles={draft.title === review.title ? undefined : { before: review.title, proposed: draft.title }} />
    {changed && onRestoreReview ? <IsleButton multiline label={t('messageFocus.useVersion')} disabled={busy} onPress={event => {
      const press = (event?.nativeEvent ?? event) as unknown as PointerEvent | undefined
      const keyboard = press?.type === 'keyup' || (press?.type === 'click' && press.detail === 0 && !press.pointerType)
      const trigger = keyboard ? focusedWebPressTarget(event) : undefined
      void onRestoreReview().then(applied => {
        if (!applied || !trigger) return
        pendingFocus.current = trigger
        setFocusRequest(current => current + 1)
      })
    }} /> : null}
    <Text selectable style={[typography.label, { color: colors.text }]}>{review.title}</Text>
    <Text selectable testID="document-review-body" style={body}>{review.body}</Text>
    {review.sources.map((source, index) => <View key={`${index}:${source.citationId}`} style={{ gap: 6 }}>
      <Text selectable style={[typography.label, { color: colors.text }]}>[S{index + 1}] {source.title} · {t(`source.${source.type}`)}</Text>
      <Text selectable style={secondary}>{t('documents.review.sourceVersion', { id: source.documentId ?? source.citationId, citation: source.citationId, time: documentDateLabel(source.updatedAt, i18n.language) })}</Text>
      <Text selectable testID={`document-review-source-${index}`} style={body}>{source.text}</Text>
    </View>)}
    <IsleButton label={t('documents.review.remove')} disabled={busy} onPress={onRemoveReview} />
  </View> : null

  if (!origin) return null
  return <View testID="document-origin" style={{ gap: 14 }}>
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('documents.originTitle')}</Text>
    <Text selectable style={secondary}>{t('documents.originNotice')}</Text>
    <Text selectable style={body}>{origin.conversationTitle} · {documentDateLabel(origin.messageTimestamp, i18n.language)}</Text>
    <Text selectable style={secondary}>{t(`documents.originStatus_${origin.messageStatus}`)}{origin.model ? ` · ${origin.model}` : ''}</Text>
    <Text selectable style={secondary}>{t(draft.body === origin.originalText ? 'documents.originUnchanged' : 'documents.originEdited')}</Text>
    <DocumentRevisionComparison source="origin" before={origin.originalText} proposed={draft.body} />
    <IsleButton label={t('documents.openChat')} onPress={() => router.push({ pathname: '/chat/[id]', params: {
      id: encodeDynamicRouteParam(origin.conversationId), messageId: encodeURIComponent(origin.messageId), returnTo: 'documents',
    } })} />
    <Text selectable style={body}>{origin.originalText}</Text>
    {origin.citations.map((citation, index) => <View key={`${index}:${citation.id}`} style={{ gap: 6 }}>
      <Text selectable style={[typography.label, { color: colors.text }]}>[{index + 1}] {citation.title} · {t(`source.${citation.type}`)}</Text>
      {citation.excerpt ? <Text selectable style={secondary}>{citation.excerpt}</Text> : null}
      {citation.url ? <Text selectable style={secondary}>{citation.url}</Text> : null}
    </View>)}
  </View>
}
