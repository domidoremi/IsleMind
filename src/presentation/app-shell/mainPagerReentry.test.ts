import type { NavigationState } from 'expo-router/react-navigation'
import { reuseMainPagerRoute } from './appNavigationPolicy'

const { StackRouter } = require('expo-router/build/react-navigation/routers/StackRouter') as typeof import('expo-router/build/react-navigation/routers/StackRouter')
const { getActionFromState } = require('expo-router/build/react-navigation/core/getActionFromState') as typeof import('expo-router/build/react-navigation/core/getActionFromState')

const makeState = (routes: NavigationState['routes']): NavigationState => ({
  stale: false, type: 'stack', key: 'app-stack', index: routes.length - 1,
  routeNames: ['index', 'conversations', 'settings/index', 'chat/[id]', 'documents/edit'], routes,
})

it.each(['index', 'conversations', 'settings/index'])('returns to the retained %s route when a main destination is opened again', name => {
  const previous = { key: 'retained', name, params: { stale: 'query' }, path: '/old?stale=query' }
  const incoming = { key: 'incoming', name, params: { current: 'query' }, path: '/current?current=query' }
  const state = makeState([previous, { key: 'detail', name: 'chat/[id]', params: { id: 'draft-owner' } }, incoming])
  const result = reuseMainPagerRoute(state, incoming.key)
  expect(result?.routes).toEqual([{ ...previous, params: incoming.params, path: incoming.path }])
  expect(result?.index).toBe(0)
  expect(result?.key).toBe('app-stack')
  expect(state.routes).toHaveLength(3)
})

it('removes accumulated duplicate main entries in one return and clears omitted query parameters', () => {
  const root = { key: 'root', name: 'index' }
  const first = { key: 'first', name: 'conversations', params: { obsolete: true }, path: '/conversations?obsolete=true' }
  const state = makeState([root, first, { key: 'chat-a', name: 'chat/[id]', params: { id: 'chat-a' } },
    { key: 'second', name: 'conversations' }, { key: 'chat-b', name: 'chat/[id]', params: { id: 'chat-b' } }, { key: 'incoming', name: 'conversations' }])
  const result = reuseMainPagerRoute(state, 'incoming')!
  expect(result.routes).toEqual([root, { ...first, params: undefined, path: undefined }])
  expect(result.routes[0]).toBe(root)
  expect(reuseMainPagerRoute(result, 'first')).toBeUndefined()
})

it.each([
  { key: 'editor', name: 'documents/edit', params: { draft: 'unsaved' } },
  { key: 'provider', name: 'settings/providers' },
  { key: 'routing', name: 'settings/routing' },
  { key: 'repair', name: 'chat/[id]', params: { id: 'draft', source: 'runtime-repair' } },
  { key: 'missing', name: 'chat/[id]' },
])('leaves intervening $name state to its existing departure guard', protectedRoute => {
  const state = makeState([{ key: 'first', name: 'conversations' }, protectedRoute, { key: 'incoming', name: 'conversations' }])
  expect(reuseMainPagerRoute(state, 'incoming')).toBeUndefined()
  expect(state.routes[1]).toBe(protectedRoute)
})

it('leaves cold entries, detail navigation, unfocused screens and other navigator types intact', () => {
  const first = makeState([{ key: 'first', name: 'conversations' }])
  expect(reuseMainPagerRoute(first, 'first')).toBeUndefined()
  const details = makeState([{ key: 'a', name: 'chat/[id]' }, { key: 'b', name: 'chat/[id]' }])
  expect(reuseMainPagerRoute(details, 'b')).toBeUndefined()
  const duplicate = makeState([{ key: 'first', name: 'conversations' }, { key: 'next', name: 'conversations' }])
  expect(reuseMainPagerRoute(duplicate, 'first')).toBeUndefined()
  expect(reuseMainPagerRoute({ ...duplicate, type: 'tab' }, 'next')).toBeUndefined()
})

it('bounds repeated installed-router deep-link/history cycles while retaining the original history route', () => {
  const router = StackRouter({ initialRouteName: 'index' })
  const options = { routeNames: ['index', 'conversations', 'chat/[id]'], routeParamList: {}, routeGetIdList: {} }
  let state = router.getInitialState(options)
  const openHistory = () => {
    const action = getActionFromState({ routes: [{ name: 'conversations', path: '/conversations' }] })!
    state = router.getRehydratedState(router.getStateForAction(state, action, options)!, options)
  }
  openHistory()
  const historyKey = state.routes[1].key
  for (let i = 0; i < 20; i += 1) {
    state = router.getRehydratedState(router.getStateForAction(state,
      { type: 'PUSH', payload: { name: 'chat/[id]', params: { id: `chat-${i % 2}` } } }, options)!, options)
    openHistory()
    expect(state.routes.length).toBeGreaterThan(2)
    state = reuseMainPagerRoute(state, state.routes[state.index].key)! as typeof state
    expect(state.routes.map(route => route.name)).toEqual(['index', 'conversations'])
    expect(state.routes[1].key).toBe(historyKey)
  }
})
