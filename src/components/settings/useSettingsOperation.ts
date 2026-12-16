import { useEffect, useRef, useState } from 'react'

/** Serializes one page visit's explicit commands and cancels its pending confirmations. */
export function useSettingsOperation(scope: string) {
  const lifetime = useRef<{ scope: string; controller?: AbortController }>({ scope })
  if (lifetime.current.scope !== scope) lifetime.current = { scope }
  const visit = lifetime.current
  const locked = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    visit.controller = controller
    locked.current = false
    setBusy(false)
    setFailed(false)
    return () => controller.abort()
  }, [visit])

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    const controller = visit.controller
    if (lifetime.current !== visit || locked.current || !controller || controller.signal.aborted) return
    const isCurrent = () => lifetime.current === visit && visit.controller === controller
    locked.current = true
    setBusy(true)
    setFailed(false)
    try { await action(controller.signal) }
    catch { if (isCurrent() && !controller.signal.aborted) setFailed(true) }
    finally {
      if (isCurrent()) {
        locked.current = false
        if (!controller.signal.aborted) setBusy(false)
      }
    }
  }
  return { busy, failed, run }
}
