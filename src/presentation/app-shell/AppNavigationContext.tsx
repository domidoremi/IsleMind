import { createContext, useContext, type ReactNode } from 'react'
import type { GestureResponderEvent } from 'react-native'
import type { AppDestination, MainDestination } from './appNavigationPolicy'
import type { GlobalGenerationStatus } from '@/components/ui/globalGenerationStatusState'

export type NavigationLeave = (action: () => void) => void | Promise<void>
export type MainNavigation = { current: MainDestination; navigate: (destination: MainDestination) => void }
export type NavigationOrigin = {
  control: GestureResponderEvent['currentTarget']
  resolveControl?: () => GestureResponderEvent['currentTarget'] | null
  current?: AppDestination
  main?: MainNavigation
  beforeNavigate?: NavigationLeave
}
export type NavigationSource = Omit<NavigationOrigin, 'control'> & { routeKey: string }
export const AppNavigationContext = createContext<{
  open: boolean
  sidebarVisible: boolean
  generationStatus?: GlobalGenerationStatus | null
  show: (origin: NavigationOrigin) => void
  resumeConversation: () => void
  registerSource: (id: string, source: NavigationSource) => () => void
} | null>(null)
const NavigationLeaveContext = createContext<NavigationLeave>(action => action())
const MainNavigationContext = createContext<MainNavigation | undefined>(undefined)

export function MainNavigationScope({ value, children }: { value: MainNavigation; children: ReactNode }) {
  return <MainNavigationContext.Provider value={value}>{children}</MainNavigationContext.Provider>
}
export function useMainNavigation() { return useContext(MainNavigationContext) }
export function useAppNavigation() { return useContext(AppNavigationContext) }

/** Editing owners expose their existing leave operation to route controls. */
export function NavigationLeaveBoundary({ leave, children }: { leave: NavigationLeave; children: ReactNode }) {
  return <NavigationLeaveContext.Provider value={leave}>{children}</NavigationLeaveContext.Provider>
}
export function useNavigationLeave() { return useContext(NavigationLeaveContext) }
