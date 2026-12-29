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
  async function restore(f: ReturnType<typeof fixture>, snapshot: Partial<PortableKnowledgeSnapshot>) {
    if (route === 'prepare') return f.service.prepareImportSnapshot(snapshot)
    await f.service.importSnapshot(snapshot)
    expect(f.replaceSnapshot).toHaveBeenCalledTimes(1)
    return f.replaceSnapshot.mock.calls[0][0]
  }

  it.each(['empty content', 'missing ID', 'orphan', 'missing chunk', 'duplicate ordinal', 'duplicate chunk ID',
    'duplicate document ID', 'invalid ordinal', 'missing title', 'blank memory'])(
    'rejects a damaged snapshot without replacing existing data: %s', async damage => {
      const f = fixture({})
      const snapshot = await f.service.exportSnapshot()
      const chunk = { id: 'c1', documentId: 'document-1', title: 'Notes', content: 'Retained', ordinal: 0, createdAt: 1_000 }
      snapshot.documents[0].chunkCount = 1
      snapshot.chunks.push(chunk)
      if (damage === 'empty content') chunk.content = ''
      if (damage === 'missing ID') chunk.id = ' '
      if (damage === 'orphan') chunk.documentId = 'unknown'
      if (damage === 'missing chunk') snapshot.chunks = []
      if (damage === 'invalid ordinal') chunk.ordinal = -1
      if (damage === 'duplicate document ID') snapshot.documents.push({ ...snapshot.documents[0], id: ' document-1 ' })
      if (damage === 'duplicate ordinal' || damage === 'duplicate chunk ID') {
        snapshot.documents[0].chunkCount = 2
        snapshot.chunks.push(damage === 'duplicate ordinal' ? { ...chunk, id: 'c2' } : { ...chunk, id: ' c1 ', ordinal: 1 })
      }
      if (damage === 'missing title') snapshot.documents[0].title = ' '
      if (damage === 'blank memory') snapshot.memories.push({ id: 'm1', content: '', status: 'pending', createdAt: 1, updatedAt: 1 })

      await expect(restore(f, snapshot)).rejects.toThrow(TypeError)
      expect(f.replaceSnapshot).not.toHaveBeenCalled()
    },
  )

  it('does not interpret an array as an empty snapshot', async () => {
    const f = fixture({})
    await expect(restore(f, JSON.parse('[]'))).rejects.toThrow(TypeError)
    expect(f.replaceSnapshot).not.toHaveBeenCalled()
  })

  it('allows an empty or partial library and legacy chunks with a blank title', async () => {
    const f = fixture({})
    const snapshot = await f.service.exportSnapshot()
    snapshot.documents[0].chunkCount = 1
    snapshot.chunks.push({ id: 'chunk-1', documentId: 'document-1', title: '', content: 'Legacy notes', ordinal: 0, createdAt: 1_000 })
    expect((await restore(f, snapshot)).chunks[0]).toMatchObject({ title: 'Imported document', content: 'Legacy notes' })
    const empty = { documents: [], memories: [], chunks: [] }
    expect(await restore(fixture({}), empty)).toEqual(empty)
    expect(await restore(fixture({}), { memories: [] })).toEqual(empty)
  })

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
