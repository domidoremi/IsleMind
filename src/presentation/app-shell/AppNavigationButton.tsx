import { useCallback, useEffect, useId, useRef } from 'react'
import { View, type GestureResponderEvent } from 'react-native'
import { useIsFocused, useRoute } from 'expo-router/react-navigation'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useTranslation } from 'react-i18next'
import { useAppNavigation, useMainNavigation, useNavigationLeave, type NavigationLeave } from './AppNavigationContext'

/** The page supplies its leave boundary; this control never writes domain state. */
export function AppNavigationButton({ beforeNavigate }: { beforeNavigate?: NavigationLeave }) {
  const navigation = useAppNavigation()
  return navigation ? <NavigationControl beforeNavigate={beforeNavigate} /> : null
}

function NavigationControl({ beforeNavigate }: { beforeNavigate?: NavigationLeave }) {
  const navigation = useAppNavigation()!
  const leave = useNavigationLeave()
  const main = useMainNavigation()
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const focused = useIsFocused()
  const route = useRoute()
  const id = useId()
  const controlRef = useRef<View>(null)
  const resolveControl = useCallback(() => controlRef.current as unknown as GestureResponderEvent['currentTarget'] | null, [])
  const register = navigation.registerSource
  const guard = beforeNavigate ?? leave
  useEffect(() => {
    if (!focused) return
    return register(id, { routeKey: route.key, current: main?.current, main, beforeNavigate: guard, resolveControl })
  }, [focused, id, route.key, main, guard, register, resolveControl])
  // The focused page still registers its boundary when the desktop side rail is visible.
  if (navigation.sidebarVisible) return null
  return <IslePressable ref={controlRef} testID="app-navigation-open" accessibilityRole="button"
    accessibilityLabel={t('appNavigation.open')} accessibilityState={{ expanded: navigation.open }}
    accessibilityValue={{ text: navigation.generationStatus ? t('chat.systemStatusGeneratingMessage', {
      conversation: navigation.generationStatus.conversationTitle || t('chat.newConversation'), activity: t('chat.generating') }) : '' }}
    aria-haspopup="dialog" haptic
    onPress={event => navigation.show({ control: event.currentTarget, resolveControl, current: main?.current, main, beforeNavigate: beforeNavigate ?? leave })}
    style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: colors.design!.semantic.radius.medium }}>
    <AppIcon name="menu" size={21} color={colors.textSecondary} strokeWidth={appIconStroke.regular} />
    {navigation.generationStatus ? <View testID="app-navigation-generation-marker" pointerEvents="none" accessible={false}
      style={{ position: 'absolute', right: 7, top: 7, width: 7, height: 7, borderRadius: 4,
        backgroundColor: colors.ui.icon.accentForeground, borderWidth: 1, borderColor: colors.ui.semantic.surface.base }} /> : null}
  </IslePressable>
}
