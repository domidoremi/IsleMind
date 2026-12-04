import { useEffect, useRef, useState } from 'react'

/** Serializes a page's explicit commands and cancels its pending confirmations. */
export function useSettingsOperation(scope: string) {
  const lifetime = useRef<AbortController | undefined>(undefined)
  const locked = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    locked.current = false
    setBusy(false)
    setFailed(false)
    return () => controller.abort()
  }, [scope])

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    const controller = lifetime.current
    if (locked.current || !controller || controller.signal.aborted) return
    locked.current = true
    setBusy(true)
    setFailed(false)
    try { await action(controller.signal) }
    catch { if (!controller.signal.aborted) setFailed(true) }
    finally {
      if (lifetime.current === controller) locked.current = false
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return { busy, failed, run }
}
