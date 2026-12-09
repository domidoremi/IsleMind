import {
  discardHelpIndex, finishHelpIndexRestoration, observeHelpIndexHistory,
  peekHelpIndexRestoration, rememberHelpIndex,
} from './helpIndexHistory'

const snapshot = { query: 'MCP', offset: 120, opener: 'tools' }
const updated = { ...snapshot, query: 'MCP automation', offset: 260 }
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
})

function browserFixture() {
  const events = Object.assign(new EventTarget(), {
    location: new URL('https://islemind.test/settings'),
    history: { state: null as { id: string } | null },
  })
  const browser = events as unknown as Window
  const dispose = observeHelpIndexHistory(browser)
  cleanups.push(dispose)

  function move(path: string, id?: string) {
    events.location.href = new URL(path, events.location).href
    events.history.state = id === undefined ? null : { id }
  }

  return {
    browser, dispose, move,
    traverse(path: string, id?: string) {
      move(path, id)
      events.dispatchEvent(Object.assign(new Event('popstate'), { state: events.history.state }))
    },
  }
}

it('restores the latest query, scroll and opener only on a matching traversal', () => {
  const { browser, move, traverse } = browserFixture()
  move('/help', 'index')
  rememberHelpIndex(browser, snapshot)
  move('/help/tools', 'chapter')
  move('/help', 'index')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()

  traverse('/help', 'index')
  expect(peekHelpIndexRestoration(browser)).toEqual(snapshot)
  // Expo may rewrite the URL after popstate and before the reader mounts.
  move('/help/', 'index')
  expect(peekHelpIndexRestoration(browser)).toEqual(snapshot)
  finishHelpIndexRestoration(browser)
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()

  move('/help', 'index')
  rememberHelpIndex(browser, updated)
  traverse('/help/tools', 'chapter')
  traverse('/help', 'index')
  expect(peekHelpIndexRestoration(browser)).toEqual(updated)
})

it('isolates entries by the Expo history ID and the exact traversed URL', () => {
  const { browser, move, traverse } = browserFixture()
  const path = '/help?source=settings'
  move(path, 'first')
  rememberHelpIndex(browser, snapshot)
  move(path, 'second')
  rememberHelpIndex(browser, updated)

  traverse(path, 'fresh')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
  traverse('/help?source=menu', 'first')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
  traverse(path, 'second')
  expect(peekHelpIndexRestoration(browser)).toEqual(updated)
  move(path, 'first')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
  traverse(path, 'first')
  expect(peekHelpIndexRestoration(browser)).toEqual(snapshot)
})

it('does not bring back a discarded snapshot after a replace reuses the entry ID', () => {
  const { browser, move, traverse } = browserFixture()
  move('/help', 'index')
  rememberHelpIndex(browser, snapshot)
  traverse('/help', 'index')
  move('/help/tools', 'index')
  discardHelpIndex(browser)
  move('/help', 'index')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()

  move('/settings', 'settings')
  traverse('/help', 'index')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
})

it('does not restore a chapter, an untracked entry, or a previous observation', () => {
  const { browser, dispose, move, traverse } = browserFixture()
  move('/help/tools', 'chapter')
  rememberHelpIndex(browser, snapshot)
  traverse('/help/tools', 'chapter')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
  move('/help')
  rememberHelpIndex(browser, snapshot)
  traverse('/help')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()

  move('/help', 'index')
  rememberHelpIndex(browser, snapshot)
  dispose()
  cleanups.push(observeHelpIndexHistory(browser))
  traverse('/help', 'index')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
})

it('evicts the least recently updated snapshot when the history limit is reached', () => {
  const { browser, move, traverse } = browserFixture()
  for (let index = 0; index < 16; index += 1) {
    move('/help', `index-${index}`)
    rememberHelpIndex(browser, snapshot)
  }
  move('/help', 'index-0')
  rememberHelpIndex(browser, updated)
  move('/help', 'index-16')
  rememberHelpIndex(browser, snapshot)

  traverse('/help', 'index-1')
  expect(peekHelpIndexRestoration(browser)).toBeUndefined()
  traverse('/help', 'index-0')
  expect(peekHelpIndexRestoration(browser)).toEqual(updated)
  traverse('/help', 'index-16')
  expect(peekHelpIndexRestoration(browser)).toEqual(snapshot)
})
