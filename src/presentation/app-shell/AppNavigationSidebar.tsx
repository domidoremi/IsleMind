import { StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'
import { APP_WORKSPACES, type AppDestination } from './appNavigationPolicy'
import { GlobalGenerationStatusLayer } from '@/components/ui/GlobalGenerationStatusLayer'
import type { GlobalGenerationStatus } from '@/components/ui/globalGenerationStatusState'

export function AppNavigationSidebar({ width, current, collapsed, ready, onToggle, onSelect, generationStatus, onOpenGeneration }: {
  width: number
  current?: AppDestination
  collapsed: boolean
  ready: boolean
  onToggle: () => void
  onSelect: (destination: AppDestination, control: GestureResponderEvent['currentTarget']) => void
  generationStatus: GlobalGenerationStatus | null
  onOpenGeneration: (conversationId: string, control: GestureResponderEvent['currentTarget']) => void
}) {
  const { colors, design } = useAppTheme()
  const { t } = useTranslation()
  const insets = useSafeAreaInsets()
  return <View testID="app-navigation-sidebar" role="navigation" accessibilityLabel={t('appNavigation.title')}
    style={[styles.sidebar, { width, paddingTop: Math.max(insets.top, 12), paddingBottom: Math.max(insets.bottom, 12),
      backgroundColor: colors.ui.semantic.surface.muted, borderRightColor: colors.ui.section.divider }]}>
    <View style={[styles.brand, collapsed && { justifyContent: 'center', paddingHorizontal: 0 }]}>
      {!collapsed ? <Text style={[design.semantic.typography.title, { flex: 1, minWidth: 0, color: colors.text }]}>IsleMind</Text> : null}
      <IslePressable testID="app-navigation-toggle-sidebar" accessibilityRole="button" haptic
        accessibilityLabel={t(collapsed ? 'appNavigation.expand' : 'appNavigation.collapse')}
        accessibilityState={{ expanded: !collapsed }} onPress={onToggle} style={styles.toggle}>
        <AppIcon name={collapsed ? 'menu' : 'collapse'} color={colors.textSecondary} size={20} />
      </IslePressable>
    </View>
    <ScrollView testID="app-sidebar-scroll" keyboardShouldPersistTaps="handled" style={{ flex: 1, minHeight: 0 }}
      contentContainerStyle={{ paddingHorizontal: collapsed ? 10 : 12, paddingBottom: 12 }}>
      {ready ? <GlobalGenerationStatusLayer status={generationStatus} collapsed={collapsed} onOpen={onOpenGeneration} /> : null}
      <View style={{ paddingTop: 8 }}>
        {APP_WORKSPACES.map(entry => {
          const selected = current === entry.id
          return <IslePressable key={entry.id} testID={'app-sidebar-' + entry.id} accessibilityRole="button"
            accessibilityLabel={t('appNavigation.destinations.' + entry.id)} accessibilityState={{ selected, disabled: !ready }}
            disabled={!ready} haptic onPress={event => onSelect(entry.id, event.currentTarget)}
            style={[styles.entry, pageSurfaceGeometry(design, 'task', design.semantic.radius.medium), {
              justifyContent: collapsed ? 'center' : 'flex-start', paddingHorizontal: collapsed ? 0 : 12,
              backgroundColor: selected ? colors.ui.icon.accentBackground : 'transparent',
            }]}>
            <AppIcon name={entry.icon} size={20} color={selected ? colors.ui.icon.accentForeground : colors.textSecondary} />
            {!collapsed ? <Text style={[design.semantic.typography.label, { color: selected ? colors.text : colors.textSecondary, flex: 1, minWidth: 0 }]}>
              {t('appNavigation.destinations.' + entry.id)}
            </Text> : null}
            {selected ? <View accessible={false} pointerEvents="none" style={[styles.marker, {
              backgroundColor: colors.ui.icon.accentForeground, right: collapsed ? 1 : 3,
            }]} /> : null}
          </IslePressable>
        })}
      </View>
    </ScrollView>
  </View>
}

const styles = StyleSheet.create({
  sidebar: { flexShrink: 0, borderRightWidth: StyleSheet.hairlineWidth },
  brand: { flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingHorizontal: 18, gap: 4 },
  toggle: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  entry: { position: 'relative', minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, marginBottom: 2 },
  marker: { position: 'absolute', width: 3, height: 16, borderRadius: 2 },
})
