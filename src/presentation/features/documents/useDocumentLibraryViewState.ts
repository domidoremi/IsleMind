import { useSyncExternalStore } from 'react'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'

interface DocumentLibrarySnapshot {
  documents: readonly DocumentSummary[]
  query: string
  hasSnapshot: boolean
  sort: DocumentLibrarySort
  openedId?: string
}

export type DocumentLibrarySort = 'updated' | 'title'

let nextListKey = 0

function createViewState(repository: DocumentRepository) {
  let snapshot: DocumentLibrarySnapshot = { documents: [], query: '', hasSnapshot: false, sort: 'updated' }
  let scrollOffset = 0
  let deletionRevision = 0
  const listeners = new Set<() => void>()
  const publish = (next: DocumentLibrarySnapshot) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  const setDocuments = (documents: DocumentSummary[]) => {
    const previous = snapshot.documents
    // Focus still re-reads storage, but unchanged summaries keep the derived catalog reusable.
    if (snapshot.hasSnapshot && previous.length === documents.length && documents.every((document, index) => {
      const existing = previous[index]
      return document.id === existing.id && document.title === existing.title
        && document.createdAt === existing.createdAt && document.updatedAt === existing.updatedAt
    })) return
    publish({ ...snapshot, documents: [...documents], hasSnapshot: true })
  }
  return {
    listKey: nextListKey++,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refreshDocuments: async (signal: AbortSignal) => {
      while (!signal.aborted) {
        const revision = deletionRevision
        const documents = await repository.list({ signal })
        if (signal.aborted) return
        // A read started before a committed deletion can still contain the deleted row.
        if (revision !== deletionRevision) continue
        setDocuments(documents)
        return
      }
    },
    removeDocument: (id: string) => {
      deletionRevision++
      const documents = snapshot.documents.filter(document => document.id !== id)
      const openedId = snapshot.openedId === id ? undefined : snapshot.openedId
      if (documents.length === snapshot.documents.length && openedId === snapshot.openedId) return
      publish({ ...snapshot, documents, openedId })
    },
    setQuery: (query: string) => {
      if (snapshot.query === query) return
      scrollOffset = 0
      publish({ ...snapshot, query })
    },
    setSort: (sort: DocumentLibrarySort) => {
      if (snapshot.sort === sort) return false
      scrollOffset = 0
      publish({ ...snapshot, sort })
      return true
    },
    setOpenedId: (openedId: string) => publish({ ...snapshot, openedId }),
    getScrollOffset: () => scrollOffset,
    setScrollOffset: (offset: number) => { scrollOffset = Math.max(0, Number.isFinite(offset) ? offset : 0) },
  }
}

// Route replacement keeps only catalog summaries and search UI, never bodies or durable writes.
const viewStates = new WeakMap<DocumentRepository, ReturnType<typeof createViewState>>()

export function removeDeletedDocumentFromCatalog(repository: DocumentRepository, id: string) {
  viewStates.get(repository)?.removeDocument(id)
}

export function useDocumentLibraryViewState(repository: DocumentRepository) {
  let state = viewStates.get(repository)
  if (!state) {
    state = createViewState(repository)
    viewStates.set(repository, state)
  }
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
  return { ...snapshot, listKey: state.listKey, refreshDocuments: state.refreshDocuments, setQuery: state.setQuery, setSort: state.setSort,
    setOpenedId: state.setOpenedId, getScrollOffset: state.getScrollOffset, setScrollOffset: state.setScrollOffset }
}
