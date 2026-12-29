import { useRef, type ReactNode } from 'react'
import { Platform, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import type { MessageCitation } from '@/types/contextContracts'
import { useSourceReaderPosition, type SourceReadingSession } from './useSourceReadingSession'

interface SnapshotProps {
  url?: string
  citation?: MessageCitation
  reading?: SourceReadingSession
}

// Some providers reuse the raw address as the title. Show and copy it only via the filtered URL.
export function capturedSourceTitle(citation?: MessageCitation) {
  if (!citation) return undefined
  const title = citation.title.trim()
  if (citation.type === 'web' && (title === citation.url?.trim() || title === citation.sourceUri?.trim())) return undefined
  return title ? citation.title : undefined
}

export function CapturedSourceSnapshot({ url, citation, children, reading }: SnapshotProps & { children?: ReactNode }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const scroll = useRef<ScrollView>(null)
  const reader = useSourceReaderPosition(reading, 'captured', true, y => scroll.current?.scrollTo({ y, animated: false }))
  const web = !citation || citation.type === 'web'
  return <ScrollView ref={scroll} {...reader} testID={web ? 'web-source-snapshot' : 'source-captured-snapshot'} style={{ flex: 1, minHeight: 0 }}
    contentContainerStyle={{ padding: 12, paddingBottom: 32 }}>
    <WorkspaceSurface role="reading" style={{ gap: 20 }}>
      <View style={{ gap: 10 }}>
        <Text style={[typography.label, { color: colors.textSecondary }]}>{t('source.capturedCitation')}</Text>
        <Text selectable accessibilityRole="header" style={[typography.headline, { color: colors.text }]}>{capturedSourceTitle(citation) ?? (url ? new URL(url).hostname : t('source.source'))}</Text>
        {url ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{url}</Text> : null}
      </View>
      <Text selectable testID={web ? 'web-source-captured-excerpt' : undefined} style={[typography.body, { color: colors.text }]}>
        {citation?.excerpt?.trim() ? citation.excerpt : t('taskWorkspace.source.noExcerpt')}
      </Text>
      {children}
    </WorkspaceSurface>
  </ScrollView>
}

export function WebSourceSnapshot({ url, citation, nativeFailure, openingOriginal, onOpenExternal, context, reading }: SnapshotProps & {
  nativeFailure: boolean
  openingOriginal?: boolean
  onOpenExternal?: () => Promise<void>
  context?: ReactNode
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  return <CapturedSourceSnapshot url={url} citation={citation} reading={reading}>
    <WorkspaceSurface role="support" style={{ gap: 10 }}>
      <Text style={[typography.label, { color: colors.text }]}>{t('source.previewUnavailable')}</Text>
      {!url || nativeFailure || Platform.OS === 'web' ? <Text style={[typography.caption, { color: colors.textSecondary }]}>
        {t(!url ? 'taskWorkspace.source.originalUnavailable' : nativeFailure ? 'source.previewUnavailableMessage' : 'source.previewUnsupportedWebMessage')}
      </Text> : null}
      {url && onOpenExternal ? <IsleButton compact label={t('source.openInBrowser')} tone="primary" busy={openingOriginal}
        disabled={openingOriginal} onPress={() => void onOpenExternal()} style={{ alignSelf: 'flex-start' }} /> : null}
    </WorkspaceSurface>
    {context}
  </CapturedSourceSnapshot>
}
