import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BackHandler, Platform, View, type GestureResponderEvent } from 'react-native'
import { FlatList } from '@/components/ui/AppScrollView'
import { router, useFocusEffect, useIsFocused, useNavigation } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { Text, type TextInput } from '@/components/ui/AppText'
import { IsleButton, IsleChip, IsleIconButton, IslePressable, IsleSearchField } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { KnowledgeLocalSource, KnowledgeLocalSourceReader } from '@/modules/knowledge'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useSourceReaderPosition, useSourceReadingSession } from '@/presentation/features/conversations/useSourceReadingSession'
import { formatKnowledgeMeta } from '@/services/contextAssetFormatters'
import { createSearchScheduler } from '@/utils/searchScheduler'
import { firstSectionHighlight, matchSections, normalizeSectionSearch, sectionHeading } from './knowledgeSectionSearch'

type SavedDocument = Extract<KnowledgeLocalSource, { type: 'knowledge' }>
type ReadState = { documentId: string; attempt: number } & (
  { status: 'loading' | 'missing' | 'error' } | { status: 'ready'; source: SavedDocument; refresh?: 'pending' | 'failed' }
)

function useSectionSearch(chunks: SavedDocument['chunks'] | undefined) {
  const [query, setQuery] = useState<string>()
  const open = Boolean(chunks?.length) && query !== undefined
  useEffect(() => { if (!chunks?.length) setQuery(undefined) }, [chunks])
  const needle = open ? normalizeSectionSearch(query ?? '') : ''
  const request = useMemo(() => chunks && needle ? { chunks, needle } : undefined, [chunks, needle])
  const [result, setResult] = useState<{ request: typeof request; rows: SavedDocument['chunks'] }>()
  useFocusEffect(useCallback(() => {
    if (!request) { setResult(undefined); return }
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      const { signal } = controller
      const rows = await createSearchScheduler(signal).scan(matchSections(request.chunks, request.needle))
      if (rows && !signal.aborted) setResult({ request, rows })
    }, 120)
    return () => { clearTimeout(timer); controller.abort() }
  }, [request]))
  const rows = !request ? chunks : result?.request === request ? result.rows : undefined
  return { open, query, setQuery, needle, rows, pending: Boolean(request && !rows) }
}

const Highlight = memo(function Highlight({ text, needle }: { text: string; needle: string }) {
  const { colors } = useAppTheme()
  const hit = useMemo(() => firstSectionHighlight(text, needle), [text, needle])
  if (!hit) return text
  const tone = colors.ui.tone.info
  return <>{text.slice(0, hit.start)}<Text style={{ backgroundColor: tone.background, color: tone.foreground,
    textDecorationLine: 'underline' }}>{text.slice(hit.start, hit.end)}</Text>{text.slice(hit.end)}</>
})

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
  const search = useSectionSearch(source?.chunks)
  const input = useRef<TextInput>(null)
  const filtering = Boolean(search.needle)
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
  const reader = useSourceReaderPosition(session, readingKey, !filtering && status !== 'loading',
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

  const { open, setQuery } = search
  // Keep the query across visits, but never let a queued event from an old
  // field or Back handler change a different document or search session.
  const focused = useIsFocused()
  const controls = useMemo(() => ({ documentId, focused, open }), [documentId, focused, open])
  const currentControls = useRef<typeof controls | null>(null)
  useLayoutEffect(() => {
    currentControls.current = controls
    return () => { currentControls.current = null }
  }, [controls])
  const canInteract = useCallback(() =>
    currentControls.current === controls && controls.focused && navigation.isFocused(), [controls, navigation])
  const back = useCallback(() => {
    if (!canInteract()) return false
    if (open) setQuery(undefined)
    else if (router.canGoBack()) router.back()
    else router.replace('/settings/knowledge')
    return true
  }, [canInteract, open, setQuery])
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', back)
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
    scrolled={!filtering && chrome.scrolled} readingProgress={filtering ? 0 : chrome.progress}
    actions={source?.chunks.length ? <IsleIconButton size="sm" label={t(open ? 'common.close' : 'common.search')}
      onPress={() => { if (canInteract()) setQuery(open ? undefined : '') }}>
      {foreground => <AppIcon name={open ? 'close' : 'search'} color={foreground} size={17} strokeWidth={appIconStroke.fine} />}
    </IsleIconButton> : null}>
    <View style={{ flex: 1, minHeight: 0, width: '100%', maxWidth: 960, alignSelf: 'center', padding: 12 }}>
      <WorkspaceSurface role="reading" style={{ flex: 1, minHeight: 0, padding: 16 }}>
        {open ? <IsleSearchField compact autoFocus autoCapitalize="none" autoComplete="off" autoCorrect={false} returnKeyType="search"
          inputRef={input} testID="knowledge-section-search" accessibilityLabel={t('common.search')} placeholder={t('common.search')}
          value={search.query} pending={search.pending} pendingAccessibilityLabel={t('common.loading')}
          onChangeText={text => {
            if (canInteract()) setQuery(previous => previous === undefined ? undefined : text)
          }}
          clearAccessibilityLabel={t('common.clearSearch')} clearAccessibilityHint={t('common.clearSearchHint')}
          onClear={() => { if (canInteract()) input.current?.focus() }} containerStyle={{ marginBottom: 8 }}
          onKeyPress={event => {
            const key = event.nativeEvent
            if (Platform.OS !== 'web' || key.key !== 'Escape' || ('isComposing' in key && key.isComposing) || !canInteract()) return
            event.preventDefault()
            setQuery(undefined)
            const title = titleRef.current as unknown as HTMLElement | null
            title?.focus({ preventScroll: true })
          }} /> : null}
        {/* RN Web interprets on-drag as any scroll, including restoring the reader on clear. */}
        <FlatList key={filtering ? search.pending ? 'finding' : 'found' : readingKey} ref={list}
          {...(filtering ? {} : reader)} testID="knowledge-document-reader" keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'web' ? 'none' : 'on-drag'}
          style={{ flex: 1, minHeight: 0, minWidth: 0 }} data={search.rows ?? []}
          initialNumToRender={3} windowSize={5} keyExtractor={chunk => chunk.id}
          contentContainerStyle={{ paddingBottom: 24, gap: 24 }}
          ListHeaderComponent={<View ref={Platform.OS === 'web' ? setHeaderRef : undefined}
            testID="knowledge-document-reader-header" style={{ gap: 16 }}>
            {document ? <>
            <Text selectable accessibilityRole="header" numberOfLines={filtering ? 1 : undefined}
              style={[filtering ? typography.label : typography.headline, { color: colors.text }]}>
              {document.title}
            </Text>
            {!filtering ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('contextExperience.savedTextNotice')}</Text> : null}
            </> : null}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
              <IsleButton compact label={t('source.refreshSavedSource')} disabled={status === 'loading'} busy={refresh === 'pending'} onPress={refreshSavedSource} />
              {filtering ? <Text testID="knowledge-section-count" accessibilityLiveRegion="polite" style={[typography.label, { color: colors.textSecondary }]}>
                {search.rows ? `${search.rows.length} / ${source?.chunks.length}` : t('common.loading')}
              </Text> : document ? <IslePressable accessibilityRole="button" accessibilityLabel={t('contextExperience.sourceDetails')}
                accessibilityState={{ expanded: detailsFor === documentId }} onPress={() => setDetailsFor(detailsFor === documentId ? undefined : documentId)}
                style={{ minHeight: 44, justifyContent: 'center' }}>
                <Text style={[typography.label, { color: colors.textSecondary }]}>{t('contextExperience.sourceDetails')} {detailsFor === documentId ? '−' : '+'}</Text>
              </IslePressable> : null}
            </View>
            {!filtering && document && detailsFor === documentId ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{formatKnowledgeMeta(document, t, i18n.language)}</Text> : null}
            {status === 'loading' ? <AppLoadingIndicator accessibilityLabel={t('source.loadingSavedSource')} /> : null}
            {status === 'missing' || status === 'error' ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.textSecondary }]}>
              {t(status === 'missing' ? 'contextExperience.documentMissing' : 'source.savedSourceReadFailed')}
            </Text> : null}
            {refresh === 'failed' ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.textSecondary }]}>
              {t('contextExperience.documentRefreshFailed')}
            </Text> : null}
            {document && document.status !== 'ready' ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.textSecondary }]}>{t('source.savedDocumentNotReady')}</Text> : null}
            {!filtering && source ? <IsleChip>{t('contextExperience.savedSections', { count: source.chunks.length })}</IsleChip> : null}
            {filtering && search.rows?.length === 0 ? <Text accessibilityLiveRegion="polite" style={[typography.body, { color: colors.textSecondary }]}>
              {t('capabilityExperience.noResults')}
            </Text> : null}
            {source && !source.chunks.length ? <Text style={[typography.body, { color: colors.textSecondary }]}>{t('source.noSavedText')}</Text> : null}
          </View>}
          renderItem={({ item }) => <View testID={`knowledge-section-${item.id}`} style={{ gap: 10 }}>
            <Text accessibilityRole="header" style={[typography.label, { color: colors.textSecondary }]}>
              {item.headingPath?.length ? <Highlight text={sectionHeading(item)} needle={search.needle} />
                : t('source.savedSection', { index: (item.chunkIndex ?? item.ordinal) + 1 })}
            </Text>
            <Text selectable style={[typography.body, { color: colors.text }]}>
              {filtering ? <Highlight text={item.content} needle={search.needle} /> : item.content}
            </Text>
          </View>} />
      </WorkspaceSurface>
    </View>
  </ThemeDetailFrame>
}
