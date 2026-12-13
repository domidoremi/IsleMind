export interface AppUpdateCheckPolicy {
  enabled: boolean
  foreground: boolean | undefined
  online: boolean | undefined
  channel: 'stable' | 'every-release'
  intervalMs: number
  lastCheckedAt?: number
}

/** One foreground deadline and one request; event recovery never replays work. */
export function createAppUpdateCheckScheduler(input: {
  readPolicy(): AppUpdateCheckPolicy
  check(channel: AppUpdateCheckPolicy['channel'], signal: AbortSignal): Promise<{ success: boolean; retryAfterMs?: number }>
  now?: () => number
  elapsedNow?: () => number
}) {
  const now = input.now ?? Date.now
  const elapsedNow = input.elapsedNow ?? (() => globalThis.performance.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: { controller: AbortController; dispatched: boolean } | undefined
  let disposed = false
  let channel: AppUpdateCheckPolicy['channel'] | undefined
  let failures = 0
  let retryAt = 0
  let completedAt: number | undefined
  let observedLastCheckedAt: number | undefined
  let persistedCompletedAt: number | undefined
  const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined }
  const refresh = () => {
    clear()
    if (disposed) return
    const policy = input.readPolicy()
    if (channel !== policy.channel) {
      channel = policy.channel
      failures = 0; retryAt = 0; completedAt = undefined
      observedLastCheckedAt = undefined; persistedCompletedAt = undefined
      active?.controller.abort()
    }
    const time = now()
    const elapsed = elapsedNow()
    if (!Object.is(observedLastCheckedAt, policy.lastCheckedAt)) {
      observedLastCheckedAt = policy.lastCheckedAt
      // Anchor each persisted value once so later wall clock changes cannot move it.
      persistedCompletedAt = Number.isFinite(observedLastCheckedAt) && (observedLastCheckedAt ?? 0) > 0 && observedLastCheckedAt! <= time
        ? elapsed - (time - observedLastCheckedAt!) : undefined
    }
    if (!policy.enabled || policy.foreground !== true || policy.online !== true) {
      active?.controller.abort()
      return
    }
    if (active?.dispatched) return
    const interval = [30, 60, 360, 1440].map((minutes) => minutes * 60_000).includes(policy.intervalMs)
      ? policy.intervalMs : 86_400_000
    const delay = Math.max(0, retryAt - elapsed, persistedCompletedAt === undefined ? 0 : persistedCompletedAt + interval - elapsed,
      completedAt === undefined ? 0 : completedAt + interval - elapsed)
    if (active) {
      // A manual check or interval change can move the deadline before the dispatch microtask runs.
      if (delay > 0) active.controller.abort()
      return
    }
    if (delay > 0) { timer = setTimeout(refresh, delay); return }
    const controller = new AbortController()
    const request = { controller, dispatched: false }
    active = request
    const requestChannel = policy.channel
    const failedCheck = { success: false, retryAfterMs: undefined }
    void Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) return failedCheck
        request.dispatched = true
        return input.check(requestChannel, controller.signal)
      })
      .catch(() => failedCheck)
      .then((result) => {
        if (controller.signal.aborted) return
        if (result.success) { completedAt = elapsedNow(); failures = 0; retryAt = 0 }
        else {
          failures = Math.min(8, failures + 1)
          const serverDelay = result.retryAfterMs !== undefined && Number.isFinite(result.retryAfterMs)
            ? Math.max(0, Math.min(48 * 3_600_000, result.retryAfterMs)) : 0
          retryAt = elapsedNow() + Math.max(serverDelay, Math.min(3_600_000, 30_000 * 2 ** (failures - 1)))
        }
      }).finally(() => { active = undefined; refresh() })
  }
  return {
    refresh,
    dispose() {
      disposed = true
      clear()
      active?.controller.abort()
    },
  }
}
