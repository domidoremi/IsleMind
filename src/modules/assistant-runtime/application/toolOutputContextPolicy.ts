import { formatToolBlocks, sha256Hex, type ToolContentBlock } from '@/core'
import {
  CONTEXT_ARTIFACT_POINTER_SCHEMA,
  type ContextArtifactAuthority,
  type ContextArtifactPointer,
  type ContextArtifactPolicy,
} from './contextArtifactPolicy'
import { sliceContextTextPrefix } from './contextTextPrefix'

export interface ToolOutputContextOptions {
  readonly conversationId?: string
  readonly sourceMessageId?: string
  readonly authority?: ContextArtifactAuthority
}

export interface ToolOutputContextResult {
  readonly blocks: ToolContentBlock[]
  readonly artifactPointers: readonly ContextArtifactPointer[]
  readonly deduplicatedBlockCount: number
}

export interface ToolOutputContextPolicy {
  truncate(
    blocks: readonly ToolContentBlock[],
    tokenBudget?: number,
    options?: ToolOutputContextOptions,
  ): ToolOutputContextResult
}

/**
 * Shrinks normalized tool observations into a bounded view. Exact duplicate
 * blocks (including provenance) are removed. Session artifacts may truncate,
 * expire or be evicted; they are not durable task state or model read tools.
 */
export function createToolOutputContextPolicy(dependencies: {
  readonly artifacts: Pick<
    ContextArtifactPolicy,
    'createContextArtifact' | 'materializeContextPointer'
  >
  readonly estimateTextTokens: (text: string) => number
  readonly outputTruncatedLabel: () => string
}): ToolOutputContextPolicy {
  function truncate(
    blocks: readonly ToolContentBlock[],
    tokenBudget = 1200,
    options: ToolOutputContextOptions = {},
  ): ToolOutputContextResult {
    const copiedBlocks = blocks.map((block) => ({ ...block }))
    const visibleBlocks = deduplicateToolBlocks(copiedBlocks)
    const normalizedTokenBudget = Math.max(
      128,
      Number.isFinite(tokenBudget) && tokenBudget > 0
        ? Math.floor(tokenBudget)
        : 1200,
    )
    const requiresTruncation = dependencies.estimateTextTokens(formatToolBlocks(visibleBlocks)) > normalizedTokenBudget
    if (!requiresTruncation) {
      return { blocks: visibleBlocks, artifactPointers: [], deduplicatedBlockCount: copiedBlocks.length - visibleBlocks.length }
    }
    const originalText = copiedBlocks
      .flatMap((block) => {
        if (block.type === 'text' && block.text) return [block.text]
        if (block.type === 'resource' && (block.uri || block.text)) {
          return [[block.uri, block.text].filter(Boolean).join('\n')]
        }
        return []
      })
      .join('\n\n')
    const pointer = originalText && options.conversationId?.trim()
      ? dependencies.artifacts.createContextArtifact({
          conversationId: options.conversationId,
          sourceMessageId: options.sourceMessageId,
          authority: options.authority ?? 'permissioned-tool',
          content: originalText,
          previewChars: 96,
        })
      : undefined
    const truncatedLabel = dependencies.outputTruncatedLabel()
    let marker: ToolContentBlock = pointer
      ? { type: 'resource', uri: pointer.uri, name: CONTEXT_ARTIFACT_POINTER_SCHEMA,
          text: dependencies.artifacts.materializeContextPointer(pointer) }
      : { type: 'text', text: truncatedLabel }
    const tokens = (blocks: readonly ToolContentBlock[]) => dependencies.estimateTextTokens(formatToolBlocks(blocks))
    if (tokens([marker]) > normalizedTokenBudget) {
      marker = { type: 'text', text: truncateTextToFit(truncatedLabel, text => dependencies.estimateTextTokens(text) <= normalizedTokenBudget) }
    }
    const truncated: ToolContentBlock[] = []
    const fits = (block: ToolContentBlock) => tokens([...truncated, block, marker]) <= normalizedTokenBudget
    for (const block of visibleBlocks) {
      if (fits(block)) {
        truncated.push(block)
        continue
      }
      if ((block.type !== 'text' && block.type !== 'resource') || !block.text) continue
      // Resource identities stay complete; only their body can be shortened.
      if (!fits({ ...block, text: '' })) continue
      const text = truncateTextToFit(block.text, text => fits({ ...block, text }))
      if (text || block.uri) truncated.push({ ...block, text })
    }
    truncated.push(marker)
    return {
      blocks: truncated,
      artifactPointers: pointer ? [pointer] : [],
      deduplicatedBlockCount: Math.max(0, copiedBlocks.length - visibleBlocks.length),
    }
  }

  return { truncate }
}

function truncateTextToFit(
  text: string,
  fits: (text: string) => boolean,
): string {
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(sliceContextTextPrefix(text, middle))) low = middle
    else high = middle - 1
  }
  return sliceContextTextPrefix(text, low)
}

function deduplicateToolBlocks(blocks: ToolContentBlock[]): ToolContentBlock[] {
  const seenText = new Set<string>()
  return blocks.filter((block) => {
    if ((block.type !== 'text' && block.type !== 'resource') || !block.text?.trim()) return true
    const key = sha256Hex(JSON.stringify([block.type, block.uri, block.mimeType, block.name, block.data, block.text]))
    if (seenText.has(key)) return false
    seenText.add(key)
    return true
  })
}
