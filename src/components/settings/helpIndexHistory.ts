export type GuideIndexPosition = { query: string; offset: number }
export type HelpIndexSnapshot = GuideIndexPosition & { opener?: string }
type HelpIndexEntry = { id: string; href: string; snapshot: HelpIndexSnapshot }
type HelpIndexHistory = { entries: Map<string, HelpIndexEntry>; arrival?: HelpIndexEntry }

const maxEntries = 16
const histories = new WeakMap<Window, HelpIndexHistory>()

function entryId(state: unknown) {
  const id = (state as { id?: unknown } | null)?.id
  return typeof id === 'string' ? id : undefined
}

export function observeHelpIndexHistory(browser: Window) {
  const history: HelpIndexHistory = { entries: new Map() }
  histories.set(browser, history)
  function onPopState(event: PopStateEvent) {
    const id = entryId(event.state)
    const entry = id === undefined ? undefined : history.entries.get(id)
    history.arrival = entry?.href === browser.location.href ? entry : undefined
  }
  // Read the destination before Expo can reset the stack and rewrite its URL.
  browser.addEventListener('popstate', onPopState, true)
  return () => {
    browser.removeEventListener('popstate', onPopState, true)
    if (histories.get(browser) === history) histories.delete(browser)
  }
}

export function rememberHelpIndex(browser: Window, snapshot: HelpIndexSnapshot) {
  const entries = histories.get(browser)?.entries
  if (!entries || !/^\/help\/?$/.test(browser.location.pathname)) return
  const id = entryId(browser.history.state)
  if (id === undefined) return
  entries.delete(id)
  entries.set(id, { id, href: browser.location.href, snapshot })
  if (entries.size > maxEntries) {
    const oldest = entries.keys().next()
    if (!oldest.done) entries.delete(oldest.value)
  }
}

export function peekHelpIndexRestoration(browser: Window) {
  const arrival = histories.get(browser)?.arrival
  if (arrival && arrival.id === entryId(browser.history.state)) return arrival.snapshot
}

export function finishHelpIndexRestoration(browser: Window) {
  const history = histories.get(browser)
  if (history?.arrival && history.arrival.id === entryId(browser.history.state)) history.arrival = undefined
}

export function discardHelpIndex(browser: Window) {
  const history = histories.get(browser)
  if (!history) return
  const id = entryId(browser.history.state)
  if (id !== undefined) history.entries.delete(id)
  finishHelpIndexRestoration(browser)
}
