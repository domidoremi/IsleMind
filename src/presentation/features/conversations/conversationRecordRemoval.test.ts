import type { ConversationStorePersistencePort } from '@/modules/conversations'
import type { Conversation } from '@/types/chatContracts'
import { bindConversationStorePersistence, releaseConversationStorePersistence, subscribeConversationRecordRemoval,
  deleteConversationRecord, replaceConversationRecords, saveConversationRecord } from './conversationStorePersistenceCommand'

it('notifies UI draft owners only after a successful durable deletion, including when another listener fails', async () => {
  let acknowledge!: () => void
  const committed = new Promise<void>(resolve => { acknowledge = resolve })
  const persistence = { deleteRecord: jest.fn(() => committed) } as unknown as ConversationStorePersistencePort
  bindConversationStorePersistence(persistence)
  const broken = subscribeConversationRecordRemoval(() => { throw new Error('UI observer') })
  const notify = jest.fn()
  const unsubscribe = subscribeConversationRecordRemoval(notify)
  try {
    const deletion = deleteConversationRecord('original')
    await Promise.resolve()
    expect(notify).not.toHaveBeenCalled()
    acknowledge(); await deletion
    expect(notify).toHaveBeenCalledWith({ kind: 'deleted', conversationId: 'original' })
  } finally { broken(); unsubscribe(); releaseConversationStorePersistence(persistence) }
})

it('does not retire drafts after a failed delete or replacement, and publishes the retained identities after success', async () => {
  const failure = new Error('disk unavailable')
  const persistence = { deleteRecord: jest.fn().mockRejectedValue(failure), replaceRecords: jest.fn().mockRejectedValue(failure) } as unknown as ConversationStorePersistencePort
  bindConversationStorePersistence(persistence)
  const notify = jest.fn()
  const unsubscribe = subscribeConversationRecordRemoval(notify)
  try {
    await expect(deleteConversationRecord('original')).rejects.toBe(failure)
    await expect(replaceConversationRecords([])).rejects.toBe(failure)
    expect(notify).not.toHaveBeenCalled()
    ;(persistence.replaceRecords as jest.Mock).mockResolvedValue(undefined)
    await replaceConversationRecords([])
    expect(notify).toHaveBeenCalledWith({ kind: 'replaced', conversationIds: [] })
  } finally { unsubscribe(); releaseConversationStorePersistence(persistence) }
})

it.each(['commits', 'rejects'] as const)('orders late saves when the queued delete %s', async outcome => {
  const original: Conversation = {
    id: 'original', title: 'Original conversation', providerId: null, model: null, systemPrompt: '',
    temperature: 0.3, maxTokens: 512, createdAt: 1, updatedAt: 1,
    messages: [{ id: 'reply', role: 'assistant', content: 'Partial answer', timestamp: 1, status: 'streaming' }],
  }
  const terminal: Conversation = {
    ...original, updatedAt: 2, messages: [{ ...original.messages[0], status: 'cancelled' }],
  }
  const another = { ...original, id: 'another', messages: [] }
  const records = new Map([[original.id, original], [another.id, another]])
  const otherUpdate = { ...another, title: 'Updated independently' }
  const events: string[] = []
  const failure = new Error('disk unavailable')
  let signalStarted!: () => void
  let finishDelete!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const pending = new Promise<void>(resolve => { finishDelete = resolve })
  const persistence = {
    async deleteRecord(id: string) {
      events.push(`delete-start:${id}`)
      signalStarted()
      await pending
      events.push(`delete-${outcome}:${id}`)
      if (outcome === 'rejects') throw failure
      records.delete(id)
    },
    async saveRecord(conversation: Conversation) {
      events.push(`save:${conversation.id}`)
      records.set(conversation.id, conversation)
    },
  } as ConversationStorePersistencePort

  bindConversationStorePersistence(persistence)
  try {
    const deletion = deleteConversationRecord(original.id)
    await started
    const results = Promise.allSettled([deletion, saveConversationRecord(terminal), saveConversationRecord(otherUpdate)])
    expect(events).toEqual(['delete-start:original'])
    finishDelete()

    expect(await results).toEqual([
      outcome === 'commits' ? { status: 'fulfilled', value: undefined } : { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    expect(events).toEqual([
      'delete-start:original', `delete-${outcome}:original`, ...(outcome === 'rejects' ? ['save:original'] : []), 'save:another',
    ])
    expect(records.get(original.id)).toBe(outcome === 'commits' ? undefined : terminal)
    expect(records.get(another.id)).toBe(otherUpdate)
  } finally {
    finishDelete()
    releaseConversationStorePersistence(persistence)
  }
})

it.each([
  { replacement: 'restores the ID', laterDelete: 'none', permitsSave: true },
  { replacement: 'fails', laterDelete: 'none', permitsSave: false },
  { replacement: 'omits the ID', laterDelete: 'none', permitsSave: false },
  { replacement: 'restores the ID', laterDelete: 'commits', permitsSave: false },
  { replacement: 'restores the ID', laterDelete: 'fails', permitsSave: true },
] as const)('orders saves when replacement $replacement and a later delete $laterDelete', async ({ replacement, laterDelete, permitsSave }) => {
  const original: Conversation = {
    id: 'original', title: 'Original conversation', providerId: null, model: null, systemPrompt: '',
    temperature: 0.3, maxTokens: 512, createdAt: 1, updatedAt: 1, messages: [],
  }
  const stale = { ...original, title: 'Late write before replacement' }
  const restored = { ...original, title: 'Restored conversation', createdAt: 2, updatedAt: 2 }
  const edited = { ...restored, title: 'Edited after replacement', updatedAt: 3 }
  let records = new Map([[original.id, original]])
  let selection: string | null = original.id
  const failure = new Error('disk unavailable')
  let signalStarted!: () => void
  let finishDelete!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const pending = new Promise<void>(resolve => { finishDelete = resolve })
  const deleteRecord = jest.fn(async (id: string) => {
    if (laterDelete === 'fails') throw failure
    records.delete(id)
  }).mockImplementationOnce(async id => {
    signalStarted()
    await pending
    records.delete(id)
  })
  const saveRecord = jest.fn(async (conversation: Conversation) => { records.set(conversation.id, conversation) })
  const persistence: ConversationStorePersistencePort = {
    loadHistoryPage: async () => ({ rows: [...records.values()].map(({ id, title, updatedAt }) => ({ id, title, updatedAt, preview: '' })), hasMore: false }),
    loadRecord: async id => records.get(id),
    deleteRecord,
    async replaceRecords(conversations: readonly Conversation[]) {
      if (replacement === 'fails') throw failure
      records = new Map(conversations.map(conversation => [conversation.id, conversation]))
    },
    saveRecord,
    readActiveSelection: async () => selection,
    writeActiveSelection: async id => { selection = id },
  }

  bindConversationStorePersistence(persistence)
  try {
    const deletion = deleteConversationRecord(original.id)
    await started
    const beforeReplacement = saveConversationRecord(stale)
    const replacing = replaceConversationRecords(replacement === 'omits the ID' ? [] : [restored])
    const deletingAgain = laterDelete === 'none' ? Promise.resolve() : deleteConversationRecord(original.id)
    const results = Promise.allSettled([deletion, beforeReplacement, replacing, deletingAgain, saveConversationRecord(edited)])
    finishDelete()

    const success = { status: 'fulfilled', value: undefined }
    const rejected = { status: 'rejected', reason: failure }
    expect(await results).toEqual([
      success, success, replacement === 'fails' ? rejected : success,
      laterDelete === 'fails' ? rejected : success, success,
    ])
    expect(saveRecord.mock.calls).toEqual(permitsSave ? [[edited]] : [])
    expect(records.get(original.id)).toBe(permitsSave ? edited : undefined)
  } finally {
    finishDelete()
    releaseConversationStorePersistence(persistence)
  }
})
