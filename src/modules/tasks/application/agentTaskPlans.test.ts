import { createAgentTaskPlans, decodeAgentTaskPlans, formatTaskPlanTime, parseTaskPlanTime, TaskPlansFullError } from './agentTaskPlans'

const dueAt = new Date(2027, 0, 30, 12, 15).getTime()
const request = { conversationId: 'one', text: '  weekly report  ', repeat: 'once', dueAt } as const

function fixture() {
  let next = 1
  let record: string | null = null
  const now = jest.fn(() => dueAt - 60_000)
  const storage = {
    now, createId: () => String(next++),
    read: async () => record === null ? null : decodeAgentTaskPlans(JSON.parse(record)),
    write: jest.fn(async (items: unknown) => { record = JSON.stringify(items) }),
    remove: jest.fn(async () => { record = null }),
  }
  const reopen = () => createAgentTaskPlans(storage)
  return { plans: reopen(), reopen, now, storage }
}

it('parses local time without rolling invalid dates or hours into the next day', () => {
  expect(formatTaskPlanTime(dueAt)).toBe('2027-01-30 12:15')
  expect(parseTaskPlanTime('2027-01-30 12:15')).toBe(dueAt)
  for (const date of ['2027-02-29 12:00', '2027-10-10 24:03', '2027-12-01 13:60', '12:30']) {
    expect(parseTaskPlanTime(date)).toBeUndefined()
  }
})

it('persists only the request text and schedule, isolates conversations and rejects a stale or early load', async () => {
  const { plans, reopen, now } = fixture()
  const input = { ...request, agentId: 'omit', background: true }
  await Promise.all([plans.save(input), plans.save({ ...request, conversationId: 'two' })])
  const restored = reopen()
  const [plan] = await restored.list('one')
  expect(await restored.list('one')).toEqual([{ ...request, id: '1' }])
  const accept = jest.fn(() => true)
  await expect(restored.load(plan, accept)).rejects.toThrow()
  now.mockReturnValue(dueAt)
  await expect(restored.load({ ...plan, conversationId: 'two' }, accept)).rejects.toThrow()
  await expect(restored.load(plan, () => false)).rejects.toThrow()
  expect(accept).not.toHaveBeenCalled()
  await restored.load(plan, accept)
  await expect(restored.load(plan, accept)).rejects.toThrow()
  expect(accept).toHaveBeenCalledTimes(1)
  expect(accept).toHaveBeenCalledWith(request.text)
  expect(await plans.list('one')).toEqual([])
  expect(await plans.list('two')).toHaveLength(1)
})

it.each([['daily', 9], ['weekly', 13]] as const)('advances %s only on load, skipping missed reminders', async (repeat, day) => {
  const { plans, now } = fixture()
  await plans.save({ ...request, repeat })
  now.mockReturnValue(new Date(2027, 1, 8, 13).getTime())
  const [plan] = await plans.list('one')
  expect(plan.dueAt).toBe(dueAt)
  await plans.load(plan, () => true)
  await expect(plans.cancel(plan)).rejects.toThrow()
  const [advanced] = await plans.list('one')
  expect(advanced.dueAt).toBe(new Date(2027, 1, day, 12, 15).getTime())
  await plans.cancel(advanced)
  expect(await plans.list('one')).toEqual([])
})

it('serializes reset after pending writes and allows retry after persistence failure', async () => {
  const { plans, storage, reopen } = fixture()
  const changed = jest.fn()
  const unsubscribe = plans.subscribe(changed)
  storage.write.mockRejectedValueOnce(new Error('storage failed'))
  await expect(plans.save(request)).rejects.toThrow('storage failed')
  expect(changed).not.toHaveBeenCalled()
  await Promise.all([plans.save(request), plans.clear()])
  expect(await reopen().list('one')).toEqual([])
  expect(changed).toHaveBeenCalledTimes(2)
  unsubscribe()
  await plans.save(request)
  expect(changed).toHaveBeenCalledTimes(2)
})

it('refuses invalid requests or malformed records instead of overwriting reminders', async () => {
  const { plans, storage } = fixture()
  await expect(plans.save({ ...request, dueAt: dueAt - 60_000 })).rejects.toThrow()
  await expect(plans.save({ ...request, text: '  ' })).rejects.toThrow()
  expect(storage.write).not.toHaveBeenCalled()
  const item = { ...request, id: '1' }
  expect(() => decodeAgentTaskPlans(null)).toThrow()
  expect(() => decodeAgentTaskPlans([item, item])).toThrow()
  expect(() => decodeAgentTaskPlans([{ ...item, repeat: 'unknown' }])).toThrow()
  expect(() => decodeAgentTaskPlans(Array(101).fill(item))).toThrow(TaskPlansFullError)
})
