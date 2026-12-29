import { useCallback, useMemo, useRef, useState } from 'react'
import { router, useNavigation } from 'expo-router'
import { Platform, StyleSheet, View, type GestureResponderEvent, type TextInput } from 'react-native'
import { FlatList } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleMotionFrame } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { DocumentRepository } from '@/modules/documents'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { WORKSPACE_LIST_MAX_WIDTH } from '@/presentation/layout/workspaceLayout'
import { useDocumentCatalogController } from './useDocumentCatalogController'
import { DocumentCatalogCommands } from './DocumentCatalogCommands'
import { DocumentCatalogItem } from './DocumentCatalogItem'
import { DocumentContextToggle } from './DocumentEditorTools'
import { describeSameTitleDocuments } from './documentLibraryPresentation'
import { useDocumentTextImport, type DocumentTextFilePicker } from './useDocumentTextImport'

export default function DocumentLibraryScreen({ repository, pickTextFile }: { repository: DocumentRepository; pickTextFile?: DocumentTextFilePicker }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const navigation = useNavigation()
  const textImport = useDocumentTextImport(repository, pickTextFile, t('documents.untitled'), id => {
    router.push({ pathname: '/documents/edit', params: { id: encodeURIComponent(id) } })
  })
  const controller = useDocumentCatalogController(repository)
  const { documents, rows, query, openedId, visible, retainingRows, status, language } = controller
  const distinctions = useMemo(() => describeSameTitleDocuments(documents, language,
    number => t('documents.sameTimeNumber', { number })), [documents, language, t])
  const layout = useWorkspaceLayout()
  const create = () => {
    if (!navigation.isFocused()) return
    router.push('/documents/edit')
  }
  const [showStorage, setShowStorage] = useState(false)
  const searchRef = useRef<TextInput>(null)
  const titleRef = useRef<View>(null)
  const commandsHost = useRef<HTMLElement | null>(null)
  const setCommandsHost = useCallback((view: View | null) => {
    if (Platform.OS !== 'web') return
    const previous = commandsHost.current
    commandsHost.current = view as unknown as HTMLElement | null
    const owner = previous?.ownerDocument
    if (view || !previous || !owner || !previous.contains(owner.activeElement)) return

    // Read focus before removal, then move it only if the browser lost it.
    queueMicrotask(() => {
      if (commandsHost.current || owner.activeElement !== owner.body) return
      (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
    })
  }, [])
  const emptyCatalog = status === 'ready' && !retainingRows && !query.trim()

  function focusAfterClear(trigger?: Element) {
    if (!trigger || trigger.ownerDocument?.activeElement !== trigger) return
    const next = (status === 'ready' && !retainingRows ? titleRef.current : searchRef.current) as unknown as HTMLElement | null
    next?.focus({ preventScroll: true })
  }

  function clearUnmatchedSearch(event: GestureResponderEvent) {
    if (Platform.OS === 'web') focusAfterClear(event?.currentTarget as unknown as Element | undefined)
    controller.changeQuery('')
  }

  function retryRead(event: GestureResponderEvent) {
    if (Platform.OS === 'web') {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    controller.retry()
  }

  const importStatusKey = textImport.phase === 'saving' ? 'documents.saving'
    : textImport.phase === 'cancelling' ? 'documents.importCancelling' : 'documents.importing'
  const importButton = pickTextFile ? <IsleButton testID="document-import" compact
    label={t(textImport.phase === 'idle' ? 'documents.importText' : importStatusKey)}
    disabled={textImport.phase !== 'idle'} onPress={() => { void textImport.start() }} /> : null
  const importErrorKey = textImport.error ? {
    'unsupported-type': 'documents.importUnsupported', 'too-large': 'documents.importTooLarge',
    'read-failed': 'documents.importReadFailed', 'save-failed': 'documents.importSaveFailed',
  }[textImport.error] : undefined

  return <ThemeDetailFrame kind="documents" navigationMode="workspace" title={t('documents.title')} titleRef={titleRef} backLabel={t('common.back')}
    onBack={() => router.canGoBack() ? router.back() : router.replace('/conversations')}
    actions={!emptyCatalog ? <View style={styles.actions}>{importButton}<IsleButton testID="document-new" label={t('documents.new')} compact tone="primary"
      icon={color => <AppIcon name="add" size={16} color={color} />} onPress={create} /></View> : undefined}>
    <View testID={retainingRows ? 'document-library-catalog' : undefined}
      style={[styles.workspace, { paddingHorizontal: layout.gutter, maxWidth: WORKSPACE_LIST_MAX_WIDTH }]}>
      {textImport.phase !== 'idle' || importErrorKey ? <View style={styles.importStatus}>
        <Text accessibilityRole={importErrorKey ? 'alert' : undefined} accessibilityLiveRegion="polite"
          accessibilityState={{ busy: textImport.phase !== 'idle' }}
          style={[typography.body, { color: importErrorKey ? colors.ui.tone.danger.foreground : colors.textSecondary, flex: 1 }]}>
          {t(importErrorKey ?? importStatusKey)}
        </Text>
        {textImport.phase === 'reading' || textImport.phase === 'cancelling' ? <IsleButton testID="document-import-cancel" compact
          label={t('common.cancel')} disabled={textImport.phase === 'cancelling'} onPress={textImport.cancel} /> : null}
        {textImport.error === 'save-failed' ? <IsleButton testID="document-import-refresh" compact
          label={t('documents.refreshLibrary')} onPress={controller.retry} /> : null}
      </View> : null}
      {!emptyCatalog ? <View ref={setCommandsHost} testID="document-library-commands" style={styles.commands}>
        <DocumentCatalogCommands controller={controller} searchRef={searchRef} onClearFocus={focusAfterClear} />
        {status === 'error' ? <View testID="document-library-read-error" style={styles.readError}>
          <AppIcon name="warning" size={18} color={colors.ui.tone.danger.foreground} />
          <Text selectable accessibilityRole="alert" style={[typography.body, { color: colors.text, flex: 1 }]}>
            {t(retainingRows ? 'documents.refreshFailed' : 'documents.loadFailed')}
          </Text>
          <IsleButton compact label={t('common.retry')} onPress={retryRead} />
        </View> : null}
      </View> : null}
      <View testID="document-library-reading" style={styles.reading}>
        <FlatList key={controller.listKey} ref={controller.list} testID="document-library-list" data={retainingRows ? rows : []}
          keyExtractor={row => row.id} initialNumToRender={16} maxToRenderPerBatch={16} windowSize={7}
          style={{ flex: 1 }} contentContainerStyle={styles.canvas}
          contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled"
          {...controller.scrollIntentProps}
          onLayout={event => controller.onViewport(event.nativeEvent.layout.height)}
          onContentSizeChange={(_width, height) => controller.onContent(height)}
          onScroll={event => {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
            // A hidden list's zero geometry cannot replace its saved reading position.
            if (contentSize.height <= 0 || layoutMeasurement.height <= 0) return
            controller.onScroll(contentOffset.y)
          }} scrollEventThrottle={64}
          ListEmptyComponent={<View style={styles.emptyList}>
            {status === 'loading' && !retainingRows ? <View testID="document-library-loading"
              accessibilityLabel={t('common.loading')} accessibilityState={{ busy: true }} style={styles.loading}>
              {[0, 1, 2].map(index => <View key={index} accessible={false} accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants" style={styles.loadingRow}>
                <View style={[styles.loadingLine, { width: index === 1 ? '88%' : '68%', backgroundColor: colors.ui.semantic.surface.muted }]} />
                <View style={[styles.loadingLine, { width: '42%', height: 8, backgroundColor: colors.ui.semantic.surface.muted }]} />
              </View>)}
            </View> : null}
            {status === 'ready' && !visible.length ? <IsleMotionFrame role="section" testID="document-library-empty" style={styles.empty}>
              <Text accessibilityRole="header" style={[typography.title, { color: colors.text, textAlign: 'center' }]}>
                {t(query.trim() ? 'documents.noMatches' : 'documents.emptyTitle')}
              </Text>
              <IsleButton testID={query.trim() ? 'document-library-clear' : 'document-library-create'}
                label={t(query.trim() ? 'common.clearSearch' : 'documents.new')} tone={query.trim() ? 'soft' : 'primary'}
                icon={query.trim() ? undefined : color => <AppIcon name="add" size={16} color={color} />}
                style={{ alignSelf: 'center' }} onPress={query.trim() ? clearUnmatchedSearch : create} />
              {!query.trim() ? importButton : null}
            </IsleMotionFrame> : null}
          </View>}
          ListFooterComponent={<View style={styles.footer}>
            <DocumentContextToggle open={showStorage} label={t('documents.storage')}
              onPress={() => setShowStorage(value => !value)} testID="document-library-storage-toggle" />
            {showStorage ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{t('documents.libraryNotice')}</Text> : null}
          </View>}
          renderItem={({ item }) => item.kind === 'heading'
            ? <Text testID={`document-catalog-${item.id}`} accessibilityRole="header"
              style={[typography.label, styles.group, { color: colors.textSecondary }]}>
              {item.labelKey ? t(item.labelKey) : item.label}
            </Text>
            : <DocumentCatalogItem document={item.document} selected={openedId === item.document.id} language={language}
              distinction={distinctions.get(item.document.id)}
              onOpen={() => {
                if (!navigation.isFocused()) return
                controller.setOpenedId(item.document.id)
                // Expo decodes query params again in useLocalSearchParams.
                router.push({ pathname: '/documents/edit', params: { id: encodeURIComponent(item.document.id) } })
              }} />}
        />
      </View>
    </View>
  </ThemeDetailFrame>
}

const styles = StyleSheet.create({
  workspace: { flex: 1, minHeight: 0, minWidth: 0, width: '100%', alignSelf: 'center', paddingTop: 8, paddingBottom: 12, gap: 8 },
  commands: { minWidth: 0, gap: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  importStatus: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8 },
  reading: { flex: 1, minHeight: 0 },
  canvas: { flexGrow: 1, paddingBottom: 12 },
  group: { paddingHorizontal: 8, paddingTop: 12, paddingBottom: 4 },
  loading: { gap: 8, paddingHorizontal: 12 },
  loadingRow: { minHeight: 96, gap: 12, paddingVertical: 26 },
  loadingLine: { height: 16, borderRadius: 4 },
  readError: { minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  // Let the empty state occupy the available list canvas so the primary action
  // stays visually centered on short and tall mobile viewports alike. Without
  // flex growth, the list's empty component collapses to its content height and
  // leaves the document page top-heavy.
  emptyList: { flex: 1 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', width: '100%', maxWidth: 440, alignSelf: 'center', paddingVertical: 32, paddingHorizontal: 16, gap: 12 },
  footer: { paddingTop: 12, paddingHorizontal: 8, gap: 6 },
})
