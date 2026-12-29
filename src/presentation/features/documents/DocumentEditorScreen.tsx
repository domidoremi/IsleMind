import { useRef, useState } from 'react'
import { Platform, StyleSheet, View, useWindowDimensions, type GestureResponderEvent } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text, TextInput } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { DocumentMarkdownPreview } from './DocumentMarkdownPreview'
import { IsleButton } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { ActionFeedback } from '@/components/ui/ActionFeedback'
import { useAppTheme } from '@/hooks/useAppTheme'
import { DOCUMENT_BODY_LIMIT, DOCUMENT_TITLE_LIMIT, type DocumentRepository, type DocumentRevisionPort } from '@/modules/documents'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useKeyboardScrollViewport } from '@/presentation/layout/useKeyboardScrollViewport'
import { useReadingChrome } from '@/presentation/layout/useReadingChrome'
import { DocumentEditorToolbar, DocumentSaveStatus } from './DocumentEditorTools'
import { DocumentTextFindBar } from './DocumentTextFindBar'
import { DocumentWorkspaceContext } from './DocumentWorkspaceContext'
import { useDocumentEditorController, type DocumentMarkdownShare } from './useDocumentEditorController'
import { useRouteRecovery } from '@/presentation/app-shell/useRouteRecovery'

export default function DocumentEditorScreen({ repository, revision, downloadMarkdown, shareMarkdown }: {
  repository: DocumentRepository
  revision: DocumentRevisionPort
  downloadMarkdown?: (body: string, filename: string) => void
  shareMarkdown?: DocumentMarkdownShare
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const { height } = useWindowDimensions()
  const layout = useWorkspaceLayout()
  const typography = colors.design!.semantic.typography
  const editor = useDocumentEditorController(repository)
  const openLibrary = useRouteRecovery('documents')
  const { draft, saved, loading, error, recoveryError, recoveryPreview, savedPreview, viewSaved, createBlank, busy, operation, preview } = editor
  const readOnly = recoveryPreview ?? savedPreview
  const visibleError = recoveryError === 'recoverySaveFailed' && !editor.dirty ? 'recoveryClearFailed' : recoveryError ?? error
  const showActionError = !!viewSaved || (!!draft && recoveryError === 'recoveryConflict' && error === 'saveFailed')
  const saving = operation === 'save' || operation === 'saveCopy'
  const saveCopyDisabled = busy || !draft?.title.trim()
  const contextWide = layout.wide && editor.view.panel !== null
  const routeKey = JSON.stringify([editor.id, editor.conversationId, editor.messageId])
  const [findScope, setFindScope] = useState<string | null>(null)
  const findOpen = findScope === routeKey
  const commandsRef = useRef<View>(null)
  const keyboardViewport = useKeyboardScrollViewport(routeKey)
  const readingChrome = useReadingChrome(routeKey + ':' + preview)
  const titleRef = useRef<View>(null)
  const [titleHeight, setTitleHeight] = useState(typography.headline.lineHeight)
  const readingHeight = Math.max(240, Math.min(760, height * (layout.wide ? 0.64 : 0.52)))
  const editorHeight = keyboardViewport.keyboardVisible && keyboardViewport.visibleHeight > 0
    ? Math.min(readingHeight, Math.max(44, keyboardViewport.visibleHeight - 32))
    : readingHeight

  function retry(event: GestureResponderEvent, command: () => void) {
    if (Platform.OS === 'web') {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    command()
  }

  return <ThemeDetailFrame kind="documents" title={t('documents.title')} titleRef={titleRef}
    headerMaxWidth={contextWide ? layout.maxWidth : 840}
    scrolled={readingChrome.scrolled} readingProgress={preview ? readingChrome.progress : 0}
    backLabel={t(editor.conversationId && editor.messageId ? 'common.backToChat' : 'documents.title')} onBack={editor.returnFromEditor}
    actions={draft ? <View style={styles.headerActions}>
      <DocumentSaveStatus status={saving ? 'saving' : editor.saveStatus} />
      <IsleButton testID="document-save-action" label={t('common.save')} compact tone="primary"
        feedbackPhase={operation === 'save' ? 'pending' : 'idle'} icon={foreground => <AppIcon name="check" size={16} color={foreground} />}
        disabled={loading || busy || !editor.canSave} onPress={() => void editor.save()} />
    </View> : undefined}>
    <View style={{ flex: 1, minHeight: 0 }}>
      {!loading && draft ? <View ref={commandsRef} style={[styles.commandBar, { paddingHorizontal: layout.gutter, maxWidth: contextWide ? layout.maxWidth : 840 }]}>
        <DocumentEditorToolbar preview={preview} onPreviewChange={editor.changePreview} undoRevision={editor.undoRevision}
          findOpen={findOpen} onToggleFind={() => setFindScope(findOpen ? null : routeKey)} findDisabled={busy}
          copyPhase={editor.copyFeedback.phase} bodyEmpty={!draft.body.length} onCopy={() => void editor.copyText()}
          onDownload={downloadMarkdown && (() => editor.downloadText(downloadMarkdown))}
          onShare={shareMarkdown && (() => void editor.shareText(shareMarkdown))} sharing={editor.sharing} />
        {findOpen ? <DocumentTextFindBar key={routeKey} body={draft.body} disabled={busy} onSelect={editor.selectBodyText} onClose={() => {
          setFindScope(null)
          if (Platform.OS === 'web') (commandsRef.current as unknown as HTMLElement | null)
            ?.querySelector<HTMLElement>('[data-testid="document-find-toggle"]')?.focus({ preventScroll: true })
        }} /> : null}
      </View> : null}
      <View ref={keyboardViewport.frameRef} testID="document-scroll-viewport" collapsable={false}
        onLayout={keyboardViewport.onFrameLayout} style={{ flex: 1, minHeight: 0 }}>
      <ScrollView ref={keyboardViewport.scrollRef} testID="document-reading-scroll"
        style={{ flex: 1, marginBottom: keyboardViewport.bottomInset }} contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
        onLayout={keyboardViewport.onScrollLayout} onScroll={event => { keyboardViewport.onScroll(event); readingChrome.onScroll(event) }}
        onScrollBeginDrag={keyboardViewport.onScrollBeginDrag} scrollEventThrottle={16}
        contentContainerStyle={[styles.canvas, { paddingHorizontal: layout.gutter, maxWidth: contextWide ? layout.maxWidth : 840 }]}>
        {loading ? <Text style={{ color: colors.textSecondary }}>{t('common.loading')}</Text> : null}
        {visibleError ? <WorkspaceSurface role="support" testID="document-editor-error" style={{ gap: 12 }}>
          <Text selectable accessibilityRole="alert" style={[typography.body, { color: colors.text }]}>{t(`documents.${visibleError}`)}</Text>
          {showActionError && error ? <Text selectable accessibilityRole="alert" style={[typography.body, { color: colors.text }]}>{t(`documents.${error}`)}</Text> : null}
          {createBlank ? <Text selectable accessibilityRole={error ? 'alert' : undefined} style={[typography.body, { color: colors.text }]}>
            {t(error ? 'documents.createBlankFailed' : 'documents.createBlankHint')}
          </Text> : null}
          {!draft ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {visibleError === 'loadFailed' || visibleError === 'recoveryLoadFailed' ? <IsleButton label={t('common.retry')} disabled={busy} onPress={event => retry(event, editor.retryRead)} /> : null}
            {createBlank ? <IsleButton label={t('documents.createBlank')} multiline busy={operation === 'save'} disabled={busy} onPress={event => retry(event, createBlank)} /> : null}
            {viewSaved ? <IsleButton label={t('documents.viewSaved')} onPress={event => retry(event, viewSaved)} /> : null}
            {recoveryPreview && visibleError === 'saveFailed' ? <IsleButton label={t('documents.retryOriginal')} disabled={busy} onPress={event => retry(event, editor.retryRead)} /> : null}
            <IsleButton label={t('documents.openLibrary')} disabled={busy} onPress={openLibrary} />
          </View> : null}
          {draft && recoveryError === 'recoverySaveFailed' ? <IsleButton label={t('common.retry')} busy={editor.recoveryRetrying}
            disabled={busy} onPress={event => retry(event, editor.retryRecovery)} /> : null}
          {draft && recoveryError === 'recoveryConflict' ? <IsleButton label={t('documents.saveCopy')} busy={operation === 'saveCopy'}
            disabled={saveCopyDisabled} onPress={() => void editor.save(true)} /> : null}
          {draft && saved && !recoveryError ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <IsleButton label={t('documents.reload')} busy={operation === 'reload'} disabled={busy} onPress={() => void editor.reload()} />
            <IsleButton label={t('documents.saveCopy')} busy={operation === 'saveCopy'} disabled={saveCopyDisabled} onPress={() => void editor.save(true)} />
          </View> : null}
        </WorkspaceSurface> : null}
        <ActionFeedback phase={editor.copyFeedback.phase} errorLabel={t('chat.clipboardUnavailable')} testID="document-copy-feedback" />
        {readOnly ? <WorkspaceSurface role="reading" style={{ gap: 12 }}>
          <Text selectable style={[typography.headline, { color: colors.text }]}>{readOnly.title}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{t(recoveryPreview ? 'documents.recoveryPreview' : 'documents.savedPreview')}</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {recoveryPreview ? <IsleButton label={t('documents.saveCopy')} tone="primary" busy={operation === 'saveCopy'} disabled={busy} onPress={() => void editor.save(true)} /> : null}
            <IsleButton label={t('documents.copyText')} testID="document-copy" feedbackPhase={editor.copyFeedback.phase} feedbackLabel={t('common.copied')}
              disabled={!readOnly.body.length || editor.copyFeedback.phase === 'pending'} onPress={() => void editor.copyText()} />
          </View>
          <TextInput testID={recoveryPreview ? 'document-recovery-body' : 'document-saved-body'} accessibilityLabel={t('documents.body')} value={readOnly.body}
            readOnly multiline scrollEnabled style={[typography.body, styles.body, { height: editorHeight, color: colors.text }]} />
        </WorkspaceSurface> : null}
        {!loading && draft ? <View testID="document-workspace" style={{ minWidth: 0, flexDirection: contextWide ? 'row' : 'column', gap: layout.gap }}>
          <View testID="document-writing-column" style={{ flex: contextWide ? 1 : undefined, minWidth: 0 }}>
            <WorkspaceSurface role="reading" testID="document-writing-frame" focused={editor.writingFocused} style={{ gap: 12, padding: 10 }}>
              <View testID="document-editor-identity" style={{ minWidth: 0 }}>
                <TextInput testID="document-title" accessibilityLabel={t('documents.documentTitle')}
                  value={!saved && draft.title === t('documents.untitled') ? '' : draft.title} editable={!busy} multiline maxLength={DOCUMENT_TITLE_LIMIT}
                  placeholder={t('documents.untitled')} placeholderTextColor={colors.textTertiary}
                  onFocus={keyboardViewport.onInputFocus} onBlur={keyboardViewport.onInputBlur} onLayout={keyboardViewport.onInputLayout}
                  onContentSizeChange={event => setTitleHeight(Math.max(typography.headline.lineHeight, event.nativeEvent.contentSize.height))}
                  onChangeText={title => editor.editDraft({ title: !saved && !title ? t('documents.untitled') : title })}
                  style={[typography.headline, styles.heading, { height: titleHeight, color: colors.text }]} />
              </View>
              {preview ? <DocumentMarkdownPreview body={draft.body} /> : null}
              <View style={preview ? styles.hidden : undefined} accessibilityElementsHidden={preview} importantForAccessibility={preview ? 'no-hide-descendants' : 'auto'}>
                <TextInput ref={editor.bodyInput} testID="document-body" accessibilityLabel={t('documents.body')}
                  value={draft.body} multiline scrollEnabled editable={!busy} maxLength={DOCUMENT_BODY_LIMIT}
                  autoCapitalize="sentences" autoCorrect={false} placeholder={t('documents.writePlaceholder')} placeholderTextColor={colors.textTertiary}
                  onFocus={() => { editor.setWritingFocused(true); keyboardViewport.onInputFocus() }}
                  onBlur={() => { editor.setWritingFocused(false); keyboardViewport.onInputBlur() }}
                  onLayout={keyboardViewport.onInputLayout}
                  onSelectionChange={event => { if (!preview) editor.bodySelection.current = event.nativeEvent.selection }}
                  onScroll={event => {
                    if (!preview) editor.bodyScroll.current = Platform.OS === 'web'
                      ? (editor.bodyInput.current as TextInput & { scrollTop?: number } | null)?.scrollTop ?? 0
                      : event.nativeEvent.contentOffset.y
                  }}
                  onChangeText={body => editor.editDraft({ body })}
                  style={[typography.body, styles.body, { height: editorHeight, color: colors.text }]} />
              </View>
            </WorkspaceSurface>
          </View>
          <View testID="document-context-column" style={{ minWidth: 0, flexBasis: contextWide ? layout.sidebarWidth : 'auto', flexShrink: 0 }}>
            <DocumentWorkspaceContext draft={draft} saved={saved} busy={busy} view={editor.view} dispatch={editor.dispatchView}
              revision={revision} routeKey={routeKey} wide={contextWide}
              onInputFocus={keyboardViewport.onInputFocus} onInputBlur={keyboardViewport.onInputBlur} onInputLayout={keyboardViewport.onInputLayout}
              canRequestRevision={editor.canRequestRevision} onAccept={editor.acceptRevision} onDelete={() => void editor.remove()}
              onRestoreReview={editor.restoreReview} onRemoveReview={() => void editor.removeReview()} />
          </View>
        </View> : null}
      </ScrollView>
      </View>
    </View>
  </ThemeDetailFrame>
}

const styles = StyleSheet.create({
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 },
  commandBar: { paddingTop: 4, paddingBottom: 8, width: '100%', alignSelf: 'center', gap: 8 },
  canvas: { paddingTop: 4, paddingBottom: 48, gap: 12, width: '100%', alignSelf: 'center' },
  heading: { minWidth: 0, minHeight: 44, padding: 0, textAlignVertical: 'top' },
  body: { minWidth: 0, padding: 0, textAlignVertical: 'top' },
  hidden: { display: 'none' },
})
