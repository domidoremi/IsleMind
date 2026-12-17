import { useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { Platform, StyleSheet, View, type TextInput } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable, IsleSearchField } from '@/components/ui/isle'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { FeedbackGlyph } from '@/components/ui/FeedbackGlyph'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { useDocumentCatalogController } from './useDocumentCatalogController'

export function DocumentCatalogCommands({ controller, searchRef, onClearFocus }: {
  controller: ReturnType<typeof useDocumentCatalogController>
  searchRef: Ref<TextInput>
  onClearFocus: (trigger: Element) => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const { query, sort, retainingRows, status, visible } = controller
  const [sortMenu, setSortMenu] = useState<object | null>(null)
  const activeSortMenu = useRef<object | null>(null)
  const sortOpen = sortMenu !== null
  const searchControl = useRef<View>(null)
  const sortTrigger = useRef<View>(null)
  const sortChoices = useRef<View>(null)
  const web = Platform.OS === 'web'
  const hasCount = retainingRows && !!query.trim() && status === 'ready'

  function closeSort() {
    activeSortMenu.current = null
    setSortMenu(null)
    const choices = sortChoices.current as unknown as HTMLElement | null
    if (choices?.ownerDocument && choices.contains(choices.ownerDocument.activeElement)) {
      (sortTrigger.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
    }
  }
  function toggleSort() {
    if (activeSortMenu.current) { closeSort(); return }
    const menu = {}
    activeSortMenu.current = menu
    setSortMenu(menu)
  }
  const sortKeyboard = web ? {
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Escape' || !sortMenu || activeSortMenu.current !== sortMenu || event.defaultPrevented || event.nativeEvent?.isComposing
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      event.stopPropagation()
      closeSort()
    },
  } : {}
  function chooseSort(value: typeof sort) {
    if (!sortMenu || activeSortMenu.current !== sortMenu) return
    closeSort()
    controller.changeSort(value)
  }
  function clearSearchFocus() {
    const host = searchControl.current as unknown as HTMLElement | null
    const focused = host?.ownerDocument.activeElement
    if (focused?.matches('button, [role="button"]') && host?.contains(focused)) onClearFocus(focused)
  }
  return <View testID="document-library-filters" style={{ minWidth: 0, gap: 6 }}>
    <View style={styles.commands}>
      <View ref={web ? searchControl : undefined} testID="document-library-search-control" style={{ flex: 1, minWidth: 0 }}>
        <IsleSearchField inputRef={searchRef} value={query} onChangeText={controller.changeQuery} onClear={web ? clearSearchFocus : undefined}
          clearAccessibilityLabel={t('common.clearSearch')} placeholder={t('documents.search')} accessibilityLabel={t('documents.search')} />
      </View>
      <IslePressable {...sortKeyboard} ref={web ? sortTrigger : undefined} testID="document-sort-toggle" accessibilityRole="button" accessibilityLabel={t('documents.sort')}
        accessibilityState={{ expanded: sortOpen }} accessibilityValue={{ text: t(sort === 'updated' ? 'documents.sortUpdated' : 'documents.sortTitle') }}
        onPress={toggleSort} style={styles.iconAction}>
        <AppIcon name="filter" size={18} color={sortOpen ? colors.ui.icon.accentForeground : colors.textSecondary} />
      </IslePressable>
    </View>
    {hasCount || status === 'loading' ? <View style={styles.count}>
        {hasCount ? <Text testID="document-library-count" accessibilityLiveRegion="polite"
          style={[typography.caption, { color: colors.textSecondary }]}>
          {t('documents.searchMatches', { count: visible.length })}
        </Text> : null}
        {status === 'loading' ? <FeedbackGlyph phase="pending" label={t('documents.refreshing')} testID="document-library-status" /> : null}
    </View> : null}
    {sortOpen ? <View {...sortKeyboard} ref={web ? sortChoices : undefined} accessibilityRole="radiogroup" accessibilityLabel={t('documents.sort')} style={styles.sorting}>
        {(['updated', 'title'] as const).map(value => <WorkspaceChoice key={value} testID={`document-sort-${value}`}
          role="radio" label={t(value === 'updated' ? 'documents.sortUpdated' : 'documents.sortTitle')}
          selected={sort === value} onPress={() => chooseSort(value)} />)}
    </View> : null}
  </View>
}

const styles = StyleSheet.create({
  commands: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  iconAction: { width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, alignItems: 'center', justifyContent: 'center' },
  count: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sorting: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
})
