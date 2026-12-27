import type { TFunction } from 'i18next'
import type { MessageCitation } from '@/types/contextContracts'

// Compare the full capture, including rows hidden behind “show more”. These
// labels explain a choice; they never identify a source for navigation.
export function capturedSourceLabels(citations: readonly MessageCitation[], t: TFunction) {
  const groups = new Map<string, { count: number; sections: Map<number, number> }>()
  const rows = citations.map(({ title, type, chunkIndex }) => {
    const name = title.trim() || t('source.source')
    const key = type + ':' + name.normalize('NFC')
    const group = groups.get(key) ?? { count: 0, sections: new Map<number, number>() }
    group.count++
    groups.set(key, group)
    const section = type === 'knowledge' && chunkIndex !== undefined && Number.isInteger(chunkIndex)
      && chunkIndex >= 0 && chunkIndex < Number.MAX_SAFE_INTEGER
      ? chunkIndex + 1 : undefined
    if (section !== undefined) group.sections.set(section, (group.sections.get(section) ?? 0) + 1)
    return { name, group, section }
  })
  return rows.map(({ name, group, section }) => ({
    title: name,
    sameTitle: group.count > 1,
    section: group.count > 1 && section !== undefined && group.sections.get(section) === 1
      ? t('source.citation', { index: section }) : undefined,
  }))
}

// Captured-list position is not an inline citation label. Only an unambiguous
// exact identity can select a source; missing/duplicate IDs never select a peer.
export function resolveCapturedCitation(
  citations: readonly MessageCitation[],
  id: string | undefined,
): MessageCitation | undefined {
  if (typeof id !== 'string' || !id.trim()) return undefined
  let selected: MessageCitation | undefined
  for (const citation of citations) {
    if (citation.id !== id) continue
    if (selected) return undefined
    selected = citation
  }
  return selected
}

export function buildSourceCitationNavigation(citations: readonly MessageCitation[], id: string | undefined) {
  const counts = new Map<string, number>()
  citations.forEach(citation => counts.set(citation.id, (counts.get(citation.id) ?? 0) + 1))
  const selectable = new Set(citations.filter(citation => citation.id.trim() && counts.get(citation.id) === 1).map(citation => citation.id))
  const selected = resolveCapturedCitation(citations, id)
  const selectedIndex = selected ? citations.indexOf(selected) : -1
  const previous = selectedIndex < 0 ? undefined : citations.slice(0, selectedIndex).reverse().find(citation => selectable.has(citation.id))
  const next = selectedIndex < 0 ? undefined : citations.slice(selectedIndex + 1).find(citation => selectable.has(citation.id))
  return { selected, selectedIndex, selectable, previous, next }
}
