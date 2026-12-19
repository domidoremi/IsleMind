import { exportMemoriesAsMem0, importMem0Memories, mapMem0RecordToMemory } from './mem0Interop'

afterEach(() => jest.restoreAllMocks())

it('keeps different memories without upstream IDs separate', () => {
  const memories = importMem0Memories([
    { memory: 'My preferred label is Aa', user_id: 'user-1' },
    { memory: 'My preferred label is BB', user_id: 'user-1' },
  ], { now: 1_000 })

  expect(memories.map(memory => memory.content)).toEqual([
    'My preferred label is Aa', 'My preferred label is BB',
  ])
  expect(new Set(memories.map(memory => memory.id)).size).toBe(2)
})

it('assigns separate fallback IDs across imports in the same clock tick', () => {
  jest.spyOn(Date, 'now').mockReturnValue(1_000)
  jest.spyOn(Math, 'random').mockReturnValue(0.5)

  const record = { memory: 'An imported preference', user_id: 'user-1' }
  const records = [record]
  const first = importMem0Memories(records)[0]
  const second = importMem0Memories(records)[0]
  const standalone = mapMem0RecordToMemory(record)

  expect(first?.id).toBeTruthy()
  expect(second?.id).toBeTruthy()
  expect(standalone?.id).toBeTruthy()
  expect(new Set([first?.id, second?.id, standalone?.id]).size).toBe(3)
  expect(first?.createdAt).toBe(1_000)
  expect(second?.createdAt).toBe(1_000)
})

it.each([
  { id: ' upstream-id ', expectedId: 'upstream-id' },
  { id: 'upstream-id', metadata: { islemind_id: ' local-id ' }, expectedId: 'local-id' },
  { id: 'upstream-id', metadata: { islemind_id: ' ' }, expectedId: 'upstream-id' },
])('preserves the source ID $expectedId', ({ expectedId, ...record }) => {
  expect(mapMem0RecordToMemory({ memory: 'An imported preference', ...record })?.id).toBe(expectedId)
})

it('assigns fallback IDs when both source IDs are blank', () => {
  const records = ['First preference', 'Second preference'].map(memory => ({
    memory, id: ' ', metadata: { islemind_id: '\t' },
  }))
  const memories = importMem0Memories(records, { now: 1_000 })

  expect(memories).toHaveLength(2)
  expect(memories.every(memory => memory.id.trim().length > 0)).toBe(true)
  expect(memories[0]?.id).not.toBe(memories[1]?.id)
})

it('keeps generated IDs when imported memories are exported and imported again', () => {
  const memories = importMem0Memories([{ memory: 'An imported preference' }], { now: 1_000 })
  const exported = exportMemoriesAsMem0(memories)

  expect(importMem0Memories(exported)).toEqual(memories)
})
