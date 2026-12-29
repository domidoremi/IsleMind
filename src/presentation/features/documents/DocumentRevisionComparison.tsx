import { useMemo, useState } from 'react'
import { View, type GestureResponderEvent } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWebRevealFocus } from '@/hooks/useWebRevealFocus'
import { DocumentContextToggle } from './DocumentEditorTools'
import { documentDateLabel } from './documentDatePresentation'
import type { DocumentSourceTab } from './documentEditorViewState'
import { describeRevisionChange, documentRevisionChanges } from './documentRevisionChanges'

type Versions = { before: string; proposed: string }
type Comparison = Versions & { titles?: Versions } & (
  | { source?: DocumentSourceTab }
  | { source: 'saved'; savedAt: number }
)

const versionLabels = {
  origin: ['documents.originTitle', 'documents.body'],
  review: ['documents.review.title', 'documents.body'],
  saved: ['common.saved', 'documents.unsaved'],
  proposed: ['documents.revision.before', 'documents.revision.proposed'],
} as const

// Only the highlighted excerpt uses markers. The selectable originals stay exact.
const whitespace: Record<string, string> = { ' ': '·', '\t': '⇥', '\r': '␍', '\n': '↵' }
function markWhitespace(text: string) {
  return text.trim() ? text : text.replace(/\s/g, char => whitespace[char] ?? 'U+' + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'))
}

/** Never recompute a large comparison on each keystroke or reopen an old page on undo. */
export function DocumentRevisionComparison(props: Comparison) {
  const { t } = useTranslation()
  const [snapshot, setSnapshot] = useState<Comparison>()
  const open = !!snapshot && snapshot.source === props.source && snapshot.before === props.before && snapshot.proposed === props.proposed
    && snapshot.titles?.before === props.titles?.before && snapshot.titles?.proposed === props.titles?.proposed
  if (snapshot && !open) setSnapshot(undefined)
  if (props.before === props.proposed && !props.titles) {
    return props.source ? null : <Text>{t('chat.workspaceReviewUnitCount', { count: 0 })}</Text>
  }
  const [beforeLabel, afterLabel] = versionLabels[props.source ?? 'proposed']
  return <>
    <DocumentContextToggle testID="document-compare" label={t(beforeLabel) + ' → ' + t(afterLabel)}
      open={open} onPress={() => setSnapshot(current => current ? undefined : props)} />
    {open ? <ChangeReader {...snapshot} /> : null}
  </>
}

function ChangeReader(props: Comparison) {
  const { before, proposed, source, titles } = props
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const changes = useMemo(() => {
    const body = documentRevisionChanges(before, proposed)
    return titles ? [titles, ...body] : body
  }, [before, proposed, titles])
  const [page, setPage] = useState(0)
  const reveal = useWebRevealFocus<Text>()
  const index = Math.min(page, changes.length - 1)
  const change = useMemo(() => describeRevisionChange(changes[index]), [changes, index])
  const title = titles && index === 0
  const [beforeLabel, afterLabel] = versionLabels[source ?? 'proposed']
  const field = t(title ? 'documents.documentTitle' : 'documents.body')
  const previousLabel = t(beforeLabel) + ((source === 'review' && title) || source === 'saved' ? ' · ' + field : '')
  const nextLabel = source === 'saved' ? t(afterLabel) + ' · ' + field : source ? field : t(afterLabel)
  function move(event: GestureResponderEvent, next: number) {
    // The pressed control becomes disabled at an edge. Keep keyboard focus in the pager.
    if (next === 0 || next === changes.length - 1) reveal.focusAfterKeyboardReveal(event, String(next))
    setPage(next)
  }
  return <View testID="document-changes" style={{ minWidth: 0, gap: 12, padding: 12,
    backgroundColor: colors.ui.semantic.surface.muted, borderRadius: colors.ui.radius.panel }}>
    {source === 'saved' ? <Text style={{ color: colors.textSecondary }}>
      {t('documents.updated', { time: documentDateLabel(props.savedAt, i18n.language) })}
    </Text> : null}
    {changes.length > 1 ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
      <IsleButton compact label={t('routing.previous')} disabled={index === 0} onPress={event => move(event, index - 1)} style={{ minHeight: 44 }} />
      <Text {...(reveal.targetId === String(index) ? { ref: reveal.targetRef, tabIndex: -1 as const } : undefined)}
        accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{index + 1} / {changes.length}</Text>
      <IsleButton compact label={t('routing.next')} disabled={index === changes.length - 1} onPress={event => move(event, index + 1)} style={{ minHeight: 44 }} />
    </View> : null}
    {(['before', 'proposed'] as const).map(side => {
      const text = change[side]
      if (!text) return null
      return <View key={side} style={{ gap: 4 }}>
        <Text style={{ color: colors.textSecondary, fontWeight: '700' }}>
          {side === 'before' ? '− ' + previousLabel : '+ ' + nextLabel}
        </Text>
        <Text selectable style={{ color: colors.text }}>{change.prefix}<Text testID={'document-change-' + side}
          style={{ color: colors.ui.icon.accentForeground, backgroundColor: colors.ui.icon.accentBackground,
            fontWeight: '700', textDecorationLine: 'underline' }}>{markWhitespace(text)}</Text>{change.suffix}</Text>
      </View>
    })}
  </View>
}
