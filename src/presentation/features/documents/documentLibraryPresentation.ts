import { normalizeDocumentTitleForSearch, type DocumentSummary } from '@/modules/documents'
import type { DocumentLibrarySort } from './useDocumentLibraryViewState'
import { documentDateLabel } from './documentDatePresentation'

/** Use the full catalog so the label is independent of filtering and row order. */
export function describeSameTitleDocuments(documents: readonly DocumentSummary[], language: string, numberLabel: (number: number) => string) {
  const byTitle = new Map<string, DocumentSummary[]>()
  for (const document of documents) {
    const title = document.title.normalize('NFC')
    const peers = byTitle.get(title)
    if (peers) peers.push(document)
    else byTitle.set(title, [document])
  }
  const descriptions = new Map<string, string>()
  for (const peers of byTitle.values()) {
    if (peers.length < 2) continue
    const byTime = new Map<string, DocumentSummary[]>()
    for (const document of peers) {
      const time = documentDateLabel(document.updatedAt, language)
      const matches = byTime.get(time)
      if (matches) matches.push(document)
      else byTime.set(time, [document])
    }
    for (const [time, matches] of byTime) {
      if (matches.length === 1) descriptions.set(matches[0].id, time)
      else matches.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .forEach((document, index) => descriptions.set(document.id, `${time} · ${numberLabel(index + 1)}`))
    }
  }
  return descriptions
}

export function createDocumentSummarySelector(documents: readonly DocumentSummary[], sort: DocumentLibrarySort, language: string) {
  const compare = (a: DocumentSummary, b: DocumentSummary) => sort === 'title'
    ? a.title.localeCompare(b.title, language) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    : b.updatedAt - a.updatedAt || a.title.localeCompare(b.title, language) || a.id.localeCompare(b.id)
  let titles: Map<DocumentSummary, string> | undefined
  let ordered: readonly DocumentSummary[] | undefined

  return (query: string): readonly DocumentSummary[] => {
    const needle = normalizeDocumentTitleForSearch(query, language).trim()
    // A restored search can be narrow. Don't sort unrelated documents until the full catalog is shown.
    if (!needle) return ordered ??= [...documents].sort(compare)
    const searchTitles = titles ??= new Map(documents.map(document => [document, normalizeDocumentTitleForSearch(document.title, language)]))
    const matches = (ordered ?? documents).filter(document => searchTitles.get(document)?.includes(needle))
    return ordered ? matches : matches.sort(compare)
  }
}

export type DocumentCatalogRow =
  | { kind: 'heading'; id: string; labelKey?: string; label?: string }
  | { kind: 'document'; id: string; document: DocumentSummary }

export function buildDocumentCatalogRows(documents: readonly DocumentSummary[], sort: DocumentLibrarySort, language: string, now: number): DocumentCatalogRow[] {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const week = new Date(today)
  week.setDate(week.getDate() - 6)
  const rows: DocumentCatalogRow[] = []
  let previousGroup = ''
  for (const document of documents) {
    const first = sort === 'title' ? document.title.trim().slice(0, 1).toLocaleUpperCase(language) : ''
    const group = sort === 'title' ? (/^[A-Z0-9]$/.test(first) ? first : '#')
      : !Number.isFinite(new Date(document.updatedAt).getTime()) ? 'unknownTime'
        : document.updatedAt >= today.getTime() ? 'today'
        : document.updatedAt >= week.getTime() ? 'week' : 'earlier'
    if (group !== previousGroup) {
      rows.push({
        kind: 'heading', id: `group:${group}:${document.id}`,
        ...(sort === 'title' ? group === '#' ? { labelKey: 'taskWorkspace.catalog.otherTitles' } : { label: group }
          : { labelKey: `taskWorkspace.catalog.${group}` }),
      })
      previousGroup = group
    }
    rows.push({ kind: 'document', id: `document:${document.id}`, document })
  }
  return rows
}
