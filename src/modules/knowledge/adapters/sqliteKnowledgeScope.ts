import type { KnowledgeScope } from '../domain/knowledgeScope'

/** Apply the existing document/title selection before candidate limits, not after ranking. */
export function sqliteKnowledgeScope(
  scope?: KnowledgeScope,
  source: 'chunk' | 'document' = 'chunk',
): { sql: string; parameters: string[] } {
  if (!scope) return { sql: '1 = 1', parameters: [] }
  const id = source === 'document' ? 'document.id' : 'c.documentId'
  const title = source === 'document' ? 'document.title' : 'c.title'
  const ids = [...scope.ids]
  const terms = [...scope.terms]
  const predicates: string[] = []
  if (ids.length) predicates.push(`LOWER(TRIM(${id})) IN (${ids.map(() => '?').join(', ')})`)
  for (const _term of terms) predicates.push(`INSTR(LOWER(TRIM(${title})), ?) > 0`)
  return { sql: predicates.length ? `(${predicates.join(' OR ')})` : '0 = 1', parameters: [...ids, ...terms] }
}
