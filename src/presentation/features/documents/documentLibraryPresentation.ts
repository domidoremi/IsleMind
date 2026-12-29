import { normalizeDocumentTitleForSearch, type DocumentSummary } from '@/modules/documents'
import type { DocumentLibrarySort } from './useDocumentLibraryViewState'
import { documentDateLabel } from './documentDatePresentation'

/** Keep the original title in the editor. Only the browser's suggested name is normalized. */
export function documentMarkdownFilename(title: string): string {
  const stem = title.trim().normalize('NFC').replace(/(?:\.md)+$/i, '')
    .replace(/[^\p{L}\p{N}\p{M}_.-]+/gu, '-').replace(/^[.-]+/, '')
    .slice(0, 80).replace(/[\uD800-\uDBFF]$/, '').replace(/[.-]+$/, '')
  const reserved = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(stem)
  return (reserved ? '_' : '') + (stem || 'document') + '.md'
}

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
  let collator: Intl.Collator | undefined
  const byTitle = (a: DocumentSummary, b: DocumentSummary) => (collator ??= new Intl.Collator(language)).compare(a.title, b.title)
  const compare = (a: DocumentSummary, b: DocumentSummary) => sort === 'title'
    ? byTitle(a, b) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    : b.updatedAt - a.updatedAt || byTitle(a, b) || a.id.localeCompare(b.id)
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

const HAN = /\p{Script=Han}/u
const HAN_RANGE_SIZE = 12

/** Fold only the heading, not the stored title, search text or locale-specific ordering. */
function titleInitial(title: string, language: string) {
  const code = title.trimStart().codePointAt(0)
  if (code === undefined) return '#'
  const initial = String.fromCodePoint(code)
  if (HAN.test(initial)) return initial
  const base = initial.normalize('NFKD').charAt(0)
  if (/[A-Za-z0-9]/.test(base)) return base.toLocaleUpperCase(language)
  if (/[ァ-ヶ]/.test(base)) return String.fromCharCode(base.charCodeAt(0) - 0x60)
  return /[ぁ-ゖ]/.test(base) ? base : '#'
}

function titleRows(documents: readonly DocumentSummary[], language: string) {
  const initials = documents.map(document => titleInitial(document.title, language))
  const rows: DocumentCatalogRow[] = []
  for (let start = 0; start < documents.length;) {
    const first = initials[start]
    // Use actual Han endpoints, not guessed readings. Keep equal initials together at the boundary.
    const range = HAN.test(first)
    let end = start + 1
    while (end < documents.length && (initials[end] === initials[end - 1]
      || (range && end - start < HAN_RANGE_SIZE && HAN.test(initials[end])))) end++
    const last = initials[end - 1]
    rows.push({ kind: 'heading', id: `group:${first}:${documents[start].id}`,
      ...(first === '#' ? { labelKey: 'taskWorkspace.catalog.otherTitles' } : { label: first === last ? first : `${first} … ${last}` }),
    })
    for (let i = start; i < end; i++) {
      const document = documents[i]
      rows.push({ kind: 'document', id: `document:${document.id}`, document })
    }
    start = end
  }
  return rows
}

export function buildDocumentCatalogRows(documents: readonly DocumentSummary[], sort: DocumentLibrarySort, language: string, now: number): DocumentCatalogRow[] {
  if (sort === 'title') return titleRows(documents, language)
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const week = new Date(today)
  week.setDate(week.getDate() - 6)
  const rows: DocumentCatalogRow[] = []
  let previousGroup = ''
  for (const document of documents) {
    const group = !Number.isFinite(new Date(document.updatedAt).getTime()) ? 'unknownTime'
      : document.updatedAt >= today.getTime() ? 'today'
      : document.updatedAt >= week.getTime() ? 'week' : 'earlier'
    if (group !== previousGroup) {
      rows.push({
        kind: 'heading', id: `group:${group}:${document.id}`,
        labelKey: `taskWorkspace.catalog.${group}`,
      })
      previousGroup = group
    }
    rows.push({ kind: 'document', id: `document:${document.id}`, document })
  }
  return rows
}
