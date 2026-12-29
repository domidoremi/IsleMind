import { approveTavernPendingRelationshipMemory, replaceTavernPendingRelationshipMemory } from './tavernReviewPolicy'
import { normalizeTavernSnapshot, upsertTavernCharacter } from './tavernSnapshotPolicy'
import { applyTavernTurnWritebackProposal, buildTavernTurnWritebackProposal } from './tavernWritebackPolicy'

const characters = [{ id: 'lin.b', name: 'Speaker' }, { id: 'lin_b', name: 'Listener' }]

it('keeps one labeled memory per exact character, including identical notes in a single reply', () => {
  const snapshot = normalizeTavernSnapshot({ characters }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, {
    assistantOutput: ['lin.b', 'lin_b', 'Speaker (lin.b)'].map(target =>
      `Memory: I prefer tea.\nTarget character: ${target}`).join('\n'),
  }, 101)
  expect(proposal.relationshipMemoryCandidates.map(item => item.characterId)).toEqual(['lin.b', 'lin_b'])
  const ids = proposal.relationshipMemoryCandidates.map(item => item.id)
  const result = applyTavernTurnWritebackProposal(snapshot, proposal, { commitRelationshipMemoryCandidateIds: ids }, 102)
  expect(result.committedRelationshipMemoryIds).toEqual(ids)
  expect(result.snapshot.relationshipMemories.map(item => item.characterId).sort()).toEqual(['lin.b', 'lin_b'])
})

it.each(['lin b', 'lin.b, lin_b', 'Speaker (missing-id)'])('does not pick one character for the unresolved single target %s', target => {
  const snapshot = normalizeTavernSnapshot({ characters: [...characters, { id: 'third', name: 'Lin B Lin B' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, {
    assistantOutput: `Memory: I prefer tea.\nTarget character: ${target}`,
  }, 101)
  const candidate = proposal.relationshipMemoryCandidates[0]!
  expect(candidate.characterId).toBeUndefined()
  expect(candidate.unresolvedCharacterRef).toBe(target)
  const result = applyTavernTurnWritebackProposal(snapshot, proposal, { commitRelationshipMemoryCandidateIds: [candidate.id] }, 102)
  expect(result.committedRelationshipMemoryIds).toEqual([])
  expect(result.pendingRelationshipMemoryCandidateIds).toEqual([candidate.id])
})

it('does not propose an implicit memory for someone outside the requested cast', () => {
  const snapshot = normalizeTavernSnapshot({
    characters, scenes: [{ id: 'room', title: 'Room', activeCharacterIds: ['left'] }],
  }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { sceneId: 'room', userInput: 'I prefer tea.' }, 101)
  expect(proposal.relationshipMemoryCandidates).toEqual([])
  expect(proposal.summaryDraft?.summary).toContain('I prefer tea.')
})

it('keeps a missing ID pending after a save and retry until that exact character returns', () => {
  const snapshot = normalizeTavernSnapshot({ characters: [{ id: 'lin_b', name: 'lin.b' }] }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, { userInput: 'I prefer tea.' }, 101)
  const candidate = { ...proposal.relationshipMemoryCandidates[0]!, characterId: 'lin.b' }
  const result = applyTavernTurnWritebackProposal(snapshot, { ...proposal, relationshipMemoryCandidates: [candidate] }, {
    commitSummary: true, commitRelationshipMemoryCandidateIds: [candidate.id],
  }, 102)
  expect(result.committedRelationshipMemoryIds).toEqual([])
  const reopened = normalizeTavernSnapshot(JSON.parse(JSON.stringify(result.snapshot)), 103)
  const pending = reopened.pendingWritebacks[0]!
  expect(pending.relationshipMemoryCandidates[0]!.characterId).toBeUndefined()
  expect(pending.relationshipMemoryCandidates[0]!.unresolvedCharacterRef).toBe('lin.b')
  const retried = approveTavernPendingRelationshipMemory(reopened, pending.id, candidate.id, 104)
  expect(retried.relationshipMemories).toHaveLength(0)
  expect(retried.pendingWritebacks).toHaveLength(1)
  const restored = upsertTavernCharacter(retried, { id: 'lin.b', name: 'Speaker' }, 105)
  const approved = approveTavernPendingRelationshipMemory(restored, pending.id, candidate.id, 106)
  expect(approved.relationshipMemories).toMatchObject([{ characterId: 'lin.b', id: candidate.id }])
  expect(approved.pendingWritebacks).toHaveLength(0)
})

it('does not treat an explicit ID as another character’s name', () => {
  const snapshot = normalizeTavernSnapshot({ characters }, 100)
  const proposal = buildTavernTurnWritebackProposal(snapshot, {
    assistantOutput: 'Memory: I prefer tea.\nCharacter ID: Speaker',
  }, 101)
  const candidate = proposal.relationshipMemoryCandidates[0]!
  expect(candidate.characterId).toBeUndefined()
  expect(candidate.unresolvedCharacterRef).toBe('Speaker')
  const result = applyTavernTurnWritebackProposal(snapshot, proposal, { commitRelationshipMemoryCandidateIds: [candidate.id] }, 102)
  expect(result.committedRelationshipMemoryIds).toEqual([])
})

it('prefers a valid bound ID to an outdated readable reference', () => {
  const snapshot = normalizeTavernSnapshot({
    characters,
    pendingWritebacks: [{ id: 'pending', relationshipMemoryCandidates: [{
      id: 'next', characterId: 'lin.b', unresolvedCharacterRef: 'Listener', content: 'I prefer tea.',
    }] }],
  }, 100)
  const approved = approveTavernPendingRelationshipMemory(snapshot, 'pending', 'next', 101)
  expect(approved.relationshipMemories).toMatchObject([{ characterId: 'lin.b' }])
})

it('does not replace another character’s memory when the reviewed link is stale', () => {
  const snapshot = normalizeTavernSnapshot({
    characters: [{ id: 'lin', name: 'Lin' }, { id: 'mei', name: 'Mei' }],
    relationshipMemories: [{ id: 'prior', characterId: 'mei', content: 'I prefer coffee.' }],
    pendingWritebacks: [{ id: 'pending', relationshipMemoryCandidates: [{
      id: 'next', characterId: 'lin', content: 'I prefer tea.', reviewStatus: 'conflict', relatedMemoryId: 'prior',
    }] }],
  }, 100)
  const next = replaceTavernPendingRelationshipMemory(snapshot, 'pending', 'next', 101)
  expect(next.relationshipMemories).toEqual(snapshot.relationshipMemories)
  expect(next.pendingWritebacks).toEqual(snapshot.pendingWritebacks)
})
