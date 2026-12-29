import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { BackHandler, Linking, Platform, View, type GestureResponderEvent } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import type { WebViewProps } from 'react-native-webview'
import { router, useLocalSearchParams, useFocusEffect, useIsFocused } from 'expo-router'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { type IsleBackgroundState } from '@/components/ui/isle'
import { IslePanel } from '@/components/ui/isle'
import { IsleButton } from '@/components/ui/isle'
import { IsleChip } from '@/components/ui/isle'
import { IsleIconButton, IslePressable, IsleSection } from '@/components/ui/isle'
import { RenderGuard } from '@/components/ui/RenderGuard'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useChatStore } from '@/store/chatStore'
import { useIsleDialog } from '@/components/ui/isle'
import type { MessageCitation } from '@/types/contextContracts'
import type { ProcessTrace } from '@/core'
import { collectVisibleProcessTraces, formatDuration, formatProcessTraceForCopy, formatProcessTraceForDisplay, isAgentIntentTrace, isAgentPlanTrace, isAgentWorkflowEnvelopeTrace, metadataSummaryForTrace, normalizeTraceStatuses, traceStageLabel, traceStatusLabel } from '@/components/chat/tracePresentation'
import { WORK_ARTIFACT_WORKFLOW_CONTRACT } from '@/modules/integrations'
import { isAllowedWebViewNavigation, safeHttpUrl, webViewOriginWhitelist } from '@/utils/sourceUrlSafety'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { encodeDynamicRouteParam } from '@/presentation/app-shell/routeParams'
import type { KnowledgeLocalSourceReader } from '@/modules/knowledge'
import { CanonicalSourceReader } from './CanonicalSourceReader'
import { buildSourceCitationNavigation, resolveCapturedCitation } from './sourceCitationSelection'
import { SourceCitationNavigation } from './SourceCitationNavigation'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { ProviderCitationPassages } from './ProviderCitationPassages'
import { useActionFeedback } from '@/hooks/useActionFeedback'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from '@/presentation/app-shell/clipboardRuntime'
import { ActionFeedback } from '@/components/ui/ActionFeedback'
import { PageFeedbackRegion } from '@/components/ui/PageFeedback'
import { IsleEmptyState } from '@/components/ui/isle/EmptyState'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { CapturedSourceSnapshot, capturedSourceTitle, WebSourceSnapshot } from './WebSourceSnapshot'
import { SourceExcerptAction } from './SourceExcerptAction'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { useSourceReadingSession, useSourceReaderPosition, type SourceReadingSession } from './useSourceReadingSession'

type ProcessTraceGroupKey = 'agentPlan' | 'context' | 'search' | 'toolActivity' | 'agentSynthesis' | 'agentRecovery' | 'other'

export default function SourceScreen({ readLocalSource }: Pick<KnowledgeLocalSourceReader, 'readLocalSource'>) {
  const { colors } = useAppTheme()
  const layout = useWorkspaceLayout()
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const params = useLocalSearchParams<{ conversationId?: string; messageId?: string; citationId?: string; kind?: string; url?: string; qaErrorBoundary?: string; qaCapture?: string; excerptScope?: string; documentId?: string; chunkId?: string; capturedAt?: string }>()
  const { excerptScope } = params
  const excerptLink = excerptScope !== undefined
  // A direct /source route can arrive without the Markdown or native link parser.
  const validAddress = !excerptLink || ((excerptScope === 'captured' || excerptScope === 'saved')
    && [params.conversationId, params.messageId, params.citationId].every(value => typeof value === 'string' && value.trim()))
  const conversationId = validAddress ? firstParam(params.conversationId) : undefined
  const conversation = useChatStore((state) => state.conversations.find((item) => item.id === conversationId))
  const ensureConversationLoaded = useChatStore((state) => state.ensureLoaded)
  const [conversationRead, setConversationRead] = useState<{ id?: string; status: 'loading' | 'missing' | 'failed' }>({ status: 'loading' })
  const [readRetry, setReadRetry] = useState(0)
  const titleRef = useRef<View>(null)
  const messageId = validAddress ? firstParam(params.messageId) : undefined
  const citationId = validAddress ? firstParam(params.citationId) : undefined
  const message = conversation?.messages.find((item) => item.id === messageId)
  const citations = message?.citations ?? []
  const traces = useMemo(() => normalizeTraceStatuses(message ? collectVisibleProcessTraces(message) : [], message?.status ?? 'done'), [message])
  // Preserve the legacy default only when its identity resolves uniquely.
  const selectedCitationId = citationId ?? (excerptLink ? undefined : citations[0]?.id)
  const citation = resolveCapturedCitation(citations, selectedCitationId)
  // A fragment can choose a section only inside the original citation's saved document.
  const requestedSectionId = excerptScope === 'saved' && citation?.type === 'knowledge' && citation.documentId
    && params.documentId === citation.documentId && typeof params.chunkId === 'string' ? params.chunkId : undefined
  const { capturedAt } = params
  const excerptUpdatedAt = excerptScope === 'saved' && (requestedSectionId || citation?.type === 'memory')
    && typeof capturedAt === 'string' && /^[0-9]+$/.test(capturedAt) && Number.isSafeInteger(Number(capturedAt)) ? Number(capturedAt) : undefined
  // Only standalone links own their URL. Answer links always use the captured source.
  const standalone = !excerptLink && params.conversationId === undefined && params.messageId === undefined && params.citationId === undefined
  const sourceUrl = safeHttpUrl(standalone ? firstParam(params.url) : citation?.url)
  const isLocalCitation = citation?.type === 'knowledge' || citation?.type === 'memory'
  const [webKey, setWebKey] = useState(0)
  const [readerBackgroundState, setReaderBackgroundState] = useState<IsleBackgroundState>('idle')

  const mode = !excerptLink && firstParam(params.kind) === 'process' ? 'process' : 'source'
  const webPreviewSupported = Platform.OS !== 'web'
  const webUrl = mode === 'source' && !excerptLink && !isLocalCitation ? sourceUrl : undefined
  const externalUrl = mode === 'source' ? sourceUrl ?? safeHttpUrl(citation?.sourceUri) : undefined
  const waitingForConversation = Boolean(conversationId && !conversation && (conversationRead.id !== conversationId || conversationRead.status !== 'missing'))
  const copyText = useMemo(() => {
    if (waitingForConversation) return ''
    if (mode === 'process') return buildSourceProcessTraceCopyText(traces)
    const url = excerptLink || citation?.type === 'web' ? externalUrl : sourceUrl
    return [capturedSourceTitle(citation), url, citation?.excerpt].filter(text => text?.trim()).join('\n\n')
  }, [citation, excerptLink, externalUrl, mode, sourceUrl, traces, waitingForConversation])
  const focused = useIsFocused()
  // A new target or Refresh needs fresh state and callback ownership, not just a new WebView URI.
  const webReaderKey = JSON.stringify([conversationId, messageId, citation?.id, webUrl, webKey])
  const readingIdentity = JSON.stringify([conversationId, messageId, selectedCitationId, citation?.type, citation?.documentId, citation?.chunkId,
    excerptScope, requestedSectionId, excerptUpdatedAt, mode, webUrl, webKey])
  const { chrome: readingChrome, session: reading } = useSourceReadingSession(readingIdentity)
  // A return visit can restore its scroll offset, never its old actions or pending open checks.
  const visit = useMemo(() => ({ readingIdentity, copyText, externalUrl, focused }), [readingIdentity, copyText, externalUrl, focused])
  const copyFeedback = useActionFeedback(visit)
  const opening = useActionFeedback(visit, 0)
  const openingOriginal = opening.phase === 'pending'
  const copyPending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const committedVisit = useRef<typeof visit | undefined>(undefined)
  useLayoutEffect(() => {
    committedVisit.current = focused ? visit : undefined
    return () => { committedVisit.current = undefined }
  }, [focused, visit])
  const processBackgroundState: IsleBackgroundState = traces.some((trace) => trace.status === 'error')
    ? 'error'
    : traces.some((trace) => trace.status === 'pending' || trace.status === 'running')
      ? 'active'
      : 'idle'
  const backgroundState: IsleBackgroundState = mode === 'process'
    ? processBackgroundState
    : webUrl && webPreviewSupported
      ? readerBackgroundState
      : 'idle'
  const title = mode === 'process' ? t('source.process') : t('source.source')
  const subtitle = mode === 'process'
    ? [t('source.completed', { count: traces.filter((trace) => trace.status === 'done').length }), t('source.errors', { count: traces.filter((trace) => trace.status === 'error').length }), t('source.cancelled', { count: traces.filter((trace) => trace.status === 'cancelled').length }), t('source.skipped', { count: traces.filter((trace) => trace.status === 'skipped').length })].join(' · ')
    : getSourceSubtitle(citation, webUrl, t)
  const returnToConversation = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
      return
    }
    if (conversationId) {
      router.replace({ pathname: '/chat/[id]', params: {
        id: encodeDynamicRouteParam(conversationId),
        ...(messageId ? { messageId: encodeURIComponent(messageId) } : {}),
      } })
      return
    }
    router.replace('/')
  }, [conversationId, messageId])

  if (firstParam(params.qaErrorBoundary) === '1' && firstParam(params.qaCapture) === 'key-visual-gaps') {
    throw new Error('QA forced source render failure')
  }

  useEffect(() => {
    if (!conversationId || conversation) return
    const controller = new AbortController()
    setConversationRead({ id: conversationId, status: 'loading' })
    void ensureConversationLoaded(conversationId, controller.signal).then(() => {
      if (!controller.signal.aborted) setConversationRead({ id: conversationId, status: 'missing' })
    }).catch(() => {
      if (!controller.signal.aborted) setConversationRead({ id: conversationId, status: 'failed' })
    })
    return () => controller.abort()
  }, [conversationId, conversation?.id, ensureConversationLoaded, readRetry])

  useEffect(() => {
    if (mode === 'process') return
    setReaderBackgroundState(webUrl && webPreviewSupported ? 'active' : 'idle')
  }, [mode, webReaderKey, webUrl, webPreviewSupported])

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return undefined
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      returnToConversation()
      return true
    })
    return () => subscription.remove()
  }, [returnToConversation]))

  function retryConversation(event: GestureResponderEvent) {
    if (Platform.OS === 'web') {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    setReadRetry(value => value + 1)
  }

  async function copyCurrent() {
    if (committedVisit.current !== visit || isWebClipboardWritePending()) return
    if (copyText) await copyFeedback.run(() => writeClipboardText(copyText))
  }

  async function openExternal() {
    if (!externalUrl || committedVisit.current !== visit) return
    await opening.run(async () => {
      try {
        const canOpen = await Linking.canOpenURL(externalUrl)
        if (committedVisit.current !== visit) return false
        if (canOpen) {
          await Linking.openURL(externalUrl)
          return true
        }
      } catch {
        // Capability checks and launch attempts can both reject.
      }
      if (committedVisit.current === visit) {
        dialog.toast({ title: t('source.cannotOpen'), message: t('source.cannotOpenMessage'), tone: 'danger' })
      }
      return false
    })
  }

  function selectSource(id: string) {
    if (committedVisit.current !== visit) return
    router.setParams({ citationId: encodeURIComponent(id), kind: undefined, url: undefined, excerptScope: undefined,
      documentId: undefined, chunkId: undefined, capturedAt: undefined })
  }

  const capturedActions = mode === 'source' && citation ? <>
    {conversationId && messageId && citation.excerpt ? <SourceExcerptAction source={{ conversationId, messageId, citationId: citation.id,
      title: citation.title, availableText: citation.excerpt, scope: 'captured',
      ...(isLocalCitation ? { documentId: citation.documentId, chunkId: citation.chunkId } : {}) }} /> : null}
    {citation.type === 'web' ? <ProviderCitationPassages key={citation.id} value={citation.providerSupport} message={message} /> : null}
  </> : null
  const showCitationNavigation = mode === 'source' && citations.length > 1
  const showSelectionHint = showCitationNavigation && !layout.wide && !citation
    && buildSourceCitationNavigation(citations, selectedCitationId).selectable.size > 0

  return (
    <ThemeDetailFrame
      kind="source"
      title={title}
      titleRef={titleRef}
      subtitle={subtitle}
      onBack={returnToConversation}
      backLabel={t(conversationId ? 'source.backToChat' : 'common.back')}
      backgroundState={backgroundState}
      scrolled={readingChrome.scrolled} readingProgress={readingChrome.progress}
      actions={
        <View style={{ flexDirection: 'row', gap: 7 }}>
          {copyText ? <IsleIconButton label={t(copyFeedback.phase === 'success' ? 'common.copied' : 'common.copy')} size="sm"
            disabled={copyPending || copyFeedback.phase === 'pending'} onPress={() => void copyCurrent()}>
            {foreground => <AppIcon name={copyFeedback.phase === 'success' ? 'check' : 'copy'} color={copyFeedback.phase === 'success' ? colors.ui.tone.success.foreground : foreground} size={17} strokeWidth={appIconStroke.fine} />}
          </IsleIconButton> : null}
          {webUrl && webPreviewSupported ? (
              <IsleIconButton label={t('common.refresh')} size="sm" onPress={() => setWebKey((value) => value + 1)}>
                {foreground => <AppIcon name="refresh" color={foreground} size={17} strokeWidth={appIconStroke.fine} />}
              </IsleIconButton>
          ) : null}
          {externalUrl ? (
              <IsleIconButton label={t('source.openOriginal')} size="sm" disabled={openingOriginal} onPress={() => void openExternal()}>
                {foreground => <AppIcon name="external-link" color={foreground} size={17} strokeWidth={appIconStroke.fine} />}
              </IsleIconButton>
          ) : null}
        </View>
      }
    >
      <View style={{ flex: 1, minWidth: 0, width: '100%', maxWidth: layout.maxWidth, alignSelf: 'center' }}>
        <PageFeedbackRegion style={{ marginHorizontal: 18 }} />
        {copyText ? <ActionFeedback phase={copyFeedback.phase} successLabel={t('common.copied')} errorLabel={t('source.clipboardUnavailable')} style={{ paddingHorizontal: 18 }} testID="source-copy-feedback" /> : null}
        <View testID="source-workspace" style={{ flex: 1, minHeight: 0, minWidth: 0, flexDirection: layout.wide ? 'row' : 'column' }}>
        {showCitationNavigation ? <View testID="source-navigation-column" style={{
          minWidth: 0, flexBasis: layout.wide ? layout.sidebarWidth : 'auto', flexShrink: layout.wide ? 0 : 1,
          minHeight: 0, paddingHorizontal: 12, paddingTop: 12, paddingBottom: layout.wide ? 16 : 0,
        }}>
          <WorkspaceSurface role="support" style={{ flex: layout.wide ? 1 : undefined, minHeight: 0, padding: 8 }}>
          <SourceCitationNavigation citations={citations} selectedId={selectedCitationId} wide={layout.wide} onSelect={selectSource} />
          </WorkspaceSurface>
        </View> : null}
        <View testID="source-reading-column" style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <RenderGuard label={mode === 'process' ? t('source.process') : t('source.source')}>
          {waitingForConversation ? (
            <View style={{ padding: 24, gap: 12 }}>
              <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t(conversationRead.id === conversationId && conversationRead.status === 'failed' ? 'conversation.loadFailed' : 'common.loading')}</Text>
              {conversationRead.id === conversationId && conversationRead.status === 'failed' ? <IsleButton label={t('common.retry')} onPress={retryConversation} /> : null}
            </View>
          ) : mode === 'process' ? (
            <ProcessReader key={readingIdentity} traces={traces} reading={reading} />
          ) : citation && excerptLink && (excerptScope === 'captured' || citation.type === 'web') ? (
            <CapturedSourceSnapshot key={readingIdentity} url={externalUrl} citation={citation} reading={reading}>
              {capturedActions}
              {citation.type === 'memory' || (citation.type === 'knowledge' && citation.documentId) ? (
                <IsleButton label={t('source.currentSavedSource')} onPress={() => selectSource(citation.id)} />
              ) : null}
            </CapturedSourceSnapshot>
          ) : webUrl ? (
            <WebReader key={webReaderKey} reading={reading} url={webUrl} citation={citation} context={capturedActions}
              previewSupported={webPreviewSupported} openingOriginal={openingOriginal} onOpenExternal={openExternal} onBackgroundStateChange={setReaderBackgroundState} />
          ) : citation?.type === 'web' ? (
            <WebSourceSnapshot url={externalUrl} citation={citation} reading={reading} context={capturedActions}
              nativeFailure={false} openingOriginal={openingOriginal} onOpenExternal={openExternal} />
          ) : (
            <LocalSourceReader reading={reading} citation={citation} showSelectionHint={showSelectionHint} context={capturedActions} conversationId={conversationId} messageId={messageId} messageTimestamp={message?.timestamp} readLocalSource={readLocalSource} requestedSectionId={requestedSectionId} excerptUpdatedAt={excerptUpdatedAt} />
          )}
        </RenderGuard>
        </View>
        </View>
      </View>
    </ThemeDetailFrame>
  )
}

function buildSourceProcessTraceCopyText(traces: ProcessTrace[]): string {
  return traces
    .filter((trace) => !trace.metadata?.hiddenSignature && Boolean(trace.title || trace.content))
    .map(formatProcessTraceForCopy)
    .filter(Boolean)
    .join('\n\n')
}

function WebReader({
  url,
  citation,
  previewSupported,
  openingOriginal,
  onOpenExternal,
  onBackgroundStateChange,
  context,
  reading,
}: {
  url: string
  citation?: MessageCitation
  previewSupported: boolean
  openingOriginal: boolean
  onOpenExternal: () => Promise<void>
  onBackgroundStateChange: (state: IsleBackgroundState) => void
  context?: ReactNode
  reading?: SourceReadingSession
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const [loading, setLoading] = useState(previewSupported)
  const [failed, setFailed] = useState(false)
  const [WebViewComponent, setWebViewComponent] = useState<React.ComponentType<WebViewProps> | null>(null)

  useEffect(() => {
    // The Web shim neither throws nor emits load/error events. Do not mount it.
    if (!previewSupported) return
    let mounted = true
    try {
      const webviewModule = require('react-native-webview') as typeof import('react-native-webview')
      if (mounted) {
        setWebViewComponent(() => webviewModule.WebView)
      }
    } catch {
      if (mounted) {
        setLoading(false)
        setFailed(true)
      }
    }
    return () => {
      mounted = false
    }
  }, [previewSupported])

  useEffect(() => {
    onBackgroundStateChange(!previewSupported ? 'idle' : failed ? 'error' : loading || !WebViewComponent ? 'active' : 'idle')
  }, [failed, loading, onBackgroundStateChange, previewSupported, WebViewComponent])

  if (!previewSupported || failed) return <WebSourceSnapshot url={url} citation={citation}
    nativeFailure={previewSupported} openingOriginal={openingOriginal} onOpenExternal={onOpenExternal} context={context} reading={reading} />

  return (
    <View style={{ flex: 1 }}>
      <WorkspaceSurface role="support" style={{ marginHorizontal: 12, marginTop: 10, marginBottom: 8, padding: 0 }}>
        <View style={{ paddingHorizontal: 14, paddingVertical: 11 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
            <View style={{ width: 26, height: 26, borderRadius: colors.ui.radius.controlSmall, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ui.icon.accentBackground }}>
              <AppIcon name="globe" color={colors.ui.icon.accentForeground} size={15} strokeWidth={appIconStroke.strong} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ color: colors.text, fontSize: 14, lineHeight: 19, fontWeight: '800', includeFontPadding: false }}>{citation?.title ?? hostFromUrl(url)}</Text>
              <Text numberOfLines={1} style={{ color: colors.textTertiary, fontSize: 11, lineHeight: 15, marginTop: 1, includeFontPadding: false }}>{hostFromUrl(url)}</Text>
            </View>
          </View>
          {citation?.excerpt ? (
            <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 17, marginTop: 6 }}>{citation.excerpt}</Text>
          ) : null}
        </View>
        {context}
      </WorkspaceSurface>
        <View style={{ flex: 1 }}>
          {loading || !WebViewComponent ? <ReaderSkeleton label={t('source.loadingPreview')} /> : null}
          {WebViewComponent ? (
            <WebViewComponent
              source={{ uri: url }}
              originWhitelist={webViewOriginWhitelist(url)}
              startInLoadingState={false}
              onShouldStartLoadWithRequest={(request) => isAllowedWebViewNavigation(request.url, url)}
              onScroll={event => {
                const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
                reading?.report('web', { offset: Math.max(0, contentOffset.y), contentHeight: contentSize.height, viewportHeight: layoutMeasurement.height })
              }}
              onLoadEnd={() => setLoading(false)}
              onError={() => {
                setLoading(false)
                setFailed(true)
              }}
              onHttpError={() => {
                setLoading(false)
                setFailed(true)
              }}
              setSupportMultipleWindows={false}
              style={{ flex: 1, backgroundColor: colors.material.sheet.body }}
            />
          ) : null}
        </View>
    </View>
  )
}

function LocalSourceReader({ citation, showSelectionHint, conversationId, messageId, messageTimestamp, readLocalSource, context, reading, requestedSectionId, excerptUpdatedAt }: {
  citation?: MessageCitation; conversationId?: string; messageId?: string; messageTimestamp?: number
  showSelectionHint: boolean
  readLocalSource: KnowledgeLocalSourceReader['readLocalSource']
  context?: ReactNode
  reading?: SourceReadingSession
  requestedSectionId?: string
  excerptUpdatedAt?: number
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const [metadataKey, setMetadataKey] = useState<string>()
  const key = JSON.stringify([conversationId, messageId, citation?.type, citation?.id, citation?.documentId, citation?.chunkId])
  const metadataOpen = metadataKey === key
  if (!citation || !conversationId || !messageId || messageTimestamp === undefined) {
    return (
      <IsleEmptyState title={t('source.noSource')} description={showSelectionHint ? t('source.noSourceMessage') : undefined} icon="source" />
    )
  }
  return <CanonicalSourceReader reading={reading} citation={citation} conversationId={conversationId} messageId={messageId} messageTimestamp={messageTimestamp} readLocalSource={readLocalSource} requestedSectionId={requestedSectionId} excerptUpdatedAt={excerptUpdatedAt} header={
    <WorkspaceSurface role="support" testID="source-captured-evidence" style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Text style={[colors.design!.semantic.typography.label, { color: colors.textSecondary, flex: 1 }]}>{t('source.capturedCitation')}</Text>
        <IslePressable testID="source-captured-details" accessibilityRole="button" accessibilityLabel={t('taskWorkspace.source.details')}
          accessibilityState={{ expanded: metadataOpen }} onPress={() => setMetadataKey(metadataOpen ? undefined : key)}
          style={{ minHeight: 44, paddingHorizontal: 8, justifyContent: 'center' }}>
          <Text style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>{t('taskWorkspace.source.details')}</Text>
        </IslePressable>
      </View>
      {citation.excerpt ? <Text selectable style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{citation.excerpt}</Text> : null}
      {context}
      {metadataOpen ? <View style={{ gap: 12 }}>
        <Text style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>{formatCitationMeta(citation, t)}</Text>
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
          <SourceMetaChip label={t(`source.${citation.type}`)} />
          {citation.chunkIndex !== undefined ? <SourceMetaChip label={t('source.citation', { index: citation.chunkIndex + 1 })} /> : null}
          {citation.score !== undefined ? <SourceMetaChip label={t('source.score', { score: citation.score.toFixed(2) })} /> : null}
          {citation.similarityScore !== undefined ? <SourceMetaChip label={t('source.similarity', { score: citation.similarityScore.toFixed(2) })} /> : null}
          {citation.rerankScore !== undefined ? <SourceMetaChip label={t('source.rerank', { score: citation.rerankScore.toFixed(2) })} /> : null}
          {citation.compressionRatio !== undefined ? <SourceMetaChip label={t('source.compression', { ratio: Math.round(citation.compressionRatio * 100) })} /> : null}
          {citation.qualityScore !== undefined ? <SourceMetaChip label={t('source.quality', { score: citation.qualityScore.toFixed(2) })} /> : null}
          {citation.retrievalStage ? <SourceMetaChip label={citation.retrievalStage} /> : null}
          {citation.sourceReason ? <SourceMetaChip label={citation.sourceReason} /> : null}
          {citation.headingPath?.length ? <SourceMetaChip label={citation.headingPath.slice(-2).join(' / ')} /> : null}
          {citation.sourceUri ? <SourceMetaChip label={hostOrFile(citation.sourceUri)} /> : null}
          {citation.documentId ? <SourceMetaChip label={`doc ${citation.documentId.slice(0, 8)}`} /> : null}
          {citation.chunkId ? <SourceMetaChip label={`chunk ${citation.chunkId.slice(0, 8)}`} /> : null}
        </View>
      </View> : null}
    </WorkspaceSurface>
  } />
}

function ProcessReader({ traces, reading }: { traces: ProcessTrace[]; reading?: SourceReadingSession }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const { width, fontScale } = useWorkspaceViewport()
  const compact = width / fontScale < 430
  const scroll = useRef<ScrollView>(null)
  const reader = useSourceReaderPosition(reading, 'process', true, y => scroll.current?.scrollTo({ y, animated: false }))
  const groups = buildProcessTraceGroups(traces, t)

  if (!traces.length) {
    return (
      <View style={{ flex: 1, padding: 24, justifyContent: 'center' }}>
        <Text style={{ color: colors.text, fontSize: 19, fontWeight: '800' }}>{t('source.noProcess')}</Text>
        <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 8 }}>{t('source.noProcessMessage')}</Text>
      </View>
    )
  }

  return (
    <ScrollView ref={scroll} {...reader} testID="source-process-reader" style={{ flex: 1 }} contentContainerStyle={{ padding: compact ? 14 : 18, paddingBottom: 42 }}>
      {groups.map((group) => (
        <View key={group.key} style={{ marginBottom: 20 }}>
          <View style={{ minHeight: 24, flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <View style={{ width: 3, height: 14, borderRadius: 2, backgroundColor: colors.ui.section.marker }} />
            <Text numberOfLines={1} style={{ color: colors.ui.section.title, fontSize: 12, lineHeight: 16, fontWeight: '800', includeFontPadding: false, textAlignVertical: 'center' }}>{group.title}</Text>
            <View style={{ flex: 1, height: 1, borderRadius: 0, backgroundColor: colors.ui.section.divider }} />
          </View>
          {group.traces.map((trace, index) => (
          <TraceRow key={trace.id} trace={trace} isLast={index === group.traces.length - 1} />
          ))}
        </View>
      ))}
    </ScrollView>
  )
}

function buildProcessTraceGroups(traces: ProcessTrace[], t: TFunction): Array<{ key: ProcessTraceGroupKey; title: string; traces: ProcessTrace[] }> {
  const labels: Record<ProcessTraceGroupKey, string> = {
    agentPlan: t('source.agentPlan'),
    context: t('source.context'),
    search: t('source.search'),
    toolActivity: t('source.toolActivity'),
    agentSynthesis: t('source.agentSynthesis'),
    agentRecovery: t('source.agentRecovery'),
    other: t('source.modelTools'),
  }
  const buckets = new Map<ProcessTraceGroupKey, ProcessTrace[]>()
  for (const trace of traces) {
    const key = processTraceGroupKey(trace)
    const bucket = buckets.get(key)
    if (bucket) {
      bucket.push(trace)
    } else {
      buckets.set(key, [trace])
    }
  }
  const order: ProcessTraceGroupKey[] = ['agentPlan', 'context', 'search', 'toolActivity', 'agentSynthesis', 'agentRecovery', 'other']
  return order
    .map((key) => ({ key, title: labels[key], traces: buckets.get(key) ?? [] }))
    .filter((group) => group.traces.length)
}

function processTraceGroupKey(trace: ProcessTrace): ProcessTraceGroupKey {
  if (isAgentIntentTrace(trace) || isAgentPlanTrace(trace)) return 'agentPlan'
  if (trace.type === 'retrieval' || trace.type === 'memory' || trace.type === 'knowledge') return 'context'
  if (trace.type === 'search') return 'search'
  if (isAgentRecoveryTrace(trace)) return 'agentRecovery'
  if (trace.type === 'tool' || trace.metadata?.decision || trace.metadata?.permission || trace.metadata?.inputSummary) return 'toolActivity'
  if (isAgentWorkflowEnvelopeTrace(trace) || trace.type === 'system') return 'agentSynthesis'
  return 'other'
}

function isAgentRecoveryTrace(trace: ProcessTrace): boolean {
  const metadata = trace.metadata ?? {}
  if (isCompletedWorkArtifactFollowUpTrace(trace)) return true
  if (!isWorkflowRecoveryEnvelope(trace)) return false
  const pendingAction = metadata.pendingAction
  const pendingReason = pendingAction && typeof pendingAction === 'object'
    ? (pendingAction as Record<string, unknown>).reason
    : undefined
  return (
    isCancelledWorkflowTrace(trace) ||
    typeof metadata.failureNextStep === 'string' ||
    typeof metadata.repairNextStep === 'string' ||
    typeof metadata.cancelledContinuationPrompt === 'string' ||
    metadata.failureCode === 'evidence_insufficient' ||
    pendingReason === 'step_limit_reached' ||
    pendingReason === 'evidence_insufficient' ||
    pendingReason === 'permission_required' ||
    metadata.reason === 'workflow-review-required' ||
    metadata.reason === 'workflow-disabled' ||
    metadata.reason === 'workflow-invalid' ||
    metadata.reason === 'workflow-selection-ambiguous'
  )
}

function isWorkflowRecoveryEnvelope(trace: ProcessTrace): boolean {
  return isAgentWorkflowEnvelopeTrace(trace)
}

function isCompletedWorkArtifactFollowUpTrace(trace: ProcessTrace): boolean {
  const metadata = trace.metadata ?? {}
  return trace.type === 'tool' &&
    trace.status === 'done' &&
    metadata.source === 'work-artifact' &&
    metadata.contract === WORK_ARTIFACT_WORKFLOW_CONTRACT &&
    typeof metadata.followUpPrompt === 'string' &&
    Boolean(metadata.followUpPrompt.trim())
}

function isCancelledWorkflowTrace(trace: ProcessTrace): boolean {
  if (!isWorkflowRecoveryEnvelope(trace)) return false
  const metadata = trace.metadata ?? {}
  return trace.status === 'cancelled' ||
    metadata.status === 'cancelled' ||
    metadata.failureCode === 'cancelled' ||
    metadata.errorCode === 'cancelled'
}

function TraceRow({ trace, isLast }: { trace: ProcessTrace; isLast: boolean }) {
  const { colors } = useAppTheme()
  const display = formatProcessTraceForDisplay(trace)
  const tone = trace.status === 'done' ? colors.ui.tone.success.foreground : trace.status === 'error' ? colors.ui.tone.danger.foreground : trace.status === 'skipped' ? colors.textTertiary : colors.ui.icon.accentForeground
  const meta = [
    traceStageLabel(trace),
    traceStatusLabel(trace.status),
    trace.durationMs ? formatDuration(trace.durationMs) : '',
    metadataSummaryForTrace(trace),
  ].filter(Boolean).join(' · ')
  const metaLineCount = traceMetadataLineCount(trace)
  return (
    <View style={{ flexDirection: 'row', gap: 11 }}>
      <View style={{ alignItems: 'center' }}>
        <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: tone, marginTop: 8 }} />
        {!isLast ? <View style={{ flex: 1, width: 1, backgroundColor: colors.ui.section.divider, marginTop: 4 }} /> : null}
      </View>
      <View style={{ flex: 1, minWidth: 0, paddingBottom: isLast ? 2 : 14 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <AppIcon name="list-check" color={tone} size={15} />
          <Text numberOfLines={1} style={{ color: colors.text, fontSize: 14, lineHeight: 19, fontWeight: '800', flex: 1, minWidth: 0, includeFontPadding: false }}>{display.title}</Text>
        </View>
        <Text numberOfLines={metaLineCount} style={{ color: tone, fontSize: 11, lineHeight: 15, fontWeight: '800', marginTop: 3, includeFontPadding: false }}>{meta}</Text>
        {display.content ? (
          <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18, marginTop: 7 }}>{display.content}</Text>
        ) : null}
      </View>
    </View>
  )
}

function traceMetadataLineCount(trace: ProcessTrace): number {
  return isAgentRecoveryTrace(trace) || hasTrustedWorkflowTraceContext(trace) ? 2 : 1
}

function hasTrustedWorkflowTraceContext(trace: ProcessTrace): boolean {
  return (isAgentPlanTrace(trace) || isAgentWorkflowEnvelopeTrace(trace) || isCompletedWorkArtifactFollowUpTrace(trace)) &&
    hasWorkflowTraceContext(trace)
}

function hasWorkflowTraceContext(trace: ProcessTrace): boolean {
  const metadata = trace.metadata
  if (!metadata) return false
  return hasTraceMetadataText(metadata.workflowId) ||
    hasTraceMetadataText(metadata.workflowName) ||
    hasTraceMetadataText(metadata.workflowExpectedOutput) ||
    hasPendingActionWorkflowTraceContext(metadata.pendingAction)
}

function hasPendingActionWorkflowTraceContext(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return hasTraceMetadataText(record.workflowId) ||
    hasTraceMetadataText(record.workflowName) ||
    hasTraceMetadataText(record.workflowExpectedOutput)
}

function hasTraceMetadataText(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim())
}

function ReaderSkeleton({ label }: { label: string }) {
  const { colors } = useAppTheme()
  const { width } = useWorkspaceViewport()
  const sheetMaterial = colors.material.sheet
  const skeletonSurface = colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const skeletonBlockHeight = Math.max(140, Math.min(260, Math.round(width * (width < 430 ? 0.48 : 0.36))))
  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 5, padding: 18, backgroundColor: sheetMaterial.body }}>
      <View style={{ gap: 12 }}>
        <View style={{ width: '42%', height: 14, borderRadius: 7, backgroundColor: skeletonSurface }} />
        <View style={{ width: '92%', height: 10, borderRadius: 5, backgroundColor: skeletonSurface }} />
        <View style={{ width: '84%', height: 10, borderRadius: 5, backgroundColor: skeletonSurface }} />
        <View style={{ width: '96%', height: skeletonBlockHeight, borderRadius: colors.ui.radius.panel, backgroundColor: skeletonSurface, marginTop: 8 }} />
      </View>
      <View style={{ position: 'absolute', top: 12, alignSelf: 'center', minHeight: 30, borderRadius: colors.ui.radius.controlMiddle, paddingHorizontal: 11, flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: sheetMaterial.chrome, borderWidth: 1, borderColor: sheetMaterial.border }}>
        <View
          style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.ui.control.primaryBackground }}
        />
        <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 11, fontWeight: '700' }}>{label}</Text>
      </View>
    </View>
  )
}

function SourceMetaChip({ label }: { label: string }) {
  return (
    <IsleChip>{label}</IsleChip>
  )
}

function getSourceSubtitle(citation: MessageCitation | undefined, url: string | undefined, t: TFunction): string | undefined {
  if (url) return hostFromUrl(url)
  if (!citation) return undefined
  const type = citation.type === 'memory' ? t('source.memory') : citation.type === 'knowledge' ? t('source.knowledgeBase') : t('source.webSource')
  return `${type}${citation.score !== undefined ? ` · ${t('source.score', { score: citation.score.toFixed(2) })}` : ''}`
}

function formatCitationMeta(citation: MessageCitation, t: TFunction): string {
  const type = citation.type === 'memory' ? t('source.memory') : citation.type === 'knowledge' ? t('source.knowledgeBase') : t('source.web')
  const parts = [
    type,
    citation.retrievalMode ? citation.retrievalMode.toUpperCase() : '',
    citation.chunkIndex !== undefined ? `[${citation.chunkIndex + 1}]` : '',
    citation.score !== undefined ? t('source.score', { score: citation.score.toFixed(2) }) : '',
    citation.similarityScore !== undefined ? t('source.similarity', { score: citation.similarityScore.toFixed(2) }) : '',
    citation.rerankScore !== undefined ? t('source.rerank', { score: citation.rerankScore.toFixed(2) }) : '',
    citation.compressionRatio !== undefined ? t('source.compression', { ratio: Math.round(citation.compressionRatio * 100) }) : '',
    citation.retrievalStage ? citation.retrievalStage : '',
    citation.sourceReason ? citation.sourceReason : '',
    citation.headingPath?.length ? citation.headingPath.slice(-2).join(' / ') : '',
    citation.ftsScore !== undefined ? `FTS ${citation.ftsScore.toFixed(2)}` : '',
    citation.vectorScore !== undefined ? `Vector ${citation.vectorScore.toFixed(2)}` : '',
    citation.documentId ? `doc ${citation.documentId.slice(0, 8)}` : '',
    citation.chunkId ? `chunk ${citation.chunkId.slice(0, 8)}` : '',
  ].filter(Boolean)
  return parts.join(' · ')
}

function hostOrFile(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, '')
  } catch {
    return value.split(/[\\/]/).at(-1) ?? value
  }
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function firstParam(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}
