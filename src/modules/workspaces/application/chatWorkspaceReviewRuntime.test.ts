import { buildTavernContextPack } from '../domain/tavernContextPolicy'
import { normalizeTavernSnapshot } from '../domain/tavernSnapshotPolicy'
import { applyTavernTurnWritebackProposal, buildTavernTurnWritebackProposal } from '../domain/tavernWritebackPolicy'
import type { TavernSnapshot } from '../domain/tavernContracts'
import { createChatWorkspaceReviewRuntime, type ChatWorkspaceReviewScopeCompareAndSwapInput } from './chatWorkspaceReviewRuntime'

async function approve(draft: object) {
  const snapshot = normalizeTavernSnapshot({
    characters: Array.from({ length: 48 }, (_, i) => ({ id: 'c' + i, name: 'Card ' + i })),
    lorebook: Array.from({ length: 48 }, (_, i) => ({ id: 'l' + i, title: 'Entry ' + i, content: 'Lore ' + i })),
    scenes: Array.from({ length: 48 }, (_, i) => ({ id: 's' + i, title: 'Scene ' + i })),
    narrativeSummaries: Array.from({ length: 48 }, (_, i) => ({ id: 't' + i, summary: 'Turn ' + i, updatedAt: i + 1 })),
    pendingWritebacks: [{ id: 'pending', summaryDraft: { id: 'new-turn', summary: 'New' }, ...draft }],
  }, 100)
  return approveSnapshot(snapshot, 'pending')
}

async function approveSnapshot(snapshot: TavernSnapshot, pendingWritebackId: string) {
  const before = JSON.stringify(snapshot)
  const compareAndSwap = jest.fn(async (input: ChatWorkspaceReviewScopeCompareAndSwapInput) => ({
    status: 'applied' as const, conversationId: input.conversationId, workspaceId: input.workspaceId,
    repositoryRevision: 2, snapshot: input.snapshot,
  }))
  const runtime = createChatWorkspaceReviewRuntime({ now: () => 200, scopePort: {
    loadActiveScope: async conversationId => ({ status: 'ready', conversationId, workspaceId: 'workspace', repositoryRevision: 1, snapshot }),
    loadLinkedScope: jest.fn(), compareAndSwap,
  } })
  const result = await runtime.approvePendingWriteback({
    conversationId: 'chat', expected: { workspaceId: 'workspace', revision: 1 }, pendingWritebackId,
  }, { signal: new AbortController().signal })
  expect(JSON.stringify(snapshot)).toBe(before)
  return { result, compareAndSwap }
}

it.each([
  ['角色 ID：lin.b', 'lin.b', 'lin_b', false],
  ['Character ID: lin.b', 'lin.b', 'lin_b', true],
  ['キャラクターID：Lin', 'Lin', 'lin', false],
  ['Target character: lin.b', 'lin.b', 'lin_b', false],
  ['Character: Lin', 'speaker', 'lin', false],
] as const)('updates only the intended card for %s (target %s, other %s, reversed %s)', async (reference, target, other, reversed) => {
  const characters = [{ id: other, name: 'Other', persona: 'Original' }, { id: target, name: 'Lin' }]
  const snapshot = normalizeTavernSnapshot({ characters: reversed ? characters.reverse() : characters }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput: reference + '\n人设：沉着' }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 101).snapshot
  const pending = queued.pendingWritebacks[0]!
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.characters.find(card => card.id === target)).toMatchObject({ name: 'Lin', persona: '沉着' })
  expect(saved.characters.find(card => card.id === other)).toEqual(snapshot.characters.find(card => card.id === other))
  expect(saved.characters).toHaveLength(2)
  expect(saved.pendingWritebacks).toHaveLength(0)
  expect(pending.characterDraftProposal?.characterId).toBe(target)
})

it.each(['Character ID: lin.b', 'Character ID: lin.b\nCharacter: Lin', 'Character ID: lin_b\nTarget ID: another'])(
  'keeps a missing or conflicting character target pending instead of updating namesakes or adding a card: %s', async reference => {
    const snapshot = normalizeTavernSnapshot({ characters: [{ id: 'lin_b', name: 'Lin' }, { id: 'second', name: 'lin.b' }] }, 100)
    const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput: reference + '\nPersona: Calm' }, 101)
    const applied = applyTavernTurnWritebackProposal(snapshot, proposal, { commitCharacterDraft: true, commitSummary: true }, 101)
    expect(applied.committedCharacterDraft).toBe(false)
    expect(applied.snapshot.characters).toEqual(snapshot.characters)
    const pending = applied.snapshot.pendingWritebacks[0]!
    expect(pending.characterDraftProposal?.persona).toBe('Calm')
    const { result, compareAndSwap } = await approveSnapshot(applied.snapshot, pending.id)
    expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
    expect(compareAndSwap).not.toHaveBeenCalled()
  },
)

it('does not redirect an explicit card edit to a namesake after the targeted card disappears', async () => {
  const snapshot = normalizeTavernSnapshot({ characters: [{ id: 'first', name: 'Lin' }, { id: 'second', name: 'Lin' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput: 'Character ID: second\nPersona: Calm' }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 101).snapshot
  const reopened = normalizeTavernSnapshot({ ...queued, characters: queued.characters.slice(0, 1) }, 102)
  const { result, compareAndSwap } = await approveSnapshot(reopened, reopened.pendingWritebacks[0]!.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
  expect(compareAndSwap).not.toHaveBeenCalled()
})

it.each([
  ['character', { characterDraftProposal: { name: 'Lin', persona: 'Calm' } }],
  ['lorebook', { lorebookDraftProposal: { title: 'New entry', content: 'Lore' } }],
  ['scene', { sceneChangeProposal: { createNewScene: true, title: 'New scene', branchFromSceneId: 's1' } }],
] as const)('refuses the entire approval when adding a %s would evict another item', async (kind, draft) => {
  const { result, compareAndSwap } = await approve(draft)
  expect(result).toEqual({ status: 'capacity_reached', kind })
  expect(compareAndSwap).not.toHaveBeenCalled()
})

it('still updates existing targets and rolls the narrative history at capacity', async () => {
  const { result, compareAndSwap } = await approve({
    characterDraftProposal: { name: 'Card 1', persona: 'Updated' },
    lorebookDraftProposal: { title: 'Entry 1', content: 'Changed' },
    sceneChangeProposal: { sceneId: 's1', location: 'Forest' },
  })
  expect(result).toMatchObject({ status: 'updated', changed: true })
  expect(compareAndSwap).toHaveBeenCalledTimes(1)
  const next = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(next.pendingWritebacks).toHaveLength(0)
  expect(next.characters.find(item => item.id === 'c1')?.persona).toBe('Updated')
  expect(next.lorebook.find(item => item.id === 'l1')?.content).toBe('Changed')
  expect(next.scenes.find(item => item.id === 's1')?.location).toBe('Forest')
  expect(next.narrativeSummaries).toHaveLength(48)
  expect(next.narrativeSummaries[0]?.id).toBe('new-turn')
  expect(next.narrativeSummaries.some(item => item.id === 't0')).toBe(false)
})

it.each([
  { target: 'lin.b', other: 'lin_b', reversed: false },
  { target: 'lin.b', other: 'lin_b', reversed: true },
  { target: 'Lin', other: 'lin', reversed: false },
  { target: 'Lin', other: 'lin', reversed: true },
  { target: 'lin', other: 'mei', reversed: false },
])('keeps queued memory with $target, not $other (reversed: $reversed)', async ({ target, other, reversed }) => {
  const characters = [{ id: target, name: 'Speaker' }, { id: other, name: 'Listener' }]
  const snapshot = normalizeTavernSnapshot({
    characters: reversed ? characters.reverse() : characters,
    scenes: [
      { id: 'room', title: 'Room', activeCharacterIds: [target] },
      { id: 'garden', title: 'Garden', activeCharacterIds: [other] },
    ],
  }, 100)
  const context = buildTavernContextPack(snapshot, { sceneId: 'room' })
  const proposal = buildTavernTurnWritebackProposal(snapshot, {
    sceneId: context.scene?.id, characterIds: context.characters.map(character => character.id),
    userInput: 'I prefer tea.', assistantOutput: 'Okay.', assistantMessageId: 'reply',
  }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 101).snapshot
  const pending = queued.pendingWritebacks[0]!
  expect(pending.relationshipMemoryCandidates).toMatchObject([{ characterId: target, reviewStatus: 'new' }])

  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.pendingWritebacks).toHaveLength(0)
  expect(saved.relationshipMemories).toMatchObject([{ id: pending.relationshipMemoryCandidates[0]!.id, characterId: target }])
  expect(buildTavernContextPack(saved, { sceneId: 'room' }).relationshipMemories).toEqual(saved.relationshipMemories)
  expect(buildTavernContextPack(saved, { sceneId: 'garden' }).relationshipMemories).toHaveLength(0)
})

it.each([
  ['duplicate', 'I prefer tea.', 'I prefer tea.', 'lin'],
  ['conflict', 'I prefer fast scene changes.', 'I prefer slow scene changes.', 'lin'],
  ['new', 'I prefer tea.', 'I prefer tea.', 'mei'],
] as const)('rechecks queued memory against the latest approved state: %s', async (status, first, second, characterId) => {
  let snapshot = normalizeTavernSnapshot({ characters: [{ id: 'lin', name: 'Lin' }, { id: 'mei', name: 'Mei' }] }, 100)
  const queue = (userInput: string, character: string, now: number) => {
    const proposal = buildTavernTurnWritebackProposal(snapshot, {
      characterIds: [character], userInput, assistantOutput: 'Okay.', assistantMessageId: 'reply-' + now,
    }, now)
    expect(proposal.relationshipMemoryCandidates).toMatchObject([{ characterId: character, reviewStatus: 'new' }])
    snapshot = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, now).snapshot
    return snapshot.pendingWritebacks.find(item => item.sourceAssistantMessageId === 'reply-' + now)!
  }
  const earlier = queue(first, 'lin', 101)
  const later = queue(second, characterId, 102)
  let revision = 1
  const runtime = createChatWorkspaceReviewRuntime({ now: () => 200 + revision, scopePort: {
    loadActiveScope: async conversationId => ({ status: 'ready', conversationId, workspaceId: 'workspace', repositoryRevision: revision, snapshot }),
    loadLinkedScope: jest.fn(),
    compareAndSwap: async input => {
      expect(input.expectedRepositoryRevision).toBe(revision)
      snapshot = JSON.parse(JSON.stringify(input.snapshot))
      return { status: 'applied', conversationId: input.conversationId, workspaceId: input.workspaceId, repositoryRevision: ++revision, snapshot }
    },
  } })
  const approveItem = (id: string) => runtime.approvePendingWriteback({
    conversationId: 'chat', expected: { workspaceId: 'workspace', revision }, pendingWritebackId: id,
  }, { signal: new AbortController().signal })
  expect(await approveItem(earlier.id)).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  const saved = snapshot.relationshipMemories[0]!
  expect(saved).toMatchObject({ id: earlier.relationshipMemoryCandidates[0]!.id, characterId: 'lin' })
  const result = await approveItem(later.id)
  if (status === 'new') {
    expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
    expect(snapshot.relationshipMemories.map(memory => memory.characterId).sort()).toEqual(['lin', 'mei'])
    expect(snapshot.pendingWritebacks).toHaveLength(0)
    return
  }
  expect(snapshot.relationshipMemories).toEqual([saved])
  expect(snapshot.pendingWritebacks).toMatchObject([{ id: later.id, evidence: later.evidence }])
  expect(snapshot.pendingWritebacks[0]!.relationshipMemoryCandidates).toEqual([
    { ...later.relationshipMemoryCandidates[0], reviewStatus: status, relatedMemoryId: saved.id },
  ])
  expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: true,
    projection: { pendingWritebacks: [{ counts: {
      duplicateRelationshipMemoryCandidateCount: status === 'duplicate' ? 1 : 0,
      conflictingRelationshipMemoryCandidateCount: status === 'conflict' ? 1 : 0,
    } }] },
  })
  expect(await approveItem(later.id)).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
  expect(revision).toBe(3)
})
