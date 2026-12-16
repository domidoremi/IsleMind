import { registerBrowserLeaveGuard, type StageBrowserApproval } from './browserLeaveGuards'
import { installLegacyBrowserHistory } from './legacyBrowserHistory'

type Routes = NonNullable<ReturnType<Parameters<typeof installLegacyBrowserHistory>[1]>>
type BrowserState = { id: string }
type PopListener = (event: PopStateEvent) => void

const root = (...keys: string[]): Routes => ({ routes: [{ key: 'root', state: { routes: keys.map(key => ({ key })) } }] })
const library = '/documents'
const editor = '/documents/fixture'
const reader = '/reader/fixture'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

function fixture(withUntrackedEntry = false) {
  const entries = [{ path: library, state: { id: 'library' } }]
  const routerEntries = new Map([['library', root('library')]])
  if (withUntrackedEntry) {
    entries.unshift({ path: '/', state: { id: 'untracked' } })
    routerEntries.set('untracked', root('untracked'))
  }
  const listeners: { callback: PopListener; capture: boolean }[] = []
  let index = entries.length - 1
  let routes = root('library')
  const history = {
    get state() { return entries[index].state },
    pushState(state: BrowserState, _title: string, path = entries[index].path) {
      entries.splice(index + 1, entries.length, { path, state })
      index += 1
    },
    replaceState(state: BrowserState, _title: string, path = entries[index].path) { entries[index] = { path, state } },
    go: jest.fn((delta: number) => {
      setTimeout(() => {
        const next = index + delta
        if (next < 0 || next >= entries.length || next === index) return
        index = next
        let stopped = false
        const event = { state: history.state, stopImmediatePropagation: () => { stopped = true } } as PopStateEvent
        for (const entry of [...listeners.filter(item => item.capture), ...listeners.filter(item => !item.capture)]) {
          entry.callback(event)
          if (stopped) break
        }
      }, 10)
    }),
  }
  const browser = {
    history,
    setTimeout, clearTimeout,
    addEventListener(_type: string, callback: PopListener, capture = false) { listeners.push({ callback, capture }) },
    removeEventListener(_type: string, callback: PopListener) {
      const match = listeners.findIndex(entry => entry.callback === callback)
      if (match !== -1) listeners.splice(match, 1)
    },
  }

  const dispose = installLegacyBrowserHistory(browser as unknown as Window, () => routes)
  const expoPop = jest.fn((event: PopStateEvent) => { routes = routerEntries.get(event.state.id)! })
  browser.addEventListener('popstate', expoPop)
  return {
    history, expoPop, dispose,
    get path() { return entries[index].path },
    get routes() { return routes },
    get length() { return entries.length },
    push(path: string, id: string, ...keys: string[]) {
      routes = root(...keys)
      routerEntries.set(id, routes)
      history.pushState({ id }, '', path)
    },
  }
}

let cleanup: (() => void)[]
beforeEach(() => { cleanup = []; jest.useFakeTimers() })
afterEach(() => {
  for (const dispose of cleanup.reverse()) dispose()
  jest.useRealTimers()
})

function setup(withUntrackedEntry = false) {
  const state = fixture(withUntrackedEntry)
  cleanup.push(state.dispose)
  return state
}

it('restores before asking, cancels a multi-step back, and replays the exact approved target without dropping forward entries', async () => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  view.push(reader, 'reader', 'library', 'editor', 'reader')
  let response = deferred<boolean>()
  const confirmationPaths: string[] = []
  const onCommitted = jest.fn(() => view.path)
  cleanup.push(registerBrowserLeaveGuard('editor', async (allow, stage) => {
    confirmationPaths.push(view.path)
    if (!await response.promise) return
    stage?.(() => true, onCommitted)
    allow()
  }))

  view.history.go(-2)
  await jest.advanceTimersByTimeAsync(10)
  expect(view.path).toBe(library)
  expect(view.routes).toEqual(root('library', 'editor', 'reader'))
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(confirmationPaths).toEqual([])

  await jest.advanceTimersByTimeAsync(20)
  expect(view.path).toBe(reader)
  expect(confirmationPaths).toEqual([reader])
  response.resolve(false)
  await jest.advanceTimersByTimeAsync(50)
  expect(view.path).toBe(reader)
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(onCommitted).not.toHaveBeenCalled()

  response = deferred<boolean>()
  view.history.go(-2)
  await jest.advanceTimersByTimeAsync(30)
  expect(confirmationPaths).toEqual([reader, reader])
  response.resolve(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(onCommitted).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(50)
  expect(view.path).toBe(library)
  expect(view.routes).toEqual(root('library'))
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(onCommitted).toHaveBeenCalledTimes(1)
  expect(onCommitted).toHaveReturnedWith(library)
  expect(view.length).toBe(3)

  view.history.go(2)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(reader)
  expect(view.expoPop).toHaveBeenCalledTimes(2)
  expect(onCommitted).toHaveBeenCalledTimes(1)
  expect(confirmationPaths).toEqual([reader, reader])
})

it.each(['approve', 'cancel'] as const)('checks a live registered guard after its draft becomes dirty (%s)', async decision => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  let blocked = false
  const response = deferred<boolean>()
  const onCommitted = jest.fn()
  const leave = jest.fn(async (allow: () => void, stage?: StageBrowserApproval) => {
    if (!await response.promise) return
    stage?.(() => true, onCommitted)
    allow()
  })
  cleanup.push(registerBrowserLeaveGuard('editor', leave, () => blocked))

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(library)
  expect(leave).not.toHaveBeenCalled()
  view.history.go(1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(leave).not.toHaveBeenCalled()
  expect(view.expoPop).toHaveBeenCalledTimes(2)

  blocked = true
  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(leave).toHaveBeenCalledTimes(1)
  response.resolve(decision === 'approve')
  await jest.advanceTimersByTimeAsync(50)

  expect(view.path).toBe(decision === 'approve' ? library : editor)
  expect(view.expoPop).toHaveBeenCalledTimes(decision === 'approve' ? 3 : 2)
  expect(onCommitted).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0)
})

it('invalidates approval when another live registered guard becomes dirty while confirmation is pending', async () => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  view.push(reader, 'reader', 'library', 'editor', 'reader')
  let backgroundBlocked = false
  const onBackgroundCommitted = jest.fn()
  const background = jest.fn(async (allow: () => void, stage?: StageBrowserApproval) => {
    stage?.(() => true, onBackgroundCommitted)
    allow()
  })
  cleanup.push(registerBrowserLeaveGuard('editor', background, () => backgroundBlocked))
  const response = deferred<boolean>()
  const onTopCommitted = jest.fn()
  const top = jest.fn(async (allow: () => void, stage?: StageBrowserApproval) => {
    if (!await response.promise) return
    stage?.(() => true, onTopCommitted)
    allow()
  })
  cleanup.push(registerBrowserLeaveGuard('reader', top))

  view.history.go(-2)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(reader)
  expect(top).toHaveBeenCalledTimes(1)
  expect(background).not.toHaveBeenCalled()
  backgroundBlocked = true
  response.resolve(true)
  await jest.advanceTimersByTimeAsync(100)

  expect(view.path).toBe(reader)
  expect(view.history.go.mock.calls).toEqual([[-2], [2]])
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(background).not.toHaveBeenCalled()
  expect(onTopCommitted).not.toHaveBeenCalled()
  expect(onBackgroundCommitted).not.toHaveBeenCalled()

  view.history.go(-2)
  await jest.advanceTimersByTimeAsync(100)
  expect(view.path).toBe(library)
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(top).toHaveBeenCalledTimes(2)
  expect(background).toHaveBeenCalledTimes(1)
  expect(onTopCommitted).toHaveBeenCalledTimes(1)
  expect(onBackgroundCommitted).toHaveBeenCalledTimes(1)
})

it('finishes restoring a second Back after confirmation is declined', async () => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  const response = deferred<boolean>()
  const leave = jest.fn(async (allow: () => void) => { if (await response.promise) allow() })
  cleanup.push(registerBrowserLeaveGuard('editor', leave))

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(leave).toHaveBeenCalledTimes(1)

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(10)
  expect(view.path).toBe(library)
  expect(view.history.go.mock.calls).toEqual([[-1], [1], [-1]])
  response.resolve(false)
  await jest.advanceTimersByTimeAsync(0)
  expect(view.history.go.mock.calls).toEqual([[-1], [1], [-1]])

  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(view.routes).toEqual(root('library', 'editor'))
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(leave).toHaveBeenCalledTimes(1)

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(leave).toHaveBeenCalledTimes(2)
  expect(view.expoPop).not.toHaveBeenCalled()
})

it('does not guess a rollback distance for an entry created before tracking started', async () => {
  const view = setup(true)
  view.push(editor, 'editor', 'library', 'editor')
  const leave = jest.fn(async () => undefined)
  cleanup.push(registerBrowserLeaveGuard('editor', leave))

  view.history.go(-2)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.history.go.mock.calls).toEqual([[-2]])
  expect(view.path).toBe('/')
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(leave).not.toHaveBeenCalled()
})

it('allows traversal between duplicate entries that retain the same editor instance', async () => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  view.history.pushState(view.history.state, '', editor)
  const leave = jest.fn(async () => undefined)
  cleanup.push(registerBrowserLeaveGuard('editor', leave))

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(leave).not.toHaveBeenCalled()

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  expect(view.expoPop).toHaveBeenCalledTimes(1)
  expect(leave).toHaveBeenCalledTimes(1)
  expect(view.length).toBe(3)
})

it.each(['cancel', 'stale'] as const)('keeps both drafts when a second confirmation prevents departure (%s)', async outcome => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  view.push(reader, 'reader', 'library', 'editor', 'reader')
  let revision = 1
  const secondApproval = deferred<boolean>()
  const prompts: string[] = []
  const onCommitted = jest.fn()
  cleanup.push(registerBrowserLeaveGuard('editor', async allow => {
    prompts.push('editor')
    if (await secondApproval.promise) allow()
  }))
  cleanup.push(registerBrowserLeaveGuard('reader', async (allow, stage) => {
    prompts.push('reader')
    const reviewedRevision = revision
    stage?.(() => revision === reviewedRevision, onCommitted)
    allow()
  }))

  view.history.go(-2)
  await jest.advanceTimersByTimeAsync(30)
  expect(prompts).toEqual(['reader', 'editor'])
  expect(view.path).toBe(reader)
  expect(onCommitted).not.toHaveBeenCalled()
  if (outcome === 'stale') revision += 1
  secondApproval.resolve(outcome !== 'cancel')
  await jest.advanceTimersByTimeAsync(100)
  expect(view.path).toBe(reader)
  expect(view.routes).toEqual(root('library', 'editor', 'reader'))
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(onCommitted).not.toHaveBeenCalled()
})

it('undoes an approved replay if the reviewed version changes before the browser delivers it', async () => {
  const view = setup()
  view.push(editor, 'editor', 'library', 'editor')
  const approval = deferred<boolean>()
  const onCommitted = jest.fn()
  let revision = 1
  cleanup.push(registerBrowserLeaveGuard('editor', async (allow, stage) => {
    const reviewedRevision = revision
    if (!await approval.promise) return
    stage?.(() => revision === reviewedRevision, onCommitted)
    allow()
  }))

  view.history.go(-1)
  await jest.advanceTimersByTimeAsync(30)
  expect(view.path).toBe(editor)
  approval.resolve(true)
  await jest.advanceTimersByTimeAsync(0)
  expect(view.history.go.mock.calls).toEqual([[-1], [1], [-1]])
  revision += 1

  await jest.advanceTimersByTimeAsync(100)
  expect(view.path).toBe(editor)
  expect(view.routes).toEqual(root('library', 'editor'))
  expect(view.expoPop).not.toHaveBeenCalled()
  expect(onCommitted).not.toHaveBeenCalled()
})
