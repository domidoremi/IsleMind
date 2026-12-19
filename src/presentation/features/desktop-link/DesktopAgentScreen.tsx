import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { FlatList } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IsleButton, IsleListItem, IsleSelect } from '@/components/ui/isle'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import type { BridgeMessage, DesktopAction, DesktopLinkPort, DesktopNativeView, SessionSummary } from '@/modules/desktop-link'
import { DesktopSessionView } from './DesktopSessionView'

type PollCycle = { port: DesktopLinkPort; reading: boolean; checkingStatus: { commandId: string } | null; statusIndex: number; readId: number; publishedReadId: number; latest?: DesktopNativeView }

function pairingKey(view: DesktopNativeView) {
  const bootstrap = view.bootstrap
  return bootstrap ? JSON.stringify([bootstrap.deviceId, bootstrap.bridgeIdentityEpoch, bootstrap.grantSnapshot?.clientDeviceId, bootstrap.grantSnapshot?.pairingEpoch]) : ''
}

function createTargetKey(view: DesktopNativeView, index: number) {
  const catalog = view.bootstrap?.agentCatalog; const entry = catalog?.entries[index]
  if (!view.connected || !catalog || !entry?.permissions.includes(2) || !entry.project || !entry.agentProfile) return ''
  return JSON.stringify([pairingKey(view), catalog.grantRevision, catalog.capabilityCatalogRevision, entry.project.environmentId,
    entry.project.projectId, entry.project.scopeRevision, entry.agentProfile.agentProfileId, entry.agentProfile.capabilityRevision])
}

export function DesktopAgentScreen({ port }: { port: DesktopLinkPort }) {
  const { t } = useTranslation(); const { colors } = useAppTheme(); const layout = useWorkspaceLayout()
  const [available, setAvailable] = useState<boolean>(); const [state, setState] = useState<DesktopNativeView>()
  const [selected, setSelected] = useState(''); const [sas, setSas] = useState('')
  const [busy, setBusy] = useState(false); const [error, setError] = useState(false); const [nextSessions, setNextSessions] = useState('')
  const [statusReadFailed, setStatusReadFailed] = useState(false)
  const [stateReadFailed, setStateReadFailed] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false); const [newSessionOpen, setNewSessionOpen] = useState(false); const [catalogIndex, setCatalogIndex] = useState('')
  const [creating, setCreating] = useState<{ commandId: string; pairing: string }>()
  const [created, setCreated] = useState<{ sessionId: string; pairing: string; unknown: boolean }>()
  const actionInFlight = useRef(false); const opening = useRef(false)
  const createLease = useRef<{ key: string; index: number; expires: number } | undefined>(undefined)
  const poll = useRef<PollCycle | null>(null)
  const readState = useCallback(async (cycle: PollCycle) => {
    const readId = ++cycle.readId
    try {
      const next = await cycle.port.state()
      if (poll.current !== cycle) return readId
      if (readId > cycle.publishedReadId) {
        cycle.publishedReadId = readId
        const connectionChanged = !next.connected || (cycle.latest && pairingKey(cycle.latest) !== pairingKey(next))
        if (connectionChanged) cycle.checkingStatus = null
        if (connectionChanged || !next.pendingCommands.length) setStatusReadFailed(false)
        cycle.latest = next
        setState(next); setStateReadFailed(false)
        if (!next.connected) createLease.current = undefined
      }
    } catch {
      if (poll.current === cycle && readId > cycle.publishedReadId) setStateReadFailed(true)
    }
    return readId
  }, [])
  const refresh = useCallback(async () => {
    const cycle = poll.current
    if (!cycle || cycle.port !== port || cycle.reading) return
    cycle.reading = true
    try {
      const readId = await readState(cycle)
      if (poll.current !== cycle || readId > cycle.publishedReadId) return
      const next = cycle.latest
      if (!next) return
      if (!next.connected || !next.pendingCommands.length || cycle.checkingStatus) return
      const absentStops = new Set(next.stopTargets?.filter(target => target.notFound).map(target => target.commandId))
      const commands = next.pendingCommands.filter(id => !absentStops.has(id))
      if (!commands.length) return
      const commandId = commands[cycle.statusIndex++ % commands.length]
      const statusRequest = { commandId }
      cycle.checkingStatus = statusRequest
      // An outstanding network lookup must not hold back local pushes or new controls.
      void (async () => {
        try {
          await port.execute({ type: 'status', commandId })
          if (poll.current === cycle && cycle.checkingStatus === statusRequest) setStatusReadFailed(false)
        } catch {
          const latest = cycle.latest
          if (poll.current === cycle && cycle.checkingStatus === statusRequest && latest?.connected && latest.pendingCommands.includes(commandId)
            && pairingKey(latest) === pairingKey(next)) setStatusReadFailed(true)
        } finally { if (cycle.checkingStatus === statusRequest) cycle.checkingStatus = null }
      })()
    } catch { if (poll.current === cycle) setError(true) } finally { cycle.reading = false }
  }, [port, readState])
  useEffect(() => {
    const cycle: PollCycle = { port, reading: false, checkingStatus: null, statusIndex: 0, readId: 0, publishedReadId: 0 }
    poll.current = cycle
    actionInFlight.current = false; opening.current = false; createLease.current = undefined
    setAvailable(undefined); setState(undefined); setSelected(''); setSas(''); setBusy(false); setError(false); setStateReadFailed(false); setStatusReadFailed(false); setNextSessions('')
    setOptionsOpen(false); setNewSessionOpen(false); setCatalogIndex(''); setCreating(undefined); setCreated(undefined)
    let timer: ReturnType<typeof setInterval> | undefined
    void port.available().then(value => {
      if (poll.current !== cycle) return
      setAvailable(value)
      if (value) {
        void refresh()
        timer = setInterval(() => { if (poll.current === cycle) void refresh() }, 750)
      }
    }).catch(() => { if (poll.current === cycle) { setAvailable(false); setError(true) } })
    return () => { poll.current = null; if (timer) clearInterval(timer) }
  }, [port, refresh])
  useEffect(() => {
    const cycle = poll.current
    if (!cycle || cycle.port !== port || cycle.latest !== state || !creating || !state?.connected || busy || opening.current) return
    if (pairingKey(state) !== creating.pairing) { setCreating(undefined); return }
    const receipt = state.receipts.find(r => r.commandId === creating.commandId)
    if (!receipt || receipt.status < 5) return
    setCreating(undefined)
    if (![5, 9].includes(receipt.status) || !receipt.sessionId) { setError(true); return }
    const sessionId = receipt.sessionId
    setCreated({ sessionId, pairing: creating.pairing, unknown: receipt.status === 9 })
    if (selected || receipt.status === 9) return
    opening.current = true
    setBusy(true)
    void port.execute({ type: 'session', sessionId }).then(async result => {
      if (poll.current !== cycle) return
      const message = (result as BridgeMessage)?.message
      if (!message || !('sessionSnapshot' in message) || message.sessionSnapshot.sessionId !== sessionId) throw new Error('Session unavailable')
      const readId = await readState(cycle)
      if (poll.current !== cycle || readId > cycle.publishedReadId) return
      const next = cycle.latest
      if (!next?.connected || pairingKey(next) !== creating.pairing || !next.sessions.some(s => s.sessionId === sessionId)) throw new Error('Session unavailable')
      setSelected(sessionId); setCreated(undefined); setError(false)
    }).catch(() => { if (poll.current === cycle) setError(true) }).finally(() => {
      if (poll.current === cycle) { opening.current = false; setBusy(false) }
    })
  }, [busy, creating, selected, state, port, readState])
  const run = async (action: DesktopAction) => {
    const cycle = poll.current
    if (!cycle || cycle.port !== port || actionInFlight.current || opening.current) return
    actionInFlight.current = true; setBusy(true); setError(false)
    const requestedPairing = state ? pairingKey(state) : ''
    try {
      const result = await port.execute(action) as BridgeMessage
      if (poll.current !== cycle) return
      if (result?.message && 'error' in result.message) throw new Error('Operation unavailable')
      if (result?.message && 'sessionsPage' in result.message) setNextSessions(result.message.sessionsPage.nextPageCursor)
      if (action.type === 'session') {
        if (!result?.message || !('sessionSnapshot' in result.message) || result.message.sessionSnapshot.sessionId !== action.sessionId) throw new Error('Session unavailable')
        const readId = await readState(cycle)
        if (poll.current !== cycle || readId > cycle.publishedReadId) return
        const next = cycle.latest
        if (!next?.connected || pairingKey(next) !== requestedPairing || !next.sessions.some(s => s.sessionId === action.sessionId)) throw new Error('Session unavailable')
        setSelected(action.sessionId); setError(false)
        if (created?.sessionId === action.sessionId) setCreated(undefined)
        return
      }
      if (action.type === 'status' && state && result?.message && 'commandStatus' in result.message) {
        const status = result.message.commandStatus.result
        if (status && 'found' in status && status.found.operation === 1 && status.found.commandId === action.commandId) {
          setCreating({ commandId: action.commandId, pairing: pairingKey(state) })
        } else if (status && 'notFound' in status && status.notFound.commandId === creating?.commandId) {
          setCreating(undefined); setError(true)
        }
      }
      if (action.type === 'connect' || action.type === 'confirmPairing' || action.type === 'recoverPairing') {
        setSas(''); setSelected(''); setOptionsOpen(false); setNewSessionOpen(false); setNextSessions(''); createLease.current = undefined
        const page = await port.execute({ type: 'sessions', cursor: '' }) as BridgeMessage
        if (poll.current !== cycle) return
        if (!page.message || !('sessionsPage' in page.message)) throw new Error('Sessions unavailable')
        setNextSessions(page.message.sessionsPage.nextPageCursor)
      }
      await refresh()
    } catch { if (poll.current === cycle) { setError(true); await refresh() } }
    finally { if (poll.current === cycle) { actionInFlight.current = false; setBusy(false) } }
  }
  const createSession = async (choice: string) => {
    const cycle = poll.current
    if (!cycle || cycle.port !== port || cycle.latest !== state || actionInFlight.current || opening.current || creationPending || !state) return
    const index = Number(choice); const targetKey = createTargetKey(state, index)
    if (!choice || !targetKey) return
    const matchesTarget = (view: DesktopNativeView | undefined) => !!view && createTargetKey(view, index) === targetKey
    actionInFlight.current = true; setBusy(true); setError(false)
    let beforeSubmit: DesktopNativeView | undefined
    try {
      const current = await port.state()
      if (poll.current !== cycle) return
      if (!matchesTarget(current) || !matchesTarget(cycle.latest)) throw new Error('Project changed')
      const cached = createLease.current
      if (!cached || cached.key !== targetKey || cached.index !== index || cached.expires <= Date.now()) {
        const response = await port.execute({ type: 'acquireCreate', catalogIndex: index }) as BridgeMessage
        if (poll.current !== cycle) return
        const lease = response?.message && 'leaseResponse' in response.message ? response.message.leaseResponse.result : null
        if (!lease || !('granted' in lease) || !(lease.granted.remainingTtlMs > 0)) throw new Error('Control unavailable')
        createLease.current = { key: targetKey, index, expires: Date.now() + lease.granted.remainingTtlMs - 250 }
      }
      const prepared = await port.state()
      if (poll.current !== cycle) return
      if (!matchesTarget(prepared) || !matchesTarget(cycle.latest)) throw new Error('Project changed')
      beforeSubmit = prepared
      const response = await port.execute({ type: 'create', catalogIndex: index }) as BridgeMessage
      if (poll.current !== cycle) return
      const result = response?.message && 'submitResponse' in response.message ? response.message.submitResponse.result : null
      if (!result || !('durableReceipt' in result)) throw new Error('Creation not confirmed')
      const receipt = result.durableReceipt
      if (receipt.operation !== 1 || !receipt.commandId || ![1, 2, 3, 4, 5, 9].includes(receipt.status)) throw new Error('Creation not completed')
      setCreating({ commandId: receipt.commandId, pairing: pairingKey(beforeSubmit) }); setNewSessionOpen(false)
    } catch {
      if (poll.current !== cycle) return
      setError(true)
      // A transport failure may follow submission. Track the original command instead of submitting again.
      if (beforeSubmit) {
        try {
          const next = await port.state()
          if (poll.current !== cycle) return
          const previous = new Set([...beforeSubmit.pendingCommands, ...beforeSubmit.receipts.map(r => r.commandId)])
          const candidates = new Set([...next.receipts.filter(r => r.operation === 1).map(r => r.commandId), ...next.pendingCommands].filter(id => !previous.has(id)))
          if (candidates.size === 1 && pairingKey(next) === pairingKey(beforeSubmit)) {
            const [commandId] = candidates
            setCreating({ commandId, pairing: pairingKey(next) }); setNewSessionOpen(false)
          }
        } catch { /* The native outbox retains any submitted command. */ }
      }
    } finally {
      if (poll.current === cycle) {
        await refresh()
        if (poll.current === cycle) { actionInFlight.current = false; setBusy(false) }
      }
    }
  }
  const scan = async () => {
    const cycle = poll.current
    if (!cycle || cycle.port !== port || actionInFlight.current || opening.current || (sas && sas === state?.sas)) return
    actionInFlight.current = true; setBusy(true); setError(false); setSas('')
    try {
      const code = await port.scanPairing()
      if (poll.current !== cycle) return
      setSas(code); await refresh()
    } catch { if (poll.current === cycle) setError(true) }
    finally { if (poll.current === cycle) { actionInFlight.current = false; setBusy(false) } }
  }
  const session = state?.sessions.find(s => s.sessionId === selected)
  if (session && state && poll.current?.port === port) return <DesktopSessionView key={session.sessionId} session={session} state={state} port={port} refresh={refresh} back={() => setSelected('')} />
  const body = [colors.design?.semantic.typography.body, { color: colors.textSecondary }]
  const hasPendingPairing = Boolean(sas && sas === state?.sas)
  const catalog = state?.bootstrap?.agentCatalog
  const projects = catalog?.entries.flatMap((entry, index) => entry.permissions.includes(2) && entry.project && entry.agentProfile
    ? [{ label: `${entry.project.displayName} · ${entry.agentProfile.displayName}`, value: String(index) }] : []) ?? []
  const pendingCreate = state?.receipts.find(r => r.operation === 1 && r.status < 5)
  const creationPending = !!creating || !!pendingCreate
  const createdHere = created && state && created.pairing === pairingKey(state) ? created : undefined
  const known = state?.sessionSummaries ?? []
  const snapshots = new Map(state?.sessions.map(snapshot => [snapshot.sessionId, snapshot]))
  const summaries: Array<Pick<SessionSummary, 'sessionId' | 'environmentId' | 'projectId' | 'state' | 'controlRevision' | 'displayTitle'>> = [
    ...known, ...state?.sessions.filter(s => !known.some(summary => summary.sessionId === s.sessionId)).map(s => ({ ...s, displayTitle: '' })) ?? [],
  ]
  const titleCounts = new Map<string, number>()
  const rows = summaries.map(item => {
    const project = catalog?.entries.find(entry => entry.project?.projectId === item.projectId && entry.project.environmentId === item.environmentId)?.project
    const title = item.displayTitle.trim() || project?.displayName || t('desktopAgent.untitledSession')
    const number = (titleCounts.get(title) ?? 0) + 1
    titleCounts.set(title, number)
    const snapshot = snapshots.get(item.sessionId)
    return { sessionId: item.sessionId, title, number, state: snapshot?.state ?? item.state, revision: snapshot?.controlRevision ?? item.controlRevision ?? '0' }
  }).sort((a, b) => b.revision.length - a.revision.length || b.revision.localeCompare(a.revision))
  const computerName = (id: string) => t('desktopAgent.computerNumber', { number: (state?.devices.findIndex(d => d.deviceId === id) ?? -1) + 1 || 1 })
  const pairButton = <IsleButton label={t('desktopAgent.pair')} tone={!state?.devices.length && !state?.connected ? 'primary' : 'soft'} multiline disabled={!available || busy || hasPendingPairing} onPress={() => { void scan() }} />
  const optionsLabel = t(optionsOpen ? 'desktopAgent.hideConnectionOptions' : 'desktopAgent.connectionOptions')
  return <FlatList testID="desktop-agent-sessions" data={state?.connected ? rows : []} keyExtractor={s => s.sessionId}
    initialNumToRender={8} maxToRenderPerBatch={8} windowSize={5}
    contentContainerStyle={{ width: '100%', alignSelf: 'center', maxWidth: layout.maxWidth, padding: layout.gutter, gap: 12, paddingBottom: 40 }}
    ListHeaderComponent={<View style={{ gap: 16 }}>
      {available === false ? <Text accessibilityRole="alert" style={body}>{t('desktopAgent.unavailable')}</Text> : null}
      {error || stateReadFailed || statusReadFailed ? <Text accessibilityRole="alert" style={body}>{t('desktopAgent.error')}</Text> : null}
      {available !== false ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Text accessibilityLiveRegion="polite" style={body}>{t(!state ? 'desktopAgent.loading' : state.connected ? 'desktopAgent.online' : 'desktopAgent.offline')}</Text>
        {available && state ? <Pressable accessibilityRole="button" accessibilityLabel={optionsLabel} accessibilityState={{ expanded: optionsOpen }} style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6 }} onPress={() => setOptionsOpen(open => !open)}>
          <Text style={body}>{optionsLabel}</Text><AppIcon name={optionsOpen ? 'back-previous' : 'back-next'} size={14} color={colors.textSecondary} />
        </Pressable> : null}
      </View> : null}
      {available && state && !state.connected && !hasPendingPairing ? <View style={{ gap: 10, alignItems: 'flex-start' }}>
        {state.devices.map(d => <IsleButton key={d.deviceId} label={state.devices.length === 1 ? t('desktopAgent.connectComputer') : t('desktopAgent.connect', { device: computerName(d.deviceId) })} tone="primary" disabled={busy} onPress={() => { void run({ type: 'connect', deviceId: d.deviceId }) }} />)}
        {state.devices.length === 0 ? pairButton : null}
        {state.pairingRecovery && !optionsOpen ? <IsleButton label={t('desktopAgent.recoverPairing')} disabled={busy} onPress={() => { void run({ type: 'recoverPairing' }) }} /> : null}
      </View> : null}
      {hasPendingPairing ? <WorkspaceSurface role="task" style={{ gap: 12 }}>
        <Text selectable style={[colors.design?.semantic.typography.headline, { color: colors.text, letterSpacing: 4 }]}>{sas}</Text>
        <Text style={body}>{t('desktopAgent.verifySas')}</Text>
        <IsleButton label={t('desktopAgent.confirmPair')} tone="primary" disabled={busy} onPress={() => { void run({ type: 'confirmPairing', sas }) }} multiline />
      </WorkspaceSurface> : null}
      {optionsOpen ? <WorkspaceSurface role="task" style={{ gap: 10 }}>
        <IsleButton label={t('desktopAgent.refresh')} disabled={busy} onPress={() => { if (state?.connected) void run({ type: 'sessions', cursor: '' }); else void refresh() }} />
        {state?.connected || state?.devices.length || hasPendingPairing ? pairButton : null}
        {state?.connected ? <IsleButton label={t('desktopAgent.disconnect')} disabled={busy} onPress={() => { void run({ type: 'disconnect' }) }} /> : null}
        {state?.pairingRecovery ? <IsleButton label={t('desktopAgent.recoverPairing')} disabled={busy} onPress={() => { void run({ type: 'recoverPairing' }) }} /> : null}
        {state?.devices.map(d => <Text key={d.deviceId} selectable style={body}>{computerName(d.deviceId)} · {d.deviceId}{'\n'}{d.endpoint}</Text>)}
        {state?.relayRoutes.map(route => <IsleButton key={route.routeId} label={t('desktopAgent.connectRelay', { device: computerName(route.deviceId) })} disabled={busy || hasPendingPairing} onPress={() => { void run({ type: 'connect', deviceId: route.deviceId, routeId: route.routeId }) }} />)}
      </WorkspaceSurface> : null}
      {state?.connected ? <>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Text accessibilityRole="header" style={[colors.design?.semantic.typography.title, { color: colors.text }]}>{t('desktopAgent.sessions')}</Text>
          {(projects.length > 0 || catalog?.nextPageCursor) && !newSessionOpen ? <IsleButton label={t('desktopAgent.newSession')} tone="primary" disabled={busy || creationPending} onPress={() => {
            if (projects.length === 1 && !catalog?.nextPageCursor) void createSession(projects[0].value)
            else { setCatalogIndex(projects[0]?.value ?? ''); setNewSessionOpen(true) }
          }} /> : null}
        </View>
        {creationPending ? <View style={{ gap: 8 }}>
          <Text accessibilityLiveRegion="polite" style={body}>{t('desktopAgent.creatingSession')}</Text>
          <IsleButton label={t('desktopAgent.checkCreation')} disabled={busy} onPress={() => { const commandId = creating?.commandId ?? pendingCreate?.commandId; if (commandId) void run({ type: 'status', commandId }) }} />
        </View> : null}
        {createdHere ? <View style={{ gap: 8 }}>
          {createdHere.unknown ? <Text accessibilityRole="alert" style={body}>{t('desktopAgent.createUnknown')}</Text> : null}
          <IsleButton label={t(createdHere.unknown ? 'desktopAgent.reviewUnknown' : 'desktopAgent.openCreatedSession')} disabled={busy} onPress={() => { void run({ type: 'session', sessionId: createdHere.sessionId }) }} />
        </View> : null}
        {newSessionOpen ? <WorkspaceSurface role="task" style={{ gap: 10 }}>
          <Text style={body}>{t('desktopAgent.project')}</Text>
          <IsleSelect accessibilityLabel={t('desktopAgent.project')} placeholder={t('desktopAgent.chooseOption')} value={catalogIndex} options={projects} disabled={busy} onChange={setCatalogIndex} />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <IsleButton label={t('desktopAgent.create')} tone="primary" busy={busy} disabled={!projects.some(p => p.value === catalogIndex) || creationPending} onPress={() => { void createSession(catalogIndex) }} />
            <IsleButton label={t('desktopAgent.cancelNewSession')} disabled={busy} onPress={() => setNewSessionOpen(false)} />
          </View>
          {catalog?.nextPageCursor ? <IsleButton label={t('desktopAgent.moreAgents')} disabled={busy} onPress={() => { void run({ type: 'catalog', cursor: catalog.nextPageCursor }) }} /> : null}
        </WorkspaceSurface> : null}
      </> : null}
    </View>}
    ListEmptyComponent={state?.connected && !creationPending && !newSessionOpen && !createdHere ? <Text style={body}>{t(projects.length || catalog?.nextPageCursor ? 'desktopAgent.emptySessions' : 'desktopAgent.emptySessionsReadOnly')}</Text> : null}
    renderItem={({ item }) => <IsleListItem title={(titleCounts.get(item.title) ?? 0) > 1 ? t('desktopAgent.numberedSession', { title: item.title, number: item.number }) : item.title}
      description={t(`desktopAgent.sessionState.${item.state}`)} onPress={busy ? undefined : () => { void run({ type: 'session', sessionId: item.sessionId }) }} />}
    ListFooterComponent={state?.connected ? <View style={{ gap: 12 }}>
      {nextSessions ? <IsleButton label={t('desktopAgent.moreSessions')} disabled={busy} onPress={() => { void run({ type: 'sessions', cursor: nextSessions }) }} /> : null}
      {state.drafts.filter(d => d.createCommandId).map(d => <WorkspaceSurface key={d.id} role="task" style={{ gap: 8 }}>
        <Text selectable numberOfLines={4} style={body}>{d.text}</Text>
        <Text style={body}>{t('desktopAgent.draftPreserved')}</Text>
        {d.sessionId ? <IsleButton label={t('desktopAgent.reviewDraftModel')} disabled={busy} onPress={() => { void run({ type: 'session', sessionId: d.sessionId! }) }} /> : <IsleButton label={t('desktopAgent.queryOriginalCreate')} disabled={busy} onPress={() => { void run({ type: 'status', commandId: d.createCommandId! }) }} />}
      </WorkspaceSurface>)}
    </View> : null}
  />
}
