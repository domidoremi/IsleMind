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

function catalogSummary({ id, title, createdAt, updatedAt }: DocumentSummary): DocumentSummary {
  return { id, title, createdAt, updatedAt }
}

function sameCatalogSummary(document: DocumentSummary, existing: DocumentSummary): boolean {
  return document.id === existing.id && document.title === existing.title
    && document.createdAt === existing.createdAt && document.updatedAt === existing.updatedAt
}

function createViewState(repository: DocumentRepository) {
  let snapshot: DocumentLibrarySnapshot = { documents: [], query: '', hasSnapshot: false, sort: 'updated' }
  let scrollOffset = 0
  let mutationRevision = 0
  const listeners = new Set<() => void>()
  const publish = (next: DocumentLibrarySnapshot) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  const setDocuments = (documents: DocumentSummary[]) => {
    const previous = snapshot.documents
    // Focus still re-reads storage, but unchanged summaries keep the derived catalog reusable.
    if (snapshot.hasSnapshot && previous.length === documents.length
      && documents.every((document, index) => sameCatalogSummary(document, previous[index]))) return
    // Unchanged rows retain pending save ownership even when another row or the order changes.
    const previousById = new Map(previous.map(document => [document.id, document]))
    const summaries = documents.map(document => {
      const existing = previousById.get(document.id)
      return existing && sameCatalogSummary(document, existing) ? existing : catalogSummary(document)
    })
    publish({ ...snapshot, documents: summaries, hasSnapshot: true })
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
        const revision = mutationRevision
        const documents = await repository.list({ signal })
        if (signal.aborted) return
        // A read started before a write can still contain the previous catalog.
        if (revision !== mutationRevision) continue
        setDocuments(documents)
        return
      }
    },
    captureSave: (existingId?: string) => {
      const previous = existingId ? snapshot.documents.find(document => document.id === existingId) : undefined
      const revision = mutationRevision
      return (saved: DocumentSummary) => {
        // A late editor must not overwrite a newer save or resurrect a deleted row.
        const current = snapshot.documents.find(document => document.id === saved.id)
        if (current !== previous || (existingId && !previous && revision !== mutationRevision)) return
        mutationRevision++
        const documents = [catalogSummary(saved), ...snapshot.documents.filter(document => document.id !== saved.id)]
        publish({ ...snapshot, documents, hasSnapshot: true })
      }
    },
    removeDocument: (id: string) => {
      mutationRevision++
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

function getViewState(repository: DocumentRepository) {
  let state = viewStates.get(repository)
  if (!state) {
    state = createViewState(repository)
    viewStates.set(repository, state)
  }
  return state
}

export function captureDocumentCatalogSave(repository: DocumentRepository, existingId?: string) {
  return getViewState(repository).captureSave(existingId)
}

export function useDocumentLibraryViewState(repository: DocumentRepository) {
  const state = getViewState(repository)
  const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
  return { ...snapshot, listKey: state.listKey, refreshDocuments: state.refreshDocuments, setQuery: state.setQuery, setSort: state.setSort,
    setOpenedId: state.setOpenedId, getScrollOffset: state.getScrollOffset, setScrollOffset: state.setScrollOffset }
}
