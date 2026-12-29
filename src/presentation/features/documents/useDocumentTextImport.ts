import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { DocumentTextImportError, type DocumentDraft, type DocumentRepository } from '@/modules/documents'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { captureDocumentCatalogSave } from './useDocumentLibraryViewState'

export type DocumentTextFilePicker = (options: { signal: AbortSignal; untitledTitle: string }) => Promise<DocumentDraft | undefined>
type ImportPhase = 'idle' | 'reading' | 'saving' | 'cancelling'
type ImportFailure = DocumentTextImportError['reason'] | 'save-failed'

export function useDocumentTextImport(repository: DocumentRepository, pickFile: DocumentTextFilePicker | undefined,
  untitledTitle: string, onImported: (id: string) => void) {
  const owner = useMemo(() => ({ repository, pickFile }), [repository, pickFile])
  const mountedOwner = useRef<typeof owner | null>(null)
  const focusedOwner = useRef<typeof owner | null>(null)
  const operation = useRef<{ owner: typeof owner; controller: AbortController; phase: ImportPhase } | null>(null)
  const [state, setState] = useState<{ owner: typeof owner; phase: ImportPhase; error?: ImportFailure }>({ owner, phase: 'idle' })

  useLayoutEffect(() => {
    mountedOwner.current = owner
    return () => {
      if (mountedOwner.current === owner) mountedOwner.current = null
      if (operation.current?.owner === owner) operation.current.controller.abort()
    }
  }, [owner])
  useFocusEffect(useCallback(() => {
    focusedOwner.current = owner
    setState({ owner, phase: operation.current ? 'cancelling' : 'idle' })
    return () => {
      if (focusedOwner.current === owner) focusedOwner.current = null
      if (operation.current?.owner === owner) operation.current.controller.abort()
    }
  }, [owner]))

  async function start() {
    if (!pickFile || operation.current || mountedOwner.current !== owner || focusedOwner.current !== owner) return
    const request = { owner, controller: new AbortController(), phase: 'reading' as ImportPhase }
    operation.current = request
    setState({ owner, phase: 'reading' })
    const releaseUpdateBlocker = appUpdateActivity.acquireBlocker('document-text-import')
    const isCurrent = () => operation.current === request && !request.controller.signal.aborted
      && mountedOwner.current === owner && focusedOwner.current === owner
    try {
      let draft: DocumentDraft | undefined
      let stopWaitingForFile: (() => void) | undefined
      try {
        // Keep the picker in the original gesture. Its read owns cleanup, but
        // a cancelled read must not keep this visit or update blocker waiting.
        const selected = pickFile({ signal: request.controller.signal, untitledTitle })
        const cancelled = new Promise<undefined>(resolve => {
          stopWaitingForFile = () => resolve(undefined)
          if (request.controller.signal.aborted) stopWaitingForFile()
          else request.controller.signal.addEventListener('abort', stopWaitingForFile, { once: true })
        })
        draft = await Promise.race([selected, cancelled])
      } catch (error) {
        if (isCurrent()) setState({ owner, phase: 'idle', error: error instanceof DocumentTextImportError ? error.reason : 'read-failed' })
        return
      } finally {
        if (stopWaitingForFile) request.controller.signal.removeEventListener('abort', stopWaitingForFile)
      }
      if (!draft || !isCurrent()) return
      request.phase = 'saving'
      setState({ owner, phase: 'saving' })
      const captureSave = captureDocumentCatalogSave(repository)
      let saved
      try {
        // Once started, this durable write must settle. Never automatically replay it.
        saved = await repository.create(draft)
      } catch {
        if (isCurrent()) setState({ owner, phase: 'idle', error: 'save-failed' })
        return
      }
      captureSave(saved)
      if (isCurrent()) onImported(saved.id)
    } finally {
      releaseUpdateBlocker()
      if (operation.current === request) {
        operation.current = null
        const currentOwner = mountedOwner.current
        if (currentOwner) setState(previous => ({ owner: currentOwner, phase: 'idle',
          error: previous.owner === currentOwner ? previous.error : undefined }))
      }
    }
  }

  const renderedOperation = operation.current
  return {
    start,
    phase: state.owner === owner ? state.phase : operation.current ? 'cancelling' as const : 'idle' as const,
    error: state.owner === owner ? state.error : undefined,
    cancel: () => {
      const request = operation.current
      if (!request || request !== renderedOperation || request.owner !== owner || request.phase === 'saving') return
      request.controller.abort()
      setState({ owner, phase: 'cancelling' })
    },
  }
}
