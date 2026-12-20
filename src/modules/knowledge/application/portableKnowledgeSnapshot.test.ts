import { createPortableKnowledgeSnapshotService, type PortableKnowledgeSnapshot } from './portableKnowledgeSnapshot'
import {
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  type KnowledgeDocumentRecord,
  type KnowledgeRepository,
  type KnowledgeRepositoryOperationOptions,
  type KnowledgeRepositorySnapshot,
} from '../contracts'

function fixture(locations: Pick<KnowledgeDocumentRecord, 'rawPath' | 'sourceUri'>) {
  const stored: KnowledgeRepositorySnapshot = {
    memories: [], chunks: [], documents: [{
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
      id: 'document-1', title: 'Meeting notes', mimeType: 'text/plain',
      size: 100, chunkCount: 0, status: 'ready', createdAt: 1_000, updatedAt: 1_000,
      ...locations,
    }],
  }
  const repository = {
    loadSnapshot: async () => stored,
    prepareReplacementSnapshot: (snapshot: KnowledgeRepositorySnapshot) => snapshot,
  } satisfies Pick<KnowledgeRepository, 'loadSnapshot' | 'prepareReplacementSnapshot'>
  const replaceSnapshot = jest.fn(async (
    _snapshot: KnowledgeRepositorySnapshot,
    _options?: KnowledgeRepositoryOperationOptions,
  ) => undefined)
  const service = createPortableKnowledgeSnapshotService({
    repository: repository as KnowledgeRepository,
    replaceSnapshot,
    clock: { now: () => 2_000 },
    fallbackChunkTitle: () => 'Imported document',
  })
  return { service, replaceSnapshot }
}

describe.each(['prepare', 'import'] as const)('%s knowledge backup', route => {
  async function restore(f: ReturnType<typeof fixture>, snapshot: PortableKnowledgeSnapshot) {
    if (route === 'prepare') return f.service.prepareImportSnapshot(snapshot)
    await f.service.importSnapshot(snapshot)
    expect(f.replaceSnapshot).toHaveBeenCalledTimes(1)
    return f.replaceSnapshot.mock.calls[0][0]
  }

  it.each([
    {
      rawPath: '/storage/emulated/0/Documents/Meeting  notes.txt',
      sourceUri: 'file:///storage/emulated/0/Documents/Meeting%20%20notes.txt',
    },
    {
      rawPath: 'C:\\Documents\\Meeting  notes.txt',
      sourceUri: 'file:///C:/Documents/Meeting%20%20notes.txt',
    },
    {
      rawPath: '/storage/emulated/0/Documents/Meeting\tnotes.txt',
      sourceUri: 'file:///storage/emulated/0/Documents/Meeting  notes.txt',
    },
  ])('preserves original file locations through export and restore: $rawPath', async locations => {
    const f = fixture(locations)
    const exported = await f.service.exportSnapshot()

    expect(exported.documents[0]).toMatchObject(locations)
    const restored = await restore(f, exported)

    expect(restored.documents).toHaveLength(1)
    expect(restored.documents[0]).toMatchObject(locations)
  })

  it('recovers missing headings from CR-only lines without rewriting the saved chunk', async () => {
    const f = fixture({})
    const snapshot = await f.service.exportSnapshot()
    snapshot.documents[0].chunkCount = 1
    const content = '# Field notes\rBody\r## Meeting\rDetails'
    snapshot.chunks.push({
      id: 'chunk-1', documentId: 'document-1', title: 'Meeting notes', content, ordinal: 0, createdAt: 1_000,
    })

    const restored = await restore(f, snapshot)

    expect(restored.chunks[0]).toMatchObject({
      content, headingPath: ['Meeting notes', 'Field notes', 'Meeting'], semanticBoundary: 'heading',
    })
  })

  it('trims only surrounding whitespace from file locations', async () => {
    const locations = {
      rawPath: '/storage/emulated/0/Documents/Meeting  notes.txt',
      sourceUri: 'file:///storage/emulated/0/Documents/Meeting  notes.txt',
    }
    const f = fixture({
      rawPath: ' \t' + locations.rawPath + '\r\n ',
      sourceUri: ' \t' + locations.sourceUri + '\r\n ',
    })

    const restored = await restore(f, await f.service.exportSnapshot())

    expect(restored.documents[0]).toMatchObject(locations)
  })

  it.each([undefined, '', ' \t\r\n '])('omits missing or blank file locations: %p', async value => {
    const f = fixture({ rawPath: value, sourceUri: value })

    const restored = await restore(f, await f.service.exportSnapshot())

    expect(restored.documents[0]).not.toHaveProperty('rawPath')
    expect(restored.documents[0]).not.toHaveProperty('sourceUri')
  })
})
