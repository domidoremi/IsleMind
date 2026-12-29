import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { useRef, useState, type ReactNode, type Ref } from 'react'
import { View, type PressableProps } from 'react-native'
import { FlatList } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleChip, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { KnowledgeLocalSourceReader } from '@/modules/knowledge'
import type { MessageCitation } from '@/types/contextContracts'
import { formatMemoryTime } from '@/services/contextAssetFormatters'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { useCanonicalSourceController } from './useCanonicalSourceController'
import { useSourceReaderPosition, type SourceReadingSession } from './useSourceReadingSession'
import { SourceExcerptAction } from './SourceExcerptAction'
import { useSourceActionFocus } from './useSourceActionFocus'

export interface CanonicalSourceReaderProps {
  conversationId: string
  messageId: string
  messageTimestamp: number
  citation: MessageCitation
  readLocalSource: KnowledgeLocalSourceReader['readLocalSource']
  header: ReactNode
  reading?: SourceReadingSession
  requestedSectionId?: string
  excerptUpdatedAt?: number
}

/** A disposable, scoped read projection; captured citation text is never rewritten. */
export function CanonicalSourceReader({ conversationId, messageId, messageTimestamp, citation, readLocalSource, header, reading, requestedSectionId, excerptUpdatedAt }: CanonicalSourceReaderProps) {
  const { colors } = useAppTheme()
  const { t, i18n } = useTranslation()
  const layout = useWorkspaceLayout()
  const controller = useCanonicalSourceController({ conversationId, messageId, citation, readLocalSource, requestedSectionId })
  const { document, memory, chunks, citedChunk, selectedChunk, showAll, updatedAt, status, refreshing, refreshFailed } = controller
  const [detailsKey, setDetailsKey] = useState<string>()
  const detailsIdentity = JSON.stringify([conversationId, messageId, citation.id])
  const commandFocus = useSourceActionFocus(JSON.stringify([
    conversationId, messageId, citation.type, citation.id, citation.documentId, citation.chunkId, requestedSectionId,
  ]), status === 'loading')
  const detailsOpen = detailsKey === detailsIdentity
  const typography = colors.design!.semantic.typography
  const list = useRef<FlatList>(null)
  const readingKey = JSON.stringify(['saved', conversationId, messageId, citation.id, requestedSectionId, updatedAt, showAll, status])
  const reader = useSourceReaderPosition(reading, readingKey, status !== 'loading',
    offset => list.current?.scrollToOffset({ offset, animated: false }), { progressive: true })
  const textStyle = { ...typography.body, color: colors.text }
  const captionStyle = { ...typography.caption, color: colors.textSecondary }

  return (
    <WorkspaceSurface role="reading" testID="source-local-workspace" style={{ flex: 1, minHeight: 0, marginHorizontal: 12, marginTop: 12, marginBottom: 16, paddingHorizontal: 16, paddingVertical: 0 }}>
    <FlatList key={readingKey} ref={list} {...reader}
      onScrollBeginDrag={() => { reader.onScrollBeginDrag(); commandFocus.cancel() }}
      testID="canonical-source-reader"
      style={{ flex: 1, minWidth: 0, minHeight: 0 }}
      data={controller.visibleChunks}
      keyExtractor={(chunk) => chunk.id}
      initialNumToRender={3}
      windowSize={5}
      contentContainerStyle={{ paddingTop: 24, paddingBottom: 40, gap: 20 }}
      ListHeaderComponent={
        <View style={{ gap: 12 }}>
          <View testID="source-reader-commands" style={{ minWidth: 0, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            {status !== 'ready' ? <Text testID="source-reader-label" style={[typography.label, {
              color: colors.textSecondary, flexGrow: 1, flexBasis: layout.wide ? 'auto' : '100%',
            }]}>{t('source.currentSavedSource')}</Text> : null}
            <View testID="source-reader-actions" style={{ minWidth: 0, maxWidth: '100%', flexShrink: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {selectedChunk && chunks.length > 1 ? <SourceReaderAction controlRef={commandFocus.sections}
                label={t(showAll ? requestedSectionId ? 'source.excerpt.showSelectedSection' : 'source.showCitedSection' : 'source.showAllSavedSections', { count: chunks.length })}
                onPress={event => { commandFocus.request('sections', event?.currentTarget); controller.toggleSections() }} /> : null}
              {status !== 'unlinked' ? <SourceReaderAction controlRef={commandFocus.refresh} label={t('source.refreshSavedSource')}
                onPress={event => { commandFocus.request('refresh', event?.currentTarget); controller.refreshSource() }} /> : null}
            </View>
          </View>
          <Text selectable accessibilityRole="header" style={[typography.headline, { color: colors.text }]}>{document?.title ?? citation.title}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
          {refreshing || refreshFailed || !detailsOpen ? <Text accessibilityRole={refreshFailed ? 'alert' : undefined}
            accessibilityLiveRegion="polite" style={[captionStyle, { flex: 1, minWidth: 0 }]}>
            {t(refreshing ? 'source.loadingSavedSource' : refreshFailed ? 'contextExperience.documentRefreshFailed' : 'source.currentSavedSourceSummary')}
          </Text> : null}
          <IslePressable testID="source-reader-details" accessibilityRole="button" accessibilityLabel={t('source.savedSourceDetails')}
            accessibilityState={{ expanded: detailsOpen }} onPress={() => setDetailsKey(detailsOpen ? undefined : detailsIdentity)}
            style={{ minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 4 }}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('source.savedSourceDetails')} {detailsOpen ? '−' : '+'}</Text>
          </IslePressable>
          </View>
          {detailsOpen ? <View testID="source-reader-metadata" style={{ gap: 8 }}>
            {!refreshing && !refreshFailed ? <Text style={captionStyle}>{t('source.currentSavedSourceNotice')}</Text> : null}
            {updatedAt !== undefined ? <Text style={captionStyle}>
              {t('source.savedUpdatedAt', { date: formatMemoryTime(updatedAt, i18n.language) })}
            </Text> : null}
          </View> : null}
            {updatedAt !== undefined && updatedAt > messageTimestamp ? (
              <Text accessibilityRole="alert" style={captionStyle}>{t('source.updatedAfterResponse')}</Text>
            ) : null}
            {updatedAt !== undefined && excerptUpdatedAt !== undefined && updatedAt !== excerptUpdatedAt ? (
              <Text accessibilityRole="alert" style={captionStyle}>{t('source.excerpt.sourceChanged')}</Text>
            ) : null}
            {status === 'loading' ? <AppLoadingIndicator accessibilityLabel={t('source.loadingSavedSource')} style={{ marginTop: 12 }} /> : null}
            {status === 'missing' || status === 'unlinked' || status === 'error' ? (
              <Text accessibilityRole="alert" style={{ ...textStyle, marginTop: 12 }}>
                {t(status === 'missing' ? 'source.savedSourceMissing' : status === 'unlinked' ? 'source.savedSourceUnlinked' : 'source.savedSourceReadFailed')}
              </Text>
            ) : null}
            {document ? (
              <View style={{ gap: 8 }}>
                {requestedSectionId ? <Text accessibilityRole={selectedChunk ? undefined : 'alert'} style={captionStyle}>
                  {t(selectedChunk ? 'source.excerpt.selectedSection' : 'source.excerpt.sectionMissing')}
                </Text> : null}
                {document.status !== 'ready' ? <Text accessibilityRole="alert" style={textStyle}>{t('source.savedDocumentNotReady')}</Text> : null}
                {citation.chunkId && !citedChunk ? <Text accessibilityRole="alert" style={textStyle}>{t('source.citedSectionMissing')}</Text> : null}
                {!chunks.length ? <Text style={textStyle}>{t('source.noSavedText')}</Text> : null}
              </View>
            ) : null}
            {memory ? (
              <View style={{ gap: 8, marginTop: 12 }}>
                <IsleChip>{t(`source.memoryStatus_${memory.status}`)}</IsleChip>
                <Text selectable style={textStyle}>{memory.content}</Text>
                <SourceExcerptAction refreshing={refreshing} source={{ conversationId, messageId, citationId: citation.id, title: citation.title,
                  scope: 'saved', updatedAt, availableText: memory.content }} />
              </View>
            ) : null}
        </View>
      }
      ListFooterComponent={<View testID="source-captured-context" style={{ paddingTop: 8 }}>{header}</View>}
      renderItem={({ item }) => (
        <View testID={`source-section-${item.id}`} style={{ gap: 10 }}>
          <Text accessibilityRole="header" style={[typography.label, { color: colors.textSecondary }]}>
            {t(item.id === citation.chunkId ? 'source.savedCitedSection' : 'source.savedSection', { index: (item.chunkIndex ?? item.ordinal) + 1 })}
          </Text>
          {item.headingPath?.length ? <Text style={captionStyle}>{item.headingPath.join(' / ')}</Text> : null}
          <Text selectable style={textStyle}>{item.content}</Text>
          {document?.status === 'ready' && !refreshFailed ? <SourceExcerptAction refreshing={refreshing} source={{ conversationId, messageId, citationId: citation.id,
            title: document.title, documentId: document.id, chunkId: item.id, updatedAt,
            scope: 'saved', availableText: item.content }} /> : null}
        </View>
      )}
    />
    </WorkspaceSurface>
  )
}

function SourceReaderAction({ label, onPress, controlRef }: {
  label: string; onPress: PressableProps['onPress']; controlRef: Ref<View>
}) {
  const { colors } = useAppTheme()
  const [focused, setFocused] = useState(false)
  return <IslePressable ref={controlRef} accessibilityRole="button" accessibilityLabel={label} haptic onPress={onPress}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    style={{ minWidth: 44, minHeight: 44, maxWidth: '100%', flexShrink: 1, justifyContent: 'center',
      paddingHorizontal: 12, paddingVertical: 8, borderRadius: colors.design!.semantic.radius.medium,
      borderWidth: 1, borderColor: focused ? colors.ui.semantic.control.focus : 'transparent',
      backgroundColor: colors.ui.minimal ? 'transparent' : colors.ui.icon.accentBackground }}>
    <Text style={[colors.design!.semantic.typography.label, { color: colors.text, textAlign: 'center' }]}>{label}</Text>
  </IslePressable>
}
