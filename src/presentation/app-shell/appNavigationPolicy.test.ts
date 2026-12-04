import { appNavigationStack, appDestinationForPath, resolveAppNavigation, resolveGenerationNavigation } from './appNavigationPolicy'

it('returns to the retained conversation with its original parameters', () => {
  const routes = [
    { name: 'index' },
    { name: 'chat/[id]', params: { id: 'conversation-7', returnTo: 'history' } },
    { name: 'documents/index' },
  ]
  expect(resolveAppNavigation('chat', routes)).toEqual({
    kind: 'dismissTo', href: { pathname: '/chat/[id]', params: routes[1].params }, mainPath: undefined,
  })
})

it('returns to the root composer when it is the most recent chat surface', () => {
  expect(resolveAppNavigation('chat', [{ name: 'chat/[id]', params: { id: 'old' } }, { name: 'index' }, { name: 'settings/providers' }]))
    .toEqual({ kind: 'dismissTo', href: '/', mainPath: '/' })
})

it('opens a home route without replacing a direct-linked editor', () => {
  expect(resolveAppNavigation('chat', [{ name: 'documents/edit', params: { id: 'draft' } }]))
    .toEqual({ kind: 'push', href: '/', mainPath: '/' })
})

it('restores the exact existing settings location and ignores routes beyond the active index', () => {
  const routes = [{ name: 'settings/routing', params: { planId: 'routing-a', returnTo: 'chat' } }, { name: 'documents/index' }, { name: 'settings/index' }]
  expect(resolveAppNavigation('routing', routes, 1)).toEqual({
    kind: 'dismissTo', href: { pathname: '/settings/routing', params: routes[0].params }, mainPath: undefined,
  })
  expect(resolveAppNavigation('settings', routes, 1)).toEqual({ kind: 'push', href: '/settings', mainPath: '/settings' })
})

it('does not recreate the current non-pager screen or dismiss on a malformed chat identity', () => {
  expect(resolveAppNavigation('routing', [{ name: 'settings/routing' }])).toEqual({ kind: 'stay' })
  expect(resolveAppNavigation('chat', [{ name: 'chat/[id]', params: { id: [] } }])).toEqual({ kind: 'push', href: '/', mainPath: '/' })
})

it('pops to the exact retained task overview without reusing a scoped task form', () => {
  const overview = { name: 'agent/index' }
  const composer = { name: 'agent/index', params: { conversationId: 'c-1' } }
  const routes = [{ name: 'index' }, overview, { name: 'chat/[id]', params: { id: 'c-1' } }, composer, { name: 'settings/agents' }]
  expect(resolveAppNavigation('tasks', routes, 1)).toEqual({ kind: 'stay' })
  expect(resolveAppNavigation('tasks', routes, 3)).toEqual({ kind: 'dismiss', count: 2 })
  expect(resolveAppNavigation('tasks', routes)).toEqual({ kind: 'dismiss', count: 3 })
})

it('replaces a direct-linked task form, but leaves a retained form alone when pushing a new overview from another page', () => {
  const composer = { name: 'agent/index', params: { conversationId: 'c-1' } }
  expect(resolveAppNavigation('tasks', [composer])).toEqual({ kind: 'replace', href: '/agent' })
  expect(resolveAppNavigation('tasks', [composer, { name: 'settings/agents' }])).toEqual({ kind: 'push', href: '/agent' })
  expect(resolveAppNavigation('tasks', [{ name: 'agent/index', params: { conversationId: '' } }])).toEqual({ kind: 'stay' })
  expect(resolveAppNavigation('tasks', [{ name: 'agent/index', params: { conversationId: ['c-1'] } }])).toEqual({ kind: 'stay' })
})

it.each([
  ['/chat/c-1', 'chat'], ['/documents/edit', 'documents'], ['/agent/run/7', 'tasks'],
  ['/desktop-agent', 'tasks'], ['/settings/mcp', 'settings'], ['/settings/system/appearance', 'settings'],
  ['/help/models', 'settings'], ['/source', undefined],
])('identifies the current workspace for %s', (pathname, destination) => {
  expect(appDestinationForPath(pathname)).toBe(destination)
})

it('unwraps the actual application stack instead of looking for screens in the internal root slot', () => {
  const app = { index: 1, routes: [{ name: 'index' }, { name: 'documents/index' }] }
  const root = { index: 0, routes: [{ name: '__root', state: app }] }
  expect(appNavigationStack(root)).toBe(app)
  expect(resolveAppNavigation('chat', appNavigationStack(root).routes, appNavigationStack(root).index))
    .toEqual({ kind: 'dismissTo', href: '/', mainPath: '/' })
  expect(appNavigationStack(undefined)).toEqual({ routes: [], index: -1 })
})

it('resumes the exact running conversation across a more recent unrelated chat', () => {
  const routes = [{ name: 'index' }, { name: 'chat/[id]', params: { id: 'a', returnTo: 'history' } },
    { name: 'chat/[id]', params: { id: 'b' } }, { name: 'documents/edit' }]
  expect(resolveGenerationNavigation('a', 'b', routes)).toEqual({ kind: 'dismissTo',
    href: { pathname: '/chat/[id]', params: { id: 'a', returnTo: 'history' } } })
  expect(resolveGenerationNavigation('c', 'b', routes)).toEqual({ kind: 'push',
    href: { pathname: '/chat/[id]', params: { id: 'c' } } })
})

it('reuses Home only when its actual selected conversation matches the running target', () => {
  const routes = [{ name: 'index' }, { name: 'documents/edit' }]
  expect(resolveGenerationNavigation('a', 'a', routes)).toEqual({ kind: 'dismissTo', href: '/', mainPath: '/' })
  expect(resolveGenerationNavigation('a', 'b', routes)).toEqual({ kind: 'push', href: { pathname: '/chat/[id]', params: { id: 'a' } } })
})
