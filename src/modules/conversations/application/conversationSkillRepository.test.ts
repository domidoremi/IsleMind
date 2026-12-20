import { createConversationSkillRepository } from './conversationSkillPolicy'
import type { SkillDefinition } from '@/types/skillContracts'

// Repository mutations do not use generation policy or provider runtimes.
jest.mock('@/modules/providers', () => ({
  clampProviderPlatformOutputTokens: () => { throw new Error('Unexpected generation policy call in repository test') },
  clampProviderPlatformTemperature: () => { throw new Error('Unexpected generation policy call in repository test') },
}))

const original: SkillDefinition = {
  schema: 'islemind.skill.v1', id: 'skill', name: 'Saved', systemPrompt: 'Original',
  layer: 'base', tags: ['retained'], priority: 0, createdAt: 1, updatedAt: 2,
}
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

function fixture() {
  let records: SkillDefinition[] | null = [copy(original)]
  const read = jest.fn(async () => copy(records))
  const write = jest.fn(async (skills: readonly SkillDefinition[]) => { records = copy([...skills]) })
  const clearRecord = jest.fn(async () => { records = null })
  const repository = createConversationSkillRepository({
    records: { read, write },
    normalizeSkill: value => value && typeof value === 'object' && (value as SkillDefinition).schema === 'islemind.skill.v1'
      ? copy(value as SkillDefinition) : null,
  })
  return { repository, read, write, clearRecord, get: () => copy(records ?? []), replace: (skills: SkillDefinition[]) => { records = copy(skills) } }
}

function barrier() {
  let release!: () => void
  const reached = new Promise<void>(resolve => { release = resolve })
  return { reached, release }
}

it('rejects a same-timestamp competing edit inside the serialized mutation without overwriting it', async () => {
  const f = fixture()
  f.replace([{ ...original, systemPrompt: 'Concurrent edit' }])
  await expect(f.repository.upsertSkill(
    { ...original, systemPrompt: 'Stale draft', updatedAt: 3 }, { expectedSkill: original },
  )).rejects.toMatchObject({ name: 'ConversationSkillConflictError' })
  expect(f.write).not.toHaveBeenCalled()
  expect(f.get()[0].systemPrompt).toBe('Concurrent edit')
})

it('rejects stale deletes and deleted edit targets rather than recreating or erasing unseen work', async () => {
  const f = fixture()
  f.replace([{ ...original, tags: ['concurrent'] }])
  await expect(f.repository.deleteSkill(original.id, { expectedSkill: original }))
    .rejects.toMatchObject({ name: 'ConversationSkillConflictError' })
  f.replace([])
  await expect(f.repository.upsertSkill({ ...original, systemPrompt: 'Stale draft' }, { expectedSkill: original }))
    .rejects.toMatchObject({ name: 'ConversationSkillConflictError' })
  expect(f.write).not.toHaveBeenCalled()
})

it('supports insert-only saves and resumes its mutation queue after a conflict', async () => {
  const f = fixture()
  await expect(f.repository.upsertSkill({ ...original, systemPrompt: 'Collision' }, { expectedSkill: null }))
    .rejects.toMatchObject({ name: 'ConversationSkillConflictError' })
  await f.repository.upsertSkill({ ...original, id: 'new' }, { expectedSkill: null })
  expect(f.get().map(skill => skill.id)).toEqual(['new', 'skill'])
  expect(f.get()[1]).toEqual(original)
})

it('rechecks cancellation after a pending canonical read and before the first write', async () => {
  const f = fixture()
  let resolve!: (skills: SkillDefinition[]) => void
  f.read.mockImplementationOnce(() => new Promise<SkillDefinition[]>(settle => { resolve = settle }))
  const controller = new AbortController()
  const pending = f.repository.deleteSkill(original.id, { expectedSkill: original, signal: controller.signal })
  await Promise.resolve()
  controller.abort()
  resolve([copy(original)])
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(f.write).not.toHaveBeenCalled()
})

it('detaches queued input and expected snapshots from later caller mutation', async () => {
  const f = fixture()
  let resolve!: (skills: SkillDefinition[]) => void
  f.read.mockImplementationOnce(() => new Promise<SkillDefinition[]>(settle => { resolve = settle }))
  const blocker = f.repository.upsertSkill({ ...original, id: 'other' })
  await Promise.resolve()
  const expected = copy(original)
  const draft = { ...copy(original), systemPrompt: 'Queued draft', updatedAt: 3 }
  const pending = f.repository.upsertSkill(draft, { expectedSkill: expected })
  expected.tags.push('unseen')
  draft.systemPrompt = 'Later caller mutation'
  resolve([copy(original)])
  await blocker
  await pending
  expect(f.get().find(skill => skill.id === original.id)?.systemPrompt).toBe('Queued draft')
})

it('preserves a successful durable write when cancellation arrives after the write starts', async () => {
  const f = fixture()
  const controller = new AbortController()
  f.write.mockImplementationOnce(async skills => {
    f.replace(copy([...skills]))
    controller.abort()
  })
  const saved = await f.repository.upsertSkill({ ...original, systemPrompt: 'Committed' }, {
    expectedSkill: original, signal: controller.signal,
  })
  expect(saved.systemPrompt).toBe('Committed')
  expect(f.get()[0].systemPrompt).toBe('Committed')
})

it('clears after an in-flight write and lets the next registration read the deleted record', async () => {
  const f = fixture()
  const writeStarted = barrier(), finishWrite = barrier()
  const clearStarted = barrier(), finishClear = barrier()
  f.write.mockImplementationOnce(async skills => {
    writeStarted.release()
    await finishWrite.reached
    f.replace([...skills])
  })
  const saving = f.repository.upsertSkill({ ...original, id: 'before-clear' }, { expectedSkill: null })
  await writeStarted.reached
  const clearRecord = jest.fn(async () => {
    clearStarted.release()
    await finishClear.reached
    await f.clearRecord()
  })
  const clearing = f.repository.clearSkills(clearRecord)
  const newSkill = { ...original, id: 'after-clear' }
  const registering = f.repository.upsertSkill(newSkill, { expectedSkill: null })
  try {
    await Promise.resolve()
    expect(clearRecord).not.toHaveBeenCalled()
    expect(f.read).toHaveBeenCalledTimes(1)

    finishWrite.release()
    await saving
    await clearStarted.reached
    expect(f.get().map(skill => skill.id)).toEqual(['before-clear', original.id])
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(f.clearRecord).not.toHaveBeenCalled()

    finishClear.release()
    await expect(clearing).resolves.toBeUndefined()
    await expect(registering).resolves.toEqual(newSkill)
    expect(f.clearRecord).toHaveBeenCalledTimes(1)
    expect(f.read).toHaveBeenCalledTimes(2)
    expect(await f.read.mock.results[1].value).toBeNull()
    expect(f.get()).toEqual([newSkill])
  } finally {
    finishWrite.release()
    finishClear.release()
    await Promise.allSettled([saving, clearing, registering])
  }
})

it('preserves the deletion error and old data, then recovers its queue for registration and a clear retry', async () => {
  const f = fixture()
  const failure = new Error('Synthetic skill deletion failure')
  f.clearRecord.mockRejectedValueOnce(failure)

  await expect(f.repository.clearSkills(f.clearRecord)).rejects.toBe(failure)
  expect(f.get()).toEqual([original])
  expect(f.read).not.toHaveBeenCalled()
  expect(f.write).not.toHaveBeenCalled()

  const newSkill = { ...original, id: 'after-failed-clear' }
  await expect(f.repository.upsertSkill(newSkill, { expectedSkill: null })).resolves.toEqual(newSkill)
  expect(f.get()).toEqual([newSkill, original])

  await expect(f.repository.clearSkills(f.clearRecord)).resolves.toBeUndefined()
  expect(f.clearRecord).toHaveBeenCalledTimes(2)
  await expect(f.repository.listSkills()).resolves.toEqual([])
})
