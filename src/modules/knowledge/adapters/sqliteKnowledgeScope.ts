import { KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX, type KnowledgeScope } from '../domain/knowledgeScope'

/** Exclude unfinished imports before candidate limits, even for exact document IDs. */
export function sqliteKnowledgeScope(
  scope?: KnowledgeScope,
  source: 'chunk' | 'document' = 'chunk',
): { sql: string; parameters: string[] } {
  const id = `LOWER(TRIM(${source === 'document' ? 'document.id' : 'c.documentId'}))`
  const ready = `${source === 'document' ? 'document' : 'd'}.status = 'ready'`
  const ordinary = { sql: `${ready} AND ${id} NOT LIKE ?`, parameters: [`${KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX}-%`] }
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
    : { sql: `${ready} AND ${selection}`, parameters: ids }
}

/** Change result visibility without discarding vectors or graphs built during extraction. */
export function knowledgeReadinessTrigger(
  stateTable: 'knowledge_agentic_index_state' | 'knowledge_colbert_index_state' | 'knowledge_hybrid_cache_state',
): string {
  return `CREATE TRIGGER ${stateTable}_readiness AFTER UPDATE OF status ON knowledge_documents
    WHEN (OLD.status = 'ready') <> (NEW.status = 'ready') BEGIN
      UPDATE ${stateTable} SET revision = lower(hex(randomblob(16))) WHERE id = 1;
    END;`
}
