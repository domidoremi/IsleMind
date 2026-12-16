export type BrowserRouteTree = { routes: readonly { key?: string; state?: BrowserRouteTree }[] }
export type ReadBrowserRoutes = () => BrowserRouteTree | undefined
export type StageBrowserApproval = (isCurrent: () => boolean, onCommitted?: () => void) => void
export type BrowserLeave = (allow: () => void, stageApproval?: StageBrowserApproval) => Promise<void>
type Guard = { route: string; leave: BrowserLeave; readBlocked?: () => boolean }
type Approval = { guards: readonly Guard[]; validators: (() => boolean)[]; notifyCommitted(): void }

const guards = new Set<Guard>()

export function registerBrowserLeaveGuard(route: string, leave: BrowserLeave, readBlocked?: () => boolean) {
  const guard = { route, leave, readBlocked }
  guards.add(guard)
  return () => { guards.delete(guard) }
}

export function routeKeys(state: BrowserRouteTree | undefined, keys = new Set<string>()) {
  for (const route of state?.routes ?? []) {
    if (route.key) keys.add(route.key)
    if (route.state) routeKeys(route.state, keys)
  }
  return keys
}

export function removedBrowserLeaveGuards(state: BrowserRouteTree | undefined, retained: ReadonlySet<string> | undefined) {
  if (!guards.size) return []
  const live = state && routeKeys(state)
  return [...guards].filter(guard => (!live || live.has(guard.route)) && !retained?.has(guard.route) && (guard.readBlocked?.() ?? true)).reverse()
}

export async function approveBrowserLeave(affected: readonly Guard[], isPending: () => boolean): Promise<Approval | undefined> {
  const validators: (() => boolean)[] = []
  const commitCallbacks: (() => void)[] = []
  for (const guard of affected) {
    let approved = false
    await guard.leave(() => { approved = true }, (isCurrent, onCommitted) => {
      validators.push(isCurrent)
      if (onCommitted) commitCallbacks.push(onCommitted)
    })
    if (!approved || !isPending()) return undefined
  }
  return {
    guards: affected,
    validators,
    notifyCommitted() { for (const callback of commitCallbacks.splice(0)) callback() },
  }
}

export function isBrowserLeaveApproved(approval: Approval, affected: readonly Guard[]) {
  return approval.validators.every(isCurrent => isCurrent()) && affected.every(guard => approval.guards.includes(guard))
}
