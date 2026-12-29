import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect, useNavigation } from 'expo-router'
import { AppState, Platform, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleInput, IsleSelect } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { DOCUMENT_REVISION_INPUT_LIMIT, DOCUMENT_REVISION_INSTRUCTION_LIMIT, DocumentRevisionError, previewDocumentRevisionInput, sameDocumentRevisionTarget, type DocumentDraft, type DocumentRevisionPort, type DocumentRevisionSource, type DocumentRevisionTarget, type SavedDocument } from '@/modules/documents'
import { documentDateLabel } from './documentDatePresentation'
import { documentTextPreview } from './documentTextPreview'
import { DocumentContextToggle } from './DocumentEditorTools'
import { DocumentRevisionComparison } from './DocumentRevisionComparison'

export interface DocumentRevisionBase { draft: DocumentDraft; saved: SavedDocument | null }

interface RevisionInputs {
  targets: readonly DocumentRevisionTarget[]
  selectedTarget?: DocumentRevisionTarget
  sources: ReadonlyMap<string, DocumentRevisionSource>
  selected: readonly string[]
}

function selectedSources({ selected, sources }: RevisionInputs) {
  return selected.flatMap(id => {
    const source = sources.get(id)
    return source ? [{ ...source }] : []
  })
}

export function DocumentRevisionPanel({ draft, saved, port, disabled, canRequestRevision, onAccept, instruction, onInstructionChange,
  open: controlledOpen, embedded = false, onInputFocus, onInputBlur, onInputLayout }: DocumentRevisionBase & {
  port: DocumentRevisionPort
  disabled: boolean
  canRequestRevision: () => boolean
  instruction: string
  onInstructionChange: (instruction: string) => void
  onAccept(base: DocumentRevisionBase, body: string, sources?: readonly DocumentRevisionSource[]): Promise<boolean>
  open?: boolean
  embedded?: boolean
  onInputFocus?: () => void
  onInputBlur?: () => void
  onInputLayout?: () => void
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const navigation = useNavigation()
  const [localOpen, setOpen] = useState(false)
  const open = controlledOpen ?? localOpen
  const [inputs, setInputs] = useState<RevisionInputs>(() => ({ targets: [], sources: new Map(), selected: [] }))
  const instructionRef = useRef(instruction)
  useLayoutEffect(() => { instructionRef.current = instruction }, [instruction])
  const inputsRef = useRef(inputs)
  const updateInputs = useCallback((update: (current: RevisionInputs) => RevisionInputs) => {
    const next = update(inputsRef.current)
    // A Generate press can arrive before React commits the latest input event.
    inputsRef.current = next
    setInputs(next)
  }, [])
  const { targets, selectedTarget, sources, selected } = inputs
  const [reading, setReading] = useState<string>()
  const [running, setRunning] = useState(false)
  useAppUpdateBlocker(open || running || reading !== undefined, 'document-revision')
  const [error, setError] = useState<string>()
  // React can batch clearing a proposal with a fast replacement. Start each review on its own page.
  const proposalSequence = useRef(0)
  const [proposal, setProposalState] = useState<{ generation: number; base: DocumentRevisionBase; body: string; target: DocumentRevisionTarget; sources: DocumentRevisionSource[] }>()
  const proposalRef = useRef<typeof proposal>(undefined)
  const setProposal = useCallback((next: typeof proposal) => {
    // Invalidate captured proposal actions before React commits the next proposal.
    proposalRef.current = next
    setProposalState(next)
  }, [])
  const operation = useRef<AbortController | null>(null)
  const sourceRead = useRef<AbortController | null>(null)
  // Read and Generate actions share the lifetime of the open revision panel.
  const requestVisit = useMemo(() => ({}), [open, draft.origin, port])
  const activeRequestVisit = useRef<object | null>(null)
  const accepting = useRef(false)
  const latest = useRef({ draft, saved, port, disabled, open })
  latest.current = { draft, saved, port, disabled, open }
  const targetIndex = selectedTarget ? targets.findIndex((item) => sameDocumentRevisionTarget(item, selectedTarget)) : -1
  const target = targets[targetIndex]
  const preview = useMemo(() => {
    if (!open) return
    const chosen = selectedSources(inputs)
    return { ...previewDocumentRevisionInput(draft, instruction, chosen), chosen }
  }, [open, inputs, draft, instruction])
  const problem = preview?.error ?? error

  const loadTargets = useCallback((keepSelection: boolean) => {
    const next = port.listTargets()
    updateInputs((current) => {
      const selectedTarget = current.selectedTarget
      return { ...current, targets: next,
        selectedTarget: keepSelection && selectedTarget && next.some((item) => sameDocumentRevisionTarget(item, selectedTarget)) ? selectedTarget : undefined,
      }
    })
  }, [port, updateInputs])

  const cancelGeneration = useCallback(() => {
    if (operation.current) {
      operation.current.abort(); operation.current = null
      setRunning(false); setError('cancelled')
    }
  }, [])

  const cancel = useCallback(() => {
    cancelGeneration()
    sourceRead.current?.abort(); sourceRead.current = null; setReading(undefined)
  }, [cancelGeneration])

  useLayoutEffect(() => {
    activeRequestVisit.current = open ? requestVisit : null
    return () => { if (activeRequestVisit.current === requestVisit) activeRequestVisit.current = null }
  }, [open, requestVisit])

  const wasOpen = useRef(false)
  useEffect(() => {
    if (open === wasOpen.current) return
    wasOpen.current = open
    cancel(); setProposal(undefined); setError(undefined)
    if (open) updateInputs((current) => ({ ...current, selectedTarget: undefined }))
  }, [open, cancel, updateInputs, setProposal])

  useEffect(() => {
    cancel(); setProposal(undefined)
    return () => cancel()
  }, [draft, saved, port, cancel, setProposal])
  useEffect(() => { updateInputs((current) => ({ ...current, sources: new Map(), selected: [] })) }, [draft.origin, port, updateInputs])
  useFocusEffect(useCallback(() => {
    if (open) loadTargets(true)
    return cancel
  }, [open, loadTargets, cancel]))
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state !== 'active') cancel() })
    const visibility = () => { if (document.visibilityState !== 'visible') cancel() }
    if (Platform.OS === 'web') document.addEventListener('visibilitychange', visibility)
    return () => {
      subscription.remove()
      if (Platform.OS === 'web') document.removeEventListener('visibilitychange', visibility)
    }
  }, [cancel])

  // Input changes invalidate the proposal, but a source read only depends on its citation and origin.
  function invalidate() { cancelGeneration(); setProposal(undefined); setError(undefined) }
  function refreshTargets() { invalidate(); loadTargets(false) }
  function toggleOpen() {
    cancel(); setProposal(undefined); setError(undefined)
    setOpen(!open)
  }

  async function read(citationId: string) {
    if (activeRequestVisit.current !== requestVisit || !navigation.isFocused() || !draft.origin || latest.current.disabled || accepting.current || sourceRead.current || operation.current) return
    invalidate()
    updateInputs((current) => {
      const next = new Map(current.sources)
      next.delete(citationId)
      return { ...current, sources: next, selected: current.selected.filter((id) => id !== citationId) }
    })
    const controller = new AbortController()
    sourceRead.current = controller
    setReading(citationId)
    try {
      const value = await port.readSource(draft.origin, citationId, controller.signal)
      if (!controller.signal.aborted && sourceRead.current === controller && activeRequestVisit.current === requestVisit && latest.current.draft.origin === draft.origin) {
        updateInputs((current) => ({ ...current, sources: new Map(current.sources).set(citationId, value) }))
      }
    } catch (reason) {
      if (!controller.signal.aborted && sourceRead.current === controller && activeRequestVisit.current === requestVisit) setError(reason instanceof DocumentRevisionError ? reason.code : 'sourceUnavailable')
    } finally {
      if (sourceRead.current === controller) {
        sourceRead.current = null
        if (activeRequestVisit.current === requestVisit) setReading(undefined)
      }
    }
  }

  async function propose() {
    const current = inputsRef.current
    const instruction = instructionRef.current
    const selectedTarget = current.selectedTarget
    const target = selectedTarget && current.targets.find((item) => sameDocumentRevisionTarget(item, selectedTarget))
    if (activeRequestVisit.current !== requestVisit || !navigation.isFocused() || latest.current.disabled || accepting.current
      || latest.current.draft !== draft || latest.current.saved !== saved
      || !canRequestRevision()
      || operation.current || sourceRead.current || !target || !instruction.trim()) return
    // A selection or edit can reach the handler before the disabled button renders.
    const chosen = selectedSources(current)
    if (previewDocumentRevisionInput(draft, instruction, chosen).error) return
    const controller = new AbortController()
    operation.current = controller
    const base = { draft, saved }
    setRunning(true); setError(undefined); setProposal(undefined)
    try {
      const body = await port.propose({ draft, instruction, sources: chosen, target }, controller.signal)
      if (!controller.signal.aborted && operation.current === controller && latest.current.draft === draft && latest.current.saved === saved && latest.current.port === port) {
        setProposal({ generation: ++proposalSequence.current, base, body, target, sources: chosen })
      }
    } catch (reason) {
      if (!controller.signal.aborted && operation.current === controller) setError(reason instanceof DocumentRevisionError ? reason.code : 'generationFailed')
    } finally {
      if (operation.current === controller) { operation.current = null; setRunning(false) }
    }
  }

  async function accept(retainSources = false) {
    if (!navigation.isFocused() || !proposal || proposalRef.current !== proposal || disabled || accepting.current || proposal.base.draft !== latest.current.draft || proposal.base.saved !== latest.current.saved) return
    // A second press can arrive before the editor renders its disabled state.
    accepting.current = true
    try {
      const accepted = await onAccept(proposal.base, proposal.body, retainSources ? proposal.sources : undefined)
      if (!latest.current.open || proposalRef.current !== proposal) return
      if (accepted) setProposal(undefined)
      else setError('staleProposal')
    } finally { accepting.current = false }
  }

  const citations = (draft.origin?.citations ?? []).filter((citation, index, all) => citation.type !== 'web'
    && all.findIndex((item) => item.id === citation.id) === index
    && all.findIndex((item) => item.type === citation.type && (citation.type === 'knowledge' ? item.documentId === citation.documentId : item.id === citation.id)) === index)
  return <View testID="document-revision" style={{ gap: 12, display: embedded && !open ? 'none' : 'flex' }}
    accessibilityElementsHidden={embedded && !open} importantForAccessibility={embedded && !open ? 'no-hide-descendants' : 'auto'}>
    {!embedded ? <IsleButton label={t(open ? 'documents.revision.close' : 'documents.revision.open')} onPress={toggleOpen} /> : null}
    <View style={{ gap: 12, display: open ? 'flex' : 'none' }}
      accessibilityElementsHidden={!open} importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}>
      <Text selectable style={{ color: colors.textSecondary }}>{t('documents.revision.notice')}</Text>
      <IsleSelect options={targets.map((item, index) => ({ value: String(index), label: `${item.providerName} · ${item.model}` }))}
        value={target ? String(targetIndex) : undefined} placeholder={t('documents.revision.chooseModel')} disabled={disabled || running}
        onChange={(value) => {
          const chosen = targets[Number(value)]
          invalidate()
          updateInputs((current) => ({ ...current, selectedTarget: chosen && current.targets.find((item) => sameDocumentRevisionTarget(item, chosen)) }))
        }} />
      {!targets.length ? <Text style={{ color: colors.textSecondary }}>{t('documents.revision.noModels')}</Text> : null}
      <IsleButton label={t('documents.revision.refreshModels')} compact disabled={disabled || running} onPress={refreshTargets} />
      {target ? <Text selectable testID="document-revision-destination" style={{ color: colors.textSecondary }}>
        {t('documents.revision.destination', { model: target.upstreamModel, destination: target.destination })}
        {target.proxy ? `\n${t('documents.revision.proxy', { proxy: target.proxy === 'system' ? t('documents.revision.systemProxy') : target.proxy })}` : ''}
      </Text> : null}
      <IsleInput label={t('documents.revision.instruction')} accessibilityLabel={t('documents.revision.instruction')} testID="document-revision-instruction"
        value={instruction} multiline maxLength={DOCUMENT_REVISION_INSTRUCTION_LIMIT} editable={!disabled && !running}
        onFocus={onInputFocus} onBlur={onInputBlur} onLayout={onInputLayout}
        onChangeText={(value) => {
          if (activeRequestVisit.current !== requestVisit) return
          invalidate()
          instructionRef.current = value
          onInstructionChange(value)
        }} />
      <Text selectable style={{ color: colors.textSecondary }}>{t('documents.revision.sourceNotice')}</Text>
      {citations.map((citation) => {
        const source = sources.get(citation.id)
        const oversized = !!source && source.text.length > DOCUMENT_REVISION_INPUT_LIMIT
        return <View key={citation.id} style={{ gap: 8 }}>
          <Text selectable style={{ color: colors.text, fontWeight: '600' }}>{citation.title}</Text>
          {citation.excerpt ? <Text selectable style={{ color: colors.textSecondary }}>{t('documents.revision.capturedExcerpt')} {citation.excerpt}</Text> : null}
          <IsleButton label={t(source ? 'documents.revision.refreshSource' : 'documents.revision.readSource')} disabled={disabled || running || !!reading}
            busy={reading === citation.id} onPress={() => void read(citation.id)} />
          {source ? <>
            <Text selectable style={{ color: colors.textSecondary }}>{selected.includes(citation.id) ? `[S${selected.indexOf(citation.id) + 1}] ` : ''}{t('documents.revision.currentSource', { title: source.title, time: documentDateLabel(source.updatedAt, i18n.language) })}</Text>
            {source.updatedAt > (draft.origin?.messageTimestamp ?? 0) ? <Text style={{ color: colors.textSecondary }}>{t('source.updatedAfterResponse')}</Text> : null}
            <Text selectable testID={`document-revision-source-${citation.id}`} style={{ color: colors.text }}>{documentTextPreview(source.text, DOCUMENT_REVISION_INPUT_LIMIT)}</Text>
            {oversized ? <Text style={{ color: colors.textSecondary }}>{t('documents.revision.inputTooLong')}</Text> :
              <IsleButton label={t(selected.includes(citation.id) ? 'documents.revision.removeSource' : 'documents.revision.addSource')}
                accessibilityLabel={t(selected.includes(citation.id) ? 'documents.revision.excludeSource' : 'documents.revision.includeSource', { title: source.title })}
                disabled={disabled || running} onPress={() => {
                  if (inputsRef.current.sources.get(citation.id) !== source) return
                  invalidate()
                  updateInputs((current) => ({ ...current,
                    selected: current.selected.includes(citation.id) ? current.selected.filter((id) => id !== citation.id) : [...current.selected, citation.id],
                  }))
                }} />}
          </> : null}
        </View>
      })}
      <Text style={{ color: colors.textSecondary }}>{t(selected.length ? 'documents.revision.selectedSources' : 'documents.revision.noSources', { count: selected.length })}</Text>
      {preview?.characters !== undefined && target && instruction.trim() && !running && !proposal ?
        <RevisionRequestPreview draft={draft} instruction={instruction.trim()} sources={preview.chosen} characters={preview.characters} /> : null}
      {problem ? <Text accessibilityRole="alert" style={{ color: colors.text }}>
        {problem === 'titleRequired' ? t('documents.documentTitle') + ' · ' + t('scenes.required') : t(`documents.revision.${problem}`)}
      </Text> : null}
      {running ? <>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('documents.revision.generating')}</Text>
        <IsleButton label={t('common.cancel')} onPress={cancel} />
      </> : <IsleButton label={t('documents.revision.generate')} tone="primary" disabled={disabled || !instruction.trim() || !target || !!reading || !!preview?.error} onPress={() => void propose()} />}
      {proposal && proposal.base.draft === draft && proposal.base.saved === saved ? <View testID="document-revision-proposal" style={{ gap: 12 }}>
        <Text selectable style={{ color: colors.textSecondary }}>{t('documents.revision.reviewNotice', { model: `${proposal.target.providerName} · ${proposal.target.upstreamModel}`, count: proposal.sources.length })}</Text>
        {proposal.sources.map((source, index) => <RevisionSourceSnapshot key={`${proposal.generation}:${source.citationId}`} phase="proposal" source={source} number={index + 1} />)}
        <DocumentRevisionComparison key={proposal.generation} before={proposal.base.draft.body} proposed={proposal.body} />
        <Text style={{ color: colors.text, fontWeight: '700' }}>{t('documents.revision.before')}</Text>
        <Text selectable testID="document-revision-before" style={{ color: colors.text }}>{proposal.base.draft.body}</Text>
        <Text style={{ color: colors.text, fontWeight: '700' }}>{t('documents.revision.proposed')}</Text>
        <Text selectable testID="document-revision-proposed" style={{ color: colors.text }}>{proposal.body}</Text>
        {proposal.sources.length ? <Text selectable style={{ color: colors.textSecondary }}>{t('documents.revision.retainNotice')}</Text> : null}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <IsleButton label={t('documents.revision.accept')} tone="primary" disabled={disabled} onPress={() => void accept()} />
          {proposal.sources.length ? <IsleButton label={t('documents.revision.acceptWithSources')} disabled={disabled} onPress={() => void accept(true)} /> : null}
          <IsleButton label={t('documents.revision.reject')} disabled={disabled} onPress={() => { if (navigation.isFocused() && proposalRef.current === proposal) setProposal(undefined) }} />
        </View>
      </View> : null}
    </View>
  </View>
}

function RevisionRequestPreview({ draft, instruction, sources, characters }: {
  draft: DocumentDraft; instruction: string; sources: readonly DocumentRevisionSource[]; characters: number
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const [open, setOpen] = useState(false)
  return <>
    <DocumentContextToggle testID="document-revision-request-toggle" open={open} onPress={() => setOpen(value => !value)}
      label={t('contentReport.preview') + ' · ' + t('contentReport.characterCount', { count: characters, limit: DOCUMENT_REVISION_INPUT_LIMIT })} />
    {open ? <View testID="document-revision-request" style={{ minWidth: 0, gap: 12 }}>
      {([['documents.revision.instruction', instruction], ['documents.documentTitle', draft.title], ['documents.body', draft.body]] as const)
        .map(([key, value]) => <View key={key} style={{ gap: 4 }}>
          <Text style={{ color: colors.textSecondary, fontWeight: '700' }}>{t(key)}</Text>
          <Text selectable style={{ color: colors.text }}>{value}</Text>
        </View>)}
      {sources.map((source, index) => <RevisionSourceSnapshot key={source.citationId} phase="request" source={source} number={index + 1} />)}
    </View> : null}
  </>
}

function RevisionSourceSnapshot({ source, number, phase }: { source: DocumentRevisionSource; number: number; phase: 'request' | 'proposal' }) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const [open, setOpen] = useState(false)
  return <View style={{ gap: 6 }}>
    <DocumentContextToggle testID={`document-revision-${phase}-source-${number}`}
      label={`[S${number}] ${source.title} · ${t(`source.${source.type}`)}`}
      open={open} onPress={() => setOpen(current => !current)} />
    {open ? <>
      <Text selectable style={{ color: colors.textSecondary }}>{t('documents.updated', { time: documentDateLabel(source.updatedAt, i18n.language) })}</Text>
      <Text selectable style={{ color: colors.text }}>{source.text}</Text>
    </> : null}
  </View>
}
