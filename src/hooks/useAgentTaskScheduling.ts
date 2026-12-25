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
      if (disposed || !runtime || starting) return
      starting = true
      try { await runtime.start(foreground) }
      catch (error) { report(error) }
      finally { starting = false }
    }
    const subscription = AppState.addEventListener('change', state => {
      if (disposed) return
      const returning = !foreground && state === 'active'
      foreground = state === 'active'
      if (runtime) {
        // The lifecycle also owns restarts after a successful data reset.
        // Retry either failed arm only on a real return, never by polling.
        if (returning && !starting && runtime.shouldRetryStart()) void startRuntime()
        else void runtime.setForeground(foreground).catch(report)
      }
    })
    void import('@/bootstrap/agentTaskScheduling').then(module => {
      if (disposed) return
      runtime = module.agentTaskScheduling
      return startRuntime()
    }).catch(report)
    return () => {
      disposed = true
      subscription.remove()
      runtime?.stop()
    }
  }, [ready])
}
