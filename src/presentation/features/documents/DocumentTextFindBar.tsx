import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text, TextInput } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { findDocumentText, type DocumentTextMatch } from './documentTextSearch'

type FindCursor = { body: string; query: string; start: number; count: number; ordinal: number; match: DocumentTextMatch }

export function DocumentTextFindBar({ body, disabled, onSelect, onClose }: {
  body: string
  disabled: boolean
  onSelect: (match: DocumentTextMatch) => boolean
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const [query, setQuery] = useState('')
  // Web textareas normalize CRLF and CR before exposing selection offsets.
  const text = useMemo(() => Platform.OS === 'web' ? body.replace(/\r\n?/g, '\n') : body, [body])
  const [cursor, setCursor] = useState<FindCursor | null>(null)
  const currentQuery = useRef(query)
  const currentCursor = useRef(cursor)
  const latest = useRef({ body, text, disabled, onSelect, onClose })
  latest.current = { body, text, disabled, onSelect, onClose }
  const active = cursor?.body === body && cursor.query === query ? cursor : null
  const result = useMemo(() => active ?? findDocumentText(text, query), [text, query, active])

  function navigate(direction: 'next' | 'previous') {
    const { body, text, disabled, onSelect } = latest.current
    const query = currentQuery.current
    if (disabled || !query) return
    const cursor = currentCursor.current
    const active = cursor?.body === body && cursor.query === query ? cursor : null
    const from = active ? active.start + (direction === 'next' ? 1 : -1) : direction === 'next' ? 0 : text.length
    const next = findDocumentText(text, query, { from, direction })
    if (next.match && onSelect(next.match)) {
      // Input, keyboard and repeat presses can arrive before React commits a render.
      const selected = { body, query, start: next.match.start, count: next.count, ordinal: next.ordinal, match: next.match }
      currentCursor.current = selected
      setCursor(selected)
    }
  }

  const keyboard = Platform.OS === 'web' ? {
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        latest.current.onClose()
      } else if (event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT') {
        event.preventDefault()
        event.stopPropagation()
        navigate(event.shiftKey ? 'previous' : 'next')
      }
    },
  } : {}

  return <View {...keyboard} testID="document-find-bar" style={styles.bar}>
    <TextInput testID="document-find-query" accessibilityLabel={t('documents.findInText')}
      placeholder={t('documents.findInText')} placeholderTextColor={colors.textTertiary}
      value={query} onChangeText={value => { currentQuery.current = value; currentCursor.current = null; setQuery(value); setCursor(null) }} autoFocus autoCapitalize="none" autoCorrect={false}
      maxLength={1024} editable={!disabled} returnKeyType="search" submitBehavior="submit"
      onSubmitEditing={Platform.OS === 'web' ? undefined : () => navigate('next')}
      style={[styles.input, { color: colors.text, borderColor: colors.ui.semantic.chrome.border }]} />
    <View style={styles.actions}>
      <Text testID="document-find-count" accessibilityLiveRegion="polite"
        style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>{query
          ? result.count ? t('documents.findCount', { current: active ? result.ordinal : 0, count: result.count }) : t('documents.findNoMatches')
          : t('documents.findHint')}</Text>
      <IsleButton compact label={t('documents.findPrevious')} testID="document-find-previous" disabled={disabled || !result.count} onPress={() => navigate('previous')} />
      <IsleButton compact label={t('documents.findNext')} testID="document-find-next" disabled={disabled || !result.count} onPress={() => navigate('next')} />
      <IsleButton compact label={t('common.close')} testID="document-find-close" onPress={onClose} />
    </View>
  </View>
}

const styles = StyleSheet.create({
  bar: { minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  input: { minWidth: 0, flexBasis: 200, flexGrow: 1, minHeight: 44, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 10 },
  actions: { maxWidth: '100%', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8 },
})
