import { router, useNavigationContainerRef } from 'expo-router'
import { appNavigationStack, resolveAppNavigation, type AppDestination } from './appNavigationPolicy'
import { recordMainPagerNavigationIntent } from './mainPagerNavigationIntent'

/** Recover from an unusable route without leaving another dead entry in history. */
export function useRouteRecovery(destination: AppDestination) {
  const navigation = useNavigationContainerRef()
  return () => {
    const stack = appNavigationStack(navigation.getRootState())
    const action = resolveAppNavigation(destination, stack.routes, stack.index)
    if (action.kind === 'stay') return
    if (action.kind === 'dismiss') {
      navigation.dispatch({ type: 'POP', target: stack.key, payload: { count: action.count } })
      return
    }
    if ('mainPath' in action && action.mainPath) recordMainPagerNavigationIntent(action.mainPath)
    if (action.kind === 'dismissTo') router.dismissTo(action.href)
    else router.replace(action.href)
  }
}
