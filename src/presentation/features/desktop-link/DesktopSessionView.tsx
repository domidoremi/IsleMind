import { useEffect, useRef, useState } from 'react'
import { Pressable, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { FlatList } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleInput, IsleSelect } from '@/components/ui/isle'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import type { AdapterReconcileObservation, ApprovalRequestedEvent, BridgeMessage, CommandReceipt, DesktopAction, DesktopLinkPort, DesktopNativeView, MaterializedItem, ModelOptionsPage, SessionSnapshot, UnknownCommandsPage } from '@/modules/desktop-link'
import { DesktopQuestionForm } from './DesktopQuestionForm'
import { useDesktopDraftLeave } from './useDesktopDraftLeave'

const decode = (bytes: ReadonlyArray<number>) => new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(bytes))
const modelNeedsReview = (model: SessionSnapshot['modelConfiguration']) => model?.selectors.some(selector => !!selector.reasonCode && selector.reasonCode !== 'UNOBSERVABLE_AGENT_DEFAULT') === true
const approvalExpired = (approval: ApprovalRequestedEvent) => !(Number(approval.displayExpiresAtUnixMs) > Date.now())
const canAllow = (approval: ApprovalRequestedEvent, expired = approvalExpired(approval)) => approval.presentationComplete && !approval.containsRedactedSecret && !expired
const approvalKey = (approval: ApprovalRequestedEvent) => JSON.stringify([approval.approvalId, approval.upstreamRequestId, approval.requestRevision, approval.contentDigest])
const pending = (status: number) => status > 0 && status < 5
const STALE_CURSOR = 8 // desktop_link.proto BridgeError.Code

function terminalStopLabel(receipt?: CommandReceipt | null) {
  if (receipt?.operation !== 4 || receipt.status !== 5) return
  if (receipt.interruptOutcome === 2) return 'desktopAgent.stopped'
  if (receipt.interruptOutcome === 3) return 'desktopAgent.stopAlreadyEnded'
}

function boundStopLabel(receipt?: CommandReceipt | null) {
  return receipt?.operation === 4 && receipt.status === 9 ? 'desktopAgent.commandState.9' : terminalStopLabel(receipt)
}

function receiptStatusKey(receipt: CommandReceipt) {
  const { operation, status, interruptOutcome } = receipt
  if (operation === 4 && status === 3 && interruptOutcome === 1) return 'desktopAgent.stopRequestReceived'
  const stopLabel = terminalStopLabel(receipt)
  if (stopLabel) return stopLabel
  return `desktopAgent.commandState.${status}` as const
}

function steeringAccess(view: DesktopNativeView, session: SessionSnapshot) {
  const entry = view.bootstrap?.agentCatalog?.entries.find(({ project, agentProfile }) =>
    project?.environmentId === session.environmentId && project?.projectId === session.projectId
    && project?.scopeRevision === session.scopeRevision && agentProfile?.agentProfileId === session.agentProfileId
    && !!session.capabilityRevision && agentProfile?.capabilityRevision === session.capabilityRevision)
  if (!entry?.permissions.includes(3)) return
  const steer = entry.agentProfile?.capabilities.find(capability => capability.operation === 3)
  if (steer?.state === 1) return 'supported'
  // Bridge publishes this exact row for opt-in conformance mode without marking it verified.
  if (steer?.state === 3 && steer.mode === 2 && steer.reasonCode === 'CONFORMANCE_PENDING') return 'conformance'
}

type SessionWrite = Extract<DesktopAction, { type: 'send' | 'sendDraft' | 'steer' | 'approve' | 'answer' | 'setModel' }>
type Submitted = { sessionId: string; commandId: string }
type SubmittedStop = Submitted & { runtimeEpoch: SessionSnapshot['runtimeEpoch']; turnId: string; terminalLabel: ReturnType<typeof boundStopLabel>; notFound?: boolean }

function retainedStop(view: DesktopNativeView, session: SessionSnapshot, turnId: string | null): SubmittedStop | undefined {
  if (!turnId || !session.runtimeEpoch) return
  for (const target of view.stopTargets ?? []) {
    if (target.sessionId !== session.sessionId || target.runtimeEpoch !== session.runtimeEpoch || target.turnId !== turnId) continue
    const receipt = view.receipts.find(r => r.commandId === target.commandId && r.sessionId === target.sessionId && r.operation === 4)
    const terminalLabel = boundStopLabel(receipt)
    if (terminalLabel || (receipt ? pending(receipt.status) : view.pendingCommands.includes(target.commandId))) return { ...target, terminalLabel, notFound: !receipt && target.notFound }
  }
}

type ViewIssue = '' | 'error' | 'sessionChanged' | 'sessionAccessUnavailable'
const followUpOperations = [3, 5, 6, 7]
function isSessionWrite(action: DesktopAction): action is SessionWrite {
  return action.type === 'send' || action.type === 'sendDraft' || action.type === 'steer' || action.type === 'approve' || action.type === 'answer' || action.type === 'setModel'
}

function matchesWrite(action: SessionWrite, reviewed: SessionSnapshot, current?: SessionSnapshot) {
  if (!current || current.sessionId !== action.sessionId || current.sessionRevision !== action.sessionRevision
    || current.runtimeEpoch !== reviewed.runtimeEpoch || current.state === 5 || current.state === 6 || current.unresolvedUnknownCount > 0) return false
  const model = current.modelConfiguration
  switch (action.type) {
    case 'send': case 'sendDraft':
      return current.state === 2 && current.pendingControlsComplete && current.pendingControls.length === 0
        && model?.status === 1 && model.modelRevision === action.modelRevision && !modelNeedsReview(model)
    case 'steer':
      return current.state === 3 && current.activeTurnId === action.turnId && !!action.text.trim()
    case 'setModel':
      return current.state === 2 && model?.status === 1 && model.modelRevision === action.modelRevision && model.modelCatalogRevision === action.catalogRevision
    case 'approve': {
      const find = (snapshot: SessionSnapshot) => snapshot.pendingControls.map(p => p.control).find(c => c && 'approval' in c && c.approval.approvalId === action.approvalId)
      const original = find(reviewed); const fresh = find(current)
      return !!original && 'approval' in original && !!fresh && 'approval' in fresh
        && approvalKey(original.approval) === approvalKey(fresh.approval)
        && !approvalExpired(fresh.approval) && (action.decision === 2 || (canAllow(original.approval) && canAllow(fresh.approval)))
    }
    case 'answer': {
      const find = (snapshot: SessionSnapshot) => snapshot.pendingControls.map(p => p.control).find(c => c && 'question' in c && c.question.questionId === action.questionId)
      const original = find(reviewed); const fresh = find(current)
      return !!original && 'question' in original && !!fresh && 'question' in fresh && original.question.schemaRevision === fresh.question.schemaRevision
    }
  }
}

async function requestSessionAccess(port: DesktopLinkPort, type: 'acquireSession' | 'renewSession', snapshot: SessionSnapshot) {
  const response = await port.execute({ type, sessionId: snapshot.sessionId, sessionRevision: snapshot.sessionRevision }) as BridgeMessage
  const grant = response?.message && 'leaseResponse' in response.message ? response.message.leaseResponse.result : null
  if (!grant || !('granted' in grant) || !(grant.granted.remainingTtlMs > 0)) throw new Error('Session access was not granted')
}

export function DesktopSessionView({ session, state, port, refresh, back }: { session: SessionSnapshot; state: DesktopNativeView; port: DesktopLinkPort; refresh(): Promise<void>; back(): void }) {
  const { t } = useTranslation(); const { colors } = useAppTheme(); const layout = useWorkspaceLayout()
  const draft = state.drafts.find(d => d.sessionId === session.sessionId || (d.binding.destination.type === 'existing' && d.binding.destination.target.sessionId === session.sessionId))
  const [text, setText] = useState(draft?.text ?? '')
  const textRef = useRef(text)
  const draftSnapshot = useRef({})
  const savedDraft = useRef({ draft, sessionId: session.sessionId })
  const previousDraft = savedDraft.current.draft
  if (savedDraft.current.sessionId !== session.sessionId || previousDraft?.id !== draft?.id
    || previousDraft?.revision !== draft?.revision || previousDraft?.text !== draft?.text) draftSnapshot.current = {}
  savedDraft.current = { draft, sessionId: session.sessionId }
  const updateText = (value: string) => {
    if (textRef.current !== value) draftSnapshot.current = {}
    textRef.current = value; setText(value)
  }
  const leave = useDesktopDraftLeave(
    () => ({ blocked: textRef.current.length > 0 && textRef.current !== (savedDraft.current.draft?.text ?? ''), snapshot: draftSnapshot.current }),
    () => updateText(savedDraft.current.draft?.text ?? ''),
    back,
  )
  const [history, setHistory] = useState<{ viewId: string; connection: number; items: ReadonlyArray<MaterializedItem> }>({ viewId: '', connection: 0, items: [] })
  const { items } = history
  const [cursor, setCursor] = useState(''); const [models, setModels] = useState<ModelOptionsPage>(); const [unknowns, setUnknowns] = useState<UnknownCommandsPage>()
  const [historyFailed, setHistoryFailed] = useState(false)
  const [selectedOption, setSelectedOption] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState<ViewIssue>('')
  const [expanded, setExpanded] = useState<Record<string, { text: string; cursor: string }>>({}); const [audit, setAudit] = useState('')
  const [observations, setObservations] = useState<Record<string, AdapterReconcileObservation>>({})
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false); const [detailsOpen, setDetailsOpen] = useState(false)
  const [reviewingApproval, setReviewingApproval] = useState(''); const [unknownDetails, setUnknownDetails] = useState('')
  const [approvalClock, tickApprovalClock] = useState(0)
  const [submittedMessage, setSubmittedMessage] = useState<Submitted>(); const [submittedFollowUp, setSubmittedFollowUp] = useState<Submitted>()
  const [stopping, setStopping] = useState(false); const [submittedStop, setSubmittedStop] = useState<SubmittedStop>()
  const mounted = useRef(true); const historyView = useRef(''); const latest = useRef(session); latest.current = session
  const historyConnection = useRef(0)
  const connected = useRef(state.connected); connected.current = state.connected
  const pendingHistoryRead = useRef<{ reload: boolean } | null>(null)
  const previousSessionState = useRef(session.state)
  const messageList = useRef<FlatList<MaterializedItem>>(null)
  const runningActions = useRef(0)
  const stopInFlight = useRef(false); const stopVersion = useRef(0)
  const renewing = useRef<Promise<void> | null>(null)
  const unusableLease = useRef<Pick<SessionWrite, 'sessionId' | 'sessionRevision'> | undefined>(undefined)
  const expandedRef = useRef(expanded); expandedRef.current = expanded
  const reviewedControl = reviewingApproval ? session.pendingControls.find(({ control }) =>
    control && 'approval' in control && approvalKey(control.approval) === reviewingApproval)?.control : null
  const approvalDeadline = reviewedControl && 'approval' in reviewedControl ? Number(reviewedControl.approval.displayExpiresAtUnixMs) : 0
  const reviewExpired = !(approvalDeadline > Date.now())
  useEffect(() => {
    if (reviewExpired) return
    // The review must expire even when a Bridge request holds up the next snapshot.
    const remaining = Math.max(0, approvalDeadline - Date.now())
    const timer = setTimeout(() => tickApprovalClock(clock => clock + 1), Math.min(remaining, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [approvalClock, approvalDeadline, reviewExpired])
  const model = session.modelConfiguration; const intent = { sessionId: session.sessionId, sessionRevision: session.sessionRevision }
  const leased = state.connected && state.leasedSessions.includes(session.sessionId)
  const active = state.connected && session.state !== 5 && session.state !== 6
  const catalogEntry = state.bootstrap?.agentCatalog?.entries.find(entry => entry.project?.environmentId === session.environmentId && entry.project?.projectId === session.projectId && entry.agentProfile?.agentProfileId === session.agentProfileId)
  const canSend = !catalogEntry || catalogEntry.permissions.includes(3)
  const canApprove = !catalogEntry || catalogEntry.permissions.includes(4)
  const canStop = !catalogEntry || catalogEntry.permissions.includes(5)
  const canChangeModel = !catalogEntry || catalogEntry.permissions.includes(7)
  const canReconcile = !catalogEntry || catalogEntry.permissions.includes(6)
  const steerAccess = steeringAccess(state, session)
  const modelReport = session.activeTurnModelReport
  const modelReportLabel = modelReport?.kind === 2 ? 'desktopAgent.actualModel' : modelReport?.kind === 3 ? 'desktopAgent.routeTarget' : null
  const modelReportDetails = modelReport ? [modelReport.providerDisplayName, modelReport.modelDisplayId].filter(value => value.trim().length > 0).join(' · ') : ''
  const modelNeedsConfirmation = modelNeedsReview(model)
  const currentModelLabel = model?.status === 1 && !modelNeedsConfirmation ? model.selectors.map(selector => selector.current?.displayName).filter(Boolean).join(' · ') : ''
  const style = [colors.design?.semantic.typography.body, { color: colors.textSecondary }]
  const pendingMessage = submittedMessage?.sessionId === session.sessionId ? submittedMessage.commandId : state.receipts.find(r => r.sessionId === session.sessionId && r.operation === 2 && pending(r.status))?.commandId
  const matchingStop = submittedStop?.sessionId === session.sessionId && submittedStop.runtimeEpoch === session.runtimeEpoch
    && submittedStop.turnId === session.activeTurnId && [3, 4].includes(session.state) ? submittedStop : undefined
  const trackedStopReceipt = matchingStop && state.receipts.find(r => r.commandId === matchingStop.commandId && r.sessionId === session.sessionId && r.operation === 4)
  const outboxStop = [3, 4].includes(session.state) ? retainedStop(state, session, session.activeTurnId) : undefined
  const endedWhileActive = matchingStop?.terminalLabel ?? boundStopLabel(trackedStopReceipt) ?? outboxStop?.terminalLabel
  const missingStop = !endedWhileActive && outboxStop?.notFound ? outboxStop : undefined
  const stopAwaitingPoll = !!matchingStop && !endedWhileActive && !missingStop && (!trackedStopReceipt || pending(trackedStopReceipt.status))
  const stopPending = stopping || stopAwaitingPoll || (!!outboxStop && !outboxStop.terminalLabel && !missingStop)
    || (!state.stopTargets && state.receipts.some(r => r.sessionId === session.sessionId && r.operation === 4 && pending(r.status)))
  const stopBlocksTurn = stopPending || !!endedWhileActive || !!missingStop
  const followUpCommand = submittedFollowUp?.sessionId === session.sessionId ? submittedFollowUp.commandId : state.receipts.find(r => r.sessionId === session.sessionId && followUpOperations.includes(r.operation) && pending(r.status))?.commandId
  const writesDisabled = busy || !active || stopBlocksTurn || !!followUpCommand || session.unresolvedUnknownCount > 0
  const waitingForUser = session.state === 4 || session.pendingControls.length > 0 || !session.pendingControlsComplete
  const steering = !!steerAccess && session.state === 3 && !!session.activeTurnId && !draft?.createCommandId
  const checkingMessage = state.connected && session.state === 2 && !session.unresolvedUnknownCount ? pendingMessage : undefined
  const showModelBlocker = active && session.state === 2 && !checkingMessage && !waitingForUser && !followUpCommand && session.unresolvedUnknownCount === 0
  const canReadContent = () => connected.current && history.connection === historyConnection.current && history.viewId === historyView.current
  const readHistory = async (before = '', force = false) => {
    const canRead = () => mounted.current && connected.current && latest.current.sessionId === session.sessionId
    if (!canRead()) return
    if (pendingHistoryRead.current) { if (force) pendingHistoryRead.current.reload = true; return }
    const read = { reload: false }
    const readConnection = historyConnection.current
    pendingHistoryRead.current = read
    const stillHere = () => pendingHistoryRead.current === read && canRead()
    const readPage = (cursor: string) => port.execute({ type: 'history', sessionId: session.sessionId, cursor, viewId: cursor ? undefined : historyView.current }) as Promise<BridgeMessage>
    try {
      let result = await readPage(before)
      if (!stillHere()) return
      if (before && result?.message && 'error' in result.message && result.message.error.code === STALE_CURSOR) {
        before = ''
        setCursor('')
        result = await readPage('')
        if (!stillHere()) return
      }
      if (!result?.message || !('sessionHistory' in result.message)) throw new Error('History page unavailable')
      const page = result.message.sessionHistory
      historyView.current = page.historyViewId
      const messages = page.items.filter(item => item.content && 'message' in item.content)
      if (!before) setExpanded({})
      setHistory(old => ({ viewId: page.historyViewId, connection: readConnection,
        items: before ? [...old.items, ...messages.filter(item => !old.items.some(v => v.itemId === item.itemId))] : messages }))
      setCursor(page.nextBeforePageCursor)
      setHistoryFailed(false)
    } catch { if (stillHere()) setHistoryFailed(true) } finally {
      if (pendingHistoryRead.current === read) {
        pendingHistoryRead.current = null
        if (read.reload) void readHistory()
      }
    }
  }
  useEffect(() => {
    mounted.current = true
    runningActions.current = 0; stopInFlight.current = false; renewing.current = null; unusableLease.current = undefined
    setBusy(false); setStopping(false)
    void readHistory()
    const timer = setInterval(() => { if (mounted.current && [3, 4].includes(latest.current.state) && Object.keys(expandedRef.current).length === 0) void readHistory() }, 1500)
    return () => { mounted.current = false; historyConnection.current += 1; pendingHistoryRead.current = null; clearInterval(timer) }
  }, [session.sessionId, state.connected]) // An issued history view stays fixed while new events continue.
  useEffect(() => {
    const changed = previousSessionState.current !== session.state
    previousSessionState.current = session.state
    if (changed && session.state === 2 && Object.keys(expandedRef.current).length === 0) void readHistory('', true)
  }, [session.state])
  useEffect(() => {
    if (!submittedMessage) return
    const receipt = state.receipts.find(r => r.commandId === submittedMessage.commandId)
    if (session.unresolvedUnknownCount > 0 || (receipt && receipt.status >= 5 && receipt.status !== 9)) {
      setSubmittedMessage(undefined)
      if (receipt?.status === 5) void readHistory('', true)
    }
  }, [session.unresolvedUnknownCount, state.receipts, submittedMessage, state.connected])
  useEffect(() => {
    if (!submittedFollowUp) return
    const receipt = state.receipts.find(r => r.commandId === submittedFollowUp.commandId)
    if (session.unresolvedUnknownCount > 0 || (receipt && receipt.status >= 5 && receipt.status !== 9)) {
      setSubmittedFollowUp(undefined)
      if (receipt && [6, 7, 8].includes(receipt.status)) setError('error')
    }
  }, [session.unresolvedUnknownCount, state.receipts, submittedFollowUp])
  useEffect(() => {
    if (submittedStop && (!matchingStop || (trackedStopReceipt && !pending(trackedStopReceipt.status) && !endedWhileActive))) setSubmittedStop(undefined)
  }, [endedWhileActive, matchingStop, submittedStop, trackedStopReceipt])
  useEffect(() => {
    if (!leased || !active) return
    const timer = setInterval(() => {
      const s = latest.current
      if (runningActions.current || renewing.current || s.unresolvedUnknownCount > 0
        || (unusableLease.current?.sessionId === s.sessionId && unusableLease.current.sessionRevision === s.sessionRevision)) return
      // A background renewal can race a session update. Show access errors only for an explicit action.
      const renewal = requestSessionAccess(port, 'renewSession', s).catch(() => {}).finally(() => {
        if (renewing.current === renewal) renewing.current = null
      })
      renewing.current = renewal
    }, 5000)
    return () => clearInterval(timer)
  }, [leased, active, port])
  const run = async (requestedAction: DesktopAction) => {
    if (!mounted.current || !connected.current || latest.current.sessionId !== session.sessionId) return
    const action = requestedAction.type === 'send' || requestedAction.type === 'steer' || requestedAction.type === 'saveDraft'
      ? { ...requestedAction, text: textRef.current } : requestedAction
    if ((action.type === 'send' || action.type === 'steer' || action.type === 'saveDraft') && !action.text.trim()) return
    const sending = action.type === 'send' || action.type === 'sendDraft'
    const writing = isSessionWrite(action)
    const stop = action.type === 'stop'
    const checkingStop = action.type === 'status' && action.commandId === missingStop?.commandId ? missingStop : undefined
    if (!stop && runningActions.current > 0) return
    if (action.type === 'content' && !canReadContent()) return
    if (writing && (writesDisabled
      || (sending && (pendingMessage || waitingForUser || !canSend))
      || (action.type === 'answer' && !canSend) || (action.type === 'approve' && !canApprove)
      || (action.type === 'setModel' && !canChangeModel) || (action.type === 'steer' && (!canSend || !steering)))) return
    if (stop && (stopInFlight.current || stopBlocksTurn || !state.connected || !canStop)) return
    if (stop) { stopInFlight.current = true; stopVersion.current += 1; setStopping(true) }
    runningActions.current += 1
    setBusy(true); setError('')
    const requestedSessionId = session.sessionId
    const actionConnection = historyConnection.current
    const stopAtStart = stopVersion.current
    const stillHere = () => mounted.current && connected.current && historyConnection.current === actionConnection && latest.current.sessionId === requestedSessionId
      && (!checkingStop || (latest.current.runtimeEpoch === checkingStop.runtimeEpoch && latest.current.activeTurnId === checkingStop.turnId))
    const currentContentView = () => action.type !== 'content' || canReadContent()
    const canPrepareWrite = () => stillHere() && stopVersion.current === stopAtStart
    let beforeSubmit: DesktopNativeView | undefined
    let submissionResponded = false
    let issue: ViewIssue = 'error'
    try {
      let preparedAction = action
      if (writing) {
        if (renewing.current) await renewing.current
        if (!canPrepareWrite()) return
        let write = action
        if (sending) {
          const response = await port.execute({ type: 'session', sessionId: requestedSessionId }) as BridgeMessage
          const fresh = response?.message && 'sessionSnapshot' in response.message ? response.message.sessionSnapshot : undefined
          if (!canPrepareWrite()) return
          if (!fresh) throw new Error('Session unavailable')
          write = { ...action, sessionRevision: fresh.sessionRevision }
          if (!matchesWrite(write, session, fresh)) { issue = 'sessionChanged'; throw new Error('Session changed before sending') }
        }
        // Keep the displayed revision for reviewed actions. Fetching a new summary here
        // would also discard any pending requests loaded from later pages in Native Core.
        const local = await port.state()
        if (!canPrepareWrite()) return
        const snapshot = local.sessions.find(s => s.sessionId === requestedSessionId)
        if (!local.connected || !snapshot || !matchesWrite(write, session, snapshot)
          || (write.type === 'steer' && steeringAccess(local, snapshot) !== steerAccess)) { issue = 'sessionChanged'; throw new Error('Session changed') }
        const failedLease = unusableLease.current
        const renew = local.leasedSessions.includes(requestedSessionId) && !(failedLease?.sessionId === requestedSessionId && failedLease.sessionRevision === snapshot.sessionRevision)
        try {
          await requestSessionAccess(port, renew ? 'renewSession' : 'acquireSession', snapshot)
        } catch (failure) {
          if (!canPrepareWrite()) return
          unusableLease.current = { sessionId: requestedSessionId, sessionRevision: snapshot.sessionRevision }
          issue = 'sessionAccessUnavailable'
          throw failure
        }
        if (!canPrepareWrite()) return
        unusableLease.current = undefined
        const current = await port.state()
        if (!canPrepareWrite()) return
        const displayedWrite = sending ? { ...write, sessionRevision: latest.current.sessionRevision } : write
        const currentSession = current.sessions.find(s => s.sessionId === requestedSessionId)
        if (!current.connected || !currentSession || !matchesWrite(write, session, currentSession)
          || !matchesWrite(displayedWrite, session, latest.current)
          || (write.type === 'steer' && steeringAccess(current, currentSession) !== steerAccess)
          || current.receipts.some(r => r.sessionId === requestedSessionId && pending(r.status) && (r.operation === 4 || followUpOperations.includes(r.operation) || (sending && r.operation === 2)))) {
          issue = 'sessionChanged'
          throw new Error('Session changed before submitting')
        }
        beforeSubmit = current
        // Consume exactly the reviewed saved text in Native Core's draft/outbox transaction.
        // A revision conflict must not fall back to creating another command.
        preparedAction = write.type === 'send' && draft && !draft.createCommandId && draft.text === write.text
          ? { type: 'sendDraft', sessionId: write.sessionId, sessionRevision: write.sessionRevision,
            modelRevision: write.modelRevision, draftId: draft.id, draftRevision: draft.revision }
          : write
      }
      const result = await port.execute(preparedAction) as BridgeMessage
      const message = result?.message
      if (!stillHere() || !currentContentView()) return
      if (message && 'error' in message) throw new Error('Operation unavailable')
      if (action.type === 'stop') {
        const admission = message && 'submitResponse' in message ? message.submitResponse.result : null
        const receipt = admission && 'durableReceipt' in admission ? admission.durableReceipt : null
        const terminalLabel = boundStopLabel(receipt)
        if (!receipt?.commandId || receipt.sessionId !== requestedSessionId || receipt.operation !== 4 || (!pending(receipt.status) && !terminalLabel)) throw new Error('Stop was not confirmed')
        setSubmittedStop({ commandId: receipt.commandId, sessionId: requestedSessionId, runtimeEpoch: session.runtimeEpoch, turnId: action.turnId, terminalLabel })
      }
      if (action.type === 'observeBlocker') {
        if (!mounted.current || latest.current.sessionId !== requestedSessionId || latest.current.unresolvedUnknownCount === 0) return
        const observation = message && 'unknownCommandObservation' in message ? message.unknownCommandObservation.observation : null
        const blocker = unknowns?.blockers.find(b => b.blockerId === action.blockerId && b.sessionId === requestedSessionId)
        if (!blocker || observation?.request?.blockerId !== blocker.blockerId || observation.request.sessionId !== requestedSessionId || observation.request.commandId !== blocker.commandId || ![1, 2].includes(observation.result)) throw new Error('Unbound command observation')
        const target = observation.request.upstreamTurnId
        const observed = observation.turnResult === 2
        if (![1, 2, 3, 4].includes(observation.turnResult)
          || !Number.isInteger(observation.scannedPages) || observation.scannedPages < 0 || observation.scannedPages > 3
          || !Number.isInteger(observation.scannedTurns) || observation.scannedTurns < 0 || observation.scannedTurns > observation.scannedPages * 20
          || (observation.pageLimitReached && observation.scannedPages !== 3)
          || (observation.turnResult === 1 ? !!target || observation.scannedPages !== 0 : !target)
          || (observed ? observation.result !== 1 || observation.turnId !== target || !['completed', 'interrupted', 'failed', 'inProgress'].includes(observation.turnStatus) : !!observation.turnId || !!observation.turnStatus)
          || ([2, 3].includes(observation.turnResult) && (observation.result !== 1 || observation.scannedPages === 0))
          || (observation.result === 2 && observation.scannedPages !== 0)) throw new Error('Invalid target turn observation')
        setObservations(old => ({ ...old, [blocker.blockerId]: observation }))
      }
      if (message && 'modelOptionsPage' in message) {
        const page = message.modelOptionsPage
        setModels(old => action.type === 'models' && action.cursor && old?.modelRevision === page.modelRevision && old.kind === page.kind ? { ...page, options: [...old.options, ...page.options] } : page)
      }
      if (message && 'unknownCommandsPage' in message && action.type === 'unknowns') {
        const page = message.unknownCommandsPage
        setUnknowns(old => action.cursor && old?.controlRevision === page.controlRevision ? { ...page, blockers: [...old.blockers, ...page.blockers] } : page)
      }
      if (message && 'itemContentPage' in message) {
        const page = message.itemContentPage
        const original = items.find(item => item.itemId === page.itemId)?.content
        const prefix = original && 'message' in original ? decode(original.message.utf8Prefix) : ''
        setExpanded(old => ({ ...old, [page.itemId]: { text: (old[page.itemId]?.text ?? prefix) + decode(page.utf8Content), cursor: page.nextContentCursor } }))
      }
      if (writing) {
        const admission = message && 'submitResponse' in message ? message.submitResponse.result : null
        const receipt = admission && 'durableReceipt' in admission ? admission.durableReceipt : null
        submissionResponded = !!admission
        if (!receipt?.commandId || receipt.sessionId !== requestedSessionId || !Number.isInteger(receipt.status)) throw new Error('Action was not accepted')
        const track = sending ? setSubmittedMessage : setSubmittedFollowUp
        if (receipt.status === 9 && stillHere()) {
          track({ sessionId: requestedSessionId, commandId: receipt.commandId })
          await port.execute({ type: 'session', sessionId: requestedSessionId })
        }
        if (receipt.status < 1 || receipt.status > 5) throw new Error('Action was not accepted')
        if (stillHere()) {
          if (pending(receipt.status)) track({ sessionId: requestedSessionId, commandId: receipt.commandId })
          if ((sending || action.type === 'steer') && (!('text' in action) || textRef.current === action.text)) updateText('')
          if (sending) messageList.current?.scrollToOffset({ offset: 0, animated: true })
        }
        if (sending) void readHistory('', true)
      }
      if (action.type === 'status' && message && 'commandStatus' in message) {
        const status = message.commandStatus.result
        if (status && 'notFound' in status && status.notFound.commandId === action.commandId) {
          if (submittedMessage?.commandId === action.commandId) setSubmittedMessage(undefined)
          if (submittedFollowUp?.commandId === action.commandId) { setSubmittedFollowUp(undefined); setError('error') }
        }
        if (status && 'found' in status && status.found.commandId === action.commandId && status.found.status >= 5) {
          await port.execute({ type: 'session', sessionId: requestedSessionId })
          if (!stillHere()) return
          void readHistory()
        }
      }
      if (action.type === 'resolveBlocker') {
        const resolution = message && 'resolveUnknown' in message ? message.resolveUnknown.result : null
        if (!resolution || !('recorded' in resolution) || resolution.recorded.blockerId !== action.blockerId || resolution.recorded.resolution !== action.resolution) throw new Error('Review was not recorded')
        setAudit(''); setUnknowns(undefined); setUnknownDetails('')
        await port.execute({ type: 'session', sessionId: requestedSessionId })
      }
      await refresh()
    } catch {
      let recovered: SubmittedStop | undefined
      if (action.type === 'stop') {
        try {
          recovered = retainedStop(await port.state(), session, action.turnId)
          if (recovered && stillHere()) setSubmittedStop(recovered)
        } catch { /* Normal polling can still read the durable outbox. */ }
      }
      if (!recovered && stillHere() && currentContentView() && (!writing || beforeSubmit || canPrepareWrite())) setError(issue)
      if (beforeSubmit && !submissionResponded) {
        // A transport error can happen after the phone writes the command into its outbox.
        try {
          const prior = new Set(beforeSubmit.pendingCommands)
          const local = await port.state()
          const newPending = local.pendingCommands.filter(id => !prior.has(id))
          if (canPrepareWrite() && newPending.length === 1) {
            const track = sending ? setSubmittedMessage : setSubmittedFollowUp
            track({ sessionId: requestedSessionId, commandId: newPending[0]! })
          }
        } catch { /* The native outbox retains the original command. */ }
      }
      if (writing || stop) await refresh().catch(() => {})
    } finally {
      if (historyConnection.current === actionConnection) {
        if (stop) { stopInFlight.current = false; if (stillHere()) setStopping(false) }
        runningActions.current -= 1
        if (mounted.current) setBusy(runningActions.current > 0)
      }
    }
  }
  const lastReceipt = state.receipts.find(r => r.sessionId === session.sessionId)
  const stopped = session.state === 2 && lastReceipt?.operation === 4 && lastReceipt.status === 5 && lastReceipt.interruptOutcome === 2
  const modelSettingsKey = modelSettingsOpen ? 'desktopAgent.hideModelSettings' : 'desktopAgent.modelSettings'
  const detailsKey = detailsOpen ? 'desktopAgent.hideDetails' : 'desktopAgent.sessionDetails'
  const statusKey = !state.connected ? 'desktopAgent.offline' : endedWhileActive ?? (stopPending ? 'desktopAgent.stopPending'
    : missingStop ? 'desktopAgent.stopNotFound' : stopped ? 'desktopAgent.stopped' : `desktopAgent.sessionState.${session.state}`)
  return <View style={{ flex: 1, minHeight: 0, width: '100%', alignSelf: 'center', maxWidth: layout.maxWidth, paddingHorizontal: layout.gutter }}>
    <View style={{ gap: 8, paddingTop: 8 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <IsleButton label={t('desktopAgent.back')} compact onPress={() => { void leave(back) }} />
        <Text accessibilityLiveRegion="polite" style={style}>{t(statusKey)}</Text>
        {missingStop ? <IsleButton label={t('desktopAgent.checkStop')} compact multiline disabled={busy || !state.connected} onPress={() => { void run({ type: 'status', commandId: missingStop.commandId }) }} />
          : canStop && session.activeTurnId && [3, 4].includes(session.state) ? <IsleButton label={t('desktopAgent.stop')} compact disabled={!state.connected || stopBlocksTurn} onPress={() => { void run({ type: 'stop', ...intent, turnId: session.activeTurnId! }) }} /> : null}
      </View>
      {error || historyFailed ? <Text accessibilityRole="alert" style={style}>{t(`desktopAgent.${error || 'error'}`)}</Text> : null}
      {followUpCommand && state.connected && session.unresolvedUnknownCount === 0 ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Text accessibilityLiveRegion="polite" style={style}>{t('desktopAgent.actionPending')}</Text>
        <IsleButton label={t('desktopAgent.checkAction')} compact disabled={busy || !state.connected} onPress={() => { void run({ type: 'status', commandId: followUpCommand }) }} />
      </View> : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
        <Text accessibilityRole="header" style={[colors.design?.semantic.typography.title, { color: colors.text, flexGrow: 1 }]}>{t('desktopAgent.messages')}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t(modelSettingsKey)} accessibilityState={{ expanded: modelSettingsOpen }} style={{ minHeight: 44, justifyContent: 'center' }} onPress={() => { if (!modelSettingsOpen) messageList.current?.scrollToOffset({ offset: 0, animated: true }); setModelSettingsOpen(!modelSettingsOpen) }}>
          <Text style={style}>{t(modelSettingsKey)}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t(detailsKey)} accessibilityState={{ expanded: detailsOpen }} style={{ minHeight: 44, justifyContent: 'center' }} onPress={() => { if (!detailsOpen) messageList.current?.scrollToOffset({ offset: 0, animated: true }); setDetailsOpen(!detailsOpen) }}>
          <Text style={style}>{t(detailsKey)}</Text>
        </Pressable>
      </View>
    </View>
    <FlatList<MaterializedItem> ref={messageList} testID="desktop-agent-messages" data={items} keyExtractor={item => item.itemId}
    inverted keyboardShouldPersistTaps="handled" style={{ flex: 1, minHeight: 0 }}
    initialNumToRender={8} maxToRenderPerBatch={8} windowSize={5}
    contentContainerStyle={{ gap: 12, paddingVertical: 8 }}
    renderItem={({ item }) => {
      if (!item.content || !('message' in item.content)) return null
      const message = item.content.message; const content = expanded[item.itemId]
      return <WorkspaceSurface role="task" style={{ gap: 8 }}>
        <Text style={style}>{t(message.role === 1 ? 'desktopAgent.you' : 'desktopAgent.agent')}</Text>
        <Text selectable style={[colors.design?.semantic.typography.body, { color: colors.text }]}>{message.contentAvailable ? content?.text ?? decode(message.utf8Prefix) : t('desktopAgent.contentUnavailable')}</Text>
        {(content ? content.cursor : message.nextContentCursor) ? <IsleButton label={t('desktopAgent.moreText')} disabled={busy || !canReadContent()}
          onPress={() => { void run({ type: 'content', sessionId: session.sessionId, cursor: content ? content.cursor : message.nextContentCursor }) }} /> : null}
      </WorkspaceSurface>
    }}
    ListFooterComponent={historyFailed
      ? <IsleButton label={t('desktopAgent.refresh')} disabled={busy || !state.connected} onPress={() => { void readHistory() }} />
      : cursor ? <IsleButton label={t('desktopAgent.olderMessages')} disabled={busy} onPress={() => { void readHistory(cursor) }} /> : null}
    ListHeaderComponent={<View style={{ gap: 12 }}>
      {session.pendingControls.length > 0 || !session.pendingControlsComplete ? <WorkspaceSurface role="task" style={{ gap: 10 }}>
        {session.pendingControls.map(({ control }) => {
          if (!control) return null
          if ('question' in control) {
            const question = control.question
            return <DesktopQuestionForm key={`${question.questionId}:${question.schemaRevision}`} question={question} disabled={writesDisabled || !canSend}
              onAnswer={answers => { void run({ type: 'answer', ...intent, questionId: question.questionId, answers }) }} />
          }
          const { approval } = control
          const key = approvalKey(approval)
          const reviewing = reviewingApproval === key
          const reviewLabel = t(reviewing ? 'desktopAgent.hideApproval' : 'desktopAgent.reviewApproval')
          const allow = canAllow(approval, reviewExpired)
          return <View key={approval.approvalId} style={{ gap: 8 }}>
            <Text selectable={reviewing} numberOfLines={reviewing ? undefined : 2} style={style}>{approval.actionSummary}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={reviewLabel} accessibilityState={{ expanded: reviewing }}
              style={{ minHeight: 44, justifyContent: 'center' }} onPress={() => setReviewingApproval(reviewing ? '' : key)}>
              <Text style={style}>{reviewLabel}</Text>
            </Pressable>
            {reviewing ? <>
              {approval.reason ? <Text selectable style={style}>{approval.reason}</Text> : null}
              {[...approval.actionDetails.map(d => `${d.label}: ${d.value}`), ...approval.relativePaths, ...approval.requestedEffects].map((detail, i) => <Text selectable key={i} style={style}>{detail}</Text>)}
              {approval.plan ? <Text selectable style={style}>{approval.plan.markdown}</Text> : null}
              {reviewExpired || !canApprove || !allow ? <Text style={style}>{t(reviewExpired ? 'desktopAgent.approvalExpired' : 'desktopAgent.approvalOnComputer')}</Text> : null}
              {canApprove ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                <IsleButton label={t('desktopAgent.allowOnce')} disabled={writesDisabled || !allow}
                  onPress={() => { void run({ type: 'approve', ...intent, approvalId: approval.approvalId, decision: 1 }) }} />
                <IsleButton label={t('desktopAgent.deny')} disabled={writesDisabled || reviewExpired}
                  onPress={() => { void run({ type: 'approve', ...intent, approvalId: approval.approvalId, decision: 2 }) }} />
              </View> : null}
            </> : null}
          </View>
        })}
        {!session.pendingControlsComplete ? <IsleButton label={t('desktopAgent.moreControls')} disabled={busy} onPress={() => { void run({ type: 'pending', sessionId: session.sessionId, controlRevision: session.controlRevision, cursor: session.nextPendingControlsCursor }) }} /> : null}
      </WorkspaceSurface> : null}
      {session.unresolvedUnknownCount > 0 ? <WorkspaceSurface role="task" style={{ gap: 10 }}>
        <Text accessibilityRole="alert" style={style}>{t('desktopAgent.unknown')}</Text>
        {canReconcile && !unknowns ? <IsleButton label={t('desktopAgent.reviewUnknown')} disabled={busy || !state.connected} onPress={() => { void run({ type: 'unknowns', cursor: '', controlRevision: '0' }) }} /> : null}
        {canReconcile ? unknowns?.blockers.filter(b => b.sessionId === session.sessionId).map(b => {
          const observation = observations[b.blockerId]
          const showDetails = unknownDetails === b.blockerId
          const label = t(showDetails ? 'desktopAgent.hideCheckDetails' : 'desktopAgent.checkDetails')
          return <View key={b.blockerId} style={{ gap: 8 }}>
            <Text style={[style, { color: colors.text }]}>{t(`desktopAgent.unknownOperation.${b.operation >= 1 && b.operation <= 7 ? b.operation : 0}`)}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <IsleButton label={t('desktopAgent.observeUnknown')} disabled={busy || !state.connected} onPress={() => { void run({ type: 'observeBlocker', blockerId: b.blockerId }) }} />
              <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: showDetails }}
                style={{ minHeight: 44, justifyContent: 'center' }} onPress={() => setUnknownDetails(showDetails ? '' : b.blockerId)}>
                <Text style={style}>{label}</Text>
              </Pressable>
            </View>
            {observation ? <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
              {observation.turnResult === 2 ? <Text style={style}>{t(`desktopAgent.observationTurnStatus.${observation.turnStatus}`)}</Text>
                : observation.result === 2 ? <Text style={style}>{t('desktopAgent.observationUnavailable')}</Text>
                  : observation.turnResult > 1 ? <Text style={style}>{t(`desktopAgent.observationTurn.${observation.turnResult}`)}</Text>
                    : <Text style={style}>{t(`desktopAgent.observationThreadStatus.${['idle', 'notLoaded', 'systemError', 'active'].includes(observation.threadStatus) ? observation.threadStatus : 'unknown'}`)}</Text>}
              {observation.result === 1 ? <Text style={style}>{t('desktopAgent.observationStillUnknown')}</Text> : null}
            </View> : null}
            {showDetails ? <View style={{ gap: 6 }}>
              <Text selectable style={style}>{t('desktopAgent.auditCommand', { command: b.commandId })}</Text>
              {observation?.request?.upstreamTurnId ? <Text selectable style={style}>{t('desktopAgent.observationTarget', { turn: observation.request.upstreamTurnId })}</Text> : null}
              {observation && observation.scannedPages > 0 ? <Text style={style}>{t('desktopAgent.observationScan', { pages: observation.scannedPages, turns: observation.scannedTurns })}</Text> : null}
              {observation?.pageLimitReached ? <Text style={style}>{t('desktopAgent.observationLimit')}</Text> : null}
            </View> : null}
            {audit !== b.blockerId ? <IsleButton label={t('desktopAgent.checkedComputer')} disabled={!state.connected || busy} onPress={() => setAudit(b.blockerId)} /> : <>
              {([1, 2, 3] as const).map(resolution => <IsleButton key={resolution} multiline label={t(`desktopAgent.resolution.${resolution}`)} disabled={!state.connected || busy}
                onPress={() => { void run({ type: 'resolveBlocker', blockerId: b.blockerId, resolution }) }} />)}
            </>}
          </View>
        }) : null}
        {canReconcile && unknowns?.nextPageCursor ? <IsleButton label={t('desktopAgent.moreUnknowns')} disabled={busy || !state.connected}
          onPress={() => { void run({ type: 'unknowns', cursor: unknowns.nextPageCursor, controlRevision: unknowns.controlRevision }) }} /> : null}
        {canReconcile && unknowns ? <IsleButton label={t('desktopAgent.refresh')} compact disabled={busy || !state.connected}
          onPress={() => { void run({ type: 'unknowns', cursor: '', controlRevision: '0' }) }} /> : null}
      </WorkspaceSurface> : null}
        {modelSettingsOpen && model ? <WorkspaceSurface role="task" style={{ gap: 10 }}>
          {model.selectors.map(selector => <Text key={selector.kind} style={style}>{selector.current?.displayName ? `${selector.current.displayName} · ` : ''}{t(selector.reasonCode === 'UNOBSERVABLE_AGENT_DEFAULT' ? 'desktopAgent.reasoningInherited' : selector.reasonCode ? 'desktopAgent.reconfirmDependent' : selector.applyMode === 3 ? 'desktopAgent.nextTurn' : 'desktopAgent.currentSetting')}</Text>)}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {canChangeModel ? model.selectors.map(selector => <IsleButton key={selector.kind} label={t(selector.kind === 1 ? 'desktopAgent.models' : 'desktopAgent.reasoning')} disabled={busy || model.status !== 1 || !active}
              onPress={() => { setSelectedOption(''); void run({ type: 'models', sessionId: session.sessionId, kind: selector.kind, cursor: '' }) }} />) : null}
          </View>
          {canChangeModel && models?.modelRevision === model.modelRevision && models.modelCatalogRevision === model.modelCatalogRevision ? <>
            <IsleSelect value={selectedOption} placeholder={t(models.kind === 1 ? 'desktopAgent.models' : 'desktopAgent.reasoning')} accessibilityLabel={t(models.kind === 1 ? 'desktopAgent.models' : 'desktopAgent.reasoning')} options={models.options.map(o => ({ label: o.displayName, value: o.optionId }))} disabled={busy || !active} onChange={setSelectedOption} />
            <IsleButton label={t('desktopAgent.applyModel')} disabled={writesDisabled || session.state !== 2 || model.status !== 1 || !models.options.some(o => o.optionId === selectedOption)}
              onPress={() => { void run({ type: 'setModel', ...intent, modelRevision: models.modelRevision, catalogRevision: models.modelCatalogRevision, kind: models.kind, optionId: selectedOption }) }} />
            {models.nextPageCursor ? <IsleButton label={t('desktopAgent.moreModels')} disabled={busy} onPress={() => { void run({ type: 'models', sessionId: session.sessionId, kind: models.kind, cursor: models.nextPageCursor }) }} /> : null}
          </> : null}
        </WorkspaceSurface> : null}
      {detailsOpen ? <WorkspaceSurface role="task" style={{ gap: 10 }}>
        {state.eventGaps.includes(session.sessionId) ? <Text style={style}>{t('desktopAgent.eventGap')}</Text> : null}
        {model ? <Text style={style}>{t('desktopAgent.confirmedModel', { revision: model.modelRevision })}</Text> : null}
        {session.activeTurnModelBinding ? <Text style={style}>{t('desktopAgent.boundTurnModel', { revision: session.activeTurnModelBinding.modelRevision })}{' · '}{session.activeTurnModelBinding.requested.map(s => s.current?.displayName).filter(Boolean).join(' / ')}</Text> : null}
        {modelReportLabel ? <Text style={style}>{t(modelReportLabel)}{modelReportDetails ? ` · ${modelReportDetails}` : ''}</Text> : <Text style={style}>{t('desktopAgent.actualUnreported')}</Text>}
        {state.receipts.filter(r => r.sessionId === session.sessionId).slice(0, 8).map(r => {
          const status = t(receiptStatusKey(r))
          const operation = r.operation >= 1 && r.operation <= 7 ? t(`desktopAgent.unknownOperation.${r.operation}`) : ''
          return <Text key={r.commandId} style={style}>{operation ? `${operation} · ${status}` : status}</Text>
        })}
      </WorkspaceSurface> : null}
    </View>}
    />
    {!canSend ? <Text style={[style, { paddingVertical: 8 }]}>{t('desktopAgent.readOnlySession')}</Text> : <WorkspaceSurface role="task" style={{ gap: 8, marginBottom: 8 }}>
      {checkingMessage ? <Text accessibilityLiveRegion="polite" style={style}>{t('desktopAgent.messagePending')}</Text> : null}
      {showModelBlocker && (!model || model.status !== 1 || modelNeedsConfirmation) ? <Text accessibilityRole="alert" style={style}>{t(!model || model.status !== 1 ? 'desktopAgent.modelUnconfirmed' : 'desktopAgent.reconfirmDependent')}</Text> : null}
      {steering && steerAccess === 'conformance' ? <Text style={style}>{t('desktopAgent.steerUnverified')}</Text> : null}
      {draft?.createCommandId ? <Text selectable numberOfLines={3} style={style}>{draft.text}</Text> : <IsleInput accessibilityLabel={t('desktopAgent.message')} placeholder={t('desktopAgent.message')} value={text} onChangeText={updateText} multiline numberOfLines={2} inputStyle={{ maxHeight: 96 }} maxLength={48000} />}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {steering ? <IsleButton tone="primary" label={t('desktopAgent.steer')} disabled={writesDisabled || !text.trim()}
          onPress={() => { void run({ type: 'steer', ...intent, text, turnId: session.activeTurnId! }) }} /> : <IsleButton tone="primary" label={t('desktopAgent.send')} disabled={writesDisabled || session.state !== 2 || !!pendingMessage || waitingForUser || model?.status !== 1 || modelNeedsConfirmation || !text.trim()}
          onPress={() => { if (model) void run(draft?.createCommandId ? { type: 'sendDraft', ...intent, draftId: draft.id, draftRevision: draft.revision, modelRevision: model.modelRevision } : { type: 'send', ...intent, text, modelRevision: model.modelRevision }) }} />}
        {checkingMessage ? <IsleButton label={t('desktopAgent.checkAction')} compact disabled={busy} onPress={() => { void run({ type: 'status', commandId: checkingMessage }) }} /> : null}
        {text.trim() && !draft?.createCommandId ? <IsleButton label={t('desktopAgent.saveDraft')} compact disabled={busy || !state.connected} onPress={() => { void run({ type: 'saveDraft', ...intent, text, previousRevision: draft?.revision ?? null }) }} /> : null}
        {currentModelLabel ? <Text style={style}>{currentModelLabel}</Text> : null}
      </View>
    </WorkspaceSurface>}
  </View>
}
