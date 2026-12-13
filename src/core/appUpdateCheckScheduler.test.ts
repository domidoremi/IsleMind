import { createAppUpdateCheckScheduler, type AppUpdateCheckPolicy } from './appUpdateCheckScheduler'

let policy: AppUpdateCheckPolicy
beforeEach(() => {
  jest.useFakeTimers().setSystemTime(1_000_000_000)
  policy = { enabled: true, foreground: true, online: true, channel: 'stable', intervalMs: 1_800_000 }
})
afterEach(() => jest.useRealTimers())
async function tick(ms = 0) { await jest.advanceTimersByTimeAsync(ms) }

it.each([30, 60, 360, 1440])('uses one deadline for the %i-minute policy', async (minutes) => {
  policy.intervalMs = minutes * 60_000
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh(); scheduler.refresh()
  await tick()
  expect(check).toHaveBeenCalledTimes(1)
  expect(jest.getTimerCount()).toBe(1)
  await tick(policy.intervalMs - 1)
  expect(check).toHaveBeenCalledTimes(1)
  await tick(1)
  expect(check).toHaveBeenCalledTimes(2)
  scheduler.dispose()
  expect(jest.getTimerCount()).toBe(0)
})

it.each(['foreground', 'online', 'enabled'] as const)('defers checks while %s is false or unknown', async (field) => {
  policy[field] = false
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh()
  await tick(3_600_000)
  expect(check).not.toHaveBeenCalled()
  expect(jest.getTimerCount()).toBe(0)
  policy[field] = true
  scheduler.refresh()
  await tick()
  expect(check).toHaveBeenCalledTimes(1)
  scheduler.dispose()
})

it.each(['manual check', 'longer interval'])('defers a queued check when a %s moves the deadline before dispatch', async change => {
  policy.lastCheckedAt = Date.now() - policy.intervalMs
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh()
    if (change === 'manual check') policy.lastCheckedAt = Date.now()
    else policy.intervalMs = 3_600_000
    scheduler.refresh()

    await tick(1_800_000 - 1)
    expect(check).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(1)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(1)
  } finally { scheduler.dispose() }
})

it('keeps failures out of the success baseline and honors bounded server retry timing', async () => {
  const check = jest.fn().mockResolvedValueOnce({ success: false, retryAfterMs: 120_000 })
    .mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh(); await tick()
  scheduler.refresh(); await tick(119_999)
  expect(check).toHaveBeenCalledTimes(1)
  await tick(1)
  expect(check).toHaveBeenCalledTimes(2)
  scheduler.dispose()
})

it('does not overlap a channel switch with an active request or reuse its old completion', async () => {
  let resolve!: (value: { success: boolean }) => void
  const check = jest.fn().mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    .mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh(); await tick()
  policy.channel = 'every-release'; scheduler.refresh()
  expect(check).toHaveBeenCalledTimes(1)
  resolve({ success: true }); await tick()
  expect(check.mock.calls.map(([channel]) => channel)).toEqual(['stable', 'every-release'])
  scheduler.dispose()
})

it.each([true, false])('ignores a superseded result with success=%s after switching back to the original channel', async (success) => {
  let resolve!: (value: { success: boolean; retryAfterMs?: number }) => void
  const check = jest.fn().mockImplementationOnce(() => new Promise((yes) => { resolve = yes }))
    .mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh(); await tick()
  for (const channel of ['every-release', 'stable'] as const) {
    policy.channel = channel
    scheduler.refresh()
  }
  expect(check).toHaveBeenCalledTimes(1)
  resolve({ success, retryAfterMs: 120_000 }); await tick()
  expect(check.mock.calls.map(([channel]) => channel)).toEqual(['stable', 'stable'])
  expect(jest.getTimerCount()).toBe(1)
  await tick(policy.intervalMs - 1)
  expect(check).toHaveBeenCalledTimes(2)
  await tick(1)
  expect(check).toHaveBeenCalledTimes(3)
  scheduler.dispose()
})

it('does not rearm after disposal while work settles', async () => {
  let resolve!: (value: { success: boolean }) => void
  const check = jest.fn(() => new Promise<{ success: boolean }>((yes) => { resolve = yes }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh(); await tick()
  scheduler.dispose(); resolve({ success: true }); await tick(86_400_000)
  expect(check).toHaveBeenCalledTimes(1)
  expect(jest.getTimerCount()).toBe(0)
})

it('does not let a future or malformed persisted timestamp suppress checks forever', async () => {
  policy.lastCheckedAt = Date.now() + 365 * 86_400_000
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  scheduler.refresh(); await tick()
  expect(check).toHaveBeenCalledTimes(1)
  scheduler.refresh(); await tick(policy.intervalMs)
  expect(check).toHaveBeenCalledTimes(2)
  scheduler.dispose()
})

it.each((['success', 'failure'] as const).flatMap(outcome => [-86_400_000, -3_000, 86_400_000].map(shift => ({ outcome, shift }))))(
  'preserves the remaining $outcome delay when the wall clock shifts by $shift ms', async ({ outcome, shift }) => {
    const check = jest.fn().mockResolvedValueOnce({ success: outcome === 'success', retryAfterMs: 120_000 })
      .mockResolvedValue({ success: true })
    const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
    try {
      scheduler.refresh(); await tick()
      if (outcome === 'success') {
        policy.lastCheckedAt = Date.now()
        scheduler.refresh()
      }
      await tick(5_000)
      policy.foreground = false
      scheduler.refresh()
      expect(jest.getTimerCount()).toBe(0)

      jest.setSystemTime(Date.now() + shift)
      policy.foreground = true
      scheduler.refresh(); await tick()

      expect(check).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(1)
      const delay = outcome === 'success' ? policy.intervalMs : 120_000
      await tick(delay - 5_001)
      expect(check).toHaveBeenCalledTimes(1)
      await tick(1)
      expect(check).toHaveBeenCalledTimes(2)
    } finally { scheduler.dispose() }
  },
)

it.each([-86_400_000, -3_000, 86_400_000])('preserves an already observed persisted baseline after a %i-ms wall clock shift', async shift => {
  policy.lastCheckedAt = Date.now() - 60_000
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick(5_000)
    jest.setSystemTime(Date.now() + shift)
    scheduler.refresh(); await tick()
    expect(check).not.toHaveBeenCalled()
    await tick(policy.intervalMs - 65_001)
    expect(check).not.toHaveBeenCalled()
    await tick(1)
    expect(check).toHaveBeenCalledTimes(1)
  } finally { scheduler.dispose() }
})

it('anchors a newer manual check even when its wall timestamp is smaller after a rollback', async () => {
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick()
    policy.lastCheckedAt = Date.now()
    scheduler.refresh(); await tick(5_000)
    jest.setSystemTime(Date.now() - 10_000)
    policy.lastCheckedAt = Date.now()
    scheduler.refresh()

    await tick(policy.intervalMs - 1)
    expect(check).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(2)
  } finally { scheduler.dispose() }
})

it.each(['foreground', 'online', 'enabled'] as const)('anchors a manual check observed while %s is false before the wall clock changes', async field => {
  policy[field] = false
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick(5_000)
    policy.lastCheckedAt = Date.now()
    scheduler.refresh()
    expect(jest.getTimerCount()).toBe(0)
    await tick(5_000)
    jest.setSystemTime(Date.now() - 3_000)
    policy[field] = true
    scheduler.refresh()

    await tick(policy.intervalMs - 5_001)
    expect(check).not.toHaveBeenCalled()
    await tick(1)
    expect(check).toHaveBeenCalledTimes(1)
  } finally { scheduler.dispose() }
})

it('anchors a manual check observed during an active request before a wall clock rollback', async () => {
  let resolve!: (value: { success: boolean }) => void
  const check = jest.fn().mockImplementationOnce(() => new Promise(yes => { resolve = yes }))
    .mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick(5_000)
    policy.lastCheckedAt = Date.now()
    scheduler.refresh()
    expect(jest.getTimerCount()).toBe(0)
    await tick(5_000)
    jest.setSystemTime(Date.now() - 3_000)
    resolve({ success: false }); await tick()

    await tick(policy.intervalMs - 5_001)
    expect(check).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(2)
  } finally { scheduler.dispose() }
})

it('applies an interval change to the original persisted baseline after the clock changes', async () => {
  policy.lastCheckedAt = Date.now() - 60_000
  const check = jest.fn(async () => ({ success: true }))
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick(5_000)
    jest.setSystemTime(Date.now() + 86_400_000)
    policy.intervalMs = 3_600_000
    scheduler.refresh()

    await tick(policy.intervalMs - 65_001)
    expect(check).not.toHaveBeenCalled()
    await tick(1)
    expect(check).toHaveBeenCalledTimes(1)
  } finally { scheduler.dispose() }
})

it('does not revive an ignored future timestamp when the clock moves forward during retry backoff', async () => {
  policy.lastCheckedAt = Date.now() + 60_000
  const check = jest.fn().mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick()
    jest.setSystemTime(Date.now() + 120_000)
    scheduler.refresh()
    await tick(29_999)
    expect(check).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(2)
  } finally { scheduler.dispose() }
})

it.each([false, true])('keeps a new check baseline when its in-flight result crosses a clock rollback (success=%s)', async success => {
  let resolve!: (value: { success: boolean; retryAfterMs?: number }) => void
  const check = jest.fn().mockImplementationOnce(() => new Promise(yes => { resolve = yes }))
    .mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick()
    jest.setSystemTime(Date.now() - 86_400_000)
    resolve({ success, retryAfterMs: 120_000 }); await tick()

    expect(check).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(1)
    const delay = success ? policy.intervalMs : 120_000
    await tick(delay - 1)
    expect(check).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(2)
  } finally { scheduler.dispose() }
})

it('preserves server retry timing and exponential backoff across a clock rollback without overlapping checks', async () => {
  let resolve!: (value: { success: boolean }) => void
  const check = jest.fn().mockResolvedValueOnce({ success: false, retryAfterMs: 120_000 })
    .mockImplementationOnce(() => new Promise(yes => { resolve = yes }))
    .mockResolvedValue({ success: true })
  const scheduler = createAppUpdateCheckScheduler({ readPolicy: () => policy, check })
  try {
    scheduler.refresh(); await tick()
    jest.setSystemTime(Date.now() - 86_400_000)
    scheduler.refresh(); await tick()
    expect(check).toHaveBeenCalledTimes(1)
    await tick(119_999)
    expect(check).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(2)
    scheduler.refresh(); scheduler.refresh()
    await tick(60_000)
    expect(check).toHaveBeenCalledTimes(2)

    resolve({ success: false }); await tick()
    await tick(59_999)
    expect(check).toHaveBeenCalledTimes(2)
    await tick(1)
    expect(check).toHaveBeenCalledTimes(3)
  } finally { scheduler.dispose() }
})
