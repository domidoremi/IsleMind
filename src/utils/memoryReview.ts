import type { MemoryItem, MemorySourceKind } from '@/types/contextContracts'
export const MEMORY_REVIEW_LOW_CONFIDENCE_THRESHOLD = 0.7

export type MemoryReviewQueueFocus = 'all' | MemorySourceKind | 'lowConfidence'

export interface MemoryReviewSummary {
  pendingCount: number
  modelCount: number
  deterministicCount: number
  manualCount: number
  importedCount: number
  legacyCount: number
  lowConfidenceCount: number
  averageConfidence?: number
}

export function buildMemoryReviewSummary(
  memories: MemoryItem[],
  lowConfidenceThreshold = MEMORY_REVIEW_LOW_CONFIDENCE_THRESHOLD
): MemoryReviewSummary {
  const summary: MemoryReviewSummary = {
    pendingCount: 0, modelCount: 0, deterministicCount: 0, manualCount: 0,
    importedCount: 0, legacyCount: 0, lowConfidenceCount: 0, averageConfidence: undefined,
  }
  let confidenceTotal = 0
  let confidenceCount = 0
  memories.forEach((memory) => {
    if (memory.status !== 'pending') return
    summary.pendingCount++
    const { sourceKind, confidence } = memory
    if (sourceKind === 'model') summary.modelCount++
    else if (sourceKind === 'deterministic') summary.deterministicCount++
    else if (sourceKind === 'manual') summary.manualCount++
    else if (sourceKind === 'imported') summary.importedCount++
    else if (sourceKind === 'legacy' || !sourceKind) summary.legacyCount++
    if (typeof confidence === 'number') {
      confidenceTotal += confidence
      confidenceCount++
      if (confidence < lowConfidenceThreshold) summary.lowConfidenceCount++
    }
  })
  if (confidenceCount) summary.averageConfidence = confidenceTotal / confidenceCount
  return summary
}

export function filterPendingMemoriesForReview<Memory extends MemoryItem>(
  memories: Memory[],
  focus: MemoryReviewQueueFocus = 'all',
  lowConfidenceThreshold = MEMORY_REVIEW_LOW_CONFIDENCE_THRESHOLD
): Memory[] {
  const pendingMemories = memories.filter((memory) => memory.status === 'pending')
  if (focus === 'all') return pendingMemories
  if (focus === 'lowConfidence') {
    return pendingMemories.filter((memory) => typeof memory.confidence === 'number' && memory.confidence < lowConfidenceThreshold)
  }
  if (focus === 'legacy') {
    return pendingMemories.filter((memory) => memory.sourceKind === 'legacy' || !memory.sourceKind)
  }
  return pendingMemories.filter((memory) => memory.sourceKind === focus)
}
