/** Reserved for temporary imports that must remain searchable by exact ID only. */
export const KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX = 'knowledge-self-test'

export interface KnowledgeScope {
  readonly ids: ReadonlySet<string>
  readonly terms: readonly string[]
}

export interface KnowledgeScopedSource {
  documentId?: string
  title?: string
}

/** Creates the normalized document/title scope used by retrieval strategies. */
export function buildKnowledgeScope(values?: readonly string[]): KnowledgeScope | undefined {
  const normalized = Array.from(new Set((values ?? [])
    .map(normalizeScopeValue)
    .filter(Boolean)))
  if (!normalized.length) return undefined
  return {
    ids: new Set(normalized),
    terms: normalized,
  }
}

/** Explicit document identities never match a coincidental title substring. */
export function buildExactKnowledgeScope(values: readonly string[]): KnowledgeScope {
  return { ids: new Set(values.map(normalizeScopeValue).filter(Boolean)), terms: [] }
}

/** Resolve a legacy exact title only when unique; missing/ambiguous references never broaden a scope. */
export function resolveKnowledgeScopeReferences(
  values: readonly string[], catalog: readonly { id: string; title: string }[],
): { ids: string[]; missing: string[] } {
  const ids = new Set<string>()
  const missing: string[] = []
  for (const value of values) {
    const exact = catalog.filter(item => item.id === value)
    const matches = exact.length ? exact : catalog.filter(item => item.title === value && !isSelfTestDocument(normalizeScopeValue(item.id)))
    if (matches.length === 1) ids.add(matches[0].id)
    else missing.push(value)
  }
  return { ids: [...ids], missing }
}

/** Retains a result when its document ID or title belongs to the requested scope. */
export function filterKnowledgeSources<Source extends KnowledgeScopedSource>(
  sources: readonly Source[],
  scope?: KnowledgeScope,
): Source[] {
  return sources.filter((source) => {
    const documentId = normalizeScopeValue(source.documentId)
    if (isSelfTestDocument(documentId)) return scope?.terms.length === 0 && scope.ids.has(documentId)
    if (!scope) return true
    if (documentId && scope.ids.has(documentId)) return true
    const title = normalizeScopeValue(source.title)
    return scope.terms.some((term) => title.includes(term))
  })
}

function isSelfTestDocument(normalizedId: string): boolean {
  return normalizedId.startsWith(`${KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX}-`)
}

function normalizeScopeValue(value?: string): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}
