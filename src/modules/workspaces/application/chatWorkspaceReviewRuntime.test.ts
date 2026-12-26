import { normalizeTavernSnapshot } from '../domain/tavernSnapshotPolicy'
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
    conversationId: 'chat', expected: { workspaceId: 'workspace', revision: 1 }, pendingWritebackId: 'pending',
  }, { signal: new AbortController().signal })
  expect(JSON.stringify(snapshot)).toBe(before)
  return { result, compareAndSwap }
}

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
