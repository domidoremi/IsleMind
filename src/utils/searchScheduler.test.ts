import { createSearchScheduler } from './searchScheduler'

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

it.each([undefined, 1_024])('retains a finite step budget of %s and releases a cancelled pause', async sliceSteps => {
  jest.useFakeTimers()
  const controller = new AbortController()
  let processed = 0
  function* work() { while (processed < 2_048) { processed++; yield }; return 'finished' }
  const pending = createSearchScheduler(controller.signal, { sliceSteps }).scan(work())
  expect(processed).toBe(sliceSteps ?? 512)
  expect(jest.getTimerCount()).toBe(1)
  controller.abort()
  await expect(pending).resolves.toBeUndefined()
  expect(jest.getTimerCount()).toBe(0)
})

it('retains the time budget when a preparation scan admits more cheap steps', async () => {
  jest.useFakeTimers()
  let elapsed = 0, processed = 0
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed++)
  const controller = new AbortController()
  function* work() { while (processed < 100) { processed++; yield }; return 'finished' }
  const pending = createSearchScheduler(controller.signal, { sliceSteps: 32_768 }).scan(work())
  expect(processed).toBeGreaterThan(0)
  expect(processed).toBeLessThan(100)
  expect(jest.getTimerCount()).toBe(1)
  await jest.runAllTimersAsync()
  await expect(pending).resolves.toBe('finished')
  expect(processed).toBe(100)
  expect(jest.getTimerCount()).toBe(0)
})
