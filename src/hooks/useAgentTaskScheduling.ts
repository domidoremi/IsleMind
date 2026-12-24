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
    const report = (error: unknown) => {
      if (!disposed) reportAgentTaskScheduleFailure(error)
    }
    const subscription = AppState.addEventListener('change', state => {
      if (disposed) return
      foreground = state === 'active'
      if (runtime) void runtime.setForeground(foreground).catch(report)
    })
    void import('@/bootstrap/agentTaskScheduling').then(module => {
      if (disposed) return
      runtime = module.agentTaskScheduling
      return runtime.start(foreground)
    }).catch(report)
    return () => {
      disposed = true
      subscription.remove()
      runtime?.stop()
    }
  }, [ready])
}
