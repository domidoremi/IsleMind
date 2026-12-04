import { useContext, useMemo, useState } from 'react'
import { View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { AppFontContext, Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { isProviderCitationSupportCurrent, parseProviderCitationSupport } from '@/core'
import { IsleButton, IslePanel } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { readVisibleChatMessageText, type ChatMessageTextSource } from '@/services/chatInternalOutputGuard'

export function ProviderCitationPassages({ value, message }: { value: unknown; message?: ChatMessageTextSource }) {
  const { t, i18n } = useTranslation()
  const { colors, design } = useAppTheme()
  const fontFamily = useContext(AppFontContext)
  const [expanded, setExpanded] = useState(false)
  const support = useMemo(() => parseProviderCitationSupport(value), [value])
  // Persisted byte ranges are provider-local, so they cannot prove visibility in chat.
  const { passages, current } = useMemo(() => {
    if (!support || message?.role !== 'assistant') return { passages: [], current: false }
    const visibleAnswerText = readVisibleChatMessageText(message, t)
    const passages = support.passages.filter(passage => visibleAnswerText.includes(passage.text))
    return {
      passages,
      current: passages.length > 0 && isProviderCitationSupportCurrent(support, message.responseText ?? message.content),
    }
  }, [message, support, t, i18n?.language])
  if (!support) {
    return <Text style={[design.semantic.typography.caption, { fontFamily, color: colors.textSecondary, marginHorizontal: 18, marginVertical: 8 }]}>
      {t('source.providerPassagesUnknown')}
    </Text>
  }
  if (!passages.length) return null
  return (
    <IslePanel material="raised" elevated={false} style={{ marginHorizontal: 12, marginTop: 8, padding: 12 }}>
      <IsleButton
        label={t(expanded ? 'source.hideProviderPassages' : 'source.showProviderPassages', { count: passages.length })}
        onPress={() => setExpanded((value) => !value)}
      />
      <Text style={[design.semantic.typography.caption, { fontFamily, color: colors.textSecondary, marginTop: 6 }]}>{t('source.providerPassagesNotice')}</Text>
      {!current ? <Text accessibilityRole="alert" style={[design.semantic.typography.caption, { fontFamily, color: colors.ui.tone.warning.foreground, marginTop: 6 }]}>
        {t('source.providerPassagesHistorical')}
      </Text> : null}
      {expanded ? <ScrollView style={{ maxHeight: 240, marginTop: 8 }} nestedScrollEnabled>
        <Text style={[design.semantic.typography.caption, { fontFamily, color: colors.textSecondary }]}>{t('source.providerPassagesRangeNotice')}</Text>
        {passages.map((passage, index) => <View key={index} style={{ marginTop: 12 }}>
          <Text selectable style={[design.semantic.typography.body, { fontFamily, color: colors.text }]}>{passage.text}</Text>
          <Text style={[design.semantic.typography.caption, { fontFamily, color: colors.textTertiary, marginTop: 4 }]}>
            {t('source.providerPassageRange', { part: passage.partIndex, start: passage.startByte, end: passage.endByte })}
          </Text>
        </View>)}
      </ScrollView> : null}
    </IslePanel>
  )
}
