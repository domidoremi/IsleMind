import {
  createIndexedKnowledgeSearchAdapter,
  type IndexedKnowledgeSearchDriver,
} from './indexedKnowledgeSearch'

type Source = { id: string }
type Driver = IndexedKnowledgeSearchDriver<Source>
type SearchMode = 'hybrid' | 'agentic'

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flushWork = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(mode: SearchMode) {
  const sources: readonly Source[] = [{ id: 'indexed-source' }]
  const searchHybrid = jest.fn<ReturnType<Driver['searchHybrid']>, Parameters<Driver['searchHybrid']>>()
    .mockResolvedValue(sources)
  const searchAgenticIndexes = jest.fn<ReturnType<Driver['searchAgenticIndexes']>, Parameters<Driver['searchAgenticIndexes']>>()
    .mockResolvedValue(sources)
  const driver: Driver = { searchHybrid, searchAgenticIndexes }
  const loading = deferred<Driver>()
  const loadStarted = deferred<void>()
  const loadDriver = jest.fn(() => {
    loadStarted.resolve()
    return loading.promise
  })
  const adapter = createIndexedKnowledgeSearchAdapter({ loadDriver })
  const search = (signal?: AbortSignal) => mode === 'hybrid'
    ? adapter.searchHybrid({ query: 'indexed source', limit: 4, embeddingMode: 'local', signal })
    : adapter.searchAgentic({ query: 'indexed source', limit: 4, signal })
  return {
    driver, sources, loading, loadStarted, loadDriver, search,
    dispatch: mode === 'hybrid' ? searchHybrid : searchAgenticIndexes,
  }
}

afterEach(() => jest.restoreAllMocks())

describe.each(['hybrid', 'agentic'] as const)('%s indexed search', mode => {
  it('does not load a driver for an already cancelled caller', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    controller.abort()

    await expect(f.search(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.loadDriver).not.toHaveBeenCalled()
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it('does not dispatch the queued loader after caller cancellation', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    const search = f.search(controller.signal)
    const cancelled = expect(search).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    f.loading.resolve(f.driver)

    await cancelled
    await flushWork()
    expect(f.loadDriver).not.toHaveBeenCalled()
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it('does not dispatch search when cancellation follows driver loading before the caller resumes', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    const removeListener = controller.signal.removeEventListener.bind(controller.signal)
    const loaderSettled = deferred<void>()
    jest.spyOn(controller.signal, 'removeEventListener').mockImplementationOnce((type, listener, options) => {
      removeListener(type, listener, options)
      // Successful driver loading releases this listener before waking search.
      // Enqueue cancellation at that boundary instead of counting microtasks.
      queueMicrotask(() => {
        controller.abort()
        loaderSettled.resolve()
      })
    })
    const search = f.search(controller.signal)
    const cancelled = expect(search).rejects.toMatchObject({ name: 'AbortError' })
    await f.loadStarted.promise
    f.loading.resolve(f.driver)

    await loaderSettled.promise
    await cancelled
    await flushWork()
    expect(f.loadDriver).toHaveBeenCalledTimes(1)
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it('consumes a late driver-loading rejection after caller cancellation', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    const search = f.search(controller.signal)
    const cancelled = expect(search).rejects.toMatchObject({ name: 'AbortError' })
    await f.loadStarted.promise
    controller.abort()
    await cancelled

    f.loading.reject(new Error('Driver finished loading with a failure'))
    await flushWork()
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it('does not dispatch queued search when the caller cancels as its listener is registered', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    const addListener = controller.signal.addEventListener.bind(controller.signal)
    let registrations = 0
    jest.spyOn(controller.signal, 'addEventListener').mockImplementation((type, listener, options) => {
      addListener(type, listener, options)
      if (type === 'abort' && ++registrations === 2) controller.abort()
    })
    const search = f.search(controller.signal)
    const cancelled = expect(search).rejects.toMatchObject({ name: 'AbortError' })
    await f.loadStarted.promise
    f.loading.resolve(f.driver)

    await cancelled
    await flushWork()
    expect(f.loadDriver).toHaveBeenCalledTimes(1)
    expect(f.dispatch).not.toHaveBeenCalled()
  })

  it('consumes a late search rejection and releases caller cancellation listeners', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    const addListener = jest.spyOn(controller.signal, 'addEventListener')
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const started = deferred<void>()
    const results = deferred<readonly Source[]>()
    f.dispatch.mockImplementationOnce(() => {
      started.resolve()
      return results.promise
    })
    const search = f.search(controller.signal)
    const cancelled = expect(search).rejects.toMatchObject({ name: 'AbortError' })
    f.loading.resolve(f.driver)
    await started.promise
    controller.abort()
    await cancelled

    results.reject(new Error('Index finished with a failure after cancellation'))
    await flushWork()
    expect(f.dispatch).toHaveBeenCalledTimes(1)
    for (const [type, listener] of addListener.mock.calls) {
      if (type === 'abort') expect(removeListener).toHaveBeenCalledWith('abort', listener)
    }
  })

  it('preserves successful results and forwards the caller signal', async () => {
    const f = fixture(mode)
    const controller = new AbortController()
    f.loading.resolve(f.driver)

    await expect(f.search(controller.signal)).resolves.toBe(f.sources)
    expect(f.dispatch).toHaveBeenCalledWith('indexed source', expect.objectContaining({
      limit: 4, signal: controller.signal,
    }))
  })

  it('preserves index failures without a caller signal', async () => {
    const f = fixture(mode)
    const failure = new Error('Index search failed')
    f.dispatch.mockRejectedValueOnce(failure)
    f.loading.resolve(f.driver)

    await expect(f.search()).rejects.toBe(failure)
  })
})
