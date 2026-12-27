import type { Conversation } from '../src/types/chatContracts'
import type { conversationPersistence } from '../src/bootstrap/conversationPersistence'
import type { ConversationStorePersistencePort } from '../src/modules/conversations'
import type { useChatStore } from '../src/store/chatStore'

type Chat = ReturnType<typeof useChatStore.getState>
type HistoryProjection = { conversationId: string; activeMessages: number; historyRows: number }
const historyId = /^stage9-history-v1-([a-f0-9]{32})-([1-9][0-9]{0,4})$/

// Capture only the already hydrated single-fixture projection. Never retain
// state, export message text, or scan the database on the startup clock.
export function captureStartupHistory(chat: Chat): HistoryProjection | undefined {
  if (!chat.currentId || !historyId.test(chat.currentId)
    || !chat.hasLoadedHistoryPage || chat.historyHasMore || chat.historyPageFailed || chat.isLoading
    || chat.historyRows.length !== 1 || chat.historyRows[0].id !== chat.currentId
    || chat.draftConversationIds.has(chat.currentId) || chat.conversations.length !== 1
    || chat.conversations[0].id !== chat.currentId) return
  return { conversationId: chat.currentId, activeMessages: chat.conversations[0].messages.length,
    historyRows: chat.historyRows.length }
}

function historyRecord(fixtureId: string, count: number): Conversation {
  const id = 'stage9-history-v1-' + fixtureId + '-' + count
  const createdAt = Date.UTC(2026, 0, 1)
  return { id, title: 'Offline history fixture', providerId: null, model: null, systemPrompt: '',
    temperature: 0.7, maxTokens: 128, createdAt, updatedAt: createdAt + count - 1,
    messages: Array.from({ length: count }, (_, index) => ({
      id: id + '-' + index, role: index % 2 ? 'assistant' : 'user', status: 'done', timestamp: createdAt + index,
      content: 'Offline sample ' + index + ' · 对话记录 · 日本語 · 😀',
    })) }
}

// Run outside the native interval. A matching ID and row count alone do not
// prove that the visible messages still belong to the synthetic fixture.
export function requireHydratedHistory(conversation: Conversation, label = 'Active history'): void {
  const match = historyId.exec(conversation.id)
  const count = Number(match?.[2])
  if (!match || count > 10_000 || conversation.messages.length !== count) throw new Error(label + ' fixture changed')
  const { sameConversationReplacementSnapshot, normalizeConversationGenerationPreferences, normalizeResponseLifecycle } =
    require('../src/modules/conversations') as typeof import('../src/modules/conversations')
  const expected = historyRecord(match[1], count)
  // Chat hydration materializes these fields on legacy records. Reconstruct
  // them on the expected copy rather than dropping fields from the live chat.
  if (conversation.generationParameterOverrides !== undefined) {
    expected.generationParameterOverrides = normalizeConversationGenerationPreferences(expected)
    for (const message of expected.messages) {
      if (message.role === 'assistant') message.responseLifecycle = normalizeResponseLifecycle(undefined, message.timestamp, message.status)
    }
  }
  if (!sameConversationReplacementSnapshot([conversation], [expected])) throw new Error(label + ' fixture changed')
}

export function requireStreamHistoryTail(conversation: Conversation): string {
  const tail = conversation.messages.at(-1)
  if (conversation.messages.length % 2 !== 0 || tail?.role !== 'assistant' || tail.status !== 'done') {
    throw new Error('Stream history requires an even fixture of 2-10000 messages ending in a completed assistant')
  }
  requireHydratedHistory(conversation, 'Stream history')
  return tail.id
}

/** Only the offline bench may mutate history, never a running Chat store.
 * The real app may verify its bootstrap after the timed presentation. */
export async function historyFixtureCommand(
  repository: Pick<typeof conversationPersistence, 'compareAndReplaceSnapshot' | 'loadReplacementSnapshot'>,
  selection: Pick<ConversationStorePersistencePort, 'readActiveSelection' | 'writeActiveSelection'>,
  action: 'seed' | 'inspect' | 'remove', input: Record<string, unknown>, startup?: HistoryProjection,
  assertForeground: () => void = () => {},
) {
  const { fixtureId, expectedMessages } = input
  if (typeof fixtureId !== 'string' || !/^[a-f0-9]{32}$/.test(fixtureId)
    || typeof expectedMessages !== 'number' || !Number.isSafeInteger(expectedMessages)
    || expectedMessages < 1 || expectedMessages > 10_000 || Object.keys(input).length !== 2) {
    throw new Error('History fixture needs a fresh 32-hex ID and 1-10000 messages')
  }
  const record = historyRecord(fixtureId, expectedMessages)
  const receipt = { schema: 'islemind.native-history-fixture.v1', nativeQualified: false, fixtureId, expectedMessages }
  const activeId = await selection.readActiveSelection()
  assertForeground()
  if (action === 'inspect') {
    if (activeId !== record.id || startup?.conversationId !== record.id || startup.activeMessages !== expectedMessages
      || startup.historyRows !== 1) throw new Error('Startup did not hydrate the expected history')
    const { sameConversationReplacementSnapshot } = require('../src/modules/conversations') as typeof import('../src/modules/conversations')
    const rows = await repository.loadReplacementSnapshot()
    if (!sameConversationReplacementSnapshot(rows, [record])) throw new Error('History fixture changed after startup')
    return { ...receipt, state: 'verified', conversationId: startup.conversationId, activeMessages: startup.activeMessages,
      historyRows: startup.historyRows, historyMessages: rows[0].messages.length }
  }
  // Recheck before the SQLite transaction commits, including when a slow
  // insert overlapped an AppState transition. Selection lives in AsyncStorage.
  async function checkMutation() {
    if (await selection.readActiveSelection() !== activeId) throw new Error('History selection changed during mutation')
    assertForeground()
  }
  if (action === 'seed') {
    if (activeId !== null || !await repository.compareAndReplaceSnapshot([record], [[]], checkMutation)) {
      throw new Error('History fixture requires empty history and no active selection')
    }
    return { ...receipt, state: 'seeded' }
  }
  // A process can exit after the SQLite commit but before selection cleanup.
  // Permit that exact retry, never deletion by conversation ID or prefix alone.
  if (action !== 'remove' || (activeId !== null && activeId !== record.id)
    || !await repository.compareAndReplaceSnapshot([], activeId === record.id ? [[record], []] : [[record]], checkMutation)) {
    throw new Error('History fixture or selection changed before removal')
  }
  if (activeId === record.id) {
    await checkMutation()
    await selection.writeActiveSelection(null)
  }
  return { ...receipt, state: 'removed' }
}
