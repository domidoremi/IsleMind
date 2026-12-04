import { useRef, type ReactNode } from 'react'
import { View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import type { MessageCitation } from '@/types/contextContracts'
import { useSourceReaderPosition, type SourceReadingSession } from './useSourceReadingSession'

export function WebSourceSnapshot({ url, citation, nativeFailure, onOpenExternal, context, reading }: {
  url?: string
  citation?: MessageCitation
  nativeFailure: boolean
  onOpenExternal?: () => Promise<void>
  context?: ReactNode
  reading?: SourceReadingSession
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const scroll = useRef<ScrollView>(null)
  const reader = useSourceReaderPosition(reading, 'captured', true, y => scroll.current?.scrollTo({ y, animated: false }))
  return <ScrollView ref={scroll} {...reader} testID="web-source-snapshot" style={{ flex: 1, minHeight: 0 }}
    contentContainerStyle={{ padding: 12, paddingBottom: 32 }}>
    <WorkspaceSurface role="reading" style={{ gap: 20 }}>
      <View style={{ gap: 10 }}>
        <Text style={[typography.label, { color: colors.textSecondary }]}>{t('source.capturedCitation')}</Text>
        <Text selectable accessibilityRole="header" style={[typography.headline, { color: colors.text }]}>{citation?.title ?? (url ? new URL(url).hostname : t('source.source'))}</Text>
        {url ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{url}</Text> : null}
      </View>
      <Text selectable testID="web-source-captured-excerpt" style={[typography.body, { color: colors.text }]}>
        {citation?.excerpt || t('taskWorkspace.source.noExcerpt')}
      </Text>
      <WorkspaceSurface role="support" style={{ gap: 10 }}>
        <Text style={[typography.label, { color: colors.text }]}>{t('source.previewUnavailable')}</Text>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          {t(!url ? 'taskWorkspace.source.originalUnavailable' : nativeFailure ? 'source.previewUnavailableMessage' : 'source.previewUnsupportedWebMessage')}
        </Text>
        {url && onOpenExternal ? <IsleButton compact label={t('source.openInBrowser')} tone="primary" onPress={() => void onOpenExternal()} style={{ alignSelf: 'flex-start' }} /> : null}
      </WorkspaceSurface>
      {context}
    </WorkspaceSurface>
  </ScrollView>
}
