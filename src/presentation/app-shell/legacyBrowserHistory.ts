import { approveBrowserLeave, isBrowserLeaveApproved, removedBrowserLeaveGuards, routeKeys, type ReadBrowserRoutes } from './browserLeaveGuards'

type Marker = { session: string; index: number; id: number }
type Entry = Marker & { routes: Set<string> }
type Approval = Awaited<ReturnType<typeof approveBrowserLeave>>
type Traversal = {
  from: Entry; to: Entry; guards: ReturnType<typeof removedBrowserLeaveGuards>; approval?: Approval
  phase: 'restore' | 'confirm' | 'replay' | 'cancel'
}

const markerKey = 'islemindHistoryEntry'
let readApplicationRoutes: ReadBrowserRoutes | undefined

export function bindLegacyBrowserRoutes(read: ReadBrowserRoutes) {
  readApplicationRoutes = read
  return () => { if (readApplicationRoutes === read) readApplicationRoutes = undefined }
}

export function startLegacyBrowserHistory(browser: Window) {
  if (!browser.navigation) installLegacyBrowserHistory(browser, () => readApplicationRoutes?.())
}

/** Legacy popstate runs after the browser moves. Use only positions observed in this document. */
export function installLegacyBrowserHistory(browser: Window, readRoutes: ReadBrowserRoutes) {
  const { history } = browser
  const push = history.pushState
  const replace = history.replaceState
  const session = `${Date.now()}-${Math.random()}`
  let sequence = 0
  const entries = new Map<number, Entry>()
  let current: Entry | undefined
  let pending: Traversal | undefined
  let restoreTimer: number | undefined

  function lookup(state: unknown): Entry | undefined {
    const marker = (state as Record<string, Marker> | null)?.[markerKey]
    if (marker?.session !== session) return undefined
    const entry = entries.get(marker.index)
    return entry?.id === marker.id ? entry : undefined
  }

  function write(append: boolean, data: unknown, unused: string, url?: string | URL | null) {
    const previous = lookup(history.state)
    const index = append && previous ? previous.index + 1 : previous?.index ?? 0
    const id = append || !previous ? ++sequence : previous.id
    const marker = { session, index, id }
    const nativeWrite = append ? push : replace
    nativeWrite.call(history, { ...(data as object), [markerKey]: marker }, unused, url)
    if (!previous) entries.clear()
    else if (append) for (const step of entries.keys()) { if (step >= index) entries.delete(step) }
    current = { ...marker, routes: routeKeys(readRoutes()) }
    entries.set(index, current)
    pending = undefined
  }

  const pushState: History['pushState'] = (data, unused, url) => write(true, data, unused, url)
  const replaceState: History['replaceState'] = (data, unused, url) => write(false, data, unused, url)
  replaceState(history.state, '')
  history.pushState = pushState
  history.replaceState = replaceState

  function restore(attempt: Traversal) {
    if (restoreTimer !== undefined) return
    // Coalesce back/forward events already queued by the browser before moving again.
    restoreTimer = browser.setTimeout(() => {
      restoreTimer = undefined
      const actual = lookup(history.state)
      if (pending === attempt && actual && actual !== attempt.from) history.go(attempt.from.index - actual.index)
    }, 0)
  }

  function removedGuards(destination: Entry) {
    return removedBrowserLeaveGuards(readRoutes(), destination.routes)
  }

  async function confirm(attempt: Traversal) {
    try {
      const isPending = () => pending === attempt && lookup(history.state) === attempt.from
      const approval = await approveBrowserLeave(attempt.guards, isPending)
      if (!isPending() || !approval || !isBrowserLeaveApproved(approval, removedGuards(attempt.to))) return
      attempt.approval = approval
      attempt.phase = 'replay'
      history.go(attempt.to.index - attempt.from.index)
    } catch { /* Keep the editor when confirmation is unavailable. */ }
    finally {
      if (pending === attempt && attempt.phase !== 'replay') {
        attempt.phase = 'cancel'
        if (lookup(history.state) === attempt.from) pending = undefined
        else restore(attempt)
      }
    }
  }

  function onPopState(event: PopStateEvent) {
    const destination = lookup(event.state)
    if (!current || !destination) { current = destination; pending = undefined; return }
    if (pending) {
      if (pending.phase === 'replay') {
        const { approval, to } = pending
        if (destination === to && approval && isBrowserLeaveApproved(approval, removedGuards(to))) {
          pending = undefined
          current = destination
          approval.notifyCommitted()
          return
        }
        pending.phase = 'cancel'
      }
      event.stopImmediatePropagation()
      if (destination !== pending.from) restore(pending)
      else if (pending.phase === 'restore') { pending.phase = 'confirm'; void confirm(pending) }
      else if (pending.phase === 'cancel') pending = undefined
      return
    }
    if (destination === current) return
    const removed = removedGuards(destination)
    if (!removed.length) { current = destination; return }
    event.stopImmediatePropagation()
    pending = { from: current, to: destination, guards: removed, phase: 'restore' }
    restore(pending)
  }

  browser.addEventListener('popstate', onPopState, true)
  return () => {
    pending = undefined
    if (restoreTimer !== undefined) browser.clearTimeout(restoreTimer)
    browser.removeEventListener('popstate', onPopState, true)
    if (history.pushState === pushState) history.pushState = push
    if (history.replaceState === replaceState) history.replaceState = replace
  }
}
