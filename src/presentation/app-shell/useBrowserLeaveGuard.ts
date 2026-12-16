import type { BrowserLeave, ReadBrowserRoutes } from './browserLeaveGuards'

export type { StageBrowserApproval } from './browserLeaveGuards'

export function useBrowserHistoryRoutes(_readRoutes: ReadBrowserRoutes) {}
export function useBrowserLeaveGuard(_blocked: boolean, _leave: BrowserLeave, _readBlocked?: () => boolean) {}
