export type BrowserRouteTree = { routes: readonly { key?: string; state?: BrowserRouteTree }[] }
export type ReadBrowserRoutes = () => BrowserRouteTree | undefined
export type StageBrowserApproval = (isCurrent: () => boolean) => void
export type BrowserLeave = (allow: () => void, stageApproval?: StageBrowserApproval) => Promise<void>
type Guard = { route: string; leave: BrowserLeave }
type Approval = { guards: readonly Guard[]; validators: (() => boolean)[] }

const guards = new Set<Guard>()

export function registerBrowserLeaveGuard(route: string, leave: BrowserLeave) {
  const guard = { route, leave }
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
  return [...guards].filter(guard => (!live || live.has(guard.route)) && !retained?.has(guard.route)).reverse()
}

export async function approveBrowserLeave(affected: readonly Guard[], isPending: () => boolean): Promise<Approval | undefined> {
  const validators: (() => boolean)[] = []
  for (const guard of affected) {
    let approved = false
    await guard.leave(() => { approved = true }, isCurrent => validators.push(isCurrent))
    if (!approved || !isPending()) return undefined
  }
  return { guards: affected, validators }
}

export function isBrowserLeaveApproved(approval: Approval, affected: readonly Guard[]) {
  return approval.validators.every(isCurrent => isCurrent()) && affected.every(guard => approval.guards.includes(guard))
}
