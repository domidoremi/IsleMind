import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AccessibilityInfo } from 'react-native'
import { resolveAppFeedbackTimeout } from '@/components/ui/appFeedbackTimeout'

export type ActionFeedbackPhase = 'idle' | 'pending' | 'success' | 'error'

/** A receipt belongs to an operation and content identity, never to a theme. */
export function useActionFeedback(identity?: unknown, durationMs = 2600) {
  const owner = useMemo(() => ({}), [identity])
  const currentOwner = useRef<object | null>(null)
  const [phase, setPhase] = useState<ActionFeedbackPhase>('idle')
  const generation = useRef(0)
  const mounted = useRef(true)
  const pending = useRef<{ owner: object; ticket: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }, [])
  const reset = useCallback((options?: { preservePendingOperation?: boolean }) => {
    if (currentOwner.current !== owner) return
    generation.current += 1
    const retainOperation = options?.preservePendingOperation === true && pending.current !== null
    if (!retainOperation) pending.current = null
    clearTimer()
    if (mounted.current) setPhase(retainOperation ? 'pending' : 'idle')
  }, [clearTimer, owner])
  useLayoutEffect(() => {
    mounted.current = true
    currentOwner.current = owner
    reset()
    return () => {
      if (currentOwner.current !== owner) return
      currentOwner.current = null
      mounted.current = false
      generation.current += 1
      clearTimer()
    }
  }, [clearTimer, owner, reset])

  const report = useCallback((result: Exclude<ActionFeedbackPhase, 'idle'>) => {
    if (currentOwner.current !== owner || !mounted.current) return
    const ticket = ++generation.current
    pending.current = result === 'pending' ? { owner, ticket } : null
    clearTimer()
    setPhase(result)
    if (result !== 'success' || durationMs <= 0) return
    void resolveAppFeedbackTimeout(durationMs, AccessibilityInfo).then(timeout => {
      if (currentOwner.current !== owner || !mounted.current || generation.current !== ticket) return
      timer.current = setTimeout(() => {
        if (currentOwner.current === owner && mounted.current && generation.current === ticket) {
          timer.current = null
          setPhase('idle')
        }
      }, timeout)
    })
  }, [clearTimer, durationMs, owner])

  const run = useCallback(async (operation: () => Promise<unknown>): Promise<boolean> => {
    const existingOperation = pending.current
    if (currentOwner.current !== owner || existingOperation !== null || !mounted.current) return false
    report('pending')
    const ticket = generation.current
    let succeeded = false
    try { succeeded = await operation() !== false } catch { succeeded = false }
    const activeOperation = pending.current
    if (currentOwner.current === owner && mounted.current && activeOperation?.owner === owner && activeOperation.ticket === ticket) {
      pending.current = null
      if (generation.current === ticket) report(succeeded ? 'success' : 'error')
      else setPhase('idle')
    }
    return succeeded
  }, [owner, report])
  return { phase, run, report, reset }
}
