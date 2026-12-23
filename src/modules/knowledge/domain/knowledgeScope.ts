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
    const matches = exact.length ? exact : catalog.filter(item => item.title === value && !isSelfTestDocument(item.id))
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
  return sources.filter(source => matchesKnowledgeSource(source.documentId, source.title, scope))
}

/** Resolve titles against the whole catalog before removing unavailable or diagnostic entries. */
export function filterReferenceDocuments<T extends { id: string; title: string; status: string }>(
  documents: readonly T[], mode?: 'selected' | 'none', values?: readonly string[],
): T[] {
  if (mode === 'none') return []
  if (mode === 'selected') {
    const selected = new Set(resolveKnowledgeScopeReferences(values ?? [], documents).ids)
    return documents.filter(item => item.status === 'ready' && selected.has(item.id) && !isSelfTestDocument(item.id))
  }
  const scope = buildKnowledgeScope(values)
  return documents.filter(item => item.status === 'ready' && matchesKnowledgeSource(item.id, item.title, scope))
}

function matchesKnowledgeSource(id?: string, title?: string, scope?: KnowledgeScope): boolean {
  const documentId = normalizeScopeValue(id)
  if (isSelfTestDocument(documentId)) return scope?.terms.length === 0 && scope.ids.has(documentId)
  if (!scope || (documentId && scope.ids.has(documentId))) return true
  const normalizedTitle = normalizeScopeValue(title)
  return scope.terms.some(term => normalizedTitle.includes(term))
}

export function isSelfTestDocument(id: string): boolean {
  return normalizeScopeValue(id).startsWith(`${KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX}-`)
}

function normalizeScopeValue(value?: string): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}
