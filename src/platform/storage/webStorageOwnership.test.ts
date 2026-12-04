/** @jest-environment node */

import { claimWebStorageOwnership } from './webStorageOwnership'

const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

function setDocument(document?: object) {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
}

function setLockManager(locks?: unknown) {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } })
}

afterEach(() => {
  jest.useRealTimers()
  if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor)
  else Reflect.deleteProperty(globalThis, 'document')
  if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
  else Reflect.deleteProperty(globalThis, 'navigator')
})

function createLockManager() {
  let owner: object | undefined
  const queued = new Set<() => void>()
  const request = jest.fn((name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) => {
    const requester = globalThis.document
    return new Promise((resolve, reject) => {
      function abort() {
        queued.delete(grant)
        reject(options.signal?.reason)
      }
      function grant() {
        queued.delete(grant)
        options.signal?.removeEventListener('abort', abort)
        owner = requester
        resolve(Promise.resolve(callback({ name, mode: options.mode ?? 'exclusive' })).finally(() => {
          if (owner === requester) owner = undefined
        }))
      }
      if (!owner) grant()
      else if (options.ifAvailable) resolve(callback(null))
      else {
        queued.add(grant)
        options.signal?.addEventListener('abort', abort, { once: true })
      }
    })
  })
  return {
    request,
    closeDocument(document: object) {
      if (owner !== document) return
      owner = undefined
      queued.values().next().value?.()
    },
  }
}

it('holds the exclusive lock after resolving owned and permits another document to retry after closure', async () => {
  const first = {}
  const second = {}
  const locks = createLockManager()
  setLockManager(locks)

  setDocument(first)
  await expect(claimWebStorageOwnership()).resolves.toBe('owned')
  expect(locks.request).toHaveBeenCalledWith('islemind:web-storage-owner:v1', {
    mode: 'exclusive', ifAvailable: true,
  }, expect.any(Function))

  setDocument(second)
  await expect(claimWebStorageOwnership()).resolves.toBe('busy')
  locks.closeDocument(first)
  await expect(claimWebStorageOwnership()).resolves.toBe('owned')
  expect(locks.request).toHaveBeenCalledTimes(3)
})

it('shares pending and held ownership across remounts and module reloads in the same document', async () => {
  setDocument({})
  const locks = createLockManager()
  setLockManager(locks)

  const first = claimWebStorageOwnership()
  const remount = claimWebStorageOwnership()
  let reloaded: typeof claimWebStorageOwnership | undefined
  jest.isolateModules(() => { reloaded = require('./webStorageOwnership').claimWebStorageOwnership })

  expect(remount).toBe(first)
  expect(reloaded?.()).toBe(first)
  await expect(first).resolves.toBe('owned')
  await expect(reloaded?.()).resolves.toBe('owned')
  expect(locks.request).toHaveBeenCalledTimes(1)
})

it('fails closed without a document or Web Locks and can retry after capability becomes available', async () => {
  const locks = createLockManager()
  setDocument()
  setLockManager(locks)
  await expect(claimWebStorageOwnership()).resolves.toBe('unavailable')
  expect(locks.request).not.toHaveBeenCalled()

  setDocument({})
  setLockManager()
  await expect(claimWebStorageOwnership()).resolves.toBe('unavailable')
  setLockManager(locks)
  await expect(claimWebStorageOwnership()).resolves.toBe('owned')
})

it('does not cache a thrown or rejected lock request', async () => {
  setDocument({})
  const locks = createLockManager()
  locks.request.mockImplementationOnce(() => { throw new Error('Lock request threw') })
  locks.request.mockRejectedValueOnce(new Error('Lock request rejected'))
  setLockManager(locks)

  await expect(claimWebStorageOwnership()).resolves.toBe('unavailable')
  await expect(claimWebStorageOwnership()).resolves.toBe('unavailable')
  await expect(claimWebStorageOwnership()).resolves.toBe('owned')
  expect(locks.request).toHaveBeenCalledTimes(3)
})

it('waits for the existing document on retry and stops the timeout when granted', async () => {
  jest.useFakeTimers()
  const first = {}
  const locks = createLockManager()
  setLockManager(locks)
  setDocument(first)
  await expect(claimWebStorageOwnership()).resolves.toBe('owned')

  setDocument({})
  const claim = claimWebStorageOwnership({ waitForRelease: true })
  await jest.advanceTimersByTimeAsync(300)
  const options = locks.request.mock.calls[1][1]
  expect(options).toEqual({ mode: 'exclusive', signal: expect.any(AbortSignal) })
  locks.closeDocument(first)
  await expect(claim).resolves.toBe('owned')

  await jest.advanceTimersByTimeAsync(1000)
  expect(options.signal?.aborted).toBe(false)
  setDocument({})
  await expect(claimWebStorageOwnership()).resolves.toBe('busy')
})

it('times out and cancels a queued retry without preventing a later claim', async () => {
  jest.useFakeTimers()
  const first = {}
  const locks = createLockManager()
  setLockManager(locks)
  setDocument(first)
  await expect(claimWebStorageOwnership()).resolves.toBe('owned')

  setDocument({})
  const claim = claimWebStorageOwnership({ waitForRelease: true })
  await jest.advanceTimersByTimeAsync(1000)
  await expect(claim).resolves.toBe('busy')
  expect(locks.request.mock.calls[1][1].signal?.aborted).toBe(true)

  locks.closeDocument(first)
  await expect(claimWebStorageOwnership({ waitForRelease: true })).resolves.toBe('owned')
  expect(locks.request).toHaveBeenCalledTimes(3)
})
