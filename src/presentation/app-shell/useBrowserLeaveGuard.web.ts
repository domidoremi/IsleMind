import { useLayoutEffect, useRef } from 'react'
import { useRoute } from 'expo-router'
import { Platform } from 'react-native'
import { registerBrowserLeaveGuard, type BrowserLeave, type ReadBrowserRoutes } from './browserLeaveGuards'
import { bindLegacyBrowserRoutes } from './legacyBrowserHistory'
import { installNavigationApiBrowserHistory } from './navigationApiBrowserHistory'

export type { StageBrowserApproval } from './browserLeaveGuards'

export function useBrowserHistoryRoutes(readRoutes: ReadBrowserRoutes) {
  useLayoutEffect(() => {
    if (typeof window === 'undefined') return
    const navigation = window.navigation
    return navigation ? installNavigationApiBrowserHistory(navigation, readRoutes) : bindLegacyBrowserRoutes(readRoutes)
  }, [readRoutes])
}

/** Guard browser traversal without owning or serializing the editor's draft. */
export function useBrowserLeaveGuard(blocked: boolean, leave: BrowserLeave) {
  const route = useRoute()
  const latest = useRef(leave)
  latest.current = leave
  useLayoutEffect(() => {
    if (!blocked || Platform.OS !== 'web' || typeof window === 'undefined') return
    const preventUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    const unregister = registerBrowserLeaveGuard(route.key, (action, stage) => latest.current(action, stage))
    window.addEventListener('beforeunload', preventUnload)
    return () => {
      unregister()
      window.removeEventListener('beforeunload', preventUnload)
    }
  }, [blocked, route.key])
}
