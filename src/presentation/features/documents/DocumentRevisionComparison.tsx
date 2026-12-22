import { useMemo, useState } from 'react'
import { View, type GestureResponderEvent } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWebRevealFocus } from '@/hooks/useWebRevealFocus'
import { DocumentContextToggle } from './DocumentEditorTools'
import { describeRevisionChange, documentRevisionChanges } from './documentRevisionChanges'

type Versions = { before: string; proposed: string }

// Only the highlighted excerpt uses markers. The selectable originals stay exact.
const whitespace: Record<string, string> = { ' ': '·', '\t': '⇥', '\r': '␍', '\n': '↵' }
function markWhitespace(text: string) {
  return text.trim() ? text : text.replace(/\s/g, char => whitespace[char] ?? 'U+' + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'))
}

/** A local reading aid only. Both complete selectable texts remain below it. */
export function DocumentRevisionComparison({ before, proposed }: Versions) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  if (before === proposed) return <Text>{t('chat.workspaceReviewUnitCount', { count: 0 })}</Text>
  return <>
    <DocumentContextToggle testID="document-compare" label={t('skills.personalTemplates.compare.name')}
      open={open} onPress={() => setOpen(value => !value)} />
    {open ? <ChangeReader before={before} proposed={proposed} /> : null}
  </>
}

function ChangeReader({ before, proposed }: Versions) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const changes = useMemo(() => documentRevisionChanges(before, proposed), [before, proposed])
  const [page, setPage] = useState(0)
  const reveal = useWebRevealFocus<Text>()
  const index = Math.min(page, changes.length - 1)
  const change = useMemo(() => describeRevisionChange(changes[index]), [changes, index])
  function move(event: GestureResponderEvent, next: number) {
    // The pressed control becomes disabled at an edge. Keep keyboard focus in the pager.
    if (next === 0 || next === changes.length - 1) reveal.focusAfterKeyboardReveal(event, String(next))
    setPage(next)
  }
  return <View testID="document-changes" style={{ minWidth: 0, gap: 12, padding: 12,
    backgroundColor: colors.ui.semantic.surface.muted, borderRadius: colors.ui.radius.panel }}>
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
          {side === 'before' ? '− ' : '+ '}{t(side === 'before' ? 'documents.revision.before' : 'documents.revision.proposed')}
        </Text>
        <Text selectable style={{ color: colors.text }}>{change.prefix}<Text testID={'document-change-' + side}
          style={{ color: colors.ui.icon.accentForeground, backgroundColor: colors.ui.icon.accentBackground,
            fontWeight: '700', textDecorationLine: 'underline' }}>{markWhitespace(text)}</Text>{change.suffix}</Text>
      </View>
    })}
  </View>
}
