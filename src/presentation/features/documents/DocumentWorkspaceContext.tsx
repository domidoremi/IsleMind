import { useLayoutEffect, useRef, useState, type Dispatch } from 'react'
import { Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon, type AppIconName } from '@/components/ui/AppIcon'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { DocumentDraft, DocumentRevisionPort, DocumentRevisionSource, SavedDocument } from '@/modules/documents'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { DocumentRevisionComparison } from './DocumentRevisionComparison'
import { DocumentRevisionPanel, type DocumentRevisionBase } from './DocumentRevisionPanel'
import { DocumentSourceContext } from './DocumentSourceContext'
import type { DocumentEditorViewAction, DocumentEditorViewState } from './documentEditorViewState'

export function DocumentWorkspaceContext({ draft, saved, busy, view, dispatch, revision, routeKey, wide, canRequestRevision, onAccept, onDelete, onRestoreReview, onRemoveReview, onInputFocus, onInputBlur, onInputLayout }: {
  draft: DocumentDraft
  saved: SavedDocument | null
  busy: boolean
  view: DocumentEditorViewState
  dispatch: Dispatch<DocumentEditorViewAction>
  revision: DocumentRevisionPort
  routeKey: string
  wide: boolean
  canRequestRevision: () => boolean
  onAccept: (base: DocumentRevisionBase, body: string, sources?: readonly DocumentRevisionSource[]) => Promise<boolean>
  onDelete: () => void
  onRestoreReview?: () => Promise<boolean>
  onRemoveReview: () => void
  onInputFocus?: () => void
  onInputBlur?: () => void
  onInputLayout?: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const toolRefs = useRef<Record<string, View | null>>({})
  // This workspace survives adoption of its saved ID, but unmounts on a different document.
  const [revisionInstruction, setRevisionInstruction] = useState('')
  const workspaceRef = useRef<View>(null)
  const revealDetails = useRef(false)
  function toggleDetails() {
    revealDetails.current = view.panel !== 'details'
    dispatch({ type: 'toggle-panel', panel: 'details' })
  }
  useLayoutEffect(() => {
    if (Platform.OS === 'web' && revealDetails.current && view.panel === 'details') {
      const workspace = workspaceRef.current as (View & { scrollIntoView?: HTMLElement['scrollIntoView'] }) | null
      workspace?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
    revealDetails.current = false
  }, [view.panel])
  const originOpen = view.panel === 'sources' && view.sourceTab === 'origin'
  const reviewOpen = view.panel === 'sources' && view.sourceTab === 'review'
  const selectSource = (tab: 'origin' | 'review') => dispatch(
    view.panel === 'sources' && view.sourceTab === tab ? { type: 'close-panel' } : { type: 'source-tab', tab },
  )
  function closeContext(event: GestureResponderEvent) {
    if (Platform.OS === 'web') {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        const tool = view.panel === 'sources' ? view.sourceTab : view.panel === 'details' ? 'storage' : view.panel
        if (tool) (toolRefs.current[`document-${tool}-toggle`] as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    dispatch({ type: 'close-panel' })
  }
  const tool = (id: string, label: string, visibleLabel: string, icon: AppIconName, selected: boolean, onPress: () => void) =>
    <IslePressable key={id} ref={node => { toolRefs.current[id] = node }} testID={id} accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{ expanded: selected }} haptic onPress={onPress}
      style={[styles.tool, { backgroundColor: selected ? colors.ui.icon.accentBackground : 'transparent', borderRadius: colors.design!.semantic.radius.medium }]}>
      <AppIcon name={icon} size={18} color={selected ? colors.ui.icon.accentForeground : colors.textSecondary} />
      <Text style={[typography.label, { color: selected ? colors.text : colors.textSecondary, flexShrink: 1 }]}>{visibleLabel}</Text>
    </IslePressable>

  return <View ref={workspaceRef} testID="document-context-workspace" style={{ minWidth: 0, gap: 12 }}>
    <View testID="document-context-actions" style={[styles.tools, { flexDirection: wide ? 'column' : 'row' }]}>
      {draft.origin ? tool('document-origin-toggle', t(originOpen ? 'documents.hideOrigin' : 'documents.showOrigin'), t('taskWorkspace.sources'), 'source', originOpen, () => selectSource('origin')) : null}
      {draft.reviewContext ? tool('document-review-toggle', t(reviewOpen ? 'documents.review.hide' : 'documents.review.show'), t('taskWorkspace.review'), 'list-check', reviewOpen, () => selectSource('review')) : null}
      {tool('document-revision-toggle', t(view.panel === 'revision' ? 'documents.revision.close' : 'documents.revision.open'), t('taskWorkspace.revision'), 'edit', view.panel === 'revision', () => dispatch({ type: 'toggle-panel', panel: 'revision' }))}
      {tool('document-storage-toggle', t('documents.storage'), t('taskWorkspace.details'), 'settings-sliders', view.panel === 'details', toggleDetails)}
    </View>
    <WorkspaceSurface role="support" testID="document-context-panel"
      style={view.panel === null ? styles.hidden : { gap: 14 }}>
      <View style={styles.panelHeader}>
        <Text accessibilityRole="header" style={[typography.label, { flex: 1, color: colors.text }]}>{t(view.panel === 'sources' ? 'taskWorkspace.sources' : view.panel === 'revision' ? 'taskWorkspace.revision' : 'documents.storage')}</Text>
        <IslePressable testID="document-context-close" accessibilityRole="button" accessibilityLabel={t('common.close')}
          onPress={closeContext} style={styles.close}>
          <AppIcon name="close" size={18} color={colors.textSecondary} />
        </IslePressable>
      </View>
      {view.panel === 'sources' ? <DocumentSourceContext key={view.sourceTab} draft={draft} tab={view.sourceTab}
        busy={busy} onRestoreReview={onRestoreReview} onRemoveReview={onRemoveReview} /> : null}
      <DocumentRevisionPanel key={routeKey} draft={draft} saved={saved} port={revision} disabled={busy}
        instruction={revisionInstruction} onInstructionChange={setRevisionInstruction}
        open={view.panel === 'revision'} embedded canRequestRevision={canRequestRevision} onAccept={onAccept}
        onInputFocus={onInputFocus} onInputBlur={onInputBlur} onInputLayout={onInputLayout} />
      <View style={view.panel === 'details' ? { gap: 16 } : styles.hidden}
        accessibilityElementsHidden={view.panel !== 'details'} importantForAccessibility={view.panel === 'details' ? 'auto' : 'no-hide-descendants'}>
        <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{t('documents.retentionNotice')}</Text>
        <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{t('documents.copyNotice')}</Text>
        {view.panel === 'details' && saved ? <DocumentRevisionComparison source="saved" before={saved.body} proposed={draft.body}
          savedAt={saved.updatedAt}
          titles={draft.title === saved.title ? undefined : { before: saved.title, proposed: draft.title }} /> : null}
        {saved ? <View style={{ paddingTop: 12, alignItems: 'flex-start' }}>
          <IsleButton compact label={t('common.delete')} tone="danger" disabled={busy} onPress={onDelete} />
        </View> : null}
      </View>
    </WorkspaceSurface>
  </View>
}

const styles = StyleSheet.create({
  tools: { minWidth: 0, flexWrap: 'wrap', gap: 4 },
  tool: { minWidth: 0, minHeight: 44, paddingHorizontal: 12, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  panelHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  hidden: { display: 'none' },
})
