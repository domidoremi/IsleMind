import { helpCloseCount, helpSessionHasContents } from './helpNavigation'
import { appNavigationStack } from './appNavigationPolicy'

it('closes only the active reading session and keeps its caller', () => {
  expect(helpCloseCount({ routes: [{ name: 'settings/providers' }, { name: 'help/index' }, { name: 'help/[slug]' }, { name: 'help/[slug]' }] })).toBe(3)
  expect(helpCloseCount({ routes: [{ name: 'help/index' }, { name: 'settings/providers' }, { name: 'help/[slug]' }] })).toBe(1)
})
it('uses a settings fallback for a cold chapter and ignores forward history', () => {
  expect(helpCloseCount({ routes: [{ name: 'help/[slug]' }] })).toBe(0)
  expect(helpCloseCount({ routes: [{ name: 'settings/index' }, { name: 'help/index' }, { name: 'help/[slug]' }], index: 1 })).toBe(1)
})
it('unwraps an Expo root even for a cold chapter link', () => {
  const stack = appNavigationStack({ routes: [{ name: '__root', state: { routes: [{ name: 'help/[slug]' }] } }] })
  expect(stack.routes[0].name).toBe('help/[slug]')
  expect(helpCloseCount(stack)).toBe(0)
})
it('does not pop through an unrelated editor to an older manual index', () => {
  expect(helpSessionHasContents({ routes: [{ name: 'help/index' }, { name: 'settings/providers' }, { name: 'help/[slug]' }] })).toBe(false)
  expect(helpSessionHasContents({ routes: [{ name: 'settings/providers' }, { name: 'help/index' }, { name: 'help/[slug]' }] })).toBe(true)
  expect(helpSessionHasContents({ routes: [{ name: 'help/[slug]' }] })).toBe(false)
})
