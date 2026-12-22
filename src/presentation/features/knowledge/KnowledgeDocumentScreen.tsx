import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { useCallback, useRef, useState } from 'react'
import { BackHandler, Platform, View, type GestureResponderEvent } from 'react-native'
import { FlatList } from '@/components/ui/AppScrollView'
import { router, useFocusEffect, useNavigation } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleChip, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { KnowledgeLocalSource, KnowledgeLocalSourceReader } from '@/modules/knowledge'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useSourceReaderPosition, useSourceReadingSession } from '@/presentation/features/conversations/useSourceReadingSession'
import { formatKnowledgeMeta } from '@/services/contextAssetFormatters'

type SavedDocument = Extract<KnowledgeLocalSource, { type: 'knowledge' }>
type ReadState = { documentId: string; attempt: number } & (
  { status: 'loading' | 'missing' | 'error' } | { status: 'ready'; source: SavedDocument; refresh?: 'pending' | 'failed' }
)

/** Browses the current local document without manufacturing a conversation or a citation. */
export default function KnowledgeDocumentScreen({ documentId, readLocalSource }: {
  documentId: string; readLocalSource: KnowledgeLocalSourceReader['readLocalSource']
}) {
  const { colors } = useAppTheme()
  const { t, i18n } = useTranslation()
  const navigation = useNavigation()
  const typography = colors.design!.semantic.typography
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<ReadState>()
  const [detailsFor, setDetailsFor] = useState<string>()
  const current = state?.documentId === documentId && (state.status === 'ready' || state.attempt === attempt) ? state : undefined
  const refresh = current?.status === 'ready' ? (current.attempt === attempt ? current.refresh : 'pending') : undefined
  const status = current?.status ?? 'loading'
  const source = current?.status === 'ready' ? current.source : undefined
  const document = source?.document
  const readingKey = JSON.stringify([documentId, document?.updatedAt, status])
  const { chrome, session } = useSourceReadingSession(documentId)
  const list = useRef<FlatList>(null)
  const titleRef = useRef<View>(null)
  const headerRef = useRef<HTMLElement | null>(null)
  const setHeaderRef = useCallback((view: View | null) => {
    const previous = headerRef.current
    headerRef.current = view as unknown as HTMLElement | null
    if (view || !previous) return
    const owner = previous.ownerDocument
    if (!owner || !previous.contains(owner.activeElement)) return

    // The keyed list removes its controls after React detaches the header ref.
    queueMicrotask(() => {
      if (previous.isConnected || owner.activeElement !== owner.body || !navigation.isFocused()) return
      const title = titleRef.current as unknown as HTMLElement | null
      if (title?.isConnected) title.focus({ preventScroll: true })
    })
  }, [navigation])
  const reader = useSourceReaderPosition(session, readingKey, status !== 'loading',
    offset => list.current?.scrollToOffset({ offset, animated: false }), { progressive: true })

  useFocusEffect(useCallback(() => {
    const controller = new AbortController()
    const read = { documentId, attempt }
    setState(previous => previous?.documentId === documentId && previous.status === 'ready'
      ? { ...previous, ...read, refresh: 'pending' } : { ...read, status: documentId ? 'loading' : 'missing' })
    if (documentId) void (async () => {
      try {
        const value = await readLocalSource({ type: 'knowledge', documentId }, { signal: controller.signal })
        if (!controller.signal.aborted) setState(value?.type === 'knowledge' && value.document.id === documentId
          ? { ...read, status: 'ready', source: value } : { ...read, status: 'missing' })
      } catch {
        if (!controller.signal.aborted) setState(previous => previous?.documentId === documentId && previous.status === 'ready'
          ? { ...previous, ...read, refresh: 'failed' } : { ...read, status: 'error' })
      }
    })()
    return () => controller.abort()
  }, [documentId, attempt, readLocalSource]))

  const back = useCallback(() => {
    if (router.canGoBack()) router.back()
    else router.replace('/settings/knowledge')
  }, [])
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true })
    return () => subscription.remove()
  }, [back]))

  function refreshSavedSource(event: GestureResponderEvent) {
    if (Platform.OS === 'web') {
      // Refresh disables this button and may replace the status-specific list.
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    setAttempt(value => value + 1)
  }

  return <ThemeDetailFrame kind="source" title={t('contextExperience.documentReader')} titleRef={titleRef}
    contextLabel={t('settings.knowledge')} onBack={back} backLabel={t('common.back')}
    scrolled={chrome.scrolled} readingProgress={chrome.progress}>
    <View style={{ flex: 1, minHeight: 0, width: '100%', maxWidth: 960, alignSelf: 'center', padding: 12 }}>
      <WorkspaceSurface role="reading" style={{ flex: 1, minHeight: 0, padding: 16 }}>
        <FlatList key={readingKey} ref={list} {...reader} testID="knowledge-document-reader"
          style={{ flex: 1, minHeight: 0, minWidth: 0 }} data={source?.chunks ?? []}
          initialNumToRender={3} windowSize={5} keyExtractor={chunk => chunk.id}
          contentContainerStyle={{ paddingBottom: 24, gap: 24 }}
          ListHeaderComponent={<View ref={Platform.OS === 'web' ? setHeaderRef : undefined}
            testID="knowledge-document-reader-header" style={{ gap: 16 }}>
            <Text selectable accessibilityRole="header" style={[typography.headline, { color: colors.text }]}>
              {document?.title ?? t('contextExperience.documentReader')}
            </Text>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('contextExperience.savedTextNotice')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
              <IsleButton compact label={t('source.refreshSavedSource')} disabled={status === 'loading'} busy={refresh === 'pending'} onPress={refreshSavedSource} />
              {document ? <IslePressable accessibilityRole="button" accessibilityLabel={t('contextExperience.sourceDetails')}
                accessibilityState={{ expanded: detailsFor === documentId }} onPress={() => setDetailsFor(detailsFor === documentId ? undefined : documentId)}
                style={{ minHeight: 44, justifyContent: 'center' }}>
                <Text style={[typography.label, { color: colors.textSecondary }]}>{t('contextExperience.sourceDetails')} {detailsFor === documentId ? '−' : '+'}</Text>
              </IslePressable> : null}
            </View>
            {document && detailsFor === documentId ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{formatKnowledgeMeta(document, t, i18n.language)}</Text> : null}
            {status === 'loading' ? <AppLoadingIndicator accessibilityLabel={t('source.loadingSavedSource')} /> : null}
            {status === 'missing' || status === 'error' ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.textSecondary }]}>
              {t(status === 'missing' ? 'contextExperience.documentMissing' : 'source.savedSourceReadFailed')}
            </Text> : null}
            {refresh === 'failed' ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.textSecondary }]}>
              {t('contextExperience.documentRefreshFailed')}
            </Text> : null}
            {document && document.status !== 'ready' ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.textSecondary }]}>{t('source.savedDocumentNotReady')}</Text> : null}
            {source ? <IsleChip>{t('contextExperience.savedSections', { count: source.chunks.length })}</IsleChip> : null}
            {source && !source.chunks.length ? <Text style={[typography.body, { color: colors.textSecondary }]}>{t('source.noSavedText')}</Text> : null}
          </View>}
          renderItem={({ item }) => <View testID={`knowledge-section-${item.id}`} style={{ gap: 10 }}>
            <Text accessibilityRole="header" style={[typography.label, { color: colors.textSecondary }]}>
              {item.headingPath?.length ? item.headingPath.join(' / ') : t('source.savedSection', { index: (item.chunkIndex ?? item.ordinal) + 1 })}
            </Text>
            <Text selectable style={[typography.body, { color: colors.text }]}>{item.content}</Text>
          </View>} />
      </WorkspaceSurface>
    </View>
  </ThemeDetailFrame>
}
