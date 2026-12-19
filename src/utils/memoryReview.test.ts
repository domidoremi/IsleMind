import type { MemoryItem } from '@/types/contextContracts'
import { buildMemoryReviewSummary, filterPendingMemoriesForReview } from './memoryReview'

function memory(id: string, values: Partial<MemoryItem> = {}): MemoryItem {
  return { id, content: id, status: 'pending', createdAt: 0, updatedAt: 0, ...values }
}

const emptySummary = {
  pendingCount: 0, modelCount: 0, deterministicCount: 0, manualCount: 0,
  importedCount: 0, legacyCount: 0, lowConfidenceCount: 0, averageConfidence: undefined,
}

it('returns an empty summary when there are no pending memories', () => {
  expect(buildMemoryReviewSummary([])).toEqual(emptySummary)
  expect(buildMemoryReviewSummary([
    memory('accepted', { status: 'active', sourceKind: 'model', confidence: 0.1 }),
    memory('rejected', { status: 'disabled', sourceKind: 'manual', confidence: 0 }),
  ])).toEqual(emptySummary)
})

it('counts every pending source and includes only known confidence values in the average', () => {
  const values = [
    memory('model', { sourceKind: 'model', confidence: 0.2 }),
    memory('deterministic', { sourceKind: 'deterministic', confidence: 0.8 }),
    memory('manual', { sourceKind: 'manual' }),
    memory('imported', { sourceKind: 'imported', confidence: 0.6 }),
    memory('legacy', { sourceKind: 'legacy', confidence: 1 }),
    memory('unspecified', { confidence: 0 }),
    memory('accepted', { status: 'active', sourceKind: 'model', confidence: 1 }),
    memory('rejected', { status: 'disabled', sourceKind: 'manual', confidence: 0 }),
  ]
  const summary = buildMemoryReviewSummary(values)
  expect(summary).toEqual({
    pendingCount: 6, modelCount: 1, deterministicCount: 1, manualCount: 1,
    importedCount: 1, legacyCount: 2, lowConfidenceCount: 3, averageConfidence: expect.closeTo(0.52),
  })
  const queues = { model: 'modelCount', deterministic: 'deterministicCount', manual: 'manualCount',
    imported: 'importedCount', legacy: 'legacyCount', lowConfidence: 'lowConfidenceCount' } as const
  for (const focus of Object.keys(queues) as Array<keyof typeof queues>) {
    expect(filterPendingMemoriesForReview(values, focus)).toHaveLength(summary[queues[focus]])
  }
})

it('keeps the default low-confidence cutoff exclusive', () => {
  const values = [0.6, 0.7, 0.8].map((confidence, index) => memory(String(index), { confidence }))
  expect(buildMemoryReviewSummary(values).lowConfidenceCount).toBe(1)
})

it.each([
  { threshold: 0, count: 0 },
  { threshold: 0.7, count: 1 },
  { threshold: 0.8, count: 2 },
  { threshold: 1, count: 3 },
])('applies a custom low-confidence cutoff of $threshold without changing the average', ({ threshold, count }) => {
  const values = [0.6, 0.7, 0.8].map((confidence, index) => memory(String(index), { confidence }))
  const summary = buildMemoryReviewSummary(values, threshold)
  expect(summary.lowConfidenceCount).toBe(count)
  expect(summary.averageConfidence).toBeCloseTo(0.7)
  expect(filterPendingMemoriesForReview(values, 'lowConfidence', threshold)).toHaveLength(count)
})

it('distinguishes an unknown confidence from zero confidence', () => {
  expect(buildMemoryReviewSummary([memory('unknown')])).toEqual({ ...emptySummary, pendingCount: 1, legacyCount: 1 })
  expect(buildMemoryReviewSummary([memory('zero', { confidence: 0 }), memory('unknown')])).toEqual({
    ...emptySummary, pendingCount: 2, legacyCount: 2, lowConfidenceCount: 1, averageConfidence: 0,
  })
})

it('does not modify the input list or its memories', () => {
  const values = [memory('second', { sourceKind: 'model', confidence: 0.4 }), memory('first')]
  values.forEach(Object.freeze)
  Object.freeze(values)
  expect(buildMemoryReviewSummary(values).pendingCount).toBe(2)
  expect(values.map(value => value.id)).toEqual(['second', 'first'])
})
