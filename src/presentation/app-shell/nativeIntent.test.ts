import { redirectSystemPath } from '../../../app/+native-intent'
import { getMainPagerNavigationIntent } from './mainPagerNavigationIntent'

const { extractExpoPathFromURL } = require('expo-router/build/fork/extractPathFromURL') as {
  extractExpoPathFromURL(prefixes: string[], url: string): string
}

it.each([
  ['islemind://', '/'], ['islemind://home', '/'], ['islemind://chat', '/conversations'],
  ['islemind://chat/thread', '/chat/thread'], ['islemind://settings', '/settings'],
  ['islemind://agent', '/'], ['/agent', '/'], ['agent', '/'],
  ['islemind://companion', '/'], ['islemind://tavern', '/'],
])('preserves the legacy destination for %s', (path, expected) => {
  expect(redirectSystemPath({ path })).toBe(expected)
})

it.each([
  '/conversations', '/documents', '/documents/edit', '/help', '/help/models', '/report', '/source',
  '/request/request-1', '/agent/run/run-1', '/settings/providers', '/settings/routing', '/settings/scenes',
  '/settings/agents', '/settings/skills', '/settings/mcp', '/settings/knowledge/document-1',
  '/settings/category/models', '/settings/system/appearance', '/settings/system/governance',
])('preserves encoded query values while normalizing the current %s destination', route => {
  const query = '?id=a%26b%3Dc%2Bd%23e&section=%E4%B8%AD%E6%96%87&returnTo=settings'
  const redirected = redirectSystemPath({ path: 'islemind:/' + route + query })
  expect(redirected).toBe(route + query)
  // Exercise the installed Expo extraction stage after the app's hook.
  expect(extractExpoPathFromURL([], redirected)).toBe(route.slice(1) + query)
  expect(new URL(redirected, 'https://islemind.local').searchParams.get('id')).toBe('a&b=c+d#e')
})

it('keeps the new hostless task route distinct from the legacy agent shortcut', () => {
  expect(redirectSystemPath({ path: 'islemind:///agent?conversationId=chat' })).toBe('/agent?conversationId=chat')
  expect(redirectSystemPath({ path: 'islemind://agent?conversationId=chat' })).toBe('/?conversationId=chat')
})

it('does not turn a port-bearing settings authority into a known app route', () => {
  const path = 'islemind://settings:42/system/appearance'
  expect(extractExpoPathFromURL([], redirectSystemPath({ path }))).toBe('settings:42/system/appearance')
})

it('leaves the Expo development client envelope to the installed router', () => {
  const path = 'islemind://expo-development-client?url=https%3A%2F%2Fislemind.invalid%2Fhelp%2Fmodels'
  expect(redirectSystemPath({ path })).toBe(path)
  expect(extractExpoPathFromURL([], redirectSystemPath({ path }))).toBe('help/models')
})

it.each(['&url=https%3A%2F%2Fexample.test', '&messageId=another', '&chunkId=', '#other'])(
  'strips all targeting from a malformed saved source excerpt (%s)', suffix => {
    const path = 'islemind://source?conversationId=c&messageId=m&citationId=s&excerptScope=saved' + suffix
    expect(redirectSystemPath({ path })).toBe('/source')
  },
)

it('records warm main-page intent after normalization and does not record cold or detail routes', () => {
  const previous = getMainPagerNavigationIntent().sequence
  expect(redirectSystemPath({ path: 'islemind://conversations?from=link', initial: false })).toBe('/conversations?from=link')
  expect(getMainPagerNavigationIntent()).toEqual({ sequence: previous + 1, pathname: '/conversations' })
  expect(redirectSystemPath({ path: 'islemind://conversations#saved', initial: false })).toBe('/conversations#saved')
  redirectSystemPath({ path: 'islemind://settings/system/appearance', initial: false })
  redirectSystemPath({ path: 'islemind://home', initial: true })
  expect(getMainPagerNavigationIntent().sequence).toBe(previous + 2)
})

it('leaves ordinary web links and malformed strings to the existing router fallback', () => {
  expect(redirectSystemPath({ path: 'https://islemind.org/help/models?anchor=steps' })).toBe('https://islemind.org/help/models?anchor=steps')
  expect(redirectSystemPath({ path: 'islemind://[' })).toBe('islemind://[')
})
