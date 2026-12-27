import type {
  TavernCharacterCard,
  TavernRelationshipMemory,
  TavernRelationshipMemoryCandidate,
  TavernRelationshipMemoryKind,
  TavernRelationshipMemoryReviewStatus,
} from './tavernContracts'

type MemoryTarget = Pick<TavernRelationshipMemoryCandidate, 'characterId' | 'unresolvedCharacterRef' | 'unresolvedCharacterRefIsId'>

export function resolveRelationshipMemoryCharacter(
  characters: readonly TavernCharacterCard[],
  target: MemoryTarget,
): MemoryTarget {
  // A memory belongs to one character. IDs can contain punctuation used by cast lists.
  const { characterId: boundId, unresolvedCharacterRef: reference } = target
  const idOnly = !reference || reference === boundId || target.unresolvedCharacterRefIsId
  let characterId = boundId && characters.find(character => character.id === boundId)?.id
  if (!characterId && reference && reference !== boundId) {
    characterId = characters.find(character => character.id === reference)?.id
      ?? (idOnly ? undefined : resolveCharacterName(characters, reference))
  }
  const unresolvedCharacterRef = characterId ? undefined : reference ?? boundId
  return {
    characterId,
    unresolvedCharacterRef,
    unresolvedCharacterRefIsId: unresolvedCharacterRef && idOnly ? true : undefined,
  }
}

function resolveCharacterName(characters: readonly TavernCharacterCard[], reference: string): string | undefined {
  const annotated = /^([^,，、|/；;>→＞()]+)\(([^()]+)\)$/.exec(reference)
  if (annotated) {
    const id = annotated[2]!.trim()
    if (characters.some(character => character.id === id)) return id
  }
  // Loose comparison can rule out ambiguous names, but must not turn a list into one name.
  const key = normalizeComparableText(reference)
  const matches = characters.filter(character => normalizeComparableText(character.name) === key)
  if (matches.length !== 1) return undefined
  const match = matches[0]!
  return match.name.toLowerCase() === reference.toLowerCase() ? match.id : undefined
}

export function resolveRelationshipMemoryCandidateReview(input: {
  characterId: string
  kind: TavernRelationshipMemoryKind
  content: string
  existingMemories: readonly TavernRelationshipMemory[]
}): { status: TavernRelationshipMemoryReviewStatus; relatedMemoryId?: string } {
  const scoped = input.existingMemories.filter((memory) => memory.characterId === input.characterId)
  const strictDuplicate = scoped.find((memory) => memory.kind === input.kind && isStrictDuplicateRelationshipMemory(memory.content, input.content))
  if (strictDuplicate) return { status: 'duplicate', relatedMemoryId: strictDuplicate.id }
  const conflict = scoped.find((memory) => isLikelyConflictingRelationshipMemory(memory, input.kind, input.content))
  if (conflict) return { status: 'conflict', relatedMemoryId: conflict.id }
  const duplicate = scoped.find((memory) => memory.kind === input.kind && isLikelyDuplicateRelationshipMemory(memory.content, input.content))
  if (duplicate) return { status: 'duplicate', relatedMemoryId: duplicate.id }
  return { status: 'new' }
}

function isStrictDuplicateRelationshipMemory(existing: string, candidate: string): boolean {
  const existingText = normalizeComparableText(existing)
  const candidateText = normalizeComparableText(candidate)
  if (!existingText || !candidateText) return false
  return existingText === candidateText || existingText.includes(candidateText) || candidateText.includes(existingText)
}

function isLikelyDuplicateRelationshipMemory(existing: string, candidate: string): boolean {
  if (isStrictDuplicateRelationshipMemory(existing, candidate)) return true
  const existingText = normalizeComparableText(existing)
  const candidateText = normalizeComparableText(candidate)
  if (!existingText || !candidateText) return false
  return tokenOverlapRatio(tokenizeComparableText(existingText), tokenizeComparableText(candidateText)) >= 0.72
}

function isLikelyConflictingRelationshipMemory(
  existing: TavernRelationshipMemory,
  candidateKind: TavernRelationshipMemoryKind,
  candidateContent: string
): boolean {
  if (existing.kind !== candidateKind && existing.kind !== 'boundary' && candidateKind !== 'boundary') return false
  const existingTokens = tokenizeComparableText(existing.content)
  const candidateTokens = tokenizeComparableText(candidateContent)
  if (tokenOverlapRatio(existingTokens, candidateTokens) < 0.2) return false
  return hasRelationshipMemoryConflictCue(candidateContent) || hasContrastingRelationshipMemoryTokens(existingTokens, candidateTokens)
}

export function normalizeComparableText(value: string): string {
  return value.toLowerCase().replace(/[_/\\|.,;:!?()[\]{}<>+=*&^%$#@~，。！？；：（）【】《》、]/g, ' ').replace(/\s+/g, ' ').trim()
}

function tokenizeComparableText(value: string): Set<string> {
  const normalized = normalizeComparableText(value)
  const rawTokens = normalized.match(/[a-z0-9]{2,}|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g) ?? []
  const stopWords = new Set(['that', 'this', 'with', 'when', 'they', 'them', 'user', 'aria', 'please', 'remember', 'notes', 'memory', 'relationship'])
  return new Set(rawTokens.filter((token) => !stopWords.has(token)).slice(0, 80))
}

function tokenOverlapRatio(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0
  let overlap = 0
  for (const token of left) {
    if (right.has(token)) overlap += 1
  }
  return overlap / Math.min(left.size, right.size)
}

function hasRelationshipMemoryConflictCue(value: string): boolean {
  return /no longer|instead|changed my mind|rather than|not anymore|don't want|do not want|不要再|改成|不再|不是|やめて|ではなく|もう.*ない/i.test(value)
}

function hasContrastingRelationshipMemoryTokens(left: Set<string>, right: Set<string>): boolean {
  const pairs: [string, string][] = [
    ['slow', 'fast'],
    ['slower', 'faster'],
    ['share', 'private'],
    ['share', 'hidden'],
    ['share', 'secret'],
    ['open', 'closed'],
    ['open', 'avoid'],
    ['trust', 'distrust'],
    ['like', 'dislike'],
    ['慢', '快'],
    ['分享', '私密'],
    ['分享', '隐藏'],
    ['打开', '不要打开'],
    ['信任', '不信任'],
    ['遅い', '速い'],
    ['共有', '非公開'],
    ['開ける', '開けない'],
  ]
  return pairs.some(([a, b]) => (left.has(a) && right.has(b)) || (left.has(b) && right.has(a)))
}
