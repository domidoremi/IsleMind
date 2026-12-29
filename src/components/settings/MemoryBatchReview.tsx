import { useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWebRevealFocus } from '@/hooks/useWebRevealFocus'
import { formatMemoryMeta } from '@/services/contextAssetFormatters'
import type { MemoryItem } from '@/types/contextContracts'

/** Read only the review snapshots, never the live catalog behind the dialog. */
export function MemoryBatchReview({ memories, pageSize }: { memories: readonly MemoryItem[]; pageSize: number }) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const reveal = useWebRevealFocus<Text>()
  const [shown, setShown] = useState(0)
  const expanded = shown > 0
  const next = Math.min(shown + pageSize, memories.length)
  const range = next === shown + 1 ? String(next) : `${shown + 1}–${next}`
  return <View style={{ gap: 12 }}>
    <IsleButton multiline accessibilityState={{ expanded }}
      label={[t('contextPanel.memoryCount', { count: memories.length }), t(expanded ? 'common.collapse' : 'common.expand')].join(' · ')}
      onPress={() => setShown(expanded ? 0 : next)} />
    {memories.slice(0, shown).map((memory, index) => {
      const position = `${index + 1} / ${memories.length}`
      // Focusing the whole entry scrolls to the middle of long memories on Web.
      return <View key={memory.id} style={{ gap: 4, minWidth: 0 }}>
        <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 20 }}
          {...(reveal.targetId === memory.id ? { ref: reveal.targetRef, tabIndex: -1 } : {})}>
          {position} · {formatMemoryMeta(memory, t, i18n.language)}
        </Text>
        <Text selectable style={{ color: colors.text, fontSize: 15, lineHeight: 22 }}>{memory.content}</Text>
      </View>
    })}
    {expanded && shown < memories.length ? <IsleButton multiline
      label={`${t('common.expand')} · ${range} / ${memories.length}`}
      onPress={event => {
        reveal.focusAfterKeyboardReveal(event, memories[shown].id)
        setShown(next)
      }} /> : null}
  </View>
}
