import { createHistorySearchScheduler } from './historySearchScheduler'

let now: number

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['performance'] })
  now = 0
  jest.spyOn(performance, 'now').mockImplementation(() => now)
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

function* page(result: string, elapsed = 0) {
  now += elapsed
  return result
}

it('advances fast pages without timers and counts even empty page completions against the shared quota', async () => {
  const scheduler = createHistorySearchScheduler(new AbortController().signal)

  for (let i = 0; i < 512; i++) {
    await expect(scheduler.scan(page('empty page'))).resolves.toBe('empty page')
  }
  expect(jest.getTimerCount()).toBe(0)

  // The next read would follow 512 immediately completed pages in the same task.
  const pause = scheduler.yieldIfNeeded()
  expect(pause).toBeDefined()
  expect(jest.getTimerCount()).toBe(1)
  await jest.advanceTimersByTimeAsync(0)
  await pause
  expect(scheduler.yieldIfNeeded()).toBeUndefined()
  await expect(scheduler.scan(page('next page'))).resolves.toBe('next page')
})

it('accumulates scan time across pages without charging time spent waiting for a read', async () => {
  const scheduler = createHistorySearchScheduler(new AbortController().signal)
  await expect(scheduler.scan(page('first', 4))).resolves.toBe('first')
  now += 100 // Time elapsed between reads, outside the scan.
  expect(scheduler.yieldIfNeeded()).toBeUndefined()
  await expect(scheduler.scan(page('second', 2))).resolves.toBe('second')
  expect(jest.getTimerCount()).toBe(0)

  const pause = scheduler.yieldIfNeeded()
  expect(pause).toBeDefined()
  expect(jest.getTimerCount()).toBe(1)
  await jest.advanceTimersByTimeAsync(0)
  await pause
  await expect(scheduler.scan(page('third', 4))).resolves.toBe('third')
  expect(scheduler.yieldIfNeeded()).toBeUndefined()
})

it('does not resume a partly scanned page after cancellation while yielded', async () => {
  const controller = new AbortController()
  const scheduler = createHistorySearchScheduler(controller.signal)
  const resume = jest.fn()
  const work = (function* () {
    now += 6
    yield
    resume()
    return 'finished'
  })()

  const scan = scheduler.scan(work)
  expect(jest.getTimerCount()).toBe(1)
  expect(resume).not.toHaveBeenCalled()
  controller.abort()
  expect(jest.getTimerCount()).toBe(0)
  await expect(scan).resolves.toBeUndefined()
  await jest.advanceTimersByTimeAsync(0)
  expect(resume).not.toHaveBeenCalled()
})
