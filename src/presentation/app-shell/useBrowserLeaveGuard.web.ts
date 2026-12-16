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
export function useBrowserLeaveGuard(blocked: boolean, leave: BrowserLeave, readBlocked?: () => boolean) {
  const route = useRoute()
  const latest = useRef({ blocked, leave, readBlocked })
  latest.current = { blocked, leave, readBlocked }
  const registered = blocked || !!readBlocked
  useLayoutEffect(() => {
    if (!registered || Platform.OS !== 'web' || typeof window === 'undefined') return
    const isBlocked = () => latest.current.readBlocked?.() ?? latest.current.blocked
    const preventUnload = (event: BeforeUnloadEvent) => {
      if (!isBlocked()) return
      event.preventDefault()
      event.returnValue = ''
    }
    const unregister = registerBrowserLeaveGuard(route.key, (action, stage) => latest.current.leave(action, stage), isBlocked)
    window.addEventListener('beforeunload', preventUnload)
    return () => {
      unregister()
      window.removeEventListener('beforeunload', preventUnload)
    }
  }, [registered, route.key])
}
