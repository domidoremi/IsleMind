import { hasValidConversationAnswerVersions } from '../domain/conversationAnswerVersions'
import { assertCapturedTextAttachments } from '../domain/conversationTextAttachments'
import {
  applySqliteMigrations,
  type SqliteDatabase,
  type SqliteDatabaseProvider,
  type SqliteExecutor,
} from '@/platform/storage'
import type { Conversation, MessageStatus } from '@/types/chatContracts'
import { sanitizeProcessTraceForBoundary, snapshotPlainData, type ProcessTrace } from '@/core'
import { normalizeSearchText } from '@/utils/text'
import { CONVERSATION_HISTORY_PIN_LIMIT, ConversationSearchChangedError } from '../contracts'
import type {
  ConversationHistoryPageReader, ConversationHistoryPins, ConversationHistoryRow, ConversationRecordRemoval, ConversationRecordTitleWriter,
  ConversationRecoveredWorkspaceWritebackTraceWriter,
  ConversationRepository, ConversationSearchPage, ConversationSearchPageInput,
  ConversationSearchPageReader, ConversationSummary, ConversationSummaryReader, ConversationTitleReader, ProviderConversationRecencyReader,
} from '../contracts'
import { parseConversationSnapshot } from '../domain/conversationSnapshot'
import { projectConversationContextSummary, type ConversationContextSummary } from '../domain/conversationContextPolicy'
import type { ConversationResourceSummary } from '../application/conversationScenePlan'
import { sameConversationReplacementSnapshot } from '../domain/conversationReplacementSnapshot'
import {
  CONVERSATION_COMPOSER_DRAFT_TTL_MS, CONVERSATION_COMPOSER_SUBMISSION_ID_PREFIX, type ConversationComposerDraftOwner,
} from '../application/conversationComposerDraft'
import { projectConversationProviderReference, type ConversationProviderReferenceReader } from '../application/conversationProviderReferences'
import { sanitizeAttachmentsForPersistence } from '../application/conversationAttachmentPolicy'

interface ConversationRecordRow {
  id?: string
  payloadJson?: string | null
}

interface DraftOwnerRow {
  conversationId: string
  generation: string
  ownerId: string | null
  retiresUnversionedPrimary: number
}

const SELECT_DRAFT_OWNERS = `SELECT deletion.conversationId, CAST(deletion.revision AS TEXT) AS generation,
  record.id AS ownerId, deletion.retiresUnversionedPrimary
  FROM conversation_composer_draft_deletions AS deletion
  LEFT JOIN conversation_records AS record ON record.id = deletion.conversationId`

function draftOwner(row: DraftOwnerRow | null): ConversationComposerDraftOwner | null {
  if (!row) return { generation: '0', acceptsUnversionedPrimary: true }
  return row.ownerId === null ? null : { generation: row.generation, acceptsUnversionedPrimary: row.retiresUnversionedPrimary === 0 }
}

interface ConversationColumnRow {
  name: string
  notnull?: number
}

interface ConversationStateRow {
  conversationId: string
  stateJson: string
  messageCount: number
}

type AddressedConversationRow = { recordId: string | null } & (
  | (ConversationStateRow & { snapshotRevision: string })
  | { conversationId: null; stateJson: null; messageCount: null; snapshotRevision: null }
)

interface ConversationPageRow {
  conversationId: string
  updatedAt: number
  stateJson: string | null
  messageCount: number | null
}

type ConversationSearchMetadataRow = (ConversationPageRow | { conversationId: null }) & { searchRevision: string | null }

type ConversationHistoryProjection = Pick<ConversationHistoryRow, 'id' | 'title' | 'updatedAt'> & {
  status: string | null
  excerpt: string | null
}

const DEFAULT_CONVERSATION_PAGE_SIZE = 40
const MAX_CONVERSATION_PAGE_SIZE = 100
const DEFAULT_CONVERSATION_SUMMARY_PAGE_SIZE = 24
const HISTORY_PREVIEW_LIMIT = 180
const HISTORY_PREVIEW_HEAD_SCAN = 744
const HISTORY_PREVIEW_TAIL_SCAN = 456
const HISTORY_PREVIEW_SEPARATOR = ' ... '
// Match ECMAScript whitespace for leading diagnostics and spaced internal tags.
const SQL_WHITESPACE_CODES = [9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196,
  8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279]
const SQL_TRIM_WHITESPACE = `char(${SQL_WHITESPACE_CODES.join(',')})`
const MESSAGE_READ_BATCH_SIZE = 2_048
const MESSAGE_READ_BATCH_BYTES = 2 * 1024 * 1024
const SNAPSHOT_READ_ATTEMPTS = 3
const DECODE_SLICE_MS = 5
const DECODE_SLICE_STEPS = 2_048
const DECODE_CLOCK_INTERVAL = 64
const CONVERSATION_MIGRATION_SCOPE = 'conversations'
const SEARCH_REVISION_MIGRATION_VERSION = 4
const SEARCH_CURSOR_PREFIX = 'search-v1:'
const MAX_SQLITE_REVISION = '9223372036854775807'
const SELECT_SEARCH_REVISION = 'SELECT CAST(revision AS TEXT) AS searchRevision FROM conversation_search_revision WHERE id = 1'
const SELECT_RECORD_REVISION = 'SELECT CAST(snapshotRevision AS TEXT) FROM conversation_record_state WHERE conversationId = ?'
const SELECT_ADDRESSED_CONVERSATION_STATE = `SELECT record.id AS recordId, state.conversationId, state.stateJson, state.messageCount,
    CAST(state.snapshotRevision AS TEXT) AS snapshotRevision
  FROM (SELECT ? AS id) AS target
  LEFT JOIN conversation_records AS record ON record.id = target.id
  LEFT JOIN conversation_record_state AS state ON state.conversationId = target.id`
const CONVERSATION_MESSAGE_COLUMNS = 'conversationId, id, ordinal, messageJson'
const SELECT_CONVERSATION_MESSAGES = `SELECT ${CONVERSATION_MESSAGE_COLUMNS} FROM conversation_message_records`
const HISTORY_COLUMNS = 'record.id, record.title, record.updatedAt, state.messageCount'
const SELECT_HISTORY_CANDIDATES = `SELECT ${HISTORY_COLUMNS}
  FROM conversation_records AS record
  JOIN conversation_record_state AS state ON state.conversationId = record.id`
const PIN_OWNER_CREATED_AT = `CASE WHEN json_valid(state.stateJson) THEN
  CASE WHEN json_type(state.stateJson, '$.id') = 'text' AND json_extract(state.stateJson, '$.id') = record.id
    AND json_type(state.stateJson, '$.createdAt') IN ('integer', 'real')
    AND json_extract(state.stateJson, '$.createdAt') BETWEEN -${Number.MAX_VALUE} AND ${Number.MAX_VALUE}
    THEN json_extract(state.stateJson, '$.createdAt') END END`
const SELECT_PIN_OWNER = `SELECT record.id, ${PIN_OWNER_CREATED_AT} AS createdAt
  FROM conversation_records AS record
  LEFT JOIN conversation_record_state AS state ON state.conversationId = record.id
  WHERE record.id = ?`
// Drive the lookup from the small preference table, not the entire conversation history.
const FROM_CURRENT_PINS = `FROM conversation_history_pins AS pin
  CROSS JOIN conversation_records AS record ON record.id = pin.conversationId
  CROSS JOIN conversation_record_state AS state ON state.conversationId = record.id
  WHERE pin.createdAt = ${PIN_OWNER_CREATED_AT}`
const PRUNE_HISTORY_PINS = `DELETE FROM conversation_history_pins
  WHERE conversationId NOT IN (SELECT pin.conversationId ${FROM_CURRENT_PINS})`
const WORKSPACE_WRITEBACK_TRACE_PREFIX = 'workspace-writeback:'

interface ConversationMessageRow {
  conversationId: string
  id: string
  ordinal: number
  messageJson: string
}

type ConversationMessageBatchRow = ConversationMessageRow & { batchHasMore: 0 | 1 }
type ConversationMessageBatch = { rows: readonly ConversationMessageRow[]; hasMore: boolean }

const ensureConversationRecords = async (database: Awaited<ReturnType<SqliteDatabaseProvider['get']>>) => {
  await applySqliteMigrations(database, [
    {
      scope: CONVERSATION_MIGRATION_SCOPE,
      version: 1,
      name: 'normalized-conversation-records',
      async up(transaction) {
        await ensureConversationTables(transaction)
        await migrateLegacyConversationRecords(transaction)
      },
    },
  ])
  try {
    await applySqliteMigrations(database, [
      {
        scope: CONVERSATION_MIGRATION_SCOPE,
        version: 2,
        name: 'remove-conversation-payload-mirror',
        async up(transaction) {
          if (!(await removePayloadMirrorIfSafe(transaction))) {
            throw new ConversationPayloadMirrorPendingError()
          }
          // The deferred v2 migration can still run after v4 in another repository instance.
          if (await transaction.getFirst(
            'SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?',
            [CONVERSATION_MIGRATION_SCOPE, SEARCH_REVISION_MIGRATION_VERSION],
          )) await advanceSearchRevision(transaction)
        },
      },
    ])
  } catch (error) {
    if (!(error instanceof ConversationPayloadMirrorPendingError)) throw error
  }
  await applySqliteMigrations(database, [{
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: 3,
    name: 'nullable-conversation-model-preference',
    async up(transaction) {
      const columns = await transaction.getAll<ConversationColumnRow>('PRAGMA table_info(conversation_records)')
      const payload = columns.find((column) => column.name === 'payloadJson')
      // A deferred v2 mirror removal must not discard unresolved legacy payloads.
      await transaction.exec(`
        CREATE TABLE conversation_records_nullable (
          id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL,
          providerId TEXT, model TEXT, updatedAt INTEGER NOT NULL
          ${payload ? `, payloadJson TEXT${payload.notnull ? ' NOT NULL' : ''}` : ''}
        );
        INSERT INTO conversation_records_nullable (id, title, providerId, model, updatedAt${payload ? ', payloadJson' : ''})
          SELECT id, title, providerId, model, updatedAt${payload ? ', payloadJson' : ''} FROM conversation_records;
        DROP TABLE conversation_records;
        ALTER TABLE conversation_records_nullable RENAME TO conversation_records;
        CREATE INDEX conversation_records_history_order ON conversation_records (updatedAt DESC, id ASC);
      `)
    },
  }, {
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: SEARCH_REVISION_MIGRATION_VERSION,
    name: 'conversation-search-revision',
    async up(transaction) {
      await transaction.exec(`
        CREATE TABLE conversation_search_revision (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 0)
        );
        INSERT INTO conversation_search_revision (id, revision) VALUES (1, 0);
      `)
    },
  }, {
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: 5,
    name: 'conversation-record-snapshot-revision',
    async up(transaction) {
      // Message writers finish with a state upsert, including deferred v2 backfills.
      // The shared sequence prevents a removed and reinserted ID from reusing a revision.
      const stamp = `
        UPDATE conversation_search_revision SET revision = revision + 1 WHERE id = 1;
        SELECT RAISE(ABORT, 'Missing conversation revision.') WHERE changes() <> 1;
        UPDATE conversation_record_state
          SET snapshotRevision = (SELECT revision FROM conversation_search_revision WHERE id = 1)
          WHERE conversationId = NEW.conversationId;
      `
      await transaction.exec(`
        ALTER TABLE conversation_record_state ADD COLUMN snapshotRevision INTEGER NOT NULL DEFAULT 0;
        CREATE TRIGGER conversation_state_snapshot_insert AFTER INSERT ON conversation_record_state
          BEGIN ${stamp} END;
        CREATE TRIGGER conversation_state_snapshot_update AFTER UPDATE OF stateJson, messageCount ON conversation_record_state
          BEGIN ${stamp} END;
      `)
    },
  }, {
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: 6,
    name: 'local-composer-submission-receipts',
    async up(transaction) {
      await transaction.exec(`
        CREATE TABLE conversation_composer_submission_receipts (
          submissionId TEXT NOT NULL,
          conversationId TEXT NOT NULL,
          expiresAt INTEGER NOT NULL,
          PRIMARY KEY (submissionId, conversationId)
        );
        CREATE INDEX conversation_composer_submission_receipts_expiry
          ON conversation_composer_submission_receipts (expiresAt);
      `)
    },
  }, {
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: 7,
    name: 'local-composer-draft-deletion-revisions',
    async up(transaction) {
      await transaction.exec(`
        CREATE TABLE conversation_composer_draft_deletions (
          conversationId TEXT PRIMARY KEY NOT NULL,
          revision INTEGER NOT NULL
        );
      `)
    },
  }, {
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: 8,
    name: 'local-composer-primary-draft-deletion',
    async up(transaction) {
      // An unversioned primary may have been saved after an earlier deletion and restore.
      await transaction.exec('ALTER TABLE conversation_composer_draft_deletions ADD COLUMN retiresUnversionedPrimary INTEGER NOT NULL DEFAULT 0')
    },
  }, {
    scope: CONVERSATION_MIGRATION_SCOPE,
    version: 9,
    name: 'local-conversation-history-pins',
    async up(transaction) {
      // Portable restore may temporarily replace every record before rolling back.
      await transaction.exec(`CREATE TABLE conversation_history_pins (
        conversationId TEXT PRIMARY KEY NOT NULL,
        createdAt INTEGER NOT NULL
      )`)
    },
  }])
  return hasRequiredConversationPayloadColumn(database)
}

export class ConversationRepositoryDataError extends Error {
  constructor() {
    super('The persisted conversation record is invalid.')
    this.name = 'ConversationRepositoryDataError'
  }
}

class ConversationRecordChangedError extends Error {
  constructor() {
    super('Conversations changed repeatedly while loading the record. Retry the load.')
    this.name = 'ConversationRecordChangedError'
  }
}

class ConversationPayloadMirrorPendingError extends Error {
  constructor() {
    super('Conversation payload mirror cannot be removed until every legacy record is normalized.')
    this.name = 'ConversationPayloadMirrorPendingError'
  }
}

async function readMetadata(reader: Pick<SqliteDatabase, 'getFirst'>, conversationId: string, signal?: AbortSignal) {
  throwIfConversationReadAborted(signal)
  const row = await reader.getFirst<AddressedConversationRow>(SELECT_ADDRESSED_CONVERSATION_STATE, [conversationId], signal)
  throwIfConversationReadAborted(signal)
  const state = addressedConversationState(row, conversationId)
  if (!state) return undefined
  const metadata = parseConversationBase(state, state.messageCount)
  if (!metadata || !isFullConversationRecord(metadata)) throw new ConversationRepositoryDataError()
  return metadata
}

/** For an initialized repository or an existing transaction on the same file. */
export async function readSqliteConversationResourceSummary(
  reader: Pick<SqliteDatabase, 'getFirst'>, conversationId: string, signal?: AbortSignal,
): Promise<ConversationResourceSummary | undefined> {
  const metadata = await readMetadata(reader, conversationId, signal)
  if (!metadata) return undefined
  const { id, resourceScopeOverride, enabledTools, knowledgeSources } = metadata
  return { id, resourceScopeOverride, enabledTools, knowledgeSources }
}

export function createSqliteConversationRepository(
  databaseProvider: SqliteDatabaseProvider,
): ConversationRepository & ConversationProviderReferenceReader & ConversationRecordRemoval
  & Required<ConversationRecordTitleWriter> & ConversationSummaryReader & ConversationSearchPageReader & ConversationHistoryPageReader
  & ConversationHistoryPins
  & ProviderConversationRecencyReader & ConversationTitleReader & ConversationRecoveredWorkspaceWritebackTraceWriter & {
    pruneHistoryPins(): Promise<void>
    loadContextSummary(id: string, signal?: AbortSignal): Promise<ConversationContextSummary | undefined>
    loadResourceSummary(id: string, signal?: AbortSignal): Promise<ConversationResourceSummary | undefined>
    hasAcceptedComposerSubmission(id: string, conversationId?: string): Promise<boolean>
    readComposerDraftOwner(conversationId: string): Promise<ConversationComposerDraftOwner | null>
    readComposerDraftOwners(conversationIds: readonly string[]): Promise<ReadonlyMap<string, ConversationComposerDraftOwner | null>>
    compareAndReplaceSnapshot(
      target: readonly Conversation[],
      expected: readonly (readonly Conversation[])[],
      updateRelatedRecords: (transaction: SqliteExecutor) => Promise<void>,
    ): Promise<boolean>
  } {
  let initialization: Promise<void> | undefined
  let legacyPayloadRequiredOnInsert = false

  async function database(): Promise<Awaited<ReturnType<SqliteDatabaseProvider['get']>>> {
    const value = await databaseProvider.get()
    initialization ??= ensureConversationRecords(value).then((requiresLegacyPayloadOnInsert) => {
      legacyPayloadRequiredOnInsert = requiresLegacyPayloadOnInsert
    }).catch((error) => {
      initialization = undefined
      throw error
    })
    await initialization
    return value
  }

  async function needsLegacyPayloadOnInsert(transaction: SqliteExecutor): Promise<boolean> {
    // Another repository may have removed the deferred mirror since this one opened.
    if (legacyPayloadRequiredOnInsert) legacyPayloadRequiredOnInsert = await hasRequiredConversationPayloadColumn(transaction)
    return legacyPayloadRequiredOnInsert
  }

  async function replaceSnapshot(transaction: SqliteExecutor, conversations: readonly Conversation[]): Promise<void> {
    const requireLegacyPayload = await needsLegacyPayloadOnInsert(transaction)
    await transaction.run('DELETE FROM conversation_message_records')
    await transaction.run('DELETE FROM conversation_record_state')
    await transaction.run('DELETE FROM conversation_records')
    for (const conversation of conversations) {
      await upsertConversation(transaction, conversation, requireLegacyPayload)
    }
    await advanceSearchRevision(transaction)
  }

  async function readStoredHistoryRow(transaction: SqliteExecutor, conversationId: string): Promise<ConversationHistoryRow> {
    const row = await transaction.getFirst<ConversationHistoryProjection>(
      historyProjectionSql(`${SELECT_HISTORY_CANDIDATES} WHERE record.id = ?`), [conversationId],
    )
    if (!row) throw new ConversationRepositoryDataError()
    return toConversationHistoryRow(row)
  }

  async function renameStoredRecord<Result>(
    conversationId: string, title: string, updatedAt: number, project: (transaction: SqliteExecutor) => Result | Promise<Result>,
  ): Promise<Result | false> {
    if (typeof title !== 'string' || !Number.isSafeInteger(updatedAt)) throw new TypeError('Invalid conversation title or timestamp.')
    const value = await database()
    return value.transaction(async transaction => {
      const row = await transaction.getFirst<Pick<ConversationPageRow, 'stateJson' | 'messageCount'>>(
        `SELECT state.stateJson, state.messageCount
         FROM conversation_records AS record
         LEFT JOIN conversation_record_state AS state ON state.conversationId = record.id
         WHERE record.id = ?`,
        [conversationId],
      )
      if (!row) return false
      if (typeof row.stateJson !== 'string' || row.messageCount === null
        || !Number.isSafeInteger(row.messageCount) || row.messageCount < 0) throw new ConversationRepositoryDataError()
      const state = parseConversationMetadata(row.stateJson, conversationId)
      if (!state || !isFullConversationRecord(state)) throw new ConversationRepositoryDataError()

      // Preserve all other JSON fields and any legacy payload mirror in place.
      const recordWrite = await transaction.run('UPDATE conversation_records SET title = ?, updatedAt = ? WHERE id = ?',
        [title, updatedAt, conversationId])
      // Some adapters report trigger side effects in their affected-row count.
      const stateWrite = await transaction.getFirst<{ conversationId: string }>(
        `UPDATE conversation_record_state SET stateJson = json_set(stateJson, '$.title', ?, '$.updatedAt', ?)
         WHERE conversationId = ? RETURNING conversationId`,
        [title, updatedAt, conversationId],
      )
      if (recordWrite.changes !== 1 || stateWrite?.conversationId !== conversationId) throw new ConversationRepositoryDataError()
      return project(transaction)
    })
  }

  return {
    async remove(conversationId) {
      const value = await database()
      await value.transaction(async transaction => {
        await advanceSearchRevision(transaction)
        await transaction.run(
          `INSERT OR REPLACE INTO conversation_composer_draft_deletions (conversationId, revision, retiresUnversionedPrimary)
           SELECT ?, revision, 1 FROM conversation_search_revision WHERE id = 1`, [conversationId],
        )
        await transaction.run('DELETE FROM conversation_history_pins WHERE conversationId = ?', [conversationId])
        await transaction.run('DELETE FROM conversation_message_records WHERE conversationId = ?', [conversationId])
        await transaction.run('DELETE FROM conversation_record_state WHERE conversationId = ?', [conversationId])
        await transaction.run('DELETE FROM conversation_records WHERE id = ?', [conversationId])
      })
    },
    renameRecord(conversationId, title, updatedAt) {
      return renameStoredRecord(conversationId, title, updatedAt, () => true)
    },
    renameRecordWithHistoryRow(conversationId, title, updatedAt) {
      return renameStoredRecord(conversationId, title, updatedAt, transaction => readStoredHistoryRow(transaction, conversationId))
    },
    async persistRecoveredWorkspaceWritebackTrace(conversationId, assistantMessageId, trace, signal) {
      if (signal.aborted) throw new DOMException('Workspace writeback trace recovery was aborted.', 'AbortError')
      const safeTrace = sanitizeProcessTraceForBoundary(trace)
      const value = await database()
      return value.transaction(async transaction => {
        if (signal.aborted) throw new DOMException('Workspace writeback trace recovery was aborted.', 'AbortError')
        const row = await transaction.getFirst<ConversationMessageRow & { messageCount: number }>(
          `SELECT message.conversationId, message.id, message.ordinal, message.messageJson, state.messageCount
           FROM conversation_message_records AS message
           JOIN conversation_records AS record ON record.id = message.conversationId
           JOIN conversation_record_state AS state ON state.conversationId = record.id
           WHERE message.conversationId = ? AND message.id = ?`,
          [conversationId, assistantMessageId],
        )
        if (!row) return { outcome: 'missing' }
        if (!Number.isSafeInteger(row.ordinal) || !Number.isSafeInteger(row.messageCount)
          || row.ordinal < 0 || row.ordinal >= row.messageCount) throw new ConversationRepositoryDataError()
        const message = decodeConversationMessage(conversationId, row, row.ordinal)
        if (message.role !== 'assistant') return { outcome: 'missing' }
        const current = message.retrievalTrace ?? []
        if (!Array.isArray(current)) throw new ConversationRepositoryDataError()
        const matches = current.filter(item => item?.id === safeTrace.id)
        const committed = matches.find(item => confirmsSameWorkspaceWriteback(item, safeTrace))
        if (matches.length === 1 && committed) return { outcome: 'unchanged', trace: committed }
        const next = committed ?? safeTrace
        const index = current.findIndex(item => item?.id === safeTrace.id)
        const traces = index < 0 ? [...current, next] : [
          ...current.slice(0, index), next, ...current.slice(index + 1).filter(item => item?.id !== safeTrace.id),
        ]
        if (signal.aborted) throw new DOMException('Workspace writeback trace recovery was aborted.', 'AbortError')
        const messageWrite = await transaction.getFirst<{ id: string }>(
          `UPDATE conversation_message_records SET messageJson = json_set(messageJson, '$.retrievalTrace', json(?))
           WHERE conversationId = ? AND id = ? RETURNING id`,
          [JSON.stringify(traces), conversationId, assistantMessageId],
        )
        // Use the existing snapshot revision trigger without changing any history ordering fields.
        const stateWrite = await transaction.getFirst<{ conversationId: string }>(
          'UPDATE conversation_record_state SET messageCount = messageCount WHERE conversationId = ? RETURNING conversationId',
          [conversationId],
        )
        if (messageWrite?.id !== assistantMessageId || stateWrite?.conversationId !== conversationId) throw new ConversationRepositoryDataError()
        return { outcome: 'projected', trace: next }
      })
    },
    async readProviderReferences(input) {
      const ids = [...new Set(input.providerIds)]
      const excluded = [...new Set(input.excludeConversationIds ?? [])]
      if ([ids, excluded].some(values => values.length > 10000
        || values.some(id => typeof id !== 'string' || !id.length || id.length > 256))) {
        throw new TypeError('Invalid connection reference scope.')
      }
      const limit = input.limit ?? 2000
      if (!Number.isInteger(limit) || limit < 1 || limit > 2000) throw new TypeError('Invalid metadata scan budget.')
      const value = await database()
      return value.transaction(async transaction => {
        const exclusion = JSON.stringify(excluded)
        const total = await transaction.getFirst<{ count: number }>(
          'SELECT COUNT(*) AS count FROM conversation_records WHERE id NOT IN (SELECT value FROM json_each(?))', [exclusion],
        )
        // Select only configuration identities and the display title. Neither
        // message records, prompts, variables nor historical execution are read.
        const rows = await transaction.getAll<{ id: string; referenceJson: string | null }>(
          `SELECT record.id, CASE WHEN json_valid(state.stateJson) THEN json_object(
             'id', json_extract(state.stateJson, '$.id'),
             'title', json_extract(state.stateJson, '$.title'),
             'providerId', json_extract(state.stateJson, '$.providerId'),
             'model', json_extract(state.stateJson, '$.model'),
             'routingPlan', json_extract(state.stateJson, '$.routingPlan')
           ) ELSE NULL END AS referenceJson
           FROM conversation_records AS record
           LEFT JOIN conversation_record_state AS state ON state.conversationId = record.id
           WHERE record.id NOT IN (SELECT value FROM json_each(?))
           ORDER BY record.updatedAt DESC, record.id ASC LIMIT ?`, [exclusion, limit],
        )
        const orphaned = await transaction.getFirst<{ count: number }>(
          `SELECT COUNT(*) AS count FROM conversation_record_state AS state
           LEFT JOIN conversation_records AS record ON record.id = state.conversationId
           WHERE record.id IS NULL AND state.conversationId NOT IN (SELECT value FROM json_each(?))`, [exclusion],
        )
        const references: Awaited<ReturnType<ConversationProviderReferenceReader['readProviderReferences']>>['references'] = []
        let unreadable = orphaned?.count ?? 0
        for (const row of rows) {
          try {
            const metadata: unknown = row.referenceJson ? JSON.parse(row.referenceJson) : undefined
            if (!metadata || (metadata as { id?: unknown }).id !== row.id) { unreadable++; continue }
            const projected = projectConversationProviderReference(metadata, ids)
            if (projected.unreadable) unreadable++
            if (projected.reference) references.push(projected.reference)
          } catch { unreadable++ }
        }
        return { references, inspected: rows.length, remaining: Math.max(0, (total?.count ?? 0) - rows.length), unreadable }
      })
    },
    async get(conversationId) {
      const record = await readNormalizedConversationRecord(await database(), conversationId)
      if (!record) return undefined
      const snapshot = parseConversationSnapshot(record)
      if (snapshot) return snapshot
      throw new ConversationRepositoryDataError()
    },
    async loadRecord(conversationId, signal) {
      throwIfConversationReadAborted(signal)
      return readNormalizedConversationRecord(await database(), conversationId, signal)
    },
    async loadContextSummary(conversationId, signal) {
      throwIfConversationReadAborted(signal)
      const metadata = await readMetadata(await database(), conversationId, signal)
      return metadata && projectConversationContextSummary(metadata)
    },
    async loadResourceSummary(conversationId, signal) {
      throwIfConversationReadAborted(signal)
      return readSqliteConversationResourceSummary(await database(), conversationId, signal)
    },
    async readComposerDraftOwner(conversationId) {
      const db = await database()
      return draftOwner(await db.getFirst<DraftOwnerRow>(
        `${SELECT_DRAFT_OWNERS} WHERE deletion.conversationId = ?`, [conversationId],
      ))
    },
    async readComposerDraftOwners(conversationIds) {
      const owners = new Map(conversationIds.map(id => [id, draftOwner(null)]))
      if (!owners.size) return owners
      const db = await database()
      const rows = await db.getAll<DraftOwnerRow>(
        `${SELECT_DRAFT_OWNERS} WHERE deletion.conversationId IN (SELECT value FROM json_each(?))`, [JSON.stringify(conversationIds)],
      )
      for (const row of rows) owners.set(row.conversationId, draftOwner(row))
      return owners
    },
    async hasAcceptedComposerSubmission(id, conversationId) {
      if (!isComposerSubmissionId(id)) return false
      const db = await database()
      const scope = conversationId === undefined ? [] : [conversationId]
      const scopeFilter = scope.length ? ' AND conversationId = ?' : ''
      // Check the compatibility fallback in the same SQLite snapshot as the receipt.
      const row = await db.getFirst<{
        conversationId: string; id: string; ordinal: number; messageJson: string | null
      }>(
        `WITH receipt AS (
           SELECT conversationId, submissionId AS id, 0 AS ordinal, NULL AS messageJson
           FROM conversation_composer_submission_receipts WHERE submissionId = ? AND expiresAt >= ?${scopeFilter} LIMIT 1
         )
         SELECT conversationId, id, ordinal, messageJson FROM receipt
         UNION ALL
         SELECT conversationId, id, ordinal, messageJson FROM conversation_message_records
         WHERE id = ?${scopeFilter} AND NOT EXISTS (SELECT 1 FROM receipt) LIMIT 1`,
        [id, Date.now(), ...scope, id, ...scope],
      )
      if (!row) return false
      return row.messageJson === null
        || decodeConversationMessage(row.conversationId, { ...row, messageJson: row.messageJson }, row.ordinal).role === 'user'
    },
    async loadAll() {
      const value = await database()
      const states = await value.getAll<ConversationPageRow>(
        `SELECT state.conversationId, state.stateJson, state.messageCount, record.updatedAt
         FROM conversation_record_state AS state
         JOIN conversation_records AS record ON record.id = state.conversationId
         ORDER BY record.updatedAt DESC, record.id ASC`,
      )
      const messageRows = await value.getAll<ConversationMessageRow>(
        'SELECT conversationId, id, ordinal, messageJson FROM conversation_message_records ORDER BY conversationId, ordinal',
      )
      return decodeConversationBrowsePage(states, messageRows)
    },
    async loadPage(input = {}) {
      throwIfConversationReadAborted(input.signal)
      const { unreadable: _unreadable, ...page } = await readConversationPage(await database(), input, false)
      return page
    },
    async loadHistoryPage({ cursor: pageCursor, limit: pageLimit, signal } = {}) {
      throwIfConversationReadAborted(signal)
      const limit = normalizeConversationPageLimit(pageLimit)
      const cursor = decodeConversationPageCursor(pageCursor)
      const value = await database()
      throwIfConversationReadAborted(signal)
      const projections = await readOrderedConversationRows<ConversationHistoryProjection>(
        value, SELECT_HISTORY_CANDIDATES, 'id', cursor, limit + 1, historyProjectionSql,
      )
      throwIfConversationReadAborted(signal)
      const hasMore = projections.length > limit
      const rows = projections.slice(0, limit).map(toConversationHistoryRow)
      const last = rows.at(-1)
      return { rows, hasMore, ...(hasMore && last ? { nextCursor: encodeConversationPageCursor(last.updatedAt, last.id) } : {}) }
    },
    async loadPinnedHistoryRows(signal) {
      throwIfConversationReadAborted(signal)
      const value = await database()
      throwIfConversationReadAborted(signal)
      const projections = await value.getAll<ConversationHistoryProjection>(
        historyProjectionSql(`SELECT ${HISTORY_COLUMNS} ${FROM_CURRENT_PINS}
          ORDER BY record.updatedAt DESC, record.id ASC LIMIT ?`), [CONVERSATION_HISTORY_PIN_LIMIT], signal,
      )
      throwIfConversationReadAborted(signal)
      return projections.map(toConversationHistoryRow)
    },
    async setHistoryPin(conversationId, pinned) {
      const value = await database()
      return value.transaction(async transaction => {
        const owner = await transaction.getFirst<{ valid: number; pinned: number }>(
          `SELECT owner.createdAt IS NOT NULL AS valid, pin.conversationId IS NOT NULL AS pinned
           FROM (${SELECT_PIN_OWNER}) AS owner
           LEFT JOIN conversation_history_pins AS pin ON pin.conversationId = owner.id AND pin.createdAt = owner.createdAt`,
          [conversationId],
        )
        if (!owner) return false
        if (!owner.valid) throw new ConversationRepositoryDataError()
        if (pinned && !owner.pinned) {
          const total = await transaction.getFirst<{ count: number }>(`SELECT COUNT(*) AS count ${FROM_CURRENT_PINS}`)
          if (!total) throw new ConversationRepositoryDataError()
          if (total.count >= CONVERSATION_HISTORY_PIN_LIMIT) return 'limit'
          await transaction.run(
            `INSERT OR REPLACE INTO conversation_history_pins (conversationId, createdAt) ${SELECT_PIN_OWNER}`, [conversationId],
          )
        } else if (!pinned && owner.pinned) {
          await transaction.run('DELETE FROM conversation_history_pins WHERE conversationId = ?', [conversationId])
        }
        return readStoredHistoryRow(transaction, conversationId)
      })
    },
    async pruneHistoryPins() {
      await (await database()).run(PRUNE_HISTORY_PINS)
    },
    async loadProviderConversationRecency(providerIds) {
      const ids = [...new Set(providerIds.filter(id => typeof id === 'string' && id.trim() && id !== 'local-setup'))]
      if (!ids.length) return new Map()
      // The normalized state is authoritative; legacy records may have stale index columns.
      // Pass the scope as one JSON parameter, independent of the driver's bind variable limit.
      const rows = await (await database()).getAll<{ providerId: string; updatedAt: number }>(
        `WITH metadata AS (
          SELECT CASE WHEN json_valid(state.stateJson) THEN state.stateJson END AS snapshot, record.id
          FROM conversation_records AS record
          JOIN conversation_record_state AS state ON state.conversationId = record.id
          WHERE typeof(state.messageCount) = 'integer' AND state.messageCount >= 0
        ), candidates AS (
          SELECT json_extract(snapshot, '$.providerId') AS providerId, json_extract(snapshot, '$.updatedAt') AS updatedAt
          FROM metadata
          WHERE json_extract(snapshot, '$.id') = id
            AND json_type(snapshot, '$.providerId') = 'text'
            AND COALESCE(json_type(snapshot, '$.model'), 'null') IN ('null', 'text')
            AND json_type(snapshot, '$.updatedAt') IN ('integer', 'real')
        )
        SELECT providerId, MAX(0, MAX(updatedAt)) AS updatedAt FROM candidates
        WHERE providerId IN (SELECT value FROM json_each(?))
          AND updatedAt BETWEEN -${Number.MAX_VALUE} AND ${Number.MAX_VALUE}
        GROUP BY providerId`,
        [JSON.stringify(ids)],
      )
      return new Map(rows.map(({ providerId, updatedAt }) => [providerId, updatedAt]))
    },
    async loadConversationTitles(conversationIds) {
      const ids = [...new Set(conversationIds.filter(id => typeof id === 'string' && id.trim()))]
      if (!ids.length) return new Map()
      const rows = await (await database()).getAll<{ id: string; title: string }>(
        `SELECT record.id, record.title FROM conversation_records AS record
         JOIN conversation_record_state AS state ON state.conversationId = record.id
         WHERE record.id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)],
      )
      return new Map(rows.map(({ id, title }) => [id, title]))
    },
    async loadSearchPage(input = {}) {
      throwIfConversationReadAborted(input.signal)
      return readConversationPage(await database(), input, true)
    },
    async loadSummaryPage({ cursor: pageCursor, limit: pageLimit, query, untitledTitle, signal } = {}) {
      throwIfConversationReadAborted(signal)
      const limit = normalizeConversationPageLimit(pageLimit ?? DEFAULT_CONVERSATION_SUMMARY_PAGE_SIZE)
      const needle = normalizeSearchText(query).normalize('NFC')
      const batchSize = needle ? DEFAULT_CONVERSATION_PAGE_SIZE : limit + 1
      let cursor = decodeConversationPageCursor(pageCursor)
      const value = await database()
      const matches: ConversationSummary[] = []
      for (;;) {
        throwIfConversationReadAborted(signal)
        // The state join excludes unresolved legacy index rows without reading state or messages.
        const rows = await readOrderedConversationRows<ConversationSummary>(value,
          `SELECT record.id, record.title, record.updatedAt
           FROM conversation_records AS record
           JOIN conversation_record_state AS state ON state.conversationId = record.id`,
          'id', cursor, batchSize,
        )
        throwIfConversationReadAborted(signal)
        for (const row of rows) {
          if (needle && !normalizeSearchText(row.title.trim() || untitledTitle).normalize('NFC').includes(needle)) continue
          matches.push(row)
          if (matches.length > limit) break
        }
        if (matches.length > limit || rows.length < batchSize) break
        cursor = rows.at(-1)
      }
      const summaries = matches.slice(0, limit)
      const hasMore = matches.length > limit
      const last = summaries.at(-1)
      return {
        summaries,
        hasMore,
        // Resume after the last match returned, not after rows read for lookahead.
        ...(hasMore && last ? { nextCursor: encodeConversationPageCursor(last.updatedAt, last.id) } : {}),
      }
    },
    async loadReplacementSnapshot() {
      const value = await database()
      return value.transaction(readReplacementSnapshot)
    },
    async compareAndReplaceSnapshot(target, expected, updateRelatedRecords) {
      target = snapshotPlainData(target)
      expected = snapshotPlainData(expected)
      if (new Set(target.map(conversation => conversation.id)).size !== target.length) {
        throw new ConversationRepositoryDataError()
      }
      const value = await database()
      return value.transaction(async transaction => {
        const current = await readReplacementSnapshot(transaction)
        if (!expected.some(snapshot => sameConversationReplacementSnapshot(current, snapshot))) return false
        const replacing = !sameConversationReplacementSnapshot(current, target)
        if (replacing) await replaceSnapshot(transaction, target)
        await updateRelatedRecords(transaction)
        if (replacing && !sameConversationReplacementSnapshot(await readReplacementSnapshot(transaction), target)) {
          throw new ConversationRepositoryDataError()
        }
        return true
      })
    },
    async save(conversation) {
      conversation = prepareLocalAttachmentRows(snapshotPlainData(conversation))
      const value = await database()
      await value.transaction(async (transaction) => {
        await upsertConversation(transaction, conversation, await needsLegacyPayloadOnInsert(transaction), true)
      })
    },
    async replaceAll(conversations) {
      conversations = snapshotPlainData(conversations).map(prepareLocalAttachmentRows)
      const value = await database()
      await value.transaction(async transaction => {
        await advanceSearchRevision(transaction)
        await transaction.run(
          `INSERT OR REPLACE INTO conversation_composer_draft_deletions (conversationId, revision, retiresUnversionedPrimary)
           SELECT record.id, revision, 1 FROM conversation_records AS record, conversation_search_revision
           WHERE record.id NOT IN (SELECT value FROM json_each(?)) AND conversation_search_revision.id = 1`,
          [JSON.stringify(conversations.map(item => item.id))],
        )
        await replaceSnapshot(transaction, conversations)
        await transaction.run(PRUNE_HISTORY_PINS)
      })
    },
    async clear() {
      const value = await database()
      await value.transaction(async (transaction) => {
        await transaction.run('DELETE FROM conversation_message_records')
        await transaction.run('DELETE FROM conversation_record_state')
        await transaction.run('DELETE FROM conversation_records')
        await transaction.run('DELETE FROM conversation_composer_submission_receipts')
        await transaction.run('DELETE FROM conversation_composer_draft_deletions')
        await transaction.run('DELETE FROM conversation_history_pins')
        await advanceSearchRevision(transaction)
      })
    },
  }
}

async function readReplacementSnapshot(transaction: SqliteExecutor): Promise<readonly Conversation[]> {
  const recordIds = await transaction.getAll<{ id: string }>(
    'SELECT id FROM conversation_records ORDER BY updatedAt DESC, id ASC',
  )
  const stateIds = await transaction.getAll<{ conversationId: string }>(
    'SELECT conversationId FROM conversation_record_state ORDER BY conversationId ASC',
  )
  assertNormalizedRecoveryCoverage(recordIds, stateIds)
  const states = await transaction.getAll<ConversationStateRow>(
    `SELECT state.conversationId, state.stateJson, state.messageCount
     FROM conversation_record_state AS state
     JOIN conversation_records AS record ON record.id = state.conversationId
     ORDER BY record.updatedAt DESC, record.id ASC`,
  )
  const messageRows = await transaction.getAll<ConversationMessageRow>(
    'SELECT conversationId, id, ordinal, messageJson FROM conversation_message_records ORDER BY conversationId, ordinal',
  )
  const normalizedConversationIds = new Set(stateIds.map((row) => row.conversationId))
  if (messageRows.some((row) => !normalizedConversationIds.has(row.conversationId))) {
    throw new ConversationRepositoryDataError()
  }
  const messagesByConversationId = groupMessageRows(messageRows)
  // Build snapshots in this JS realm even when the native driver owns the row array.
  return Array.from(states, (state) => {
    const normalized = composeNormalizedConversation(
      state,
      messagesByConversationId.get(state.conversationId) ?? [],
    )
    if (!normalized || normalized.id !== state.conversationId || !isFullConversationRecord(normalized)) {
      throw new ConversationRepositoryDataError()
    }
    return normalized
  })
}

// Cover set changes that don't go through the state upsert triggers.
async function advanceSearchRevision(transaction: SqliteExecutor): Promise<void> {
  const { changes } = await transaction.run('UPDATE conversation_search_revision SET revision = revision + 1 WHERE id = 1')
  if (changes !== 1) throw new ConversationRepositoryDataError()
}

async function migrateLegacyConversationRecords(
  database: SqliteExecutor,
): Promise<void> {
  if (!(await hasConversationColumn(database, 'payloadJson'))) return
  const rows = await database.getAll<ConversationRecordRow>(
    `SELECT record.id, record.payloadJson
     FROM conversation_records AS record
     LEFT JOIN conversation_record_state AS state ON state.conversationId = record.id
     WHERE state.conversationId IS NULL
     ORDER BY record.updatedAt ASC, record.id ASC`,
  )
  if (!rows.length) return
  for (const row of rows) {
    if (!row.id || typeof row.payloadJson !== 'string') continue
    let parsedValue: unknown
    try {
      parsedValue = JSON.parse(row.payloadJson)
    } catch {
      continue
    }
    const conversation = parseMigratableConversationRecord(parsedValue, row.id)
    if (!conversation) continue
    await upsertNormalizedRows(database, conversation)
  }
}

async function ensureConversationTables(database: SqliteExecutor): Promise<void> {
  await database.exec(`
    CREATE TABLE IF NOT EXISTS conversation_records (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      providerId TEXT NOT NULL,
      model TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_record_state (
      conversationId TEXT PRIMARY KEY NOT NULL,
      stateJson TEXT NOT NULL,
      messageCount INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_message_records (
      conversationId TEXT NOT NULL,
      id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      messageJson TEXT NOT NULL,
      PRIMARY KEY (conversationId, id),
      UNIQUE (conversationId, ordinal)
    );
    CREATE INDEX IF NOT EXISTS conversation_message_records_order
      ON conversation_message_records (conversationId, ordinal);
    CREATE INDEX IF NOT EXISTS conversation_records_history_order
      ON conversation_records (updatedAt DESC, id ASC);
  `)
}

async function hasConversationColumn(database: SqliteExecutor, column: string): Promise<boolean> {
  const rows = await database.getAll<ConversationColumnRow>('PRAGMA table_info(conversation_records)')
  return rows.some((row) => row.name === column)
}

async function hasRequiredConversationPayloadColumn(database: SqliteExecutor): Promise<boolean> {
  const rows = await database.getAll<ConversationColumnRow>('PRAGMA table_info(conversation_records)')
  return rows.some((row) => row.name === 'payloadJson' && row.notnull === 1)
}

async function removePayloadMirrorIfSafe(database: SqliteExecutor): Promise<boolean> {
  if (!(await hasConversationColumn(database, 'payloadJson'))) return true

  try {
    await migrateLegacyConversationRecords(database)
  } catch (error) {
    if (error instanceof ConversationRepositoryDataError) return false
    throw error
  }
  const records = await database.getAll<{ id: string }>(
    'SELECT id FROM conversation_records ORDER BY updatedAt DESC, id ASC',
  )
  const states = await database.getAll<{ conversationId: string }>(
    'SELECT conversationId FROM conversation_record_state ORDER BY conversationId ASC',
  )
  if (records.length !== states.length) return false
  const recordIds = new Set(records.map((row) => row.id))
  const stateIds = new Set(states.map((row) => row.conversationId))
  if (recordIds.size !== records.length || stateIds.size !== states.length) return false
  for (const id of recordIds) if (!stateIds.has(id)) return false

  const normalizedStates = await database.getAll<ConversationStateRow>(
    `SELECT state.conversationId, state.stateJson, state.messageCount
     FROM conversation_record_state AS state
     JOIN conversation_records AS record ON record.id = state.conversationId
     ORDER BY record.updatedAt DESC, record.id ASC`,
  )
  const messageRows = await database.getAll<ConversationMessageRow>(
    'SELECT conversationId, id, ordinal, messageJson FROM conversation_message_records ORDER BY conversationId, ordinal',
  )
  if (messageRows.some((row) => !stateIds.has(row.conversationId))) return false
  const messagesByConversationId = groupMessageRows(messageRows)
  try {
    for (const state of normalizedStates) {
      const normalized = composeNormalizedConversation(
        state,
        messagesByConversationId.get(state.conversationId) ?? [],
      )
      if (!normalized || normalized.id !== state.conversationId || !isFullConversationRecord(normalized)) return false
    }
  } catch {
    return false
  }

  await database.run('DROP INDEX IF EXISTS conversation_records_history_order')
  const columns = await database.getAll<ConversationColumnRow>('PRAGMA table_info(conversation_records)')
  const providerRequired = columns.find((column) => column.name === 'providerId')?.notnull === 1
  const modelRequired = columns.find((column) => column.name === 'model')?.notnull === 1
  await database.run(`
    CREATE TABLE conversation_records_without_payload (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      providerId TEXT${providerRequired ? ' NOT NULL' : ''},
      model TEXT${modelRequired ? ' NOT NULL' : ''},
      updatedAt INTEGER NOT NULL
    )
  `)
  await database.run(`
    INSERT INTO conversation_records_without_payload (id, title, providerId, model, updatedAt)
    SELECT id, title, providerId, model, updatedAt FROM conversation_records
  `)
  await database.run('DROP TABLE conversation_records')
  await database.run('ALTER TABLE conversation_records_without_payload RENAME TO conversation_records')
  await database.run(`
    CREATE INDEX conversation_records_history_order
      ON conversation_records (updatedAt DESC, id ASC)
  `)
  return true
}

function parseMigratableConversationRecord(value: unknown, conversationId: string): Conversation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const conversation = value as Partial<Conversation>
  if (!parseConversationSnapshot(value) || conversation.id !== conversationId) return undefined
  if (!Array.isArray(conversation.messages)) return undefined
  return value as Conversation
}

function isFullConversationRecord(value: unknown): value is Conversation {
  if (!value || typeof value !== 'object') return false
  const conversation = value as Partial<Conversation>
  return typeof conversation.title === 'string' &&
    Number.isFinite(conversation.createdAt) &&
    Number.isFinite(conversation.updatedAt)
}

function assertNormalizedRecoveryCoverage(
  records: readonly { id: string }[],
  states: readonly { conversationId: string }[],
): void {
  if (records.length !== states.length) throw new ConversationRepositoryDataError()
  const recordIds = new Set(records.map((row) => row.id))
  const stateIds = new Set(states.map((row) => row.conversationId))
  if (recordIds.size !== records.length || stateIds.size !== states.length) {
    throw new ConversationRepositoryDataError()
  }
  for (const id of recordIds) {
    if (!stateIds.has(id)) throw new ConversationRepositoryDataError()
  }
}

// Admission and settings can save live messages without going through the chat store.
// Prepare both the legacy mirror and normalized rows, never the exact restore snapshot.
function prepareLocalAttachmentRows(conversation: Conversation): Conversation {
  if (!conversation.messages.some(message => message.attachments?.length)) return conversation
  return {
    ...conversation,
    messages: conversation.messages.map(message => message.attachments?.length
      ? { ...message, attachments: sanitizeAttachmentsForPersistence(message.attachments) } : message),
  }
}

async function upsertConversation(
  database: SqliteExecutor,
  conversation: Conversation,
  requireLegacyPayloadOnInsert: boolean,
  localSave = false,
): Promise<void> {
  for (const message of conversation.messages) assertCapturedTextAttachments(message.attachments)
  if (!hasValidConversationAnswerVersions(conversation)) throw new ConversationRepositoryDataError()
  const previousRecord = await database.getFirst<{ id: string }>(
    'SELECT id FROM conversation_records WHERE id = ?',
    [conversation.id],
  )
  if (!previousRecord) {
    if (requireLegacyPayloadOnInsert) {
      await database.run(
        'INSERT OR REPLACE INTO conversation_records (id, title, providerId, model, updatedAt, payloadJson) VALUES (?, ?, ?, ?, ?, ?)',
        [conversation.id, conversation.title, conversation.providerId ?? null, conversation.model ?? null, conversation.updatedAt, JSON.stringify(conversation)],
      )
    } else {
      await database.run(
        'INSERT OR REPLACE INTO conversation_records (id, title, providerId, model, updatedAt) VALUES (?, ?, ?, ?, ?)',
        [conversation.id, conversation.title, conversation.providerId ?? null, conversation.model ?? null, conversation.updatedAt],
      )
    }
  } else {
    await database.run(
      'UPDATE conversation_records SET title = ?, providerId = ?, model = ?, updatedAt = ? WHERE id = ?',
      [conversation.title, conversation.providerId ?? null, conversation.model ?? null, conversation.updatedAt, conversation.id],
    )
  }

  await upsertNormalizedRows(database, conversation, localSave ? { preserveCommittedWritebacks: !!previousRecord } : undefined)
}

async function upsertNormalizedRows(
  database: SqliteExecutor,
  conversation: Conversation,
  localSave?: { preserveCommittedWritebacks: boolean },
): Promise<void> {
  const existingRows = await database.getAll<{ id: string; ordinal: number; messageJson: string }>(
    'SELECT id, ordinal, messageJson FROM conversation_message_records WHERE conversationId = ?',
    [conversation.id],
  )
  const existingById = new Map(existingRows.map((row) => [row.id, row]))
  let receiptWriteTime: number | undefined
  const nextIds = new Set(conversation.messages.map((message) => message.id))
  const reordersExistingMessages = conversation.messages.some((message, ordinal) => {
    const existing = existingById.get(message.id)
    return existing !== undefined && existing.ordinal !== ordinal
  })
  if (reordersExistingMessages) {
    // Free occupied ordinals only when retained messages actually move.
    // Content updates and tail appends/removals keep their existing ordinals.
    await database.run(
      'UPDATE conversation_message_records SET ordinal = ordinal + 1000000000 WHERE conversationId = ?',
      [conversation.id],
    )
  }
  for (const row of existingRows) {
    if (!nextIds.has(row.id)) {
      await database.run(
        'DELETE FROM conversation_message_records WHERE conversationId = ? AND id = ?',
        [conversation.id, row.id],
      )
    }
  }
  for (const [ordinal, message] of conversation.messages.entries()) {
    let messageJson = JSON.stringify(message)
    const existing = existingById.get(message.id)
    if (localSave?.preserveCommittedWritebacks && message.role === 'assistant' && existing
      && existing.messageJson !== messageJson && existing.messageJson.includes(WORKSPACE_WRITEBACK_TRACE_PREFIX)) {
      // A snapshot captured before a queued receipt commit can still contain valid user edits.
      const merged = preserveCommittedWorkspaceWritebackTraces(message, existing.messageJson)
      if (merged !== message) messageJson = JSON.stringify(merged)
    }
    if (existing?.ordinal === ordinal && existing.messageJson === messageJson) {
      if (reordersExistingMessages) {
        await database.run(
          'UPDATE conversation_message_records SET ordinal = ? WHERE conversationId = ? AND id = ?',
          [ordinal, conversation.id, message.id],
        )
      }
      continue
    }
    await database.run(
      `INSERT OR REPLACE INTO conversation_message_records (
         conversationId, id, ordinal, messageJson
       ) VALUES (?, ?, ?, ?)`,
      [conversation.id, message.id, ordinal, messageJson],
    )
    // Snapshot replacement and migration materialize history, not local send acknowledgements.
    if (localSave && !existing && message.role === 'user' && isComposerSubmissionId(message.id)) {
      if (receiptWriteTime === undefined) {
        receiptWriteTime = Date.now()
        await database.run('DELETE FROM conversation_composer_submission_receipts WHERE expiresAt < ?', [receiptWriteTime])
      }
      await database.run(
        `INSERT OR IGNORE INTO conversation_composer_submission_receipts (submissionId, conversationId, expiresAt) VALUES (?, ?, ?)`,
        [message.id, conversation.id, receiptWriteTime + CONVERSATION_COMPOSER_DRAFT_TTL_MS],
      )
    }
  }
  await database.run(
    'INSERT OR REPLACE INTO conversation_record_state (conversationId, stateJson, messageCount) VALUES (?, ?, ?)',
    [conversation.id, JSON.stringify({ ...conversation, messages: [] }), conversation.messages.length],
  )
}

function isComposerSubmissionId(id: string): boolean {
  return id.startsWith(CONVERSATION_COMPOSER_SUBMISSION_ID_PREFIX)
    && id.length > CONVERSATION_COMPOSER_SUBMISSION_ID_PREFIX.length && id.length <= 128
}

function addressedConversationState(row: AddressedConversationRow | null, conversationId: string) {
  if (!row || (row.recordId === null && row.conversationId === null)) return undefined
  if (row.recordId !== conversationId || row.conversationId !== conversationId) throw new ConversationRepositoryDataError()
  return row
}

async function readNormalizedConversationRecord(
  database: SqliteDatabase,
  conversationId: string,
  signal?: AbortSignal,
): Promise<Conversation | undefined> {
  for (let attempt = 0; attempt < SNAPSHOT_READ_ATTEMPTS; attempt++) {
    throwIfConversationReadAborted(signal)
    const snapshot = await database.transaction(async transaction => {
      throwIfConversationReadAborted(signal)
      const row = await transaction.getFirst<AddressedConversationRow>(SELECT_ADDRESSED_CONVERSATION_STATE, [conversationId])
      throwIfConversationReadAborted(signal)
      const state = addressedConversationState(row, conversationId)
      if (!state) return undefined
      const firstBatch = await readFirstConversationMessageBatch(transaction, [conversationId])
      throwIfConversationReadAborted(signal)
      return { state, firstBatch }
    })
    throwIfConversationReadAborted(signal)
    if (!snapshot) return undefined
    const { state, firstBatch } = snapshot
    if (!firstBatch.hasMore) {
      const conversation = composeNormalizedConversation(state, firstBatch.rows)
      if (conversation) return conversation
      throw new ConversationRepositoryDataError()
    }
    const batches = await readRemainingConversationMessageBatches(database, undefined, state.snapshotRevision, firstBatch, signal)
    throwIfConversationReadAborted(signal)
    if (batches) return decodeConversationInSlices(decodeNormalizedConversation(state, batches), signal)
  }
  throw new ConversationRecordChangedError()
}

async function readConversationPage(
  database: SqliteDatabase,
  { limit: pageLimit, cursor: pageCursor, signal }: ConversationSearchPageInput,
  search: boolean,
): Promise<ConversationSearchPage> {
  throwIfConversationReadAborted(signal)
  const limit = normalizeConversationPageLimit(pageLimit)
  const searchCursor = search ? decodeConversationSearchCursor(pageCursor) : undefined
  const cursor = search ? searchCursor : decodeConversationPageCursor(pageCursor)
  const { pageRows, messageBatches, hasMore, searchRevision } = await readConversationPageSnapshot(
    database, limit, cursor, search, searchCursor?.revision, signal,
  )
  throwIfConversationReadAborted(signal)
  const conversations = search
    ? await decodeConversationInSlices(decodeSearchConversations(pageRows, messageBatches), signal)
    : decodeConversationBrowsePage(pageRows, messageBatches[0] ?? [])
  throwIfConversationReadAborted(signal)
  const last = pageRows.at(-1)
  const seek = hasMore && last ? encodeConversationPageCursor(last.updatedAt, last.conversationId) : undefined
  return {
    conversations,
    unreadable: pageRows.length - conversations.length,
    hasMore,
    ...(seek ? { nextCursor: searchRevision === undefined ? seek : `${SEARCH_CURSOR_PREFIX}${searchRevision}:${seek}` } : {}),
  }
}

async function readConversationPageSnapshot(
  database: SqliteDatabase,
  limit: number,
  cursor: ReturnType<typeof decodeConversationPageCursor>,
  search: boolean,
  expectedSearchRevision: string | undefined,
  signal?: AbortSignal,
) {
  for (let attempt = 0; attempt < SNAPSHOT_READ_ATTEMPTS; attempt++) {
    throwIfConversationReadAborted(signal)
    const { pageRows, ids, firstBatch, hasMore, searchRevision } = await database.transaction(async transaction => {
      throwIfConversationReadAborted(signal)
      const select = `SELECT record.id AS conversationId, state.stateJson, state.messageCount, record.updatedAt
        FROM conversation_records AS record
        ${search ? 'LEFT JOIN' : 'JOIN'} conversation_record_state AS state ON state.conversationId = record.id`
      const { rows, searchRevision } = search
        ? await readConversationSearchMetadata(transaction, select, cursor, limit + 1)
        : { rows: await readOrderedConversationRows<ConversationPageRow>(transaction, select, 'conversationId', cursor, limit + 1), searchRevision: undefined }
      throwIfConversationReadAborted(signal)
      if (expectedSearchRevision !== undefined && expectedSearchRevision !== searchRevision) throw new ConversationSearchChangedError()
      const pageRows = rows.slice(0, limit)
      const ids = pageRows.filter(hasConversationPageState).map(row => row.conversationId)
      const firstBatch = search
        ? await readFirstConversationMessageBatch(transaction, ids)
        : { rows: await readConversationMessages(transaction, ids), hasMore: false }
      throwIfConversationReadAborted(signal)
      return { pageRows, ids, firstBatch, hasMore: rows.length > limit, searchRevision }
    })
    throwIfConversationReadAborted(signal)
    if (!firstBatch.hasMore) {
      return { pageRows, messageBatches: [firstBatch.rows], hasMore, searchRevision }
    }
    const messageBatches = await readRemainingConversationMessageBatches(database, ids, searchRevision, firstBatch, signal)
    throwIfConversationReadAborted(signal)
    if (messageBatches) return { pageRows, messageBatches, hasMore, searchRevision }
    // Only a first page can safely choose a different snapshot on retry.
    if (expectedSearchRevision !== undefined) throw new ConversationSearchChangedError()
  }
  throw new ConversationSearchChangedError()
}

async function readConversationSearchMetadata(
  transaction: SqliteExecutor,
  select: string,
  cursor: ReturnType<typeof decodeConversationPageCursor>,
  limit: number,
) {
  // An empty seek still needs a revision; otherwise a deletion or reorder could look like EOF.
  const rows = await readOrderedConversationRows<ConversationSearchMetadataRow>(transaction, select, 'conversationId', cursor, limit,
    ordered => `SELECT page.*, (${SELECT_SEARCH_REVISION}) AS searchRevision
      FROM (SELECT 1) AS guard LEFT JOIN (${ordered}) AS page ON true
      ORDER BY page.updatedAt DESC, page.conversationId ASC`,
  )
  const searchRevision = rows[0]?.searchRevision
  if (!isSearchRevision(searchRevision)) throw new ConversationRepositoryDataError()
  return { rows: rows.filter(row => row.conversationId !== null), searchRevision }
}

function toConversationHistoryRow({ id, title, updatedAt, excerpt, status }: ConversationHistoryProjection): ConversationHistoryRow {
  return { id, title, updatedAt, preview: formatHistoryPreview(excerpt), ...(isMessageStatus(status) ? { status } : {}) }
}

function historyProjectionSql(candidates: string): string {
  const assistantDiagnostic = (field: 'content' | 'responseText') => {
    const text = `coalesce(${field}, '')`
    const leading = `ltrim(${text}, ${SQL_TRIM_WHITESPACE})`
    const unfenced = `ltrim(substr(${leading}, 4), ${SQL_TRIM_WHITESPACE})`
    const fence = 'char(96,96,96)'
    // The full assistant text stays in SQLite: a marker can occur outside either excerpt.
    // Suppress structured diagnostic candidates rather than transferring the raw JSON for inspection.
    return `(instr(${text}, char(0)) > 0 OR instr(${text}, '"contextPrompt"') > 0
      OR instr(${text}, '"missingEvidence"') > 0 OR instr(${text}, '"fallbackReasons"') > 0
      OR instr(lower(${text}), 'mcp stdio is disabled') > 0
      OR substr(${leading}, 1, 1) = '{'
      OR (substr(${leading}, 1, 3) = ${fence}
          AND (substr(${unfenced}, 1, 1) = '{' OR lower(substr(${unfenced}, 1, 4)) = 'json')))`
  }
  const extract = (field: string) => `CASE WHEN json_valid(tail.messageJson) THEN
    CASE WHEN json_type(tail.messageJson, '$.${field}') = 'text' THEN json_extract(tail.messageJson, '$.${field}') END END`
  // Check the full assistant text before slicing. Normalize whitespace only
  // when an opening bracket and a possible spaced private tag are present.
  const privateTagPrefixes = ['think', 'thought', 'reasoning', '|channel|>', 'tool_call', 'islemind_mcp_call', 'islemind_tool_call', 'islemind_delegate']
  const hasPrivateTag = (text: string) => privateTagPrefixes.map(prefix => `instr(${text}, '<${prefix}') > 0`).join(' OR ')
  const possibleSpacedTag = privateTagPrefixes.map(prefix => `instr(lowerText, '${prefix}') > 0`).join(' OR ')
  const normalizedTagText = SQL_WHITESPACE_CODES.reduce((text, code) => `replace(${text}, char(${code}), '')`, 'lowerText')
  const assistantTag = `CASE
    WHEN instr(lowerText, '<') = 0 THEN 0
    WHEN ${hasPrivateTag('lowerText')} THEN 1
    WHEN lowerText GLOB ('*<[' || ${SQL_TRIM_WHITESPACE} || ']*') AND (${possibleSpacedTag})
      THEN ${hasPrivateTag(normalizedTagText)}
    ELSE 0 END`
  return `WITH history_page AS MATERIALIZED (${candidates}),
    last_message AS MATERIALIZED (
      SELECT page.id, page.title, page.updatedAt, ${extract('role')} AS role, ${extract('status')} AS status,
        ${extract('content')} AS content, ${extract('responseText')} AS responseText
      FROM history_page AS page
      LEFT JOIN conversation_message_records AS tail ON tail.conversationId = page.id AND tail.ordinal = page.messageCount - 1
    ), selected_message AS (
      SELECT id, title, updatedAt, status, role,
        CASE WHEN role = 'user' OR (role = 'assistant' AND NOT (
          ${assistantDiagnostic('content')} OR ${assistantDiagnostic('responseText')}
        )) THEN coalesce(responseText, content) END AS text
      FROM last_message
    ), visible_message AS (
      SELECT id, title, updatedAt, status,
        CASE WHEN role = 'user' OR NOT (${assistantTag}) THEN text END AS text
      FROM (SELECT *, lower(text) AS lowerText FROM selected_message)
    )
    SELECT id, title, updatedAt, status, CASE WHEN length(text) > ${HISTORY_PREVIEW_HEAD_SCAN + HISTORY_PREVIEW_TAIL_SCAN}
      THEN substr(text, 1, ${HISTORY_PREVIEW_HEAD_SCAN}) || '${HISTORY_PREVIEW_SEPARATOR}' || substr(text, -${HISTORY_PREVIEW_TAIL_SCAN})
      ELSE substr(text, 1, ${HISTORY_PREVIEW_HEAD_SCAN + HISTORY_PREVIEW_TAIL_SCAN}) END AS excerpt
    FROM visible_message ORDER BY updatedAt DESC, id ASC`
}

function readOrderedConversationRows<Row extends object>(
  database: SqliteExecutor,
  select: string,
  idColumn: 'id' | 'conversationId',
  cursor: ReturnType<typeof decodeConversationPageCursor>,
  limit: number,
  wrap: (ordered: string) => string = ordered => ordered,
): Promise<readonly Row[]> {
  const orderedLimit = 'ORDER BY record.updatedAt DESC, record.id ASC LIMIT ?'
  if (!cursor) return database.getAll<Row>(wrap(`${select} ${orderedLimit}`), [limit])
  // Seek by both indexed columns within a timestamp. Bound each disjoint
  // range (including lookahead) before merging in the original cursor order.
  return database.getAll<Row>(
    wrap(`WITH same_time AS (${select} WHERE record.updatedAt = ? AND record.id > ? ${orderedLimit}),
          older AS (${select} WHERE record.updatedAt < ? ${orderedLimit})
     SELECT * FROM same_time UNION ALL SELECT * FROM older
     ORDER BY updatedAt DESC, ${idColumn} ASC LIMIT ?`),
    [cursor.updatedAt, cursor.id, limit, cursor.updatedAt, limit, limit],
  )
}

async function readRemainingConversationMessageBatches(
  database: SqliteDatabase,
  pageIds: readonly string[] | undefined,
  revision: string | null | undefined,
  firstBatch: ConversationMessageBatch,
  signal?: AbortSignal,
): Promise<ReadonlyArray<readonly ConversationMessageRow[]> | undefined> {
  if (typeof revision !== 'string') throw new ConversationRepositoryDataError()
  const batches = [firstBatch.rows]
  let batch = firstBatch
  while (batch.hasMore) {
    // Even a driver that resolves in a microtask must let input and file work run.
    await yieldConversationRead()
    throwIfConversationReadAborted(signal)
    const next = await readNextConversationMessageBatch(database, pageIds, revision, batch.rows[batch.rows.length - 1], signal)
    throwIfConversationReadAborted(signal)
    if (!next) return undefined
    batches.push(next.rows)
    batch = next
  }
  return batches
}

function readConversationMessages(
  transaction: SqliteExecutor,
  ids: readonly string[],
): Promise<readonly ConversationMessageRow[]> {
  if (!ids.length) return Promise.resolve([])
  return transaction.getAll<ConversationMessageRow>(
    `${SELECT_CONVERSATION_MESSAGES} WHERE conversationId IN (${ids.map(() => '?').join(',')})
     ORDER BY conversationId, ordinal`, ids,
  )
}

async function readFirstConversationMessageBatch(transaction: SqliteExecutor, ids: readonly string[]): Promise<ConversationMessageBatch> {
  if (!ids.length) return { rows: [], hasMore: false }
  const filter = `conversationId IN (${ids.map(() => '?').join(',')})`
  const rows = await transaction.getAll<ConversationMessageBatchRow>(
    conversationMessageBatchSql(columns => `SELECT ${columns} FROM conversation_message_records WHERE ${filter}`),
    [...ids, ...ids],
  )
  return toConversationMessageBatch(rows)
}

async function readNextConversationMessageBatch(
  database: SqliteDatabase,
  pageIds: readonly string[] | undefined,
  revision: string,
  after: ConversationMessageRow,
  signal?: AbortSignal,
): Promise<ConversationMessageBatch | undefined> {
  // Search depends on page order; opening one ID only depends on its own record.
  const revisionSource = pageIds ? SELECT_SEARCH_REVISION : SELECT_RECORD_REVISION
  const select = (columns: string) => `SELECT ${columns} FROM conversation_message_records
     WHERE (SELECT matches FROM search_guard) AND conversationId = ? AND ordinal > (
       SELECT ordinal FROM conversation_message_records WHERE conversationId = ? AND id = ?
     )
     ${pageIds ? `UNION ALL
     SELECT ${columns} FROM conversation_message_records
     WHERE (SELECT matches FROM search_guard) AND conversationId IN (${pageIds.map(() => '?').join(',')}) AND conversationId > ?` : ''}`
  const scope = [after.conversationId, after.conversationId, after.id, ...(pageIds ? [...pageIds, after.conversationId] : [])]
  const rows = await database.getAll<ConversationMessageBatchRow | { conversationId: null }>(
    conversationMessageBatchSql(select, revisionSource),
    [...(pageIds ? [] : [after.conversationId]), revision, ...scope, ...scope],
    signal,
  )
  // The guard returns either the window (possibly empty) or just its mismatch marker.
  if (rows[0]?.conversationId === null) return undefined
  return toConversationMessageBatch(rows as readonly ConversationMessageBatchRow[])
}

function conversationMessageBatchSql(select: (columns: string) => string, revisionSource?: string): string {
  // SQLite can obtain octet_length of a direct column from the record header.
  // Stream sizes until the first excluded row, and reuse that boundary for the
  // payload limit and continuation flag. Always admit the first row, even if oversized.
  const guard = revisionSource ? `search_guard AS MATERIALIZED (SELECT ((${revisionSource}) IS ?) AS matches),` : ''
  const mismatch = revisionSource ? 'UNION ALL SELECT NULL, NULL, NULL, NULL, 0 WHERE NOT (SELECT matches FROM search_guard)' : ''
  return `WITH ${guard} candidates AS NOT MATERIALIZED (
      ${select('conversationId, ordinal, octet_length(messageJson) AS bytes')}
      ORDER BY conversationId, ordinal LIMIT ${MESSAGE_READ_BATCH_SIZE + 1}
    ), sized AS NOT MATERIALIZED (
      SELECT row_number() OVER message_order AS position, bytes, sum(bytes) OVER message_order AS runningBytes
      FROM candidates WINDOW message_order AS (ORDER BY conversationId, ordinal ROWS UNBOUNDED PRECEDING)
    ), boundary AS MATERIALIZED (
      SELECT position - 1 AS admitted FROM sized
      WHERE (position = 2 AND runningBytes > ${MESSAGE_READ_BATCH_BYTES})
         OR (position > 2 AND runningBytes - bytes <= ${MESSAGE_READ_BATCH_BYTES}
             AND (runningBytes > ${MESSAGE_READ_BATCH_BYTES} OR position > ${MESSAGE_READ_BATCH_SIZE}))
      LIMIT 1
    )
    ${select(`${CONVERSATION_MESSAGE_COLUMNS}, EXISTS(SELECT 1 FROM boundary) AS batchHasMore`)}
    ${mismatch}
    ORDER BY conversationId, ordinal LIMIT coalesce((SELECT admitted FROM boundary), ${MESSAGE_READ_BATCH_SIZE})`
}

function toConversationMessageBatch(rows: readonly ConversationMessageBatchRow[]): ConversationMessageBatch {
  return { rows, hasMore: rows[0]?.batchHasMore === 1 }
}

function hasConversationPageState(row: ConversationPageRow): row is ConversationPageRow & ConversationStateRow {
  return row.stateJson !== null && row.messageCount !== null
}

function decodeConversationBrowsePage(pageRows: readonly ConversationPageRow[], messageRows: readonly ConversationMessageRow[]): Conversation[] {
  const messagesById = groupMessageRows(messageRows)
  const conversations: Conversation[] = []
  for (const row of pageRows) {
    if (!hasConversationPageState(row)) continue
    try {
      const conversation = composeNormalizedConversation(row, messagesById.get(row.conversationId) ?? [])
      if (conversation) conversations.push(conversation)
    } catch {
      // Corrupt local rows must not hide other conversations in this page.
    }
  }
  return conversations
}

async function decodeConversationInSlices<Result>(
  decode: Generator<void, Result>,
  signal?: AbortSignal,
): Promise<Result> {
  for (;;) {
    throwIfConversationReadAborted(signal)
    const deadline = performance.now() + DECODE_SLICE_MS
    for (let step = 1; step <= DECODE_SLICE_STEPS; step++) {
      const next = decode.next()
      if (next.done) return next.value
      if (step % DECODE_CLOCK_INTERVAL === 0 && performance.now() >= deadline) break
    }
    await yieldConversationRead()
  }
}

function yieldConversationRead(): Promise<void> {
  const scheduler = (globalThis as typeof globalThis & {
    scheduler?: { postTask?: (work: () => void) => Promise<void> }
  }).scheduler
  // Yield to input without paying the browser's nested timer clamp when supported.
  if (typeof scheduler?.postTask === 'function') return scheduler.postTask(() => {})
  return new Promise<void>(resolve => setTimeout(resolve, 0))
}

function* decodeNormalizedConversation(
  state: ConversationStateRow,
  batches: ReadonlyArray<readonly ConversationMessageRow[]>,
): Generator<void, Conversation> {
  const base = parseConversationBase(state, batches.reduce((count, batch) => count + batch.length, 0))
  if (!base) throw new ConversationRepositoryDataError()
  const messages: Conversation['messages'] = []
  for (const batch of batches) {
    for (const row of batch) {
      messages.push(decodeConversationMessage(state.conversationId, row, messages.length))
      yield
    }
  }
  return composeConversation(base, messages)
}

function* decodeSearchConversations(
  pageRows: readonly ConversationPageRow[],
  batches: ReadonlyArray<readonly ConversationMessageRow[]>,
): Generator<void, Conversation[]> {
  const states = new Map(pageRows.map(row => [row.conversationId, row]))
  const decoded = new Map<string, Conversation>()
  let currentId: string | undefined
  let current: { base: Conversation; count: number; messages: Conversation['messages'] } | undefined

  function finishRecord(base: Conversation, messages: Conversation['messages']) {
    try {
      decoded.set(base.id, composeConversation(base, messages))
    } catch {
      // Invalid answer versions cannot hide the other records on the page.
    }
  }

  function finishCurrent() {
    if (current && current.messages.length === current.count) finishRecord(current.base, current.messages)
  }

  // Message batches are already in (conversationId, ordinal) order. Decode
  // in that order without building a second full set of raw message arrays.
  for (const batch of batches) {
    for (const row of batch) {
      if (row.conversationId !== currentId) {
        finishCurrent()
        currentId = row.conversationId
        const state = states.get(currentId)
        states.delete(currentId)
        const count = state?.messageCount
        const base = state && count && parseSearchConversationBase(state)
        current = base && count ? { base, count, messages: [] } : undefined
      }
      yield
      if (!current) continue
      if (current.messages.length === current.count) {
        current = undefined
        continue
      }
      try {
        const message = decodeConversationMessage(current.base.id, row, current.messages.length)
        if ((message.responseText != null && typeof message.responseText !== 'string')
          || (message.content != null && typeof message.content !== 'string')) throw new ConversationRepositoryDataError()
        // Older supported rows may use `text`, or carry only `responseText`.
        const { text } = message as typeof message & { text?: unknown }
        current.messages.push(typeof message.content === 'string' ? message
          : { ...message, content: typeof text === 'string' ? text : message.responseText ?? '' })
      } catch {
        current = undefined
      }
    }
  }
  finishCurrent()
  for (const state of states.values()) {
    yield
    if (state.messageCount !== 0) continue
    const base = parseSearchConversationBase(state)
    if (base) finishRecord(base, [])
  }
  // Page order is based on update time, not the message index's ID order.
  return pageRows.flatMap(row => {
    const conversation = decoded.get(row.conversationId)
    return conversation ? [conversation] : []
  })
}

function parseSearchConversationBase(row: ConversationPageRow): Conversation | undefined {
  if (!hasConversationPageState(row)) return undefined
  const base = parseConversationBase(row, row.messageCount)
  return base && isFullConversationRecord(base)
    && (base.systemPrompt == null || typeof base.systemPrompt === 'string') ? base : undefined
}

function composeNormalizedConversation(
  state: ConversationStateRow,
  rows: readonly ConversationMessageRow[],
): Conversation | undefined {
  const base = parseConversationBase(state, rows.length)
  return base && composeConversation(base, Array.from(rows, (row, index) => decodeConversationMessage(state.conversationId, row, index)))
}

function parseConversationBase(state: ConversationStateRow, rowCount: number): Conversation | undefined {
  if (!Number.isSafeInteger(state.messageCount) || state.messageCount < 0 || rowCount !== state.messageCount) return undefined
  return parseConversationMetadata(state.stateJson, state.conversationId)
}

function decodeConversationMessage(conversationId: string, row: ConversationMessageRow, index: number): Conversation['messages'][number] {
  if (row.conversationId !== conversationId || row.ordinal !== index) throw new ConversationRepositoryDataError()
  let message: unknown
  try { message = JSON.parse(row.messageJson) } catch { throw new ConversationRepositoryDataError() }
  if (!isPersistedMessage(message) || message.id !== row.id) throw new ConversationRepositoryDataError()
  return message
}

function composeConversation(base: Conversation, messages: Conversation['messages']): Conversation {
  const conversation = { ...base, providerId: base.providerId ?? null, model: base.model ?? null, messages }
  if (!hasValidConversationAnswerVersions(conversation)) throw new ConversationRepositoryDataError()
  return conversation
}

function parseConversationMetadata(json: string, id: string): Conversation | undefined {
  let value: unknown
  try { value = JSON.parse(json) } catch { return undefined }
  if (!isConversationMetadata(value) || value.id !== id) return undefined
  return value as Conversation
}

function groupMessageRows(
  rows: readonly ConversationMessageRow[],
): Map<string, ConversationMessageRow[]> {
  const grouped = new Map<string, ConversationMessageRow[]>()
  for (const row of rows) appendMessageRow(grouped, row)
  return grouped
}

function appendMessageRow(grouped: Map<string, ConversationMessageRow[]>, row: ConversationMessageRow): void {
  const current = grouped.get(row.conversationId)
  if (current) current.push(row)
  else grouped.set(row.conversationId, [row])
}

function normalizeConversationPageLimit(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined) return DEFAULT_CONVERSATION_PAGE_SIZE
  return Math.min(MAX_CONVERSATION_PAGE_SIZE, Math.max(1, Math.floor(value)))
}

function throwIfConversationReadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('Conversation read was aborted.'), { name: 'AbortError' })
}

function confirmsSameWorkspaceWriteback(current: ProcessTrace, recovered: ProcessTrace): boolean {
  const existing = readCommittedWorkspaceWriteback(current)
  const expected = readCommittedWorkspaceWriteback(recovered)
  return !!existing && !!expected && existing.outcome === expected.outcome
    && existing.metadata.assistantRunId === expected.metadata.assistantRunId
    && existing.metadata.workspaceId === expected.metadata.workspaceId
    && existing.metadata.repositoryAuthorityRevision === expected.metadata.repositoryAuthorityRevision
    && existing.metadata.authorityRevision === expected.metadata.authorityRevision
}

function readCommittedWorkspaceWriteback(trace: ProcessTrace | undefined) {
  const metadata = trace?.metadata
  if (trace?.type !== 'system' || typeof trace.title !== 'string'
    || typeof trace.completedAt !== 'number' || !Number.isFinite(trace.completedAt)
    || !metadata || (metadata.origin !== 'returned' && metadata.origin !== 'recovered')
    || typeof metadata.assistantRunId !== 'string' || !metadata.assistantRunId
    || trace.id !== `${WORKSPACE_WRITEBACK_TRACE_PREFIX}${metadata.assistantRunId}`
    || typeof metadata.workspaceId !== 'string' || !metadata.workspaceId
    || typeof metadata.repositoryAuthorityRevision !== 'number' || !Number.isSafeInteger(metadata.repositoryAuthorityRevision)
    || metadata.repositoryAuthorityRevision < 0
    || typeof metadata.authorityRevision !== 'number' || !Number.isSafeInteger(metadata.authorityRevision)) return undefined
  if (trace.status === 'done' && (metadata.status === 'applied' || metadata.status === 'replayed')
    && metadata.authorityRevision > metadata.repositoryAuthorityRevision) return { metadata, outcome: 'applied' }
  if (trace.status === 'skipped' && metadata.status === 'no_changes'
    && metadata.authorityRevision === metadata.repositoryAuthorityRevision) return { metadata, outcome: 'no_changes' }
  return undefined
}

function preserveCommittedWorkspaceWritebackTraces(
  message: Conversation['messages'][number], previousJson: string,
): Conversation['messages'][number] {
  let previous: Conversation['messages'][number]
  try { previous = JSON.parse(previousJson) } catch { return message }
  if (previous?.role !== 'assistant' || previous.id !== message.id || !Array.isArray(previous.retrievalTrace)) return message
  const committedById = new Map(previous.retrievalTrace.filter(readCommittedWorkspaceWriteback).map(trace => [trace.id, trace]))
  if (!committedById.size) return message
  const current = Array.isArray(message.retrievalTrace) ? message.retrievalTrace : []
  let changed = false
  const merged = current.map(trace => {
    const committed = committedById.get(trace?.id)
    if (!committed) return trace
    committedById.delete(trace.id)
    if (readCommittedWorkspaceWriteback(trace)) return trace
    changed = true
    return committed
  })
  return changed || committedById.size ? { ...message, retrievalTrace: [...merged, ...committedById.values()] } : message
}

function isConversationPageTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER
}

function encodeConversationPageCursor(updatedAt: number | undefined, id: string): string {
  if (!isConversationPageTimestamp(updatedAt)) throw new ConversationRepositoryDataError()
  return `${updatedAt}:${encodeURIComponent(id)}`
}

function decodeConversationPageCursor(value: string | undefined): { updatedAt: number; id: string } | undefined {
  if (value === undefined) return undefined
  const separator = value.indexOf(':')
  if (separator <= 0) throw new ConversationRepositoryDataError()
  const updatedAt = Number(value.slice(0, separator))
  let id: string
  try {
    id = decodeURIComponent(value.slice(separator + 1))
  } catch {
    throw new ConversationRepositoryDataError()
  }
  if (!isConversationPageTimestamp(updatedAt) || !id) throw new ConversationRepositoryDataError()
  return { updatedAt, id }
}

function isSearchRevision(value: unknown): value is string {
  // Keep SQLite's full signed-integer range exact across JS and the platform bridge.
  return typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value)
    && (value.length < MAX_SQLITE_REVISION.length || value <= MAX_SQLITE_REVISION)
}

function decodeConversationSearchCursor(value: string | undefined) {
  if (value === undefined) return undefined
  if (!value.startsWith(SEARCH_CURSOR_PREFIX)) throw new ConversationRepositoryDataError()
  const separator = value.indexOf(':', SEARCH_CURSOR_PREFIX.length)
  if (separator < 0) throw new ConversationRepositoryDataError()
  const revision = value.slice(SEARCH_CURSOR_PREFIX.length, separator)
  if (!isSearchRevision(revision)) throw new ConversationRepositoryDataError()
  const seek = value.slice(separator + 1)
  const cursor = decodeConversationPageCursor(seek)
  try {
    if (cursor && encodeConversationPageCursor(cursor.updatedAt, cursor.id) === seek) return { ...cursor, revision }
  } catch { /* A malformed URI component is an invalid search cursor. */ }
  throw new ConversationRepositoryDataError()
}

function formatHistoryPreview(excerpt: string | null): string {
  const compact = (excerpt ?? '').replace(/\s+/g, ' ').trim()
  if (compact.length <= HISTORY_PREVIEW_LIMIT) return compact
  const visibleLength = HISTORY_PREVIEW_LIMIT - HISTORY_PREVIEW_SEPARATOR.length
  const headLength = Math.floor(visibleLength * 0.62)
  const head = compact.slice(0, headLength).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
  const tail = compact.slice(-(visibleLength - headLength)).replace(/^[\uDC00-\uDFFF]/, '').trimStart()
  return `${head}${HISTORY_PREVIEW_SEPARATOR}${tail}`
}

function isMessageStatus(value: unknown): value is MessageStatus {
  return value === 'sending' || value === 'streaming' || value === 'done' || value === 'error' || value === 'cancelled'
}

function isPersistedMessage(value: unknown): value is Conversation['messages'][number] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  try { assertCapturedTextAttachments((value as { attachments?: unknown }).attachments) } catch { return false }
  const message = value as Partial<Conversation['messages'][number]> & {
    text?: unknown
    responseText?: unknown
  }
  return typeof message.id === 'string'
    && (message.role === 'user' || message.role === 'assistant')
    && (message.providerId === undefined || (typeof message.providerId === 'string' && message.providerId.trim().length > 0))
    && (message.model === undefined || (typeof message.model === 'string' && message.model.trim().length > 0))
    && (
      typeof message.content === 'string'
      || typeof message.text === 'string'
      || typeof message.responseText === 'string'
    )
    && (message.timestamp === undefined || Number.isFinite(message.timestamp))
    && (
      message.status === undefined || isMessageStatus(message.status)
    )
}

function isConversationMetadata(value: unknown): value is Pick<Conversation, 'id' | 'providerId' | 'model'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const conversation = value as Partial<Conversation>
  return typeof conversation.id === 'string' && conversation.id.trim().length > 0
    && (conversation.providerId == null || typeof conversation.providerId === 'string')
    && (conversation.model == null || typeof conversation.model === 'string')
}
