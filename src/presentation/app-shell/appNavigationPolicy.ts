import type { Href } from 'expo-router'
import type { NavigationState } from 'expo-router/react-navigation'
import type { AppIconName } from '@/components/ui/AppIcon'

export const APP_WORKSPACES = [
  { id: 'chat', icon: 'conversation', path: '/', screen: 'index' },
  { id: 'history', icon: 'history', path: '/conversations', screen: 'conversations' },
  { id: 'documents', icon: 'source', path: '/documents', screen: 'documents/index' },
  { id: 'tasks', icon: 'workflow', path: '/agent', screen: 'agent/index' },
  { id: 'settings', icon: 'settings', path: '/settings', screen: 'settings/index' },
] as const satisfies readonly { id: string; icon: AppIconName; path: Href; screen: string }[]

const destinations = [
  ...APP_WORKSPACES,
  { id: 'providers', path: '/settings/providers', screen: 'settings/providers' },
  { id: 'routing', path: '/settings/routing', screen: 'settings/routing' },
  { id: 'scenes', path: '/settings/scenes', screen: 'settings/scenes' },
  { id: 'skills', path: '/settings/skills', screen: 'settings/skills' },
  { id: 'mcp', path: '/settings/mcp', screen: 'settings/mcp' },
  { id: 'agents', path: '/settings/agents', screen: 'settings/agents' },
  { id: 'help', path: '/help', screen: 'help/index' },
] as const satisfies readonly { id: string; path: Href; screen: string; icon?: AppIconName }[]

export type AppDestination = typeof destinations[number]['id']
export type MainDestination = 'chat' | 'history' | 'settings'
type StackRoute = { readonly key?: string; readonly name: string; readonly params?: Readonly<object>; readonly state?: NavigationTree }
type NavigationTree = { readonly key?: string; readonly routes: readonly StackRoute[]; readonly index?: number }
type AppLinkAction = { kind: 'stay' } | { kind: 'push' | 'dismissTo'; href: Href; mainPath?: string }
export type AppNavigationAction = AppLinkAction | { kind: 'dismiss'; count: number } | { kind: 'replace'; href: Href }

const isTaskComposer = (route: StackRoute) => {
  const id = (route.params as { conversationId?: unknown } | undefined)?.conversationId
  return route.name === 'agent/index' && typeof id === 'string' && Boolean(id)
}

/** Expo's container can wrap the application stack in an internal root slot. */
export function appNavigationStack(root: NavigationTree | undefined): NavigationTree {
  let state = root
  const screens = new Set<string>(destinations.map(entry => entry.screen))
  while (state) {
    if (state.routes.some(route => screens.has(route.name) || route.name === 'chat/[id]')) return state
    const active = state.routes[state.index ?? state.routes.length - 1]
    if (!active?.state) return state
    state = active.state
  }
  return { routes: [], index: -1 }
}

/** Main destinations resume their retained route instead of accumulating a new
 * history/settings/home shell after each native deep link. Keep its route key
 * so its local page state survives, while applying the new link parameters. */
export function reuseMainPagerRoute(state: NavigationState, focusedRouteKey: string): NavigationState | undefined {
  const incoming = state.routes[state.index]
  if (state.type !== 'stack' || incoming?.key !== focusedRouteKey
    || !['index', 'conversations', 'settings/index'].includes(incoming.name)) return undefined
  const retainedIndex = state.routes.findIndex((route, index) => index < state.index && route.name === incoming.name)
  if (retainedIndex < 0) return undefined
  // Editors and utility screens can own unsaved changes. Their normal departure
  // guard must decide when those routes may leave the stack.
  const displaced = state.routes.slice(retainedIndex + 1, state.index)
  if (displaced.some(route => {
    if (['index', 'conversations', 'settings/index'].includes(route.name)) return false
    const params = route.params as { id?: unknown; source?: unknown } | undefined
    return route.name !== 'chat/[id]' || typeof params?.id !== 'string' || !params.id || params.source === 'runtime-repair'
  })) return undefined
  const retained = state.routes[retainedIndex]
  return {
    ...state,
    index: retainedIndex,
    routes: [...state.routes.slice(0, retainedIndex), { ...retained, params: incoming.params, path: incoming.path }],
  }
}

/** Inspect the existing stack; no second copy of conversation identity or drafts. */
export function resolveAppNavigation(destination: AppDestination, routes: readonly StackRoute[], index = routes.length - 1): AppNavigationAction {
  const entry = destinations.find(item => item.id === destination)!
  const history = routes.slice(0, index + 1)
  let targetIndex = -1
  for (let i = history.length - 1; i >= 0; i--) {
    const route = history[i]
    const id = (route.params as Record<string, unknown> | undefined)?.id
    const chat = route.name === 'chat/[id]' && typeof id === 'string' && Boolean(id)
    if (destination === 'chat' ? route.name === 'index' || chat : route.name === entry.screen && (destination !== 'tasks' || !isTaskComposer(route))) {
      targetIndex = i
      break
    }
  }
  const target = history[targetIndex]
  if (destination === 'tasks') {
    // Expo's dismissTo can match the current screen by name and change its params
    // without removing its route key. Pop to the exact overview so beforeRemove runs.
    if (target && history.slice(targetIndex + 1).some(isTaskComposer)) return { kind: 'dismiss', count: index - targetIndex }
    if (!target && history[index] && isTaskComposer(history[index])) return { kind: 'replace', href: entry.path }
  }
  const mainPath = target?.name === 'index' ? '/' : destination === 'history' ? '/conversations' : destination === 'settings' ? '/settings' : undefined
  // A main route can currently show a retained sibling, so it still needs its intent.
  if (targetIndex === index && target && !mainPath) return { kind: 'stay' }
  const href = target?.name === 'chat/[id]'
    ? { pathname: '/chat/[id]', params: target.params } as Href
    : target?.name === 'index' ? '/'
      : target?.params ? { pathname: entry.path, params: target.params } as Href : entry.path
  return { kind: target ? 'dismissTo' : 'push', href, mainPath: destination === 'chat' && !target ? '/' : mainPath }
}

export function appDestinationForPath(pathname: string): typeof APP_WORKSPACES[number]['id'] | undefined {
  if (pathname === '/' || pathname === '/chat' || pathname.startsWith('/chat/')) return 'chat'
  if (pathname === '/conversations') return 'history'
  if (pathname.startsWith('/documents')) return 'documents'
  if (pathname === '/agent' || pathname.startsWith('/agent/') || pathname === '/desktop-agent') return 'tasks'
  if (pathname === '/settings' || pathname.startsWith('/settings/') || pathname === '/help' || pathname.startsWith('/help/')) return 'settings'
  return undefined
}

/** A running conversation can differ from the last visited chat. */
export function resolveGenerationNavigation(conversationId: string, selectedConversationId: string | null,
  routes: readonly StackRoute[], index = routes.length - 1): AppLinkAction {
  for (let i = index; i >= 0; i--) {
    const route = routes[i]
    if (route.name === 'chat/[id]' && (route.params as { id?: unknown })?.id === conversationId) {
      return i === index ? { kind: 'stay' } : { kind: 'dismissTo', href: { pathname: '/chat/[id]', params: route.params } as Href }
    }
    if (route.name === 'index' && selectedConversationId === conversationId) return { kind: 'dismissTo', href: '/', mainPath: '/' }
  }
  return { kind: 'push', href: { pathname: '/chat/[id]', params: { id: conversationId } } }
}
