import { useRef, type KeyboardEvent } from 'react'
import { Platform, StyleSheet, View, useWindowDimensions } from 'react-native'
import { MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useThemeMotion } from '@/hooks/useThemeMotion'
import { focusedWebPressTarget } from '@/hooks/useWebRevealFocus'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import type { ActionFeedbackPhase } from '@/hooks/useActionFeedback'

export function DocumentEditorToolbar({ preview, onPreviewChange, copyPhase, onCopy, onDownload, onShare, sharing = false, bodyEmpty = false, undoRevision, findOpen, onToggleFind, findDisabled }: {
  preview: boolean
  onPreviewChange: (preview: boolean, focusBody?: boolean) => void
  copyPhase: ActionFeedbackPhase
  onCopy: () => void
  onDownload?: () => void
  onShare?: () => void
  sharing?: boolean
  bodyEmpty?: boolean
  undoRevision?: { run: () => boolean; disabled: boolean }
  findOpen?: boolean
  onToggleFind?: () => void
  findDisabled?: boolean
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const { width, fontScale } = useWindowDimensions()
  const stacked = width / fontScale < 300
  const web = Platform.OS === 'web'
  const tabs = useRef<View>(null)
  const keyboard = web ? {
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
      const [editTab, previewTab] = event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')
      if (event.target !== editTab && event.target !== previewTab) return
      const focusedPreview = event.target === previewTab
      const next = event.key === 'Home' ? false : event.key === 'End' ? true
        : event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? !focusedPreview
          : event.key === 'Enter' || event.key === ' ' ? focusedPreview : undefined
      if (next === undefined) return
      event.preventDefault()
      event.stopPropagation()
      if (next !== preview) onPreviewChange(next, false)
      const nextTab = next ? previewTab : editTab
      nextTab?.focus()
    },
  } : {}
  return <View testID="document-editor-toolbar" style={[styles.toolbar, stacked && styles.stackedToolbar]}>
    <View {...keyboard} ref={web ? tabs : undefined} testID="document-mode-tabs" accessibilityRole="tablist" style={[styles.tabs, stacked && styles.stackedTabs]}>
      {[false, true].map(isPreview => <WorkspaceChoice key={String(isPreview)}
        testID={isPreview ? 'document-mode-preview' : 'document-mode-edit'}
        accessibilityLabel={t(isPreview ? 'documents.preview' : 'documents.edit')}
        label={t(isPreview ? 'documents.preview' : 'documents.writeMode')} selected={preview === isPreview}
        tabIndex={web ? (preview === isPreview ? 0 : -1) : undefined}
        onPress={() => onPreviewChange(isPreview)} style={styles.tab} />)}
    </View>
    <View style={styles.actions}>
      {onToggleFind ? <IsleButton compact multiline label={t('documents.findInText')} testID="document-find-toggle"
        accessibilityState={{ expanded: findOpen }} disabled={findDisabled}
        icon={foreground => <AppIcon name="search" size={16} color={foreground} />}
        onPress={onToggleFind} style={styles.action} /> : null}
      {undoRevision ? <IsleButton compact multiline label={`${t('chat.composerUndo')} · ${t('taskWorkspace.revision')}`} testID="document-undo-revision"
        icon={foreground => <AppIcon name="undo" size={16} color={foreground} />}
        disabled={undoRevision.disabled} onPress={event => {
          const trigger = focusedWebPressTarget(event)
          if (!undoRevision.run() || !trigger) return
          // Undo removes itself. Return focus to the current mode without opening the keyboard.
          const list = tabs.current as unknown as HTMLElement | null
          list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true })
        }} style={styles.action} /> : null}
      <IsleButton compact multiline={web || !!undoRevision} label={t('documents.copyText')} testID="document-copy"
        icon={foreground => <AppIcon name="copy" size={16} color={foreground} />}
        feedbackPhase={copyPhase} feedbackLabel={t('common.copied')}
        disabled={bodyEmpty || copyPhase === 'pending'} onPress={onCopy} style={styles.action} />
      {web && onDownload ? <IsleButton compact multiline label={`${t('messageBubble.export')} .md`} testID="document-download"
        accessibilityLabel={`${t('documents.body')} · ${t('messageBubble.export')}`}
        icon={foreground => <AppIcon name="download" size={16} color={foreground} />}
        disabled={bodyEmpty} onPress={onDownload} style={styles.action} /> : null}
      {!web && onShare ? <IsleButton compact multiline label={`${t('messageBubble.export')} .md`} testID="document-share"
        accessibilityLabel={`${t('documents.body')} · ${t('messageBubble.export')}`}
        icon={foreground => <AppIcon name="download" size={16} color={foreground} />}
        feedbackPhase={sharing ? 'pending' : 'idle'} disabled={bodyEmpty || sharing} onPress={onShare} style={styles.action} /> : null}
    </View>
  </View>
}

export function DocumentSaveStatus({ status }: { status: 'new' | 'saving' | 'unsaved' | 'saved' }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const textStyle = { ...colors.design!.semantic.typography.caption, color: status === 'saved' ? colors.ui.tone.success.foreground : colors.textSecondary, paddingLeft: 14 }
  return <View testID="document-save-status-slot" accessibilityState={{ busy: status === 'saving' }} style={styles.saveStatus}>
    <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={{ position: 'absolute', left: 0, top: 6, width: 5, height: 5, borderRadius: 3, backgroundColor: status === 'saved' ? colors.ui.tone.success.foreground : status === 'saving' ? colors.ui.icon.accentForeground : colors.textTertiary }} />
    {/* Reserve the longest status so saving does not shift the title. */}
    <Text aria-hidden accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[textStyle, styles.measurement]}>{t('documents.saved')}</Text>
    <Text testID="document-save-status" accessibilityLiveRegion="polite" style={[textStyle, StyleSheet.absoluteFill]}>{t(status === 'new' ? 'documents.newDraft' : `documents.${status}`)}</Text>
  </View>
}

export function DocumentContextToggle({ open, label, onPress, testID }: {
  open: boolean
  label: string
  onPress: () => void
  testID: string
}) {
  const { colors } = useAppTheme()
  const motion = useThemeMotion('accent', { readable: true })
  return <IslePressable haptic testID={testID} accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ expanded: open }} onPress={onPress}
    style={[styles.contextToggle, { borderBottomColor: colors.ui.semantic.chrome.border }]}>
    <Text style={[colors.design!.semantic.typography.label, { flex: 1, minWidth: 0, color: colors.textSecondary }]}>{label}</Text>
    <MotiView animate={{ rotate: open ? '180deg' : '0deg' }} transition={motion.intensity === 'full' ? motion.transition : { type: 'timing', duration: 1 }}>
      <AppIcon name="collapse" size={16} color={colors.textTertiary} />
    </MotiView>
  </IslePressable>
}

const styles = StyleSheet.create({
  toolbar: { minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  stackedToolbar: { flexDirection: 'column', alignItems: 'stretch' },
  tabs: { minWidth: 0, flexGrow: 1, flexBasis: 220, flexDirection: 'row', gap: 4 },
  stackedTabs: { width: '100%', flexBasis: 'auto', flexGrow: 0 },
  tab: { flex: 1, minWidth: 0 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', alignSelf: 'flex-end', maxWidth: '100%', gap: 8 },
  action: { minWidth: 44, minHeight: 44 },
  saveStatus: { minWidth: 0, minHeight: 22 },
  measurement: { opacity: 0 },
  contextToggle: { minWidth: 0, minHeight: 48, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: StyleSheet.hairlineWidth },
})
