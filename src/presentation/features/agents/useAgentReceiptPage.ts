import { useCallback, useState } from 'react'
import { useFocusEffect } from 'expo-router'

type ReceiptRead<Page> = {
  read: () => Promise<Page>
  page?: Page
  loading: boolean
  failed: boolean
}

/** The read callback identifies a run, runtime, and cursor. Keep its last
 * confirmed page visible during refocus and retry, but not on a page change. */
export function useAgentReceiptPage<Page>(
  read: () => Promise<Page>,
  subscribe: (reload: () => void) => () => void,
) {
  const [result, setResult] = useState<ReceiptRead<Page>>()
  const [attempt, setAttempt] = useState(0)
  useFocusEffect(useCallback(() => {
    let active = true
    let reading = false, again = false
    const update = (patch: Partial<Omit<ReceiptRead<Page>, 'read'>>) => {
      if (active) setResult(previous => active
        ? { ...(previous?.read === read ? previous : { read, loading: true, failed: false }), ...patch }
        : previous)
    }
    const load = async () => {
      if (!active) return
      if (reading) { again = true; return }
      reading = true
      // A notification can replace the cursor. Keep the last page visible,
      // but don't offer older records or retry until the queued read settles.
      update({ loading: true, failed: false })
      do {
        again = false
        try { update({ page: await read(), failed: false }) }
        catch { if (!again) update({ failed: true }) }
      } while (again && active)
      reading = false
      update({ loading: false })
    }
    const unsubscribe = subscribe(() => { void load() })
    void load()
    return () => { active = false; unsubscribe() }
  }, [read, subscribe, attempt]))
  const current = result?.read === read ? result : undefined
  return { page: current?.page, loading: current?.loading ?? true, failed: current?.failed ?? false,
    retry: () => setAttempt(value => value + 1) }
}
