import { KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX, type KnowledgeScope } from '../domain/knowledgeScope'

/** Apply the existing document/title selection before candidate limits, not after ranking. */
export function sqliteKnowledgeScope(
  scope?: KnowledgeScope,
  source: 'chunk' | 'document' = 'chunk',
): { sql: string; parameters: string[] } {
  const id = `LOWER(TRIM(${source === 'document' ? 'document.id' : 'c.documentId'}))`
  const ordinary = { sql: `${id} NOT LIKE ?`, parameters: [`${KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX}-%`] }
  if (!scope) return ordinary
  const title = source === 'document' ? 'document.title' : 'c.title'
  const ids = [...scope.ids]
  const terms = [...scope.terms]
  const predicates: string[] = []
  if (ids.length) predicates.push(`${id} IN (${ids.map(() => '?').join(', ')})`)
  for (const _term of terms) predicates.push(`INSTR(LOWER(TRIM(${title})), ?) > 0`)
  if (!predicates.length) return { sql: '0 = 1', parameters: [] }
  const selection = `(${predicates.join(' OR ')})`
  return terms.length
    ? { sql: `${ordinary.sql} AND ${selection}`, parameters: [...ordinary.parameters, ...ids, ...terms] }
    : { sql: selection, parameters: ids }
}
