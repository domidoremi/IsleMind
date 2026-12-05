import { approveBrowserLeave, isBrowserLeaveApproved, removedBrowserLeaveGuards, routeKeys, type ReadBrowserRoutes } from './browserLeaveGuards'

type Approval = Awaited<ReturnType<typeof approveBrowserLeave>>
type Traversal = { from: string | undefined; to: string; approval?: Approval; replayApproved?: boolean }

/** The Navigation API lets us prevent traversal before the browser or router moves. */
export function installNavigationApiBrowserHistory(navigation: Navigation, readRoutes: ReadBrowserRoutes) {
  const entries = new Map<string, ReadonlySet<string>>()
  let pending: Traversal | undefined
  let confirming = false

  function rememberEntry() {
    const entry = navigation.currentEntry
    const routes = readRoutes()
    if (entry && routes) entries.set(entry.key, routeKeys(routes))
  }

  function onCurrentEntryChange(event: NavigationCurrentEntryChangeEvent) {
    pending = undefined
    // Expo has not consumed popstate yet. Reuse the destination's saved keys.
    if (event.navigationType === 'traverse') return
    rememberEntry()
    if (event.navigationType === 'push' && entries.size > 1) {
      const live = new Set(navigation.entries().map(entry => entry.key))
      for (const key of entries.keys()) if (!live.has(key)) entries.delete(key)
    }
  }

  function removedGuards(key: string) {
    return removedBrowserLeaveGuards(readRoutes(), entries.get(key))
  }

  async function confirm(attempt: Traversal, guards: ReturnType<typeof removedGuards>) {
    const isPending = () => pending === attempt && navigation.currentEntry?.key === attempt.from
    confirming = true
    try {
      const approval = await approveBrowserLeave(guards, isPending)
      if (!isPending() || !approval || !isBrowserLeaveApproved(approval, removedGuards(attempt.to))) return
      attempt.approval = approval
      const { committed, finished } = navigation.traverseTo(attempt.to)
      // Observe both rejections immediately. Completion cannot undo a commit.
      void finished?.catch(() => undefined)
      const entry = await committed
      if (attempt.replayApproved && entry?.key === attempt.to) approval.notifyCommitted()
      await finished
    } catch { /* Keep drafts if approval or traversal fails. */ }
    finally {
      confirming = false
      if (pending === attempt) pending = undefined
    }
  }

  function onNavigate(event: NavigateEvent) {
    if (event.navigationType !== 'traverse' || !event.destination.sameDocument || !event.cancelable) return
    const key = event.destination.key
    const removed = removedGuards(key)
    if (pending?.approval && key === pending.to) {
      pending.replayApproved = navigation.currentEntry?.key === pending.from && isBrowserLeaveApproved(pending.approval, removed)
      if (!pending.replayApproved) event.preventDefault()
      pending = undefined
      return
    }
    if (!removed.length && !pending) return
    event.preventDefault()
    if (pending || confirming) return
    pending = { from: navigation.currentEntry?.key, to: key }
    void confirm(pending, removed)
  }

  rememberEntry()
  navigation.addEventListener('currententrychange', onCurrentEntryChange)
  navigation.addEventListener('navigate', onNavigate)
  return () => {
    pending = undefined
    navigation.removeEventListener('currententrychange', onCurrentEntryChange)
    navigation.removeEventListener('navigate', onNavigate)
  }
}
