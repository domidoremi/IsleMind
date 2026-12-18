import { useLayoutEffect } from 'react'
import { act, renderHook } from '@testing-library/react-native'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'
import { useDocumentCatalogController } from './useDocumentCatalogController'

jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }))
jest.mock('@/modules/documents', () => jest.requireActual('@/modules/documents/document'))

it.each([
  ['ready', 'ready'], ['ready', 'error'], ['error', 'ready'], ['error', 'error'],
] as const)('starts the next library in loading after %s, then shows its own %s result', async (previousStatus, nextStatus) => {
  const previous = { list: jest.fn(async () => {
    if (previousStatus === 'error') throw new Error('Previous library unavailable')
    return []
  }) } as unknown as DocumentRepository
  const pending = Promise.withResolvers<DocumentSummary[]>()
  const next = { list: jest.fn(() => pending.promise) } as unknown as DocumentRepository
  const commits: { repository: DocumentRepository; status: string; empty: boolean }[] = []
  const view = await renderHook(({ repository }: { repository: DocumentRepository }) => {
    const catalog = useDocumentCatalogController(repository)
    useLayoutEffect(() => {
      commits.push({ repository, status: catalog.status, empty: catalog.status === 'ready' && !catalog.retainingRows })
    })
    return catalog
  }, { initialProps: { repository: previous } })
  try {
    expect(view.result.current.status).toBe(previousStatus)
    commits.length = 0

    await view.rerender({ repository: next })
    expect(commits.length).toBeGreaterThan(0)
    expect(commits.every(commit => commit.repository === next && commit.status === 'loading' && !commit.empty)).toBe(true)

    const document = { id: 'current', title: 'Current library', createdAt: 1, updatedAt: 1 }
    await act(() => {
      if (nextStatus === 'ready') pending.resolve([document])
      else pending.reject(new Error('Current library unavailable'))
    })
    expect(view.result.current.status).toBe(nextStatus)
    expect(view.result.current.documents).toEqual(nextStatus === 'ready' ? [document] : [])
  } finally { await view.unmount() }
})
