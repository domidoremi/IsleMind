import { useEffect } from 'react'
import { AppState } from 'react-native'
import type { AgentTaskScheduling } from '@/bootstrap/agentTaskScheduling'
import { reportAgentTaskScheduleFailure } from '@/bootstrap/agentTaskScheduleFeedback'

/** Only the hydrated root owns scheduling. Backgrounding fences preparation;
 * it neither cancels nor opts admitted tasks into background execution. */
export function useAgentTaskScheduling(ready: boolean): void {
  useEffect(() => {
    if (!ready) return
    let disposed = false
    let foreground = AppState.currentState === 'active'
    let runtime: AgentTaskScheduling | undefined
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
          // Settings can load this same owner for a reset before the root attaches.
          if (runtime.hasFailedReset()) return
        }
        await runtime.start(foreground)
      } catch (error) { report(error) }
      finally { starting = false }
    }
    const subscription = AppState.addEventListener('change', state => {
      if (disposed) return
      const returning = !foreground && state === 'active'
      foreground = state === 'active'
      // Retry a failed lazy load or arm only on a real return, never by polling.
      if (returning && !starting && (!runtime || runtime.shouldRetryStart())) void startRuntime()
      else if (runtime) void runtime.setForeground(foreground).catch(report)
    })
    void startRuntime()
    return () => {
      disposed = true
      subscription.remove()
      runtime?.stop()
    }
  }, [ready])
}
