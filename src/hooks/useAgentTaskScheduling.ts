import { useEffect } from 'react'
import { AppState } from 'react-native'
import type { AgentTaskScheduling } from '@/bootstrap/agentTaskScheduling'
import { reportAgentTaskScheduleFailure } from '@/bootstrap/agentTaskScheduleFeedback'
import { offerAgentTaskScheduleImportRetry } from '@/bootstrap/agentTaskScheduleImportRecovery'

/** Only the hydrated root owns scheduling. Backgrounding fences preparation;
 * it neither cancels nor opts admitted tasks into background execution. */
export function useAgentTaskScheduling(ready: boolean): void {
  useEffect(() => {
    if (!ready) return
    let disposed = false
    let foreground = AppState.currentState === 'active'
    let runtime: AgentTaskScheduling | undefined
    let clearImportRetry: (() => void) | undefined
    let stopWaitingForReset: (() => void) | undefined
    let starting = false
    const report = (error: unknown) => {
      if (!disposed) reportAgentTaskScheduleFailure(error)
    }
    const startRuntime = async () => {
      if (disposed || starting) return
      starting = true
      try {
        if (!runtime) {
          const module = await import('@/bootstrap/agentTaskScheduling')
          if (disposed) return
          runtime = module.agentTaskScheduling
          clearImportRetry?.()
          clearImportRetry = undefined
          // Settings can load this same owner for a reset before the root attaches.
          if (runtime.hasFailedReset()) {
            // A late root has no driver to re-arm. Wait for the complete reset's
            // publication, ignoring ordinary edits and failed retries.
            stopWaitingForReset = runtime.subscribe(() => {
              if (disposed || !stopWaitingForReset || runtime?.hasFailedReset()) return
              stopWaitingForReset()
              stopWaitingForReset = undefined
              void startRuntime()
            })
            return
          }
        }
        await runtime.start(foreground, async () => {
          // Explicit page retry uses this root's current visibility and the
          // same single-flight and teardown guards as a foreground return.
          if (foreground) await startRuntime()
        })
      } catch (error) {
        if (!disposed && !runtime) {
          clearImportRetry ??= offerAgentTaskScheduleImportRetry(async () => {
            if (foreground && !runtime) await startRuntime()
          })
        }
        report(error)
      } finally { starting = false }
    }
    const subscription = AppState.addEventListener('change', state => {
      const nextForeground = state === 'active'
      // Duplicate active events must not retry or observe the same failure again.
      if (disposed || foreground === nextForeground) return
      foreground = nextForeground
      if (foreground && !starting && (!runtime || runtime.shouldRetryStart())) void startRuntime()
      else if (runtime) void runtime.setForeground(foreground).catch(report)
    })
    void startRuntime()
    return () => {
      disposed = true
      subscription.remove()
      clearImportRetry?.()
      stopWaitingForReset?.()
      runtime?.stop()
    }
  }, [ready])
}
