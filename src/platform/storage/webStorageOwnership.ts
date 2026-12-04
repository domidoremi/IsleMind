const LOCK_NAME = 'islemind:web-storage-owner:v1'
const OWNERSHIP = Symbol.for(LOCK_NAME)
const RETRY_WAIT_MS = 900

type WebStorageOwnership = 'owned' | 'busy' | 'unavailable'
type OwnershipDocument = Document & { [OWNERSHIP]?: Promise<WebStorageOwnership> }

/** Claim the shared storage for this Web document before opening the app. */
export function claimWebStorageOwnership({ waitForRelease = false }: {
  readonly waitForRelease?: boolean
} = {}): Promise<WebStorageOwnership> {
  try {
    const document = globalThis.document as OwnershipDocument | undefined
    if (!document) return Promise.resolve('unavailable')
    if (document[OWNERSHIP]) return document[OWNERSHIP]
    const locks = globalThis.navigator?.locks
    if (typeof locks?.request !== 'function') return Promise.resolve('unavailable')

    const pending = Promise.resolve().then(async (): Promise<WebStorageOwnership> => {
      if (document[OWNERSHIP] !== pending) return 'unavailable'
      const result = await requestOwnership(locks, waitForRelease)
      if (result !== 'owned') delete document[OWNERSHIP]
      return result
    })
    document[OWNERSHIP] = pending
    return pending
  } catch {
    return Promise.resolve('unavailable')
  }
}

function requestOwnership(locks: LockManager, waitForRelease: boolean): Promise<WebStorageOwnership> {
  return new Promise(resolve => {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const fail = () => {
      clearTimeout(timeout)
      resolve('unavailable')
    }
    try {
      const controller = waitForRelease ? new AbortController() : undefined
      if (controller) {
        timeout = setTimeout(() => {
          resolve('busy')
          controller.abort()
        }, RETRY_WAIT_MS)
      }
      const options: LockOptions = controller
        ? { mode: 'exclusive', signal: controller.signal }
        : { mode: 'exclusive', ifAvailable: true }
      void locks.request(LOCK_NAME, options, lock => {
        clearTimeout(timeout)
        if (!lock || controller?.signal.aborted) {
          resolve('busy')
          return
        }
        resolve('owned')
        // Keep the lock until the browser retires this document. React and
        // navigation lifetimes do not reliably release the SQLite worker.
        return new Promise<never>(() => {})
      }).catch(fail)
    } catch {
      fail()
    }
  })
}
