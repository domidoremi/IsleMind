import { registerBrowserLeaveGuard, type StageBrowserApproval } from './browserLeaveGuards'
import { installNavigationApiBrowserHistory } from './navigationApiBrowserHistory'

type Routes = NonNullable<ReturnType<Parameters<typeof installNavigationApiBrowserHistory>[1]>>
type HistoryEntry = { id: string; key: string; index: number; routes: Routes }
type Listener = (event: Event) => void

const root = (...keys: string[]): Routes => ({ routes: [{ key: 'root', state: { routes: keys.map(key => ({ key })) } }] })

function deferredApproval() {
  let resolve!: (value: boolean) => void
  const promise = new Promise<boolean>(complete => { resolve = complete })
  return { promise, resolve }
}

let cleanup: (() => void)[]
beforeEach(() => { cleanup = []; jest.useFakeTimers() })
afterEach(() => {
  for (const dispose of cleanup.reverse()) dispose()
  jest.useRealTimers()
})

function setup(finish?: Promise<unknown>) {
  let sequence = 0
  let routes = root('home')
  let index = 0
  const entries: HistoryEntry[] = [{ id: 'initial', key: 'home-entry', index, routes }]
  const listeners = new Map<string, Set<Listener>>()
  const emit = (type: string, event: object) => {
    for (const listener of listeners.get(type) ?? []) listener(event as Event)
  }
  const expoPop = jest.fn((entry: HistoryEntry) => { routes = entry.routes })

  function goTo(key: string, cancelable = true) {
    const destination = entries.find(entry => entry.key === key)!
    const from = entries[index]
    const event = {
      navigationType: 'traverse', destination: { ...destination, sameDocument: true }, cancelable,
      defaultPrevented: false,
      preventDefault() { if (cancelable) this.defaultPrevented = true },
    }
    emit('navigate', event)
    if (event.defaultPrevented) return false
    index = destination.index
    // A traversal commits the browser entry before Expo restores the route tree on popstate.
    emit('currententrychange', { from, navigationType: 'traverse' })
    expoPop(destination)
    return true
  }

  const replay = jest.fn((key: string) => {
    let commit!: (entry: HistoryEntry) => void
    let rejectCommit!: (error: Error) => void
    const committed = new Promise<HistoryEntry>((resolve, reject) => {
      commit = resolve
      rejectCommit = reject
    })
    const finished = new Promise<HistoryEntry>((resolve, reject) => {
      setTimeout(() => {
        if (goTo(key)) {
          const entry = entries[index]
          commit(entry)
          if (finish) void finish.then(() => resolve(entry), reject)
          else resolve(entry)
        } else {
          const error = new Error('Traversal canceled')
          rejectCommit(error)
          reject(error)
        }
      }, 10)
    })
    return { committed, finished }
  })
  const navigation = {
    get currentEntry() { return entries[index] },
    entries: () => [...entries],
    traverseTo: replay,
    addEventListener(type: string, listener: Listener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(listener)
    },
    removeEventListener(type: string, listener: Listener) { listeners.get(type)?.delete(listener) },
  }
  cleanup.push(installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => routes))

  return {
    goTo, replay, expoPop,
    get currentKey() { return entries[index].key },
    get routes() { return routes },
    write(navigationType: 'push' | 'replace', ...keys: string[]) {
      const from = entries[index]
      routes = root(...keys)
      const id = String(++sequence)
      if (navigationType === 'push') {
        index += 1
        entries.splice(index, entries.length, { id, key: `entry-${id}`, index, routes })
      } else entries[index] = { id, key: from.key, index, routes }
      emit('currententrychange', { from, navigationType })
      return entries[index].key
    },
  }
}

it.each([false, true])('keeps the background draft when Back returns to a different entry (top dirty: %s)', async topDirty => {
  const view = setup()
  view.write('push', 'home', 'settings')
  const background = jest.fn(async () => undefined)
  cleanup.push(registerBrowserLeaveGuard('settings', background))
  const reader = view.write('push', 'home', 'settings', 'reader')
  view.write('replace', 'home', 'settings', 'reader-replaced')
  const editor = view.write('push', 'home', 'settings', 'reader-replaced', 'editor')
  const response = deferredApproval()
  const top = jest.fn(async (allow: () => void) => { if (await response.promise) allow() })
  if (topDirty) cleanup.push(registerBrowserLeaveGuard('editor', top))

  expect(view.goTo(reader)).toBe(!topDirty)
  expect(background).not.toHaveBeenCalled()
  if (topDirty) {
    expect(view.currentKey).toBe(editor)
    expect(top).toHaveBeenCalledTimes(1)
    expect(view.replay).not.toHaveBeenCalled()
    response.resolve(true)
    await jest.advanceTimersByTimeAsync(30)
  }
  expect(view.currentKey).toBe(reader)
  expect(view.routes).toEqual(root('home', 'settings', 'reader-replaced'))
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(background).not.toHaveBeenCalled()
  expect(view.replay.mock.calls).toEqual(topDirty ? [[reader]] : [])
})

it.each(['approve', 'cancel'] as const)('checks a live registered guard after its draft becomes dirty (%s)', async decision => {
  const view = setup()
  const home = view.currentKey
  const editor = view.write('push', 'home', 'editor')
  let blocked = false
  const response = deferredApproval()
  const onCommitted = jest.fn()
  const leave = jest.fn(async (allow: () => void, stage?: StageBrowserApproval) => {
    if (!await response.promise) return
    stage?.(() => true, onCommitted)
    allow()
  })
  cleanup.push(registerBrowserLeaveGuard('editor', leave, () => blocked))

  expect(view.goTo(home)).toBe(true)
  expect(view.goTo(editor)).toBe(true)
  expect(leave).not.toHaveBeenCalled()
  expect(view.replay).not.toHaveBeenCalled()
  expect(view.expoPop).toHaveBeenCalledTimes(2)

  blocked = true
  expect(view.goTo(home)).toBe(false)
  expect(view.currentKey).toBe(editor)
  expect(leave).toHaveBeenCalledTimes(1)
  response.resolve(decision === 'approve')
  await jest.advanceTimersByTimeAsync(30)

  expect(view.currentKey).toBe(decision === 'approve' ? home : editor)
  expect(view.replay.mock.calls).toEqual(decision === 'approve' ? [[home]] : [])
  expect(view.expoPop).toHaveBeenCalledTimes(decision === 'approve' ? 3 : 2)
  expect(onCommitted).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0)
})

it('invalidates approval when another live registered guard becomes dirty while confirmation is pending', async () => {
  const view = setup()
  const home = view.currentKey
  view.write('push', 'home', 'settings')
  const editor = view.write('push', 'home', 'settings', 'editor')
  let backgroundBlocked = false
  const onBackgroundCommitted = jest.fn()
  const background = jest.fn(async (allow: () => void, stage?: StageBrowserApproval) => {
    stage?.(() => true, onBackgroundCommitted)
    allow()
  })
  cleanup.push(registerBrowserLeaveGuard('settings', background, () => backgroundBlocked))
  const response = deferredApproval()
  const onTopCommitted = jest.fn()
  const top = jest.fn(async (allow: () => void, stage?: StageBrowserApproval) => {
    if (!await response.promise) return
    stage?.(() => true, onTopCommitted)
    allow()
  })
  cleanup.push(registerBrowserLeaveGuard('editor', top))

  expect(view.goTo(home)).toBe(false)
  expect(view.currentKey).toBe(editor)
  expect(top).toHaveBeenCalledTimes(1)
  expect(background).not.toHaveBeenCalled()
  backgroundBlocked = true
  response.resolve(true)
  await jest.advanceTimersByTimeAsync(30)

  expect(view.currentKey).toBe(editor)
  expect(view.replay).not.toHaveBeenCalled()
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(background).not.toHaveBeenCalled()
  expect(onTopCommitted).not.toHaveBeenCalled()
  expect(onBackgroundCommitted).not.toHaveBeenCalled()

  expect(view.goTo(home)).toBe(false)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.currentKey).toBe(home)
  expect(view.replay.mock.calls).toEqual([[home]])
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(top).toHaveBeenCalledTimes(2)
  expect(background).toHaveBeenCalledTimes(1)
  expect(onTopCommitted).toHaveBeenCalledTimes(1)
  expect(onBackgroundCommitted).toHaveBeenCalledTimes(1)
})

it('does not claim to guard a traversal that the browser will not let the app cancel', () => {
  const view = setup()
  const home = view.currentKey
  view.write('push', 'home', 'settings')
  const leave = jest.fn(async () => undefined)
  cleanup.push(registerBrowserLeaveGuard('settings', leave))

  expect(view.goTo(home, false)).toBe(true)
  expect(view.currentKey).toBe(home)
  expect(leave).not.toHaveBeenCalled()
  expect(view.replay).not.toHaveBeenCalled()
})

it.each(['approve', 'cancel', 'stale'] as const)('collects both dirty-screen decisions before replaying the exact target (%s)', async decision => {
  const view = setup()
  const home = view.currentKey
  view.write('push', 'home', 'settings')
  const editor = view.write('push', 'home', 'settings', 'editor')
  const prompts: string[] = []
  const committed: string[] = []
  const top = deferredApproval()
  const background = deferredApproval()
  let topRevision = 0
  cleanup.push(registerBrowserLeaveGuard('settings', async (allow, stage) => {
    prompts.push('settings')
    if (await background.promise) {
      stage?.(() => true, () => committed.push('settings'))
      allow()
    }
  }))
  cleanup.push(registerBrowserLeaveGuard('editor', async (allow, stage) => {
    prompts.push('editor')
    const reviewed = topRevision
    if (await top.promise) {
      stage?.(() => reviewed === topRevision, () => committed.push('editor'))
      allow()
    }
  }))

  expect(view.goTo(home)).toBe(false)
  expect(prompts).toEqual(['editor'])
  expect(view.currentKey).toBe(editor)
  expect(view.replay).not.toHaveBeenCalled()

  top.resolve(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(prompts).toEqual(['editor', 'settings'])
  expect(view.currentKey).toBe(editor)
  expect(view.replay).not.toHaveBeenCalled()
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(committed).toEqual([])

  if (decision === 'stale') topRevision += 1
  background.resolve(decision !== 'cancel')
  await jest.advanceTimersByTimeAsync(30)
  expect(prompts).toEqual(['editor', 'settings'])
  if (decision === 'approve') {
    expect(view.replay.mock.calls).toEqual([[home]])
    expect(view.expoPop).toHaveBeenCalledTimes(1)
    expect(view.currentKey).toBe(home)
    expect(view.routes).toEqual(root('home'))
    expect(committed).toEqual(['editor', 'settings'])
  } else {
    expect(view.replay).not.toHaveBeenCalled()
    expect(view.expoPop).not.toHaveBeenCalled()
    expect(view.currentKey).toBe(editor)
    expect(view.routes).toEqual(root('home', 'settings', 'editor'))
    expect(committed).toEqual([])
  }
})

it('notifies once the approved traversal commits, before the browser finishes it', async () => {
  const finish = deferredApproval()
  const view = setup(finish.promise)
  const home = view.currentKey
  view.write('push', 'home', 'editor')
  const onCommitted = jest.fn(() => view.currentKey)
  cleanup.push(registerBrowserLeaveGuard('editor', async (allow, stage) => {
    stage?.(() => true, onCommitted)
    allow()
  }))

  expect(view.goTo(home)).toBe(false)
  await jest.advanceTimersByTimeAsync(0)
  expect(view.replay).toHaveBeenCalledWith(home)
  expect(onCommitted).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(10)
  expect(onCommitted).toHaveBeenCalledTimes(1)
  expect(onCommitted).toHaveReturnedWith(home)
  finish.resolve(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(onCommitted).toHaveBeenCalledTimes(1)
})

it('keeps the draft and allows another attempt when the browser rejects a stale replay', async () => {
  const view = setup()
  const home = view.currentKey
  const editor = view.write('push', 'home', 'editor')
  const onCommitted = jest.fn()
  let revision = 0
  cleanup.push(registerBrowserLeaveGuard('editor', async (allow, stage) => {
    const reviewed = revision
    stage?.(() => reviewed === revision, onCommitted)
    allow()
  }))

  expect(view.goTo(home)).toBe(false)
  await jest.advanceTimersByTimeAsync(0)
  expect(view.replay.mock.calls).toEqual([[home]])
  revision += 1
  await jest.advanceTimersByTimeAsync(10)
  expect(view.currentKey).toBe(editor)
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(onCommitted).not.toHaveBeenCalled()

  expect(view.goTo(home)).toBe(false)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.replay.mock.calls).toEqual([[home], [home]])
  expect(view.currentKey).toBe(home)
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(onCommitted).toHaveBeenCalledTimes(1)
})
