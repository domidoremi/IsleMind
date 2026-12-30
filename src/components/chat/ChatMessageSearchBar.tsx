import { useRef } from 'react'
import { Platform, StyleSheet, View, type LayoutChangeEvent, type TextInput } from 'react-native'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { Text } from '@/components/ui/AppText'
import { ISLE_MIN_TOUCH_TARGET, IsleOverlayPressable, IsleSearchField } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { ChatChromeThemeSurface } from './theme-surfaces/ChatThemeSurfaces'

export interface ChatMessageSearchBarProps {
  query: string
  current: number
  total: number
  pending: boolean
  failed: boolean
  onChangeText: (text: string) => void
  onPrevious: () => void
  onNext: () => void
  onClose: () => void
  onRetry: () => void
  onLayout: (event: LayoutChangeEvent) => void
}

export function ChatMessageSearchBar({
  query, current, total, pending, failed, onChangeText, onPrevious, onNext, onClose, onRetry, onLayout,
}: ChatMessageSearchBarProps) {
  const { t } = useTranslation()
  const { canonicalThemeId, colors, design } = useAppTheme()
  const { fontScale } = useWorkspaceViewport()
  const input = useRef<TextInput>(null)
  const active = query.trim().length > 0
  const canMove = active && !pending && !failed && total > 0
  const showRetry = active && !pending && failed
  const status = !active ? '' : canMove ? `${current}/${total}`
    : t(pending ? 'chat.findInChat.pending' : failed ? 'chat.findInChat.failed' : 'chat.findInChat.empty')
  const label = t('chat.findInChat.placeholder')
  const web = Platform.OS === 'web'

  return (
    <ChatChromeThemeSurface themeId={canonicalThemeId} colors={colors} onLayout={onLayout}>
      <View testID="chat-message-search-bar" style={styles.bar}>
        <IsleSearchField
          inputRef={input} autoFocus compact value={query} onChangeText={onChangeText}
          placeholder={label} accessibilityLabel={label}
          clearAccessibilityLabel={t('common.clearSearch')} clearAccessibilityHint={t('common.clearSearchHint')}
          onClear={() => input.current?.focus()}
          accessibilityState={{ busy: active && pending }} aria-busy={active && pending}
          autoCapitalize="none" autoCorrect={false} returnKeyType="search"
          submitBehavior="submit" blurOnSubmit={false}
          onSubmitEditing={!web && canMove ? onNext : undefined}
          onKeyPress={web ? event => {
            // RN Web calls onKeyPress from keydown, before its own submit handling.
            const key = event.nativeEvent as KeyboardEvent
            if (event.defaultPrevented || key.isComposing || key.keyCode === 229 || key.ctrlKey || key.altKey || key.metaKey) return
            if (key.key !== 'Escape' && key.key !== 'Enter') return
            event.preventDefault()
            if (key.repeat) return
            if (key.key === 'Escape') onClose()
            else if (canMove) (key.shiftKey ? onPrevious : onNext)()
          } : undefined}
          containerStyle={[styles.field, { flexBasis: 120 + 72 * fontScale }]}
        />
        <View style={styles.actions}>
          {status ? <Text accessibilityLiveRegion="polite" aria-live="polite"
            accessibilityLabel={canMove ? t('chat.findInChat.position', { current, total }) : undefined}
            style={[design.semantic.typography.caption, styles.status,
              { color: showRetry ? colors.ui.tone.danger.foreground : colors.textSecondary }]}>
            {status}
          </Text> : null}
          {showRetry ? <IsleOverlayPressable accessibilityRole="button" accessibilityLabel={t('common.retry')}
            onPress={onRetry} style={styles.retry}>
            <Text style={[design.semantic.typography.label, { color: colors.primary }]}>{t('common.retry')}</Text>
          </IsleOverlayPressable> : null}
          <IsleOverlayPressable accessibilityRole="button" accessibilityLabel={t('chat.findInChat.previous')}
            disabled={!canMove} onPress={onPrevious} style={styles.action}>
            <AppIcon name="arrow-up" color={colors.textSecondary} size={20} />
          </IsleOverlayPressable>
          <IsleOverlayPressable accessibilityRole="button" accessibilityLabel={t('chat.findInChat.next')}
            disabled={!canMove} onPress={onNext} style={styles.action}>
            <AppIcon name="arrow-down" color={colors.textSecondary} size={20} />
          </IsleOverlayPressable>
          <IsleOverlayPressable accessibilityRole="button" accessibilityLabel={t('chat.findInChat.close')}
            onPress={onClose} style={styles.action}>
            <AppIcon name="close" color={colors.textSecondary} size={20} />
          </IsleOverlayPressable>
        </View>
      </View>
    </ChatChromeThemeSurface>
  )
}

const styles = StyleSheet.create({
  bar: { minWidth: 0, minHeight: 52, paddingHorizontal: 4, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 4 },
  field: { minWidth: 0, flexGrow: 1, flexShrink: 1 },
  actions: { maxWidth: '100%', flexShrink: 1, marginLeft: 'auto', flexDirection: 'row', alignItems: 'center' },
  status: { minWidth: 0, flexShrink: 1, paddingHorizontal: 4, fontVariant: ['tabular-nums'] },
  retry: { minWidth: ISLE_MIN_TOUCH_TARGET, minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center' },
  action: { width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, alignItems: 'center', justifyContent: 'center' },
})
