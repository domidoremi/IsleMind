import { buildTavernContextPack } from '../domain/tavernContextPolicy'
import { filterTavernSnapshotForExport } from '../domain/tavernExportPolicy'
import { normalizeTavernSnapshot } from '../domain/tavernSnapshotPolicy'
import { applyTavernTurnWritebackProposal, buildTavernTurnWritebackProposal } from '../domain/tavernWritebackPolicy'
import type { TavernSnapshot } from '../domain/tavernContracts'
import {
  createChatWorkspaceReviewRuntime,
  type ChatWorkspacePrivateMemoryConfirmation,
  type ChatWorkspaceReviewScopeCompareAndSwapInput,
} from './chatWorkspaceReviewRuntime'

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

async function approveSnapshot(snapshot: TavernSnapshot, pendingWritebackId: string, confirmation?: ChatWorkspacePrivateMemoryConfirmation) {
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
    conversationId: 'chat', expected: { workspaceId: 'workspace', revision: 1 }, pendingWritebackId, confirmation,
  }, { signal: new AbortController().signal })
  expect(JSON.stringify(snapshot)).toBe(before)
  return { result, compareAndSwap }
}

function queueMemory(assistantOutput: string) {
  const snapshot = normalizeTavernSnapshot({ characters: [{ id: 'lin', name: 'Lin' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput }, 101)
  return applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 101).snapshot
}

function labeledMemory(field: string) {
  return ['Memory: I prefer tea.', 'Target character: lin', field].join('\n')
}

it.each([
  ['可见性：不可见'], ['可見性：不公開'], ['Visibility: not visible'], ['Visible: false'], ['公開範囲：非表示'],
  ['Visibility:'], ['Visibility: undecided'], ['Visibility: visible or private'],
  ['Visibility: visible; Privacy: private'], ['Visibility: private\nVisibility: visible'],
  ['Visibility: visible', '可见性：私密'], ['可见性：私密', 'Visibility: visible'],
])('keeps restricted memory private through review: %# %s', async (...fields) => {
  const queued = queueMemory(fields.map(labeledMemory).join('\n'))
  const pending = queued.pendingWritebacks[0]!
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'confirmation_required', operation: 'approve',
    confirmation: { revision: 1, privateMemoryCount: 1 } })
  expect(compareAndSwap).not.toHaveBeenCalled()
  expect(pending.relationshipMemoryCandidates).toMatchObject([{ characterId: 'lin', suggestedUserVisible: false }])
  expect(filterTavernSnapshotForExport(queued, { includePendingWritebacks: true }).pendingWritebacks
    .flatMap(item => item.relationshipMemoryCandidates)).toEqual([])

  if (result.status !== 'confirmation_required') throw new Error('Expected a private memory confirmation')
  const approved = await approveSnapshot(queued, pending.id, result.confirmation)
  expect(approved.result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  expect(approved.compareAndSwap).toHaveBeenCalledTimes(1)
  const saved = approved.compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.relationshipMemories).toMatchObject([{ characterId: 'lin', content: 'I prefer tea.', userVisible: false }])
  expect(buildTavernContextPack(saved).relationshipMemories).toEqual([])
  expect(filterTavernSnapshotForExport(saved).relationshipMemories).toEqual([])
})

it.each(['I prefer tea.\n可见性：不可见', 'Memory: I prefer tea.\nVisibility: not visible', 'I prefer tea in private.\nVisibility: public'])(
  'respects privacy when inferring a memory for the active character: %s', async output => {
    const queued = queueMemory(output)
    const { result, compareAndSwap } = await approveSnapshot(queued, queued.pendingWritebacks[0]!.id)
    expect(result).toMatchObject({ status: 'confirmation_required', confirmation: { privateMemoryCount: 1 } })
    expect(compareAndSwap).not.toHaveBeenCalled()
  },
)

it.each(['可见性：可见', 'Visibility: visible', '公開範囲：公開', ''])('preserves ordinary approval for a visible preference: %s', async field => {
  const queued = queueMemory(labeledMemory(field))
  const { result, compareAndSwap } = await approveSnapshot(queued, queued.pendingWritebacks[0]!.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  expect(compareAndSwap.mock.calls[0]![0].snapshot).toMatchObject({ relationshipMemories: [{ characterId: 'lin', userVisible: true }] })
})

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
  ['Character ID: a\nBoundaries: No spoilers', 'Aria', 'No spoilers'],
  ['Character: Aria\nAvoid phrases: Why?', 'Aria', 'Avoid phrase: Why?'],
  ['キャラクター：Aria\n制約：話を遮らない', 'Aria', '話を遮らない'],
  ['Character: Tao\nBoundaries: Ask first', 'Tao', 'Ask first'],
])('keeps a constraints-only character draft through review: %s', async (assistantOutput, name, constraint) => {
  const snapshot = normalizeTavernSnapshot({ characters: [{ id: 'a', name: 'Aria', background: 'Astronomer' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 102).snapshot
  const reopened = normalizeTavernSnapshot(JSON.parse(JSON.stringify(queued)), 103)
  expect(reopened.characters).toEqual(snapshot.characters)
  const pending = reopened.pendingWritebacks[0]
  expect(pending?.characterDraftProposal).toMatchObject({ name, constraints: [constraint] })
  const { result, compareAndSwap } = await approveSnapshot(reopened, pending!.id)
  expect(result).toMatchObject({ operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.characters.find(card => card.name === name)?.constraints).toEqual([constraint])
  expect(saved.characters.find(card => card.id === 'a')?.background).toBe('Astronomer')
  expect(saved.pendingWritebacks).toHaveLength(0)
})

it('keeps a constraints-only card edit pending alongside a private boundary until confirmed', async () => {
  const snapshot = normalizeTavernSnapshot({ characters: [{ id: 'a', name: 'Aria' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput: '角色 ID：a\n边界：不剧透' }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 102).snapshot
  const pending = queued.pendingWritebacks[0]!
  expect(pending.characterDraftProposal).toMatchObject({ characterId: 'a', constraints: ['不剧透'] })
  const first = await approveSnapshot(queued, pending.id)
  expect(first.compareAndSwap).not.toHaveBeenCalled()
  if (first.result.status !== 'confirmation_required') throw new Error('Expected a private memory confirmation')
  expect(first.result.confirmation.privateMemoryCount).toBe(1)
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id, first.result.confirmation)
  expect(result).toMatchObject({ operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.characters).toMatchObject([{ id: 'a', constraints: ['不剧透'] }])
  expect(saved.relationshipMemories).toMatchObject([{ characterId: 'a', kind: 'boundary' }])
  expect(saved.pendingWritebacks).toHaveLength(0)
})

it('ignores blank character constraints and tags without an actual edit', () => {
  const snapshot = normalizeTavernSnapshot({
    pendingWritebacks: [{
      id: 'empty', characterDraftProposal: { name: 'Aria', tags: ['conversation-shaped'], constraints: ['', '   '] },
    }],
  }, 100)
  expect(snapshot.pendingWritebacks).toHaveLength(0)
})

it.each([
  ['Character ID: a\nBoundaries: No spoilers', 'a', { background: 'Astronomer', constraints: ['No spoilers'] }],
  ['Character: Aria\nPersona: Calm', 'a', { background: 'Astronomer', persona: 'Calm' }],
  ['Character: Mira\nVoice: Warm', 'b', { background: 'Baker', speechStyle: 'Warm' }],
  ['Character ID: b\nVoice: Warm\nBackground: Pilot', 'b', { background: 'Pilot', speechStyle: 'Warm' }],
] as const)('keeps scene goals separate from character background updates: %s', async (assistantOutput, target, fields) => {
  const snapshot = normalizeTavernSnapshot({
    characters: [{ id: 'a', name: 'Aria', background: 'Astronomer' }, { id: 'b', name: 'Mira', background: 'Baker' }],
    scenes: [{ id: 'room', title: 'Room', activeCharacterIds: ['a'], narrativeGoal: 'Find a quiet bench' }],
  }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { sceneId: 'room', assistantOutput }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 102).snapshot
  const { compareAndSwap } = await approveSnapshot(queued, queued.pendingWritebacks[0]!.id)
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  const direct = applyTavernTurnWritebackProposal(snapshot, proposal, { commitCharacterDraft: true }, 102).snapshot
  for (const state of [saved, direct]) {
    expect(state.characters.find(card => card.id === target)).toMatchObject(fields)
    expect(state.scenes).toEqual(snapshot.scenes)
  }
})

const loreTargets = [
  { id: 'rule_a', title: 'Pier', priority: 80, content: 'Keep' },
  { id: 'Rule_A', title: 'Gate', priority: 10, content: 'Replace', keywords: ['key'], enabled: false },
]

function proposeLore(assistantOutput: string) {
  const snapshot = normalizeTavernSnapshot({ lorebook: loreTargets }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { assistantOutput }, 101)
  const applied = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 101)
  expect(applied.snapshot.lorebook).toEqual(snapshot.lorebook)
  const queued = normalizeTavernSnapshot(JSON.parse(JSON.stringify(applied.snapshot)), 102)
  return { snapshot, proposal, queued, pending: queued.pendingWritebacks[0]! }
}

it.each([
  'Lore ID: Rule_A\nLore: Updated',
  'Lore: Updated\nLorebook ID: Rule_A',
  'World info ID: Rule_A\n\nWorld info: Updated',
  'Lore: Updated; Lore  ID: Rule_A',
  '世界书 ID：Rule_A\n世界书：Updated',
  '世界書ID：Rule_A\n世界書：Updated',
  'ロアID：Rule_A\nロア：Updated',
  'Target lore: Gate\nLore: Updated',
])('applies only the intended lore update after reopening: %s', async input => {
  const { queued, pending } = proposeLore(input)
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.lorebook).toHaveLength(2)
  expect(saved.lorebook.find(entry => entry.id === 'Rule_A')).toMatchObject({
    title: 'Gate', content: 'Updated', priority: 10, keywords: ['key'], enabled: false, createdAt: 100,
  })
  expect(saved.lorebook.find(entry => entry.id === 'rule_a')).toEqual(queued.lorebook.find(entry => entry.id === 'rule_a'))
  expect(saved.pendingWritebacks).toHaveLength(0)
})

it.each([
  'Lore ID: Gate', 'Lore ID: RULE_A', 'Lore ID:', 'Lore ID: Rule_A\nLore ID: rule_a',
  'Target lore: Missing', 'Lore ID: Rule_A\nTarget lore: Pier',
])(
  'never redirects unresolved lore edits by the new title or creates a new entry: %s', async target => {
    const { snapshot, proposal, queued, pending } = proposeLore(target + '\nLore: Updated\nTitle: Pier')
    const direct = applyTavernTurnWritebackProposal(snapshot, proposal, { commitLorebookDraft: true }, 103)
    expect(direct.committedLorebookDraft).toBe(false)
    expect(direct.snapshot.lorebook).toEqual(snapshot.lorebook)
    const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
    expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
    expect(compareAndSwap).not.toHaveBeenCalled()
  },
)

it('keeps deleted lore pending instead of recreating or redirecting the edit', async () => {
  const { queued, pending } = proposeLore('Lore ID: Rule_A\nLore: Updated')
  const removed = normalizeTavernSnapshot({ ...queued, lorebook: queued.lorebook.filter(entry => entry.id !== 'Rule_A') }, 103)
  const { result, compareAndSwap } = await approveSnapshot(removed, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
  expect(compareAndSwap).not.toHaveBeenCalled()
})

it.each([
  'Lore ID: Rule_A\nLore: First\nLore ID: rule_a\nLore: Second',
  'Lore ID: Rule_A\nLore: First\nLore ID: rule_a\n\nTitle: Bridge\nLore: Second',
  'Lore: First\nLore ID: Rule_A\nLore: Second\nLore ID: rule_a',
])('keeps adjacent lore IDs with their own content when applying multiple edits: %s', input => {
  const { snapshot, proposal } = proposeLore(input)
  const { snapshot: saved } = applyTavernTurnWritebackProposal(snapshot, proposal, { commitLorebookDraft: true }, 103)
  expect(saved.lorebook).toHaveLength(2)
  expect(saved.lorebook.find(entry => entry.id === 'Rule_A')?.content).toBe('First')
  expect(saved.lorebook.find(entry => entry.id === 'rule_a')?.content).toBe('Second')
})

const sceneTargets = [
  { id: 'evening', title: 'Evening at the counter', location: 'Inn' },
  { id: 'moon_dock', title: 'Harbor', location: 'Pier' },
  { id: 'moon.dock', title: 'Moonlit dock', location: 'Dock' },
]

function queueSceneEdit(assistantOutput: string) {
  const snapshot = normalizeTavernSnapshot({ scenes: sceneTargets }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { sceneId: 'evening', assistantOutput }, 101)
  const applied = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 101)
  expect(applied.snapshot.scenes).toEqual(snapshot.scenes)
  const queued = normalizeTavernSnapshot(JSON.parse(JSON.stringify(applied.snapshot)), 102)
  return { queued, pending: queued.pendingWritebacks[0]! }
}

it.each([
  'Scene ID: moon.dock\nScene: After rain',
  'Scene  ID: moon.dock\n\nScene: After rain',
  '场景 ID：moon.dock\n场景：After rain',
  '場景ID：moon.dock\n場景：After rain',
  'シーンID：moon.dock\nシーン：After rain',
  'Scene: After rain\nScene ID: moon.dock',
  'Target scene: Moonlit dock\nScene: After rain',
])('updates only the specified scene after reopening: %s', async target => {
  const { queued, pending } = queueSceneEdit(target + '\nLocation: Harbor dock')
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.scenes.find(scene => scene.id === 'moon.dock')).toMatchObject({ title: 'After rain', location: 'Harbor dock' })
  expect(saved.scenes.filter(scene => scene.id !== 'moon.dock')).toEqual(queued.scenes.filter(scene => scene.id !== 'moon.dock'))
  expect(saved.pendingWritebacks).toHaveLength(0)
})

it.each(['Scene ID: Harbor', 'Scene ID: EVENING', 'Scene ID: moon.dock\nScene ID: evening'])(
  'keeps missing or conflicting scene IDs pending rather than changing the current scene: %s', async target => {
    const { queued, pending } = queueSceneEdit(target + '\nScene: After rain\nLocation: Harbor dock')
    expect(queued.pendingWritebacks).toHaveLength(1)
    expect(pending.sceneChangeProposal?.sceneId).toBeUndefined()
    expect(pending.sceneChangeProposal?.unresolvedSceneRef).toBeTruthy()
    const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
    expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
    expect(compareAndSwap).not.toHaveBeenCalled()
  },
)

it('does not treat an empty scene ID as permission to edit the active scene', async () => {
  const { queued, pending } = queueSceneEdit('Scene: After rain\nScene ID:')
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'still_pending', changed: false })
  expect(compareAndSwap).not.toHaveBeenCalled()
})

it('keeps adjacent scene targets paired with their own titles for direct approval', () => {
  const snapshot = normalizeTavernSnapshot({ scenes: sceneTargets }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, {
    sceneId: 'evening',
    assistantOutput: 'Scene ID: moon.dock\nScene: Rain\nScene ID: moon_dock\nScene: Mist',
  }, 101)
  const saved = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSceneChange: true }, 102).snapshot
  expect(saved.scenes.find(scene => scene.id === 'evening')).toEqual(snapshot.scenes.find(scene => scene.id === 'evening'))
  expect(saved.scenes.find(scene => scene.id === 'moon.dock')?.title).toBe('Rain')
  expect(saved.scenes.find(scene => scene.id === 'moon_dock')?.title).toBe('Mist')
})

function sceneWithCast(characters: { id: string; name: string }[], cast: string, order = cast) {
  const snapshot = normalizeTavernSnapshot({ characters, scenes: [{ id: 'room', title: 'Room' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, {
    sceneId: 'room', assistantOutput: 'Scene: Room\nCast: ' + cast + '\nSpeaking order: ' + order,
  }, 101)
  const queued = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSummary: true }, 102).snapshot
  return { snapshot, proposal, queued: normalizeTavernSnapshot(JSON.parse(JSON.stringify(queued)), 103) }
}

it.each([
  ['Cast_A', 'cast_a', 'Aria, Mira, Aria', 'Mira -> Aria', false],
  ['Cast_A', 'cast_a', 'Aria (Cast_A), Mira (cast_a)', 'Mira (cast_a) → Aria (Cast_A)', true],
  ['cast.a', 'cast_a', 'cast.a, cast_a', 'cast_a > cast.a', false],
  ['unit/sub', 'unit,sub', 'Aria, Mira', 'Mira (unit,sub) -> Aria (unit/sub)', true],
] as const)('preserves scene cast and speaking order for %s / %s from %s', async (first, second, cast, order, reversed) => {
  const cards = [{ id: first, name: 'Aria' }, { id: second, name: 'Mira' }, { id: 'unit', name: 'X' }, { id: 'sub', name: 'Y' }]
  const { snapshot, proposal, queued } = sceneWithCast(reversed ? cards.reverse() : cards, cast, order)
  const expected = { activeCharacterIds: [first, second], speakingOrder: [second, first] }
  expect(proposal.sceneChangeProposal).toMatchObject(expected)
  const pending = queued.pendingWritebacks[0]!
  expect(pending.sceneChangeProposal).toMatchObject(expected)
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ status: 'updated', operation: 'approved', changed: true })
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  const direct = applyTavernTurnWritebackProposal(snapshot, proposal, { commitSceneChange: true }, 104).snapshot
  for (const state of [saved, direct]) {
    expect(state.scenes[0]).toMatchObject(expected)
    const prompt = buildTavernContextPack(state, { sceneId: 'room' }).promptSections.join('\n')
    expect(prompt).toContain(`Active characters: Aria (${first}), Mira (${second})`)
    expect(prompt).toContain(`Speaking order: Mira (${second}) -> Aria (${first})`)
  }
})

it('keeps a missing annotated scene cast ID pending instead of using a similar ID or the name', async () => {
  const { snapshot, proposal, queued } = sceneWithCast([{ id: 'cast_a', name: 'Aria' }], 'Aria (Cast_A)')
  expect(applyTavernTurnWritebackProposal(snapshot, proposal, { commitSceneChange: true }, 103).committedSceneChange).toBe(false)
  const pending = queued.pendingWritebacks[0]!
  expect(pending.sceneChangeProposal?.unresolvedCharacterRefs).toEqual(['Aria (Cast_A)'])
  const { result, compareAndSwap } = await approveSnapshot(queued, pending.id)
  expect(result).toMatchObject({ operation: 'still_pending', changed: false })
  expect(compareAndSwap).not.toHaveBeenCalled()
})

it('keeps a deleted scene cast ID bound across review retries even if another card uses it as a name', async () => {
  const { queued } = sceneWithCast([{ id: 'Cast_A', name: 'Aria' }], 'Aria')
  const removed = normalizeTavernSnapshot({ ...queued, characters: [{ id: 'other', name: 'Cast_A' }] }, 104)
  const pendingId = removed.pendingWritebacks[0]!.id
  const first = await approveSnapshot(removed, pendingId)
  expect(first.result).toMatchObject({ operation: 'still_pending', changed: true })
  const pending = normalizeTavernSnapshot(first.compareAndSwap.mock.calls[0]![0].snapshot, 105)
  expect(pending.pendingWritebacks[0]?.sceneChangeProposal?.unresolvedCharacterRefs).toEqual(['Cast_A'])
  const retry = await approveSnapshot(pending, pendingId)
  expect(retry.result).toMatchObject({ operation: 'still_pending', changed: false })
  expect(retry.compareAndSwap).not.toHaveBeenCalled()
  const restored = normalizeTavernSnapshot({ ...pending, characters: [...pending.characters, { id: 'Cast_A', name: 'Renamed' }] }, 106)
  const confirmed = await approveSnapshot(restored, pendingId)
  const saved = confirmed.compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.scenes[0]).toMatchObject({ activeCharacterIds: ['Cast_A'], speakingOrder: ['Cast_A'] })
})

it('restores delayed scene cast names in their original positions after partial review', async () => {
  const { queued } = sceneWithCast([{ id: 'aria', name: 'Aria' }], 'Mira, Aria, Sol', 'Sol -> Mira -> Aria')
  const pendingId = queued.pendingWritebacks[0]!.id
  const partial = normalizeTavernSnapshot({ ...queued, characters: [...queued.characters, { id: 'sol', name: 'Sol' }] }, 104)
  const first = await approveSnapshot(partial, pendingId)
  expect(first.result).toMatchObject({ operation: 'still_pending', changed: true })
  const remaining = normalizeTavernSnapshot(first.compareAndSwap.mock.calls[0]![0].snapshot, 105)
  expect(remaining.pendingWritebacks[0]?.sceneChangeProposal?.unresolvedSpeakingOrderRefs).toEqual(['Mira'])
  const ready = normalizeTavernSnapshot({ ...remaining, characters: [...remaining.characters, { id: 'mira', name: 'Mira' }] }, 106)
  const confirmed = await approveSnapshot(ready, pendingId)
  const saved = confirmed.compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.scenes[0]).toMatchObject({ activeCharacterIds: ['mira', 'aria', 'sol'], speakingOrder: ['sol', 'mira', 'aria'] })
})

it.each(['unresolvedCharacterRefs', 'unresolvedSpeakingOrderRefs'] as const)('retains a scene cast change containing only %s', async field => {
  const snapshot = normalizeTavernSnapshot({
    scenes: [{ id: 'room', title: 'Room' }],
    pendingWritebacks: [{ id: 'pending', sceneChangeProposal: { sceneId: 'room', [field]: ['Aria'] } }],
  }, 100)
  expect(snapshot.pendingWritebacks[0]?.sceneChangeProposal?.[field]).toEqual(['Aria'])
  const blocked = await approveSnapshot(snapshot, 'pending')
  expect(blocked.result).toMatchObject({ operation: 'still_pending', changed: false })
  const ready = normalizeTavernSnapshot({ ...snapshot, characters: [{ id: 'aria', name: 'Aria' }] }, 101)
  const { compareAndSwap } = await approveSnapshot(ready, 'pending')
  const saved = compareAndSwap.mock.calls[0]![0].snapshot as TavernSnapshot
  expect(saved.scenes[0]?.speakingOrder).toEqual(['aria'])
})

it('never redirects a scene edit to a similar ID when the original scene is deleted before approval', async () => {
  const { queued, pending } = queueSceneEdit('Scene ID: moon.dock\nScene: After rain')
  const removed = normalizeTavernSnapshot({ ...queued, scenes: queued.scenes.filter(scene => scene.id !== 'moon.dock') }, 103)
  const { result, compareAndSwap } = await approveSnapshot(removed, pending.id)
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
