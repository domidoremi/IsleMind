const { mkdtempSync, rmdirSync, unlinkSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { lifecycleSqliteFixture } = require('./native-lifecycle-sqlite-fixture')
const { captureStartupHistory, historyFixtureCommand, requireHydratedHistory, requireStreamHistoryTail } = require('./native-history-fixture')
const { createSqliteConversationRepository } = require('../src/modules/conversations')
const { bindConversationStorePersistence, releaseConversationStorePersistence } =
  require('../src/presentation/features/conversations/conversationStorePersistenceCommand')

jest.mock('../src/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('../src/i18n/service', () => ({ st: key => key }))
jest.mock('../src/services/chatStreamLifecycle', () => ({ registerStreamStateCleaner() {} }))
jest.mock('../src/presentation/features/conversations/conversationMessageRuntimeBinding', () => ({}))
jest.mock('../src/presentation/features/conversations/plainChatProjection', () => ({}))
jest.mock('../src/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({}))
const { useChatStore } = require('../src/store/chatStore')

const input = { fixtureId: 'a'.repeat(32), expectedMessages: 1000 }

function fixture(filename) {
  const { native, provider } = lifecycleSqliteFixture(filename)
  let repository = createSqliteConversationRepository(provider), active = null
  const previous = useChatStore.getState()
  const port = {
    loadHistoryPage: value => repository.loadHistoryPage(value),
    loadRecord: id => repository.loadRecord(id),
    readActiveSelection: async () => active,
    writeActiveSelection: jest.fn(async id => { active = id }),
  }
  bindConversationStorePersistence(port)
  return { native, port, get repository() { return repository },
    command: (action, identity = input, startup) => historyFixtureCommand(repository, port, action, identity, startup),
    reopen() {
      native.close()
      native.open()
      repository = createSqliteConversationRepository(provider)
      useChatStore.setState(previous, true)
    },
    close() {
      releaseConversationStorePersistence(port)
      useChatStore.setState(previous, true)
      if (native.isOpen) native.close()
    } }
}

test('file SQLite reopen and real Chat hydration verify 1000 messages without exporting chat text', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'islemind-history-'))
  const file = join(directory, 'fixture.db'), f = fixture(file)
  try {
    expect(await f.command('seed')).toMatchObject({ state: 'seeded', nativeQualified: false })
    expect(await f.port.readActiveSelection()).toBeNull()
    f.reopen()
    await useChatStore.getState().load()
    const startup = captureStartupHistory(useChatStore.getState())
    expect(startup).toEqual({ conversationId: 'stage9-history-v1-' + input.fixtureId + '-1000', activeMessages: 1000, historyRows: 1 })
    expect(requireStreamHistoryTail(useChatStore.getState().conversations[0])).toBe(startup.conversationId + '-999')
    expect(await f.command('inspect', input, startup)).toEqual({ schema: 'islemind.native-history-fixture.v1',
      ...input, ...startup, nativeQualified: false, historyMessages: 1000, state: 'verified' })
    f.reopen()
    expect(await f.command('remove')).toMatchObject({ state: 'removed' })
    expect(await f.port.readActiveSelection()).toBeNull()
    expect(await f.repository.loadReplacementSnapshot()).toEqual([])
  } finally { f.close(); unlinkSync(file); rmdirSync(directory) }
})

test.each([1, 3])('startup and Usage accept %i hydrated messages without requiring an assistant tail', async expectedMessages => {
  const f = fixture()
  try {
    await f.command('seed', { ...input, expectedMessages })
    await useChatStore.getState().load()
    const chat = useChatStore.getState().conversations[0]
    expect(() => requireHydratedHistory(chat)).not.toThrow()
    expect(() => requireStreamHistoryTail(chat)).toThrow(/even fixture/)
  } finally { f.close() }
})

test.each([2, 10_000])('stream tail accepts %i messages without modifying the raw or hydrated fixture', async expectedMessages => {
  const f = fixture()
  try {
    await f.command('seed', { ...input, expectedMessages })
    const [raw] = await f.repository.loadReplacementSnapshot()
    await useChatStore.getState().load()
    const hydrated = useChatStore.getState().conversations[0]
    expect(hydrated.generationParameterOverrides).toEqual({ temperature: true, maxTokens: true })
    expect(hydrated.messages[1].responseLifecycle.stage).toBe('completed')
    for (const chat of [raw, hydrated]) {
      const before = JSON.stringify(chat)
      expect(requireStreamHistoryTail(chat)).toBe(raw.id + '-' + (expectedMessages - 1))
      expect(JSON.stringify(chat)).toBe(before)
    }
  } finally { f.close() }
})

test.each([
  ['invalid fixture ID', chat => { chat.id = chat.id.replace(input.fixtureId, 'g'.repeat(32)) }],
  ['count outside fixture range', chat => { chat.id = chat.id.replace(/-4$/, '-10002') }],
  ['noncanonical count', chat => { chat.id = chat.id.replace(/-4$/, '-04') }],
  ['truncated list', chat => { chat.messages.splice(0, 2) }],
  ['edited earlier message', chat => { chat.messages[0].content += '!' }],
  ['changed order', chat => { [chat.messages[0], chat.messages[2]] = [chat.messages[2], chat.messages[0]] }],
  ['changed tail ID', chat => { chat.messages.at(-1).id += '-other' }],
  ['user tail', chat => { chat.messages.at(-1).role = 'user' }],
  ['streaming tail', chat => { chat.messages.at(-1).status = 'streaming' }],
  ['extra content', chat => { chat.messages[1].responseText = 'other' }],
  ['changed lifecycle', chat => { chat.messages[1].responseLifecycle.stage = 'waiting' }],
  ['changed preferences', chat => { chat.generationParameterOverrides.temperature = false }],
])('rejects a changed in-memory stream fixture: %s', async (_fault, change) => {
  const f = fixture()
  try {
    const identity = { ...input, expectedMessages: 4 }
    await f.command('seed', identity)
    await useChatStore.getState().load()
    const state = useChatStore.getState(), startup = captureStartupHistory(state)
    const chat = JSON.parse(JSON.stringify(state.conversations[0]))
    change(chat)
    expect(() => requireHydratedHistory(chat)).toThrow(/history fixture changed/)
    expect(() => requireStreamHistoryTail(chat)).toThrow(/Stream history/)
    expect(await f.command('inspect', identity, startup)).toMatchObject({ state: 'verified' })
  } finally { f.close() }
})

test('the three hydrated messages in a two-chat history are not proof of the ten persisted messages', async () => {
  const f = fixture(), identity = { ...input, expectedMessages: 3 }
  try {
    await f.command('seed', identity)
    const [chat] = await f.repository.loadReplacementSnapshot()
    await f.repository.save({ ...chat, id: 'other', updatedAt: chat.updatedAt + 1,
      messages: Array.from({ length: 7 }, (_, i) => ({ ...chat.messages[0], id: 'other-' + i })) })
    await f.port.writeActiveSelection(chat.id)
    await useChatStore.getState().load()
    const state = useChatStore.getState()
    expect(state.historyRows).toHaveLength(2)
    expect(state.currentId).toBe(chat.id)
    expect(state.conversations[0].messages).toHaveLength(3)
    expect(() => requireStreamHistoryTail(state.conversations[0])).toThrow(/even fixture/)
    expect(captureStartupHistory(state)).toBeUndefined()
    await expect(f.command('inspect', identity, { conversationId: chat.id, activeMessages: 3, historyRows: 1 })).rejects.toThrow(/changed/)
    await expect(f.command('remove', identity)).rejects.toThrow(/changed/)
    expect((await f.repository.loadReplacementSnapshot()).flatMap(chat => chat.messages)).toHaveLength(10)
  } finally { f.close() }
})

test.each(['edited', 'missing', 'selection'])('rejects %s history and never clears unrelated state', async change => {
  const f = fixture(), identity = { ...input, expectedMessages: 4 }
  try {
    await f.command('seed', identity)
    await useChatStore.getState().load()
    const startup = captureStartupHistory(useChatStore.getState())
    if (change === 'edited') {
      const [chat] = await f.repository.loadReplacementSnapshot()
      chat.messages[1].content = 'changed'
      await f.repository.save(chat)
    } else if (change === 'missing') f.native.exec('DELETE FROM conversation_message_records WHERE ordinal = 2')
    else await f.port.writeActiveSelection('other')
    const selected = await f.port.readActiveSelection()
    const rows = () => f.native.prepare('SELECT * FROM conversation_message_records ORDER BY ordinal').all()
    const before = rows()
    await expect(f.command('inspect', identity, startup)).rejects.toThrow()
    await expect(f.command('remove', identity)).rejects.toThrow()
    await expect(f.command('seed', identity)).rejects.toThrow()
    expect(rows()).toEqual(before)
    expect(await f.port.readActiveSelection()).toBe(selected)
  } finally { f.close() }
})

test.each(['seed', 'remove'])('an interrupted %s rolls back the actual SQLite transaction', async action => {
  const f = fixture(), identity = { ...input, expectedMessages: 3 }
  try {
    if (action === 'remove') {
      await f.command('seed', identity)
      await useChatStore.getState().load()
    }
    const before = await f.repository.loadReplacementSnapshot(), active = await f.port.readActiveSelection()
    const check = () => {
      const { total } = f.native.prepare('SELECT count(*) AS total FROM conversation_message_records').get()
      if (total === (action === 'seed' ? 3 : 0)) throw new Error('App left the foreground')
    }
    await expect(historyFixtureCommand(f.repository, f.port, action, identity, undefined, check)).rejects.toThrow(/foreground/)
    expect(await f.repository.loadReplacementSnapshot()).toEqual(before)
    expect(await f.port.readActiveSelection()).toBe(active)
  } finally { f.close() }
})

test('cleanup can recover a lost selection write but never clears a different selection', async () => {
  const f = fixture(), identity = { ...input, expectedMessages: 1 }
  try {
    await f.command('seed', identity)
    await expect(f.command('seed', input)).rejects.toThrow(/empty/)
    await useChatStore.getState().load()
    f.port.writeActiveSelection.mockRejectedValueOnce(new Error('Synthetic interrupted selection cleanup'))
    await expect(f.command('remove', identity)).rejects.toThrow(/interrupted/)
    expect(await f.repository.loadReplacementSnapshot()).toEqual([])
    await expect(f.command('remove', input)).rejects.toThrow(/changed/)
    await f.command('remove', identity)
    expect(await f.port.readActiveSelection()).toBeNull()
  } finally { f.close() }
})

test.each([{ expectedMessages: 0 }, { expectedMessages: 1.5 }, { expectedMessages: 10001 }, { fixtureId: 'other' }, { messages: [] }])(
  'invalid input never reads or writes storage: %p', async patch => {
    await expect(historyFixtureCommand({}, {}, 'seed', { ...input, ...patch })).rejects.toThrow(/1-10000/)
  },
)
