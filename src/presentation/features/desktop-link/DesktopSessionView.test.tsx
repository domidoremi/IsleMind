import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import type { AdapterReconcileObservation, AgentCatalogEntry, ApprovalRequestedEvent, DesktopAction, DesktopLinkPort, DesktopNativeView, QuestionRequestedEvent, SessionSnapshot } from '@/modules/desktop-link'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { DesktopAgentScreen } from './DesktopAgentScreen'
import { DesktopSessionView } from './DesktopSessionView'

const mockDraftConfirm = jest.fn<Promise<boolean>, [unknown]>().mockResolvedValue(false)
const mockDraftNavigation = { dispatch: jest.fn(), addListener: jest.fn(() => () => {}), isFocused: () => true, canGoBack: () => true }
jest.mock('expo-router', () => ({
  useNavigation: () => mockDraftNavigation,
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => ({ useBrowserLeaveGuard: jest.fn() }))

let mockFamily: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockOnApprovalReviewCommit: (() => void) | undefined
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { pages: number; turns: number }) => key === 'desktopAgent.observationScan' ? `${key}:${values?.pages}/${values?.turns}` : key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors(mockMode, mockFamily) }) }))
jest.mock('@/presentation/layout/useWorkspaceLayout', () => ({ useWorkspaceLayout: () => ({ maxWidth: 640, gutter: 16 }) }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: require('react-native').View }))
jest.mock('@/components/ui/AppScrollView', () => ({ FlatList: require('react-native').FlatList }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => {
  const { useLayoutEffect } = require('react')
  const { Pressable, Text, TextInput } = require('react-native')
  return {
    useIsleDialog: () => ({ confirm: mockDraftConfirm }),
    IsleButton: ({ label, ...props }: { label: string }) => {
      useLayoutEffect(() => { if (label === 'desktopAgent.deny') mockOnApprovalReviewCommit?.() }, [label])
      return <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>
    },
    IsleInput: TextInput,
    IsleListItem: ({ title, onPress }: { title: string; onPress?: () => void }) =>
      <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress}><Text>{title}</Text></Pressable>,
    IsleSelect: ({ onChange, accessibilityLabel, disabled }: { onChange(value: string): void; accessibilityLabel: string; disabled: boolean }) =>
      <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} disabled={disabled} onPress={() => onChange('opaque-b')}><Text>Offline B</Text></Pressable>,
  }
})

const leaseGranted = { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }

function retainedPress(element: ReturnType<Awaited<ReturnType<typeof render>>['getByRole']>): () => void {
  let fiber = element.unstable_fiber
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps
    if (props && typeof props === 'object' && 'onPress' in props && typeof props.onPress === 'function') {
      const handler = props.onPress
      return () => { handler() }
    }
    if (fiber.return === null || typeof fiber.return.type === 'string') break
    fiber = fiber.return
  }
  throw new Error('Press handler unavailable')
}

function fixture() {
  const session = {
    sessionId: 'remote-session', runtimeEpoch: 'runtime-a', environmentId: 'local', projectId: 'project', agentProfileId: 'profile',
    state: 2, sessionRevision: '7', controlRevision: '11', unresolvedUnknownCount: 0,
    pendingControls: [], pendingControlsComplete: true,
    modelConfiguration: { modelRevision: '3', modelCatalogRevision: 'catalog-3', status: 1,
      selectors: [{ kind: 1, applyMode: 3, reasonCode: '', current: { displayName: 'Offline A' } }] },
  } as unknown as SessionSnapshot
  const f = { session, state: { connected: true, sessions: [session], drafts: [], pendingCommands: [], receipts: [], eventGaps: [], leasedSessions: [session.sessionId] } as unknown as DesktopNativeView }
  const execute = jest.fn(async (action: DesktopAction): Promise<unknown> => {
    if (action.type === 'history') return { message: { sessionHistory: { items: [], historyViewId: 'view', nextBeforePageCursor: '' } } }
    if (action.type === 'session') return { message: { sessionSnapshot: f.session } }
    if (action.type === 'acquireSession' || action.type === 'renewSession') return leaseGranted
    if (action.type === 'send' || action.type === 'sendDraft') return { message: { submitResponse: { result: { durableReceipt: { commandId: 'send-a', sessionId: session.sessionId, status: 1 } } } } }
    if (action.type === 'answer' || action.type === 'approve' || action.type === 'setModel' || action.type === 'steer') {
      return { message: { submitResponse: { result: { durableReceipt: { commandId: `${action.type}-a`, sessionId: action.sessionId, status: 1 } } } } }
    }
    if (action.type === 'models') return { message: { modelOptionsPage: { sessionId: f.session.sessionId, runtimeEpoch: f.session.runtimeEpoch, modelRevision: '3', modelCatalogRevision: 'catalog-3', kind: 1, options: [{ optionId: 'opaque-b', displayName: 'Offline B' }], nextPageCursor: '' } } }
    return {}
  })
  const port: DesktopLinkPort = { execute, available: async () => true, scanPairing: async () => '12345678', state: async () => ({ ...f.state, sessions: [f.session] }) }
  const refresh = jest.fn(async () => {})
  return Object.assign(f, { port, execute, refresh })
}

const question: QuestionRequestedEvent = {
  questionId: 'question-a', schemaRevision: '1', prompt: 'Which file should I update?',
  fields: [{ fieldId: 'file', label: 'File name', required: true, input: { textInput: { maxTextBytes: 100 } } }],
}

function steeringFixture() {
  const f = fixture()
  f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn', scopeRevision: '1', capabilityRevision: 'cap-1' }
  const capability = { operation: 3, state: 3, mode: 2, reasonCode: 'CONFORMANCE_PENDING' }
  const project = { environmentId: f.session.environmentId, projectId: f.session.projectId, scopeRevision: '1', displayName: 'Isolated project' }
  const profile = { agentProfileId: f.session.agentProfileId, capabilityRevision: 'cap-1', capabilities: [capability], displayName: 'Codex', runtimeName: 'Codex', runtimeVersion: '0.172.0', adapterVersion: '0.1.0' }
  const setEntry = (entry: AgentCatalogEntry) => {
    f.state = { ...f.state, leasedSessions: [], bootstrap: { deviceId: 'bridge', bridgeIdentityEpoch: 'bridge-epoch', controlRevision: '11', grantSnapshot: null, capabilityCatalogRevision: 'catalog-1', agentCatalog: { grantRevision: '1', capabilityCatalogRevision: 'catalog-1', entries: [entry], nextPageCursor: '', requestNonce: [] } } }
  }
  setEntry({ project, agentProfile: profile, permissions: [1, 3] })
  return { f, capability, project, profile, setEntry }
}

it('offers unverified steering only for the explicitly opted-in session and acquires control on press', async () => {
  const { f } = steeringFixture()
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Keep the changes small')
  const steer = screen.getByRole('button', { name: 'desktopAgent.steer' })
  expect(steer).not.toBeDisabled()
  expect(screen.getByText('desktopAgent.steerUnverified')).toBeTruthy()
  expect(f.execute.mock.calls.map(([action]) => action.type)).toEqual(['history'])

  await fireEvent.press(steer)

  expect(f.execute.mock.calls.slice(1).map(([action]) => action)).toEqual([
    { type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '7' },
    { type: 'steer', sessionId: 'remote-session', sessionRevision: '7', turnId: 'remote-turn', text: 'Keep the changes small' },
  ])
})

it.each(['generic', 'unsupported', 'different operation', 'different mode', 'different project', 'different profile', 'stale scope', 'stale capability', 'read only'])('does not offer unverified steering for %s', async kind => {
  const { f, capability, project, profile, setEntry } = steeringFixture()
  setEntry({
    project: { ...project, projectId: kind === 'different project' ? 'other' : project.projectId, scopeRevision: kind === 'stale scope' ? '2' : '1' },
    agentProfile: { ...profile, agentProfileId: kind === 'different profile' ? 'other' : profile.agentProfileId, capabilityRevision: kind === 'stale capability' ? 'cap-2' : 'cap-1', capabilities: [{
      ...capability, reasonCode: kind === 'generic' ? 'UNVERIFIED' : capability.reasonCode,
      state: kind === 'unsupported' ? 2 : capability.state, operation: kind === 'different operation' ? 6 : capability.operation, mode: kind === 'different mode' ? 1 : capability.mode,
    }] },
    permissions: kind === 'read only' ? [1] : [1, 3],
  })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  expect(screen.queryByRole('button', { name: 'desktopAgent.steer' })).toBeNull()
  expect(screen.queryByText('desktopAgent.steerUnverified')).toBeNull()
  expect(f.execute.mock.calls.map(([action]) => action.type)).toEqual(['history'])
})

it.each(['lease denied', 'offer withdrawn'])('does not submit unverified steering when %s', async reason => {
  const { f, project, profile, capability, setEntry } = steeringFixture()
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(async action => {
    if (action.type === 'acquireSession') {
      if (reason === 'lease denied') return {}
      setEntry({ project, agentProfile: { ...profile, capabilities: [{ ...capability, reasonCode: 'UNVERIFIED' }] }, permissions: [1, 3] })
    }
    return execute(action)
  })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Keep the changes small')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.steer' }))
  expect(screen.getByText(reason === 'lease denied' ? 'desktopAgent.sessionAccessUnavailable' : 'desktopAgent.sessionChanged')).toBeTruthy()
  expect(f.execute.mock.calls.map(([action]) => action.type)).toEqual(['history', 'acquireSession'])
  expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Keep the changes small')
})

it.each(['stale', 'stale-then-failed', 'denied', 'unknown'])(
  'recovers history pagination only for a known expired cursor (%s)', async outcome => {
    const f = fixture()
    let historyRequests = 0
    const message = (text: string) => ( { itemId: text, content: { message: {
      role: 2, contentAvailable: true, utf8Prefix: Array.from(new TextEncoder().encode(text)), nextContentCursor: '',
    } } } )
    const execute = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async action => {
      if (action.type !== 'history') return execute(action)
      historyRequests += 1
      if (historyRequests === 1) return { message: { sessionHistory: { items: [message('Previous page')], historyViewId: 'older-view', nextBeforePageCursor: 'older' } } }
      if (action.cursor === 'older') {
        if (outcome === 'unknown') throw new Error('unverified cursor')
        return { message: { error: { code: outcome.startsWith('stale') ? 8 : 3 } } }
      }
      if (outcome === 'stale-then-failed' && historyRequests === 3) throw new Error('disconnected')
      return { message: { sessionHistory: { items: [message('Fresh page')], historyViewId: 'fresh-view', nextBeforePageCursor: '' } } }
    })
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
    const older = await screen.findByRole('button', { name: 'desktopAgent.olderMessages' })
    await fireEvent.press(older)
    const cursors = () => f.execute.mock.calls.flatMap(([action]) => action.type === 'history' ? [action.cursor] : [])
    expect(cursors()).toEqual(outcome.startsWith('stale') ? ['', 'older', ''] : ['', 'older'])
    if (outcome === 'stale') {
      expect(screen.queryByRole('button', { name: 'desktopAgent.olderMessages' })).toBeNull()
      expect(screen.queryByText('Previous page')).toBeNull()
      expect(screen.getByText('Fresh page')).toBeTruthy()
    } else {
      expect(screen.getByText('Previous page')).toBeTruthy()
    }
    if (outcome === 'stale-then-failed') {
      await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.refresh' }))
      expect(cursors()).toEqual(['', 'older', '', ''])
    }
    await screen.unmount()
  },
)

it.each([3, 4])('shows the final computer reply after state %i ends while history is still loading', async runningState => {
  const f = fixture()
  f.session = { ...f.session, state: runningState, activeTurnId: 'computer-turn' }
  f.state = { ...f.state, leasedSessions: [] }
  let finishOld!: (response: unknown) => void
  const old = new Promise(resolve => { finishOld = resolve })
  const page = (text: string, viewId: string) => ({ message: { sessionHistory: {
    historyViewId: viewId, nextBeforePageCursor: '', items: [{ itemId: 'computer-reply', content: { message: {
      role: 2, contentAvailable: true, utf8Prefix: Array.from(new TextEncoder().encode(text)), nextContentCursor: '',
    } } }],
  } } })
  const execute = f.execute.getMockImplementation()!
  let reads = 0
  f.execute.mockImplementation(async action => {
    if (action.type !== 'history') return execute(action)
    return ++reads === 1 ? old : page('Finished on the computer.', 'final-view')
  })
  const element = () => <DesktopSessionView session={f.session} state={{ ...f.state, sessions: [f.session] }} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  try {
    f.session = { ...f.session, state: 2, activeTurnId: '', sessionRevision: '8' }
    await screen.rerender(element())
    expect(reads).toBe(1)

    await act(async () => { finishOld(page('Still working on the computer.', 'old-view')) })

    expect(screen.getByText('Finished on the computer.')).toBeTruthy()
    expect(screen.queryByText('Still working on the computer.')).toBeNull()
    expect(f.execute.mock.calls.map(([action]) => action.type)).toEqual(['history', 'history'])
  } finally {
    finishOld({})
    await screen.unmount()
  }
})

it.each(['late page', 'late error'])('reads from the reconnected Bridge and ignores the old %s', async outcome => {
  const f = fixture()
  let finishOld!: (response: unknown) => void
  const old = new Promise(resolve => { finishOld = resolve })
  const page = (text: string, viewId: string) => ({ message: { sessionHistory: {
    historyViewId: viewId, nextBeforePageCursor: '', items: [{ itemId: 'shared-message', content: { message: {
      role: 2, contentAvailable: true, utf8Prefix: Array.from(new TextEncoder().encode(text)), nextContentCursor: '',
    } } }],
  } } })
  const execute = f.execute.getMockImplementation()!
  let reads = 0
  f.execute.mockImplementation(async action => {
    if (action.type !== 'history') return execute(action)
    return ++reads === 1 ? old : page('Recovered history', 'new-view')
  })
  const view = (connected: boolean) => <DesktopSessionView session={f.session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(view(true))
  await screen.rerender(view(false))
  await screen.rerender(view(true))
  await act(async () => { finishOld(outcome === 'late page' ? page('Old history', 'old-view') : { message: { error: { code: 3 } } }) })

  expect(reads).toBe(2)
  expect(screen.getByText('Recovered history')).toBeTruthy()
  expect(screen.queryByText('Old history')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  await screen.unmount()
})

it.each(['same connection', 'disconnected', 'reconnected'] as const)(
  'keeps status follow-up history in the original connection (%s)', async boundary => {
    const f = fixture()
    const receipt = { commandId: 'message-a', sessionId: f.session.sessionId, operation: 2, status: 1 }
    f.state = { ...f.state, pendingCommands: [receipt.commandId], receipts: [receipt] as unknown as DesktopNativeView['receipts'] }
    const execute = f.execute.getMockImplementation()!
    let deliver!: () => void
    const delivery = new Promise<void>(resolve => { deliver = resolve })
    let nativeSessionCompleted = false
    let historyReads = 0
    let prefix = 'Original prefix'
    f.execute.mockImplementation(async action => {
      if (action.type === 'status') return { message: { commandStatus: { result: { found: { ...receipt, status: 5 } } } } }
      if (action.type === 'session') {
        const completed = await execute(action)
        nativeSessionCompleted = true
        // Native has completed; delivery of its result to JavaScript is still pending.
        await delivery
        return completed
      }
      if (action.type === 'history') {
        historyReads += 1
        return { message: { sessionHistory: {
          historyViewId: `view-${historyReads}`, nextBeforePageCursor: '', items: [{
            itemId: 'long-message', content: { message: { role: 2, contentAvailable: true,
              utf8Prefix: Array.from(new TextEncoder().encode(prefix)), nextContentCursor: 'more-text' } },
          }],
        } } }
      }
      if (action.type === 'content') return { message: { itemContentPage: {
        sessionId: f.session.sessionId, itemId: 'long-message',
        utf8Content: Array.from(new TextEncoder().encode(' and expanded text')), nextContentCursor: '',
      } } }
      return execute(action)
    })
    const view = (connected: boolean) => <DesktopSessionView session={f.session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
    const screen = await render(view(true))
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.checkAction' }))
      expect(nativeSessionCompleted).toBe(true)
      expect(historyReads).toBe(1)
      f.state = { ...f.state, pendingCommands: [], receipts: [{ ...receipt, status: 5 }] as unknown as DesktopNativeView['receipts'] }
      prefix = 'Current prefix'
      if (boundary !== 'same connection') await screen.rerender(view(false))
      if (boundary === 'reconnected') {
        await screen.rerender(view(true))
        await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.moreText' }))
        expect(screen.getByText('Current prefix and expanded text')).toBeTruthy()
      }
      const readsBeforeDelivery = historyReads
      await act(async () => { deliver() })

      if (boundary === 'same connection') {
        expect(historyReads).toBe(readsBeforeDelivery + 1)
        expect(screen.getByText('Current prefix')).toBeTruthy()
      } else {
        if (boundary === 'reconnected') expect(screen.getByText('Current prefix and expanded text')).toBeTruthy()
        else expect(screen.getByText('Original prefix')).toBeTruthy()
        expect(historyReads).toBe(readsBeforeDelivery)
      }
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      await act(async () => { deliver() })
      await screen.unmount()
    }
  },
)

it.each(['page', 'error'] as const)('ignores an old model %s after reconnecting', async outcome => {
  const f = fixture()
  const execute = f.execute.getMockImplementation()!
  let finishOld!: () => void
  const old = new Promise<unknown>((resolve, reject) => {
    finishOld = () => outcome === 'page'
      ? resolve(execute({ type: 'models', sessionId: f.session.sessionId, kind: 1, cursor: '' }))
      : reject(new Error('Old model request failed'))
  })
  f.execute.mockImplementation(action => action.type === 'models' ? old : execute(action))
  const view = (connected: boolean) => <DesktopSessionView session={f.session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(view(true))
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.modelSettings' }))
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.models' }))
    await screen.rerender(view(false))
    await screen.rerender(view(true))
    await act(async () => { finishOld() })

    expect(screen.queryByRole('button', { name: 'desktopAgent.applyModel' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  } finally {
    await act(async () => { finishOld() })
    await screen.unmount()
  }
})

it.each(['page', 'error'] as const)('keeps a new model lookup busy when an old %s arrives after reconnecting', async outcome => {
  const f = fixture()
  const execute = f.execute.getMockImplementation()!
  let finishOld!: () => void
  let finishNew!: () => void
  const response = () => execute({ type: 'models', sessionId: f.session.sessionId, kind: 1, cursor: '' })
  const old = new Promise<unknown>((resolve, reject) => {
    finishOld = () => outcome === 'page' ? resolve(response()) : reject(new Error('Old model request failed'))
  })
  const current = new Promise<unknown>(resolve => { finishNew = () => resolve(response()) })
  let modelReads = 0
  f.execute.mockImplementation(action => action.type === 'models' ? ++modelReads === 1 ? old : current : execute(action))
  const view = (connected: boolean) => <DesktopSessionView session={f.session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(view(true))
  const modelsButton = () => screen.getByRole('button', { name: 'desktopAgent.models' })
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.modelSettings' }))
    await fireEvent.press(modelsButton())
    await screen.rerender(view(false))
    await screen.rerender(view(true))
    expect(modelsButton()).toBeEnabled()
    await fireEvent.press(modelsButton())
    expect(modelReads).toBe(2)
    expect(modelsButton()).toBeDisabled()

    await act(async () => { finishOld() })
    expect(modelsButton()).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'desktopAgent.applyModel' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => { finishNew() })
    screen.getAllByRole('button', { name: 'desktopAgent.models' }).forEach(button => expect(button).toBeEnabled())
    expect(screen.getByRole('button', { name: 'desktopAgent.applyModel' })).toBeTruthy()
  } finally {
    await act(async () => { finishOld(); finishNew() })
    await screen.unmount()
  }
})

it.each((['session snapshot', 'session access'] as const).flatMap(phase =>
  (['disconnected', 'reconnected'] as const).map(boundary => ({ phase, boundary }))))(
  'does not continue preparing a write after becoming $boundary while awaiting $phase', async ({ phase, boundary }) => {
    const f = fixture()
    const execute = f.execute.getMockImplementation()!
    const readState = jest.fn(f.port.state)
    f.port.state = readState
    let resume!: () => void
    const delayed = new Promise<void>(resolve => { resume = resolve })
    f.execute.mockImplementation(async action => {
      if (action.type === (phase === 'session snapshot' ? 'session' : 'renewSession')) await delayed
      return execute(action)
    })
    const view = (connected: boolean) => <DesktopSessionView session={f.session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
    const screen = await render(view(true))
    const preparation = () => f.execute.mock.calls.map(([action]) => action).filter(action => ['session', 'renewSession', 'acquireSession', 'send'].includes(action.type))
    try {
      await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Keep this message')
      await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
      expect(preparation().at(-1)?.type).toBe(phase === 'session snapshot' ? 'session' : 'renewSession')
      const before = preparation()
      const readsBefore = readState.mock.calls.length
      await screen.rerender(view(false))
      if (boundary === 'reconnected') await screen.rerender(view(true))
      await act(async () => { resume() })

      expect(preparation()).toEqual(before)
      expect(readState).toHaveBeenCalledTimes(readsBefore)
      expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Keep this message')
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      await act(async () => { resume() })
      await screen.unmount()
    }
  },
)

it.each(['send', 'stop'] as const)('retains the durable outbox for %s when an old acknowledgement fails after reconnecting', async operation => {
  const f = fixture()
  const stopTarget = { runtimeEpoch: 'runtime-a', turnId: 'remote-turn' }
  if (operation === 'stop') f.session = { ...f.session, state: 3, runtimeEpoch: stopTarget.runtimeEpoch, activeTurnId: stopTarget.turnId }
  const execute = f.execute.getMockImplementation()!
  let failOld!: () => void
  const old = new Promise<unknown>((_, reject) => { failOld = () => reject(new Error('Connection lost after outbox commit')) })
  f.execute.mockImplementation(action => action.type === operation ? old : execute(action))
  const view = (connected: boolean) => <DesktopSessionView session={f.session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(view(true))
  const actionButton = () => screen.getByRole('button', { name: `desktopAgent.${operation}` })
  const receipt = { commandId: 'original-command', sessionId: f.session.sessionId, operation: operation === 'stop' ? 4 : 2, status: 1 }
  try {
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Submitted text')
    await fireEvent.press(actionButton())
    f.state = { ...f.state, pendingCommands: [receipt.commandId], receipts: [receipt] as unknown as DesktopNativeView['receipts'], stopTargets: operation === 'stop'
      ? [{ commandId: receipt.commandId, sessionId: f.session.sessionId, ...stopTarget }] : [] }
    await screen.rerender(view(false))
    await screen.rerender(view(true))
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Next message')
    await act(async () => { failOld() })

    expect(actionButton()).toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Next message')
    expect(f.execute.mock.calls.filter(([action]) => action.type === operation)).toHaveLength(1)
    expect(f.refresh).toHaveBeenCalled()
    f.state = { ...f.state, pendingCommands: [], receipts: [{ ...receipt, status: 5, interruptOutcome: 2 }] as unknown as DesktopNativeView['receipts'] }
    await screen.rerender(view(true))
    if (operation === 'send') expect(actionButton()).toBeEnabled()
    else expect(screen.getByText('desktopAgent.stopped')).toBeTruthy()
  } finally {
    await act(async () => { failOld() })
    await screen.unmount()
  }
})

it.each([
  ['after refresh', 'old content'], ['after refresh', 'old error'],
  ['while reconnecting history', 'old content'], ['while reconnecting history', 'old error'],
])('keeps the current long message %s when %s arrives', async (stage, outcome) => {
  const f = fixture()
  let finishOld!: (response: unknown) => void
  const old = new Promise(resolve => { finishOld = resolve })
  let finishCurrent!: (response: unknown) => void
  const current = new Promise(resolve => { finishCurrent = resolve })
  const page = (text: string, viewId: string, cursor: string) => ({ message: { sessionHistory: {
    historyViewId: viewId, nextBeforePageCursor: '', items: [{ itemId: 'shared-message', content: { message: {
      role: 2, contentAvailable: true, utf8Prefix: Array.from(new TextEncoder().encode(text)), nextContentCursor: cursor,
    } } }],
  } } })
  const remaining = (text: string) => ({ message: { itemContentPage: {
    sessionId: f.session.sessionId, itemId: 'shared-message', utf8Content: Array.from(new TextEncoder().encode(text)), nextContentCursor: '',
  } } })
  const execute = f.execute.getMockImplementation()!
  const duringReconnect = stage === 'while reconnecting history'
  const currentPage = page('Current prefix', 'new-view', 'new-cursor')
  let reads = 0
  f.execute.mockImplementation(async action => {
    if (action.type === 'history') return ++reads === 1 ? page('Original prefix', 'old-view', 'old-cursor') : duringReconnect ? current : currentPage
    if (action.type === 'content') return action.cursor === 'old-cursor' ? old : remaining(' and current remainder')
    return execute(action)
  })
  const active = { ...f.session, state: 3 }
  const view = (session: SessionSnapshot, connected = true) => <DesktopSessionView session={session} state={{ ...f.state, connected }} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(view(active))
  try {
    const more = { name: 'desktopAgent.moreText' }
    await fireEvent.press(screen.getByRole('button', more))
    if (duringReconnect) {
      await screen.rerender(view(active, false))
      await screen.rerender(view(active))
      expect(f.execute).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'history', viewId: 'old-view' }))
    } else {
      await screen.rerender(view(f.session))
      await screen.findByText('Current prefix')
    }
    await act(async () => { finishOld(outcome === 'old content' ? remaining(' and obsolete remainder') : { message: { error: { code: 8 } } }) })

    expect(screen.queryByText(/obsolete remainder/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    if (duringReconnect) {
      expect(screen.getByText('Original prefix')).toBeTruthy()
      expect(screen.getByRole('button', more)).toBeDisabled()
      await act(async () => { finishCurrent(currentPage) })
    }
    expect(screen.getByText('Current prefix')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', more))
    expect(screen.getByText('Current prefix and current remainder')).toBeTruthy()
    expect(screen.queryByRole('button', more)).toBeNull()
  } finally {
    finishOld({})
    finishCurrent(currentPage)
    await screen.unmount()
  }
})

function waitingFor(...pendingControls: SessionSnapshot['pendingControls']) {
  const f = fixture()
  f.session = { ...f.session, state: 4, activeTurnId: 'remote-turn', pendingControls }
  f.state = { ...f.state, leasedSessions: [] }
  return f
}

function makeApproval(overrides?: Partial<ApprovalRequestedEvent>): ApprovalRequestedEvent {
  return {
    approvalId: 'approval-a', upstreamRequestId: 'request-a', requestRevision: '1', contentDigest: [1], toolName: 'commandExecution',
    actionSummary: 'Run tests', reason: 'Verify the requested change', relativePaths: ['tests/test_intervals.py'],
    requestedEffects: ['Run project tests'], actionDetails: [{ label: 'Command', value: 'python -m unittest' }],
    plan: { name: '', overview: '', markdown: 'Review the project change', todos: [], phases: [], isProject: false },
    displayExpiresAtUnixMs: String(Date.now() + 60000), presentationComplete: true, containsRedactedSecret: false,
    kind: 1, upstreamToolCallId: 'item-a', ...overrides,
  }
}

function unknownFixture(observation: Partial<Omit<AdapterReconcileObservation, 'request'>> & { request?: Record<string, string | undefined> }) {
  const f = fixture()
  f.session = { ...f.session, unresolvedUnknownCount: 1 }
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(async action => {
    if (action.type === 'unknowns') return { message: { unknownCommandsPage: {
      blockers: [{ blockerId: 'blocker-a', commandId: 'command-a', sessionId: f.session.sessionId, operation: 2 }], controlRevision: '11', nextPageCursor: '',
    } } }
    if (action.type === 'observeBlocker') return { message: { unknownCommandObservation: { observation: {
      result: 1, threadStatus: 'idle', turnResult: 1, turnId: null, turnStatus: '', scannedPages: 0, scannedTurns: 0, pageLimitReached: false,
      ...observation, request: { blockerId: 'blocker-a', commandId: 'command-a', sessionId: 'remote-session', ...observation.request },
    } } } }
    return execute(action)
  })
  return f
}

it.each(['completed', 'interrupted', 'failed', 'inProgress'])(
  'displays the trusted target turn as %s without claiming the command was resolved', async turnStatus => {
    const f = unknownFixture({ request: { upstreamTurnId: 'trusted-turn' }, turnResult: 2, turnId: 'trusted-turn', turnStatus, scannedPages: 2, scannedTurns: 21 })
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
    expect(screen.getByText('desktopAgent.unknownOperation.2')).toBeTruthy()
    expect(screen.getByText(`desktopAgent.observationTurnStatus.${turnStatus}`)).toBeTruthy()
    expect(screen.queryByText('desktopAgent.auditCommand')).toBeNull()
    expect(screen.queryByText('desktopAgent.observationTarget')).toBeNull()
    expect(screen.queryByText('desktopAgent.observationScan:2/21')).toBeNull()
    expect(screen.getByText('desktopAgent.observationStillUnknown')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'desktopAgent.checkedComputer' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.1' })).toBeNull()
    expect(screen.getByRole('button', { name: 'desktopAgent.send' })).toBeDisabled()
    expect(f.execute.mock.calls.some(([action]) => ['send', 'resolveBlocker'].includes(action.type))).toBe(false)
    await screen.unmount()
  },
)

it('describes an unobserved target as a bounded search and retains the manual check', async () => {
  const f = unknownFixture({ request: { upstreamTurnId: 'trusted-turn' }, turnResult: 3, scannedPages: 3, scannedTurns: 60, pageLimitReached: true })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
  expect(screen.getByText('desktopAgent.observationTurn.3')).toBeTruthy()
  expect(screen.getByText('desktopAgent.observationStillUnknown')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.observationLimit')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.checkDetails' }))
  expect(screen.getByText('desktopAgent.auditCommand')).toBeTruthy()
  expect(screen.getByText('desktopAgent.observationTarget')).toBeTruthy()
  expect(screen.getByText('desktopAgent.observationScan:3/60')).toBeTruthy()
  expect(screen.getByText('desktopAgent.observationLimit')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.3' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.checkedComputer' }))
  expect(screen.getByRole('button', { name: 'desktopAgent.resolution.3' })).toBeTruthy()
  expect(f.execute.mock.calls.some(([action]) => ['send', 'resolveBlocker'].includes(action.type))).toBe(false)
  await screen.unmount()
})

it.each([1, 2])('separates unavailable target observation from metadata result %s', async result => {
  const f = unknownFixture({ request: { upstreamTurnId: 'trusted-turn' }, result, turnResult: 4 })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
  expect(screen.getByText(result === 1 ? 'desktopAgent.observationTurn.4' : 'desktopAgent.observationUnavailable')).toBeTruthy()
  expect(screen.getByText('desktopAgent.unknown')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.1' })).toBeNull()
  await screen.unmount()
})

it.each([
  { turnId: 'wrong-turn' },
  { turnStatus: 'unknown-native-status' },
  { scannedPages: 4 },
  { scannedTurns: 21 },
])('rejects target metadata outside the trusted binding and bounds: %j', async invalid => {
  const f = unknownFixture({ request: { upstreamTurnId: 'trusted-turn' }, turnResult: 2, turnId: 'trusted-turn', turnStatus: 'completed', scannedPages: 1, scannedTurns: 1, ...invalid })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
  expect(screen.getByText('desktopAgent.error')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.observationStillUnknown')).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.1' })).toBeNull()
  await screen.unmount()
})

it.each(['idle', 'notLoaded', 'systemError', 'active', 'unrecognized'])(
  'reads %s metadata without resolving or retrying the unknown command', async threadStatus => {
    const f = unknownFixture({ result: 1, threadStatus })
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
    expect(f.execute).toHaveBeenCalledWith({ type: 'observeBlocker', blockerId: 'blocker-a' })
    expect(screen.getByText(`desktopAgent.observationThreadStatus.${threadStatus === 'unrecognized' ? 'unknown' : threadStatus}`)).toBeTruthy()
    expect(screen.getByText('desktopAgent.observationStillUnknown')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'desktopAgent.checkedComputer' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.1' })).toBeNull()
    expect(screen.getByRole('button', { name: 'desktopAgent.send' })).toBeDisabled()
    expect(f.execute.mock.calls.some(([action]) => ['send', 'resolveBlocker'].includes(action.type))).toBe(false)
    await screen.unmount()
  },
)

it('keeps unavailable observation separate from successful metadata and preserves the blocker', async () => {
  const f = unknownFixture({ result: 2, threadStatus: '' })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
  expect(screen.getByText('desktopAgent.observationUnavailable')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.observationThreadStatus.idle')).toBeNull()
  expect(screen.queryByText('desktopAgent.error')).toBeNull()
  expect(screen.getByText('desktopAgent.unknown')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'desktopAgent.checkedComputer' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.1' })).toBeNull()
  expect(f.execute.mock.calls.some(([action]) => ['send', 'resolveBlocker'].includes(action.type))).toBe(false)
  await screen.unmount()
})

it.each([
  { request: { blockerId: 'another-blocker' } },
  { request: { sessionId: 'another-session' } },
  { request: { commandId: 'another-command' } },
  { result: 0 },
])('rejects an observation with an invalid binding or result: %j', async invalid => {
  const f = unknownFixture({ result: 1, threadStatus: 'idle', ...invalid })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
  expect(screen.getByText('desktopAgent.error')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.observationStillUnknown')).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.resolution.1' })).toBeNull()
  expect(f.execute.mock.calls.some(([action]) => ['send', 'resolveBlocker'].includes(action.type))).toBe(false)
  await screen.unmount()
})

it('ignores an observation that arrives after switching sessions', async () => {
  const f = unknownFixture({ result: 1, threadStatus: 'idle' })
  const execute = f.execute.getMockImplementation()!
  let finish!: (value: unknown) => void
  f.execute.mockImplementation(action => action.type === 'observeBlocker' ? new Promise(resolve => { finish = resolve }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewUnknown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.observeUnknown' }))
  f.session = { ...f.session, sessionId: 'another-session' }
  await screen.rerender(element())
  await act(async () => finish({ message: { unknownCommandObservation: { observation: { result: 1, threadStatus: 'idle', request: { blockerId: 'blocker-a', commandId: 'command-a', sessionId: 'remote-session' } } } } }))
  expect(screen.queryByText('desktopAgent.observationStillUnknown')).toBeNull()
  expect(f.execute.mock.calls.some(([action]) => ['send', 'resolveBlocker'].includes(action.type))).toBe(false)
  await screen.unmount()
})

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses semantic session type in $family/$mode', async ({ family, mode }) => {
    mockFamily = family; mockMode = mode
    const f = fixture()
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
    const colors = getColors(mode, family)
    expect(screen.getByText('desktopAgent.sessionState.2')).toHaveStyle({
      ...colors.design!.semantic.typography.body,
      color: colors.textSecondary,
    })
    expect(screen.getByText('desktopAgent.messages')).toHaveStyle({
      ...colors.design!.semantic.typography.title,
      color: colors.text,
    })
    await screen.unmount()
  },
)

it('keeps stop available while send is pending and binds it to the displayed turn', async () => {
  const f = fixture()
  let finish!: (value: unknown) => void
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(async action => action.type === 'send' ? new Promise(resolve => { finish = resolve }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Remote only')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
  expect(f.execute).toHaveBeenCalledWith({ type: 'send', sessionId: 'remote-session', sessionRevision: '7', modelRevision: '3', text: 'Remote only' })
  f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn', sessionRevision: '8' }
  await screen.rerender(element())
  expect(screen.getByRole('button', { name: 'desktopAgent.stop' })).not.toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.stop' }))
  expect(f.execute).toHaveBeenCalledWith({ type: 'stop', sessionId: 'remote-session', sessionRevision: '8', turnId: 'remote-turn' })
  await act(async () => finish({}))
  await screen.unmount()
})

it('does not submit another stop while the accepted receipt is waiting for the next poll', async () => {
  const f = fixture()
  f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn', sessionRevision: '8' }
  const receipt = { commandId: 'stop-a', sessionId: f.session.sessionId, operation: 4, status: 1 }
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => action.type === 'stop'
    ? Promise.resolve({ message: { submitResponse: { result: { durableReceipt: receipt } } } }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  const stop = () => screen.getByRole('button', { name: 'desktopAgent.stop' })
  await fireEvent.press(stop())
  expect(f.refresh).toHaveBeenCalled()
  expect(stop()).toBeDisabled()
  expect(screen.getByText('desktopAgent.stopPending')).toBeTruthy()
  await fireEvent.press(stop())
  expect(f.execute.mock.calls.filter(([action]) => action.type === 'stop')).toHaveLength(1)

  f.state = { ...f.state, receipts: [{ ...receipt, status: 8 }] as unknown as DesktopNativeView['receipts'] }
  await screen.rerender(element())
  expect(stop()).toBeEnabled()
  expect(screen.queryByText('desktopAgent.stopPending')).toBeNull()
  expect(screen.queryByText('desktopAgent.stopped')).toBeNull()
  await screen.unmount()
})

it('recovers the original stop after a lost acknowledgement without submitting twice', async () => {
  jest.useFakeTimers()
  try {
    const f = fixture()
    f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn', sessionRevision: '8' }
    const stop = { commandId: 'original-stop', sessionId: f.session.sessionId, runtimeEpoch: 'runtime-a', turnId: 'remote-turn' }
    let view = {
      ...f.state, devices: [], leasedSessions: [], bootstrap: null, stopTargets: [
        { ...stop, commandId: 'old-stop', runtimeEpoch: 'prior-runtime' },
      ],
      sessions: [f.session], sessionSummaries: [{ ...f.session, displayTitle: 'Test project', lastActivityUnixMs: '0',
        pendingApprovals: 0, pendingQuestions: 0, modelRevision: '3', modelStatus: 1 }],
    } satisfies DesktopNativeView
    let releaseStatus!: () => void
    const delayedStatus = new Promise<void>(resolve => { releaseStatus = resolve })
    const execute = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async action => {
      if (action.type === 'stop') {
        view = { ...view, connected: false, stopTargets: [...view.stopTargets, stop], pendingCommands: [stop.commandId] }
        throw new Error('Connection lost after outbox commit')
      }
      if (action.type === 'status' && action.commandId === stop.commandId) {
        await delayedStatus
        const receipt = { commandId: stop.commandId, sessionId: stop.sessionId, operation: 4, status: 5, interruptOutcome: 2 } as DesktopNativeView['receipts'][number]
        view = { ...view, pendingCommands: [], receipts: [receipt] }
        return { message: { commandStatus: { result: { found: receipt } } } }
      }
      return execute(action)
    })
    const screen = await render(<DesktopAgentScreen port={{ ...f.port, state: async () => view }} />)
    const stopButton = () => screen.getByRole('button', { name: 'desktopAgent.stop' })
    const recoveryActions = () => f.execute.mock.calls.map(([action]) => action).filter(action => action.type === 'stop' || action.type === 'status')
    await fireEvent.press(screen.getByRole('button', { name: 'Test project' }))
    expect(stopButton()).toBeEnabled()

    await fireEvent.press(stopButton())
    expect(stopButton()).toBeDisabled()
    expect(screen.getByText('desktopAgent.offline')).toBeTruthy()
    expect(recoveryActions()).toEqual([{ type: 'stop', sessionId: stop.sessionId, sessionRevision: '8', turnId: stop.turnId }])

    view = { ...view, connected: true }
    await act(() => { jest.advanceTimersByTime(750) })
    expect(stopButton()).toBeDisabled()
    expect(screen.getByText('desktopAgent.stopPending')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Test project' }))
    expect(stopButton()).toBeDisabled()
    await fireEvent.press(stopButton())
    await act(async () => { releaseStatus() })
    await act(() => { jest.advanceTimersByTime(750) })
    expect(screen.getByText('desktopAgent.stopped')).toBeTruthy()
    expect(stopButton()).toBeDisabled()
    expect(recoveryActions()).toEqual([
      { type: 'stop', sessionId: stop.sessionId, sessionRevision: '8', turnId: stop.turnId },
      { type: 'status', commandId: stop.commandId },
    ])

    f.session = { ...f.session, activeTurnId: 'next-turn', sessionRevision: '9' }
    view = { ...view, sessions: [f.session] }
    await act(() => { jest.advanceTimersByTime(750) })
    expect(stopButton()).toBeEnabled()
    expect(screen.queryByText('desktopAgent.stopped')).toBeNull()
    await screen.unmount()
  } finally { jest.useRealTimers() }
})

it('shows an absent stop receipt and checks only the original command until a receipt is available', async () => {
  jest.useFakeTimers()
  try {
    const f = fixture()
    f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn', sessionRevision: '8' }
    const stop = { commandId: 'original-stop', sessionId: f.session.sessionId, runtimeEpoch: 'runtime-a', turnId: 'remote-turn' }
    let view = {
      ...f.state, devices: [], leasedSessions: [], bootstrap: null,
      stopTargets: [] as Array<typeof stop & { notFound?: boolean }>,
      sessions: [f.session], sessionSummaries: [{ ...f.session, displayTitle: 'Test project', lastActivityUnixMs: '0',
        pendingApprovals: 0, pendingQuestions: 0, modelRevision: '3', modelStatus: 1 }],
    } satisfies DesktopNativeView
    let found = false
    const execute = f.execute.getMockImplementation()!
    f.execute.mockImplementation(async action => {
      if (action.type === 'stop') {
        view = { ...view, connected: false, stopTargets: [stop], pendingCommands: [stop.commandId] }
        throw new Error('Connection lost after outbox commit')
      }
      if (action.type === 'status' && action.commandId === stop.commandId) {
        if (!found) {
          view = { ...view, stopTargets: [{ ...stop, notFound: true }] }
          return { message: { commandStatus: { result: { notFound: { commandId: stop.commandId } } } } }
        }
        const receipt = { commandId: stop.commandId, sessionId: stop.sessionId, operation: 4, status: 5, interruptOutcome: 2 } as DesktopNativeView['receipts'][number]
        view = { ...view, pendingCommands: [], receipts: [receipt], stopTargets: [stop] }
        return { message: { commandStatus: { result: { found: receipt } } } }
      }
      return execute(action)
    })
    const screen = await render(<DesktopAgentScreen port={{ ...f.port, state: async () => view }} />)
    const recoveryActions = () => f.execute.mock.calls.map(([action]) => action).filter(action => ['stop', 'status', 'retry'].includes(action.type))
    const queryButton = () => screen.getByRole('button', { name: 'desktopAgent.checkStop' })
    await fireEvent.press(screen.getByRole('button', { name: 'Test project' }))
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.stop' }))
    expect(screen.getByText('desktopAgent.offline')).toBeTruthy()

    view = { ...view, connected: true }
    await act(() => { jest.advanceTimersByTime(750) })
    expect(screen.getByText('desktopAgent.stopPending')).toBeTruthy()
    await act(() => { jest.advanceTimersByTime(750) })
    expect(screen.getByText('desktopAgent.stopNotFound')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'desktopAgent.stop' })).toBeNull()
    await act(() => { jest.advanceTimersByTime(2250) })
    expect(recoveryActions()).toEqual([
      { type: 'stop', sessionId: stop.sessionId, sessionRevision: '8', turnId: stop.turnId },
      { type: 'status', commandId: stop.commandId },
    ])

    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Test project' }))
    expect(queryButton()).toBeEnabled()
    found = true
    await fireEvent.press(queryButton())
    expect(screen.getByText('desktopAgent.stopped')).toBeTruthy()
    expect(screen.queryByText('desktopAgent.stopNotFound')).toBeNull()
    expect(recoveryActions().slice(2)).toEqual([{ type: 'status', commandId: stop.commandId }])

    f.session = { ...f.session, activeTurnId: 'next-turn', sessionRevision: '9' }
    view = { ...view, sessions: [f.session] }
    await act(() => { jest.advanceTimersByTime(750) })
    expect(screen.getByRole('button', { name: 'desktopAgent.stop' })).toBeEnabled()
    await screen.unmount()
  } finally { jest.useRealTimers() }
})

it.each([{ activeTurnId: 'new-turn' }, { runtimeEpoch: 'new-runtime' }])('keeps a missing stop receipt on its original turn and runtime: %j', async changed => {
  const f = fixture()
  f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn' }
  const target = { commandId: 'old-stop', sessionId: f.session.sessionId, turnId: 'remote-turn', runtimeEpoch: 'runtime-a', notFound: true }
  f.state = { ...f.state, pendingCommands: [target.commandId], stopTargets: [target] }
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  expect(screen.getByRole('button', { name: 'desktopAgent.checkStop' })).toBeEnabled()
  f.session = { ...f.session, ...changed }
  await screen.rerender(element())
  expect(screen.getByRole('button', { name: 'desktopAgent.stop' })).toBeEnabled()
  expect(screen.queryByText('desktopAgent.stopNotFound')).toBeNull()
})

it('ignores a failed stop status lookup after a different turn becomes active', async () => {
  const f = fixture()
  f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn' }
  const target = { commandId: 'old-stop', sessionId: f.session.sessionId, turnId: 'remote-turn', runtimeEpoch: 'runtime-a', notFound: true }
  f.state = { ...f.state, pendingCommands: [target.commandId], stopTargets: [target] }
  const execute = f.execute.getMockImplementation()!
  let fail!: (error: Error) => void
  f.execute.mockImplementation(action => action.type === 'status' ? new Promise((_, reject) => { fail = reject }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.checkStop' }))
  f.session = { ...f.session, activeTurnId: 'new-turn' }
  await screen.rerender(element())
  await act(async () => fail(new Error('Old query failed')))
  expect(screen.getByRole('button', { name: 'desktopAgent.stop' })).toBeEnabled()
  expect(screen.queryByText('desktopAgent.error')).toBeNull()
  expect(f.execute).toHaveBeenCalledWith({ type: 'status', commandId: target.commandId })
})

it.each(['submission', 'status update'])('does not offer another stop while the snapshot is stale and %s confirms the turn already ended', async source => {
  const f = fixture()
  f.session = { ...f.session, state: 3, activeTurnId: 'old-turn', sessionRevision: '8' }
  const receipt = { commandId: 'stop-a', sessionId: f.session.sessionId, operation: 4, status: 5, interruptOutcome: 3 }
  const response = source === 'submission' ? receipt : { ...receipt, status: 1, interruptOutcome: 0 }
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => action.type === 'stop'
    ? Promise.resolve({ message: { submitResponse: { result: { durableReceipt: response } } } }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  const stop = () => screen.getByRole('button', { name: 'desktopAgent.stop' })
  await fireEvent.press(stop())
  expect(stop()).toBeDisabled()
  expect(screen.queryByText('desktopAgent.stopped')).toBeNull()
  expect(screen.getByText(source === 'submission' ? 'desktopAgent.stopAlreadyEnded' : 'desktopAgent.stopPending')).toBeTruthy()
  f.state = { ...f.state, receipts: [receipt] as unknown as DesktopNativeView['receipts'] }
  await screen.rerender(element())
  expect(screen.getByText('desktopAgent.stopAlreadyEnded')).toBeTruthy()
  expect(stop()).toBeDisabled()
  await fireEvent.press(stop())
  expect(f.execute.mock.calls.filter(([action]) => action.type === 'stop')).toHaveLength(1)

  f.session = { ...f.session, activeTurnId: 'new-turn', sessionRevision: '9' }
  await screen.rerender(element())
  expect(stop()).toBeEnabled()
  expect(screen.queryByText('desktopAgent.stopAlreadyEnded')).toBeNull()
})

it.each([
  [5, 2, 'stopped'], [5, 3, 'stopAlreadyEnded'], [9, 1, 'commandState.9'],
] as const)('keeps the stop acknowledgement distinct from receipt status %i, outcome %i', async (status, interruptOutcome, result) => {
  const f = fixture()
  f.session = { ...f.session, state: 3, activeTurnId: 'remote-turn' }
  const stopReceipt = { commandId: 'stop-a', sessionId: f.session.sessionId, operation: 4 }
  const receipts = (state: number, outcome: number) => [{ ...stopReceipt, status: state, interruptOutcome: outcome }] as unknown as DesktopNativeView['receipts']
  f.state = { ...f.state, receipts: receipts(3, 1) }
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  const receiptLabel = (key: string) => `desktopAgent.unknownOperation.4 · desktopAgent.${key}`
  expect(screen.getByText(receiptLabel('stopRequestReceived'))).toBeTruthy()
  expect(screen.queryByText('desktopAgent.stopped')).toBeNull()

  f.session = { ...f.session, state: status === 9 ? 5 : 2, sessionRevision: '8', unresolvedUnknownCount: status === 9 ? 1 : 0 }
  f.state = { ...f.state, receipts: receipts(status, interruptOutcome) }
  await screen.rerender(element())
  expect(screen.getByText(receiptLabel(result))).toBeTruthy()
  expect(screen.queryByText(receiptLabel('stopRequestReceived'))).toBeNull()
  expect(Boolean(screen.queryByText('desktopAgent.stopped'))).toBe(interruptOutcome === 2)
  expect(f.execute.mock.calls.every(([action]) => action.type === 'history')).toBe(true)
})

it('gets access, waits for the submitted message, and shows a reply that arrives between status updates', async () => {
  const f = fixture()
  let replied = false
  f.state = { ...f.state, leasedSessions: [] }
  const fresh = { ...f.session, sessionRevision: '8' }
  f.port.state = async () => ({ ...f.state, sessions: [fresh] })
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(async action => {
    if (action.type === 'session') return { message: { sessionSnapshot: fresh } }
    if (action.type === 'history' && replied) return { message: { sessionHistory: { historyViewId: 'reply-view', nextBeforePageCursor: '', items: [{
      itemId: 'reply', content: { message: { role: 2, contentAvailable: true, utf8Prefix: Array.from(new TextEncoder().encode('Calendar updated.')), nextContentCursor: '' } },
    }] } } }
    return execute(action)
  })
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'First message')
  const send = screen.getByRole('button', { name: 'desktopAgent.send' })
  const pressSend = retainedPress(send)
  await act(async () => { pressSend(); pressSend() })
  expect(f.execute.mock.calls.map(([action]) => action).filter(action => ['session', 'acquireSession', 'send'].includes(action.type))).toEqual([
    { type: 'session', sessionId: 'remote-session' },
    { type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '8' },
    { type: 'send', sessionId: 'remote-session', sessionRevision: '8', modelRevision: '3', text: 'First message' },
  ])
  expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', '')
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Next message')
  expect(screen.getByText('desktopAgent.messagePending')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'desktopAgent.send' })).toBeDisabled()
  replied = true
  f.state = { ...f.state, receipts: [{ commandId: 'send-a', sessionId: f.session.sessionId, operation: 2, status: 5 }] as unknown as DesktopNativeView['receipts'] }
  await screen.rerender(element())
  await screen.findByText('Calendar updated.')
  await waitFor(() => expect(screen.getByRole('button', { name: 'desktopAgent.send' })).toBeEnabled())
  await screen.unmount()
})

function restoredDraftFixture() {
  const f = fixture()
  const draft = {
    id: 'saved-draft', revision: '4', text: 'Saved message', sessionId: null, createCommandId: null,
    binding: { destination: { type: 'existing' as const, target: { sessionId: f.session.sessionId } } },
  } as DesktopNativeView['drafts'][number]
  f.state = { ...f.state, drafts: [draft] }
  return { f, draft }
}

describe('unsaved session draft leave', () => {
  beforeEach(() => { mockDraftConfirm.mockReset().mockResolvedValue(false) })

  it('keeps unsaved input when leaving is cancelled and discards only after explicit approval', async () => {
    const f = fixture()
    const back = jest.fn()
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />)
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Local unsaved instruction')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(mockDraftConfirm).toHaveBeenCalledTimes(1)
    expect(back).not.toHaveBeenCalled()
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Local unsaved instruction')
    mockDraftConfirm.mockResolvedValueOnce(true)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(f.execute.mock.calls.some(([action]) => action.type === 'send' || action.type === 'saveDraft')).toBe(false)
    await screen.unmount()
  })

  it('protects input and a retained Back event in the same render batch', async () => {
    const f = fixture()
    const back = jest.fn()
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />)
    const leave = retainedPress(screen.getByRole('button', { name: 'desktopAgent.back' }))
    await act(async () => {
      screen.getByLabelText('desktopAgent.message').props.onChangeText('First edit before render')
      leave()
    })
    expect(mockDraftConfirm).toHaveBeenCalledTimes(1)
    expect(back).not.toHaveBeenCalled()
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'First edit before render')
    await screen.unmount()
  })

  it('does not apply an old discard confirmation after input changes and returns to the same text', async () => {
    const f = fixture()
    const back = jest.fn()
    let resolve!: (accepted: boolean) => void
    mockDraftConfirm.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done }))
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />)
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Reviewed edit')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'New edit')
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Reviewed edit')
    await act(async () => { resolve(true) })
    expect(back).not.toHaveBeenCalled()
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Reviewed edit')
    await screen.unmount()
  })

  it.each(['empty', 'saved', 'sent'] as const)('does not ask to discard an %s draft', async kind => {
    const { f } = kind === 'saved' ? restoredDraftFixture() : { f: fixture() }
    const back = jest.fn()
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />)
    if (kind === 'sent') {
      await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Sent instruction')
      await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
      expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', '')
    }
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(mockDraftConfirm).not.toHaveBeenCalled()
    await screen.unmount()
  })

  it('discards only local edits and leaves the saved Native Core draft intact', async () => {
    const { f, draft } = restoredDraftFixture()
    const back = jest.fn()
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />)
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Unsaved replacement')
    mockDraftConfirm.mockResolvedValueOnce(true)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', draft.text)
    expect(f.state.drafts).toEqual([draft])
    expect(f.execute.mock.calls.map(([action]) => action.type)).toEqual(['history'])
    await screen.unmount()
  })

  it.each(['unchanged polling', 'new revision'] as const)('binds confirmation to the saved draft version during %s', async kind => {
    const { f, draft } = restoredDraftFixture()
    const back = jest.fn()
    let resolve!: (accepted: boolean) => void
    mockDraftConfirm.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done }))
    const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />
    const screen = await render(element())
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Reviewed edit')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    f.state = { ...f.state, drafts: [{ ...draft, revision: kind === 'new revision' ? '5' : draft.revision }] }
    await screen.rerender(element())
    await act(async () => { resolve(true) })
    expect(back).toHaveBeenCalledTimes(kind === 'new revision' ? 0 : 1)
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', kind === 'new revision' ? 'Reviewed edit' : draft.text)
    expect(f.execute.mock.calls.some(([action]) => action.type === 'saveDraft' || action.type === 'sendDraft' || action.type === 'send')).toBe(false)
    await screen.unmount()
  })

  it('stops prompting only after the current text is confirmed as saved', async () => {
    const f = fixture()
    const back = jest.fn()
    const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />
    const screen = await render(element())
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'New saved text')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(mockDraftConfirm).toHaveBeenCalledTimes(1)
    expect(back).not.toHaveBeenCalled()
    f.state = { ...f.state, drafts: [{ ...restoredDraftFixture().draft, text: 'New saved text' }] }
    await screen.rerender(element())
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(mockDraftConfirm).toHaveBeenCalledTimes(1)
    expect(back).toHaveBeenCalledTimes(1)
    await screen.unmount()
  })

  it('coalesces repeated Back requests and keeps input when the dialog rejects', async () => {
    const f = fixture()
    const back = jest.fn()
    let reject!: (reason: Error) => void
    mockDraftConfirm.mockImplementationOnce(() => new Promise<boolean>((_resolve, fail) => { reject = fail }))
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={back} />)
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Keep after dialog failure')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(mockDraftConfirm).toHaveBeenCalledTimes(1)
    await act(async () => { reject(new Error('Dialog unavailable')) })
    expect(back).not.toHaveBeenCalled()
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Keep after dialog failure')
    mockDraftConfirm.mockResolvedValueOnce(true)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.back' }))
    expect(back).toHaveBeenCalledTimes(1)
    await screen.unmount()
  })
})

it('consumes an unchanged restored session draft through the atomic outbox operation', async () => {
  const { f, draft } = restoredDraftFixture()
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(async action => {
    if (action.type === 'sendDraft') f.state = { ...f.state, drafts: [] }
    return execute(action)
  })
  const props = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(props())
  try {
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', draft.text)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
    expect(f.execute).toHaveBeenCalledWith({
      type: 'sendDraft', sessionId: f.session.sessionId, sessionRevision: f.session.sessionRevision,
      modelRevision: '3', draftId: draft.id, draftRevision: draft.revision,
    })
    expect(f.execute.mock.calls.some(([action]) => action.type === 'send')).toBe(false)
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', '')
    await screen.unmount()
    const reopened = await render(props())
    try { expect(reopened.getByLabelText('desktopAgent.message')).toHaveProp('value', '') }
    finally { await reopened.unmount() }
  } finally { await screen.unmount() }
})

it('does not consume different saved text when the message changes before a render', async () => {
  const { f, draft } = restoredDraftFixture()
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    const input = screen.getByLabelText('desktopAgent.message')
    const press = retainedPress(screen.getByRole('button', { name: 'desktopAgent.send' }))
    await act(async () => { input.props.onChangeText('Different message'); press() })
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'send', text: 'Different message' }))
    expect(f.execute.mock.calls.some(([action]) => action.type === 'sendDraft')).toBe(false)
    expect(f.state.drafts).toEqual([draft])
  } finally { await screen.unmount() }
})

it.each(['preparation', 'acknowledgement'] as const)('preserves the next message while a restored draft awaits %s', async phase => {
  const { f, draft } = restoredDraftFixture()
  let finish!: (value: unknown) => void
  const waiting = new Promise(resolve => { finish = resolve })
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => action.type === (phase === 'preparation' ? 'renewSession' : 'sendDraft') ? waiting : execute(action))
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Next message')
    await act(async () => finish(phase === 'preparation' ? leaseGranted : { message: { submitResponse: { result: { durableReceipt: {
      commandId: 'send-a', sessionId: f.session.sessionId, status: 1,
    } } } } }))
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ type: 'sendDraft', draftId: draft.id, draftRevision: draft.revision }))
    expect(f.execute.mock.calls.some(([action]) => action.type === 'send')).toBe(false)
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Next message')
  } finally {
    await act(async () => finish({}))
    await screen.unmount()
  }
})

it('keeps a conflicting restored draft without falling back to a separate send', async () => {
  const { f, draft } = restoredDraftFixture()
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => {
    if (action.type === 'sendDraft') return Promise.reject(new Error('Draft revision changed'))
    return execute(action)
  })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
    expect(screen.getByText('desktopAgent.error')).toBeTruthy()
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', draft.text)
    expect(f.execute.mock.calls.filter(([action]) => action.type === 'sendDraft')).toHaveLength(1)
    expect(f.execute.mock.calls.some(([action]) => action.type === 'send')).toBe(false)
    expect(f.state.drafts).toEqual([draft])
  } finally { await screen.unmount() }
})

it('tracks the original outbox command when a restored draft acknowledgement is lost', async () => {
  const { f, draft } = restoredDraftFixture()
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => {
    if (action.type === 'sendDraft') {
      f.state = { ...f.state, drafts: [], pendingCommands: ['send-a'] }
      return Promise.reject(new Error('Connection lost after outbox commit'))
    }
    return execute(action)
  })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', draft.text)
    expect(screen.getByRole('button', { name: 'desktopAgent.send' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.checkAction' }))
    expect(f.execute).toHaveBeenCalledWith({ type: 'status', commandId: 'send-a' })
    expect(f.execute.mock.calls.filter(([action]) => action.type === 'sendDraft')).toHaveLength(1)
    expect(f.execute.mock.calls.some(([action]) => action.type === 'send')).toBe(false)
  } finally { await screen.unmount() }
})

it.each(['send', 'steer', 'saveDraft'] as const)('uses the current message for %s when typing and pressing arrive before a render', async operation => {
  const f = operation === 'steer' ? steeringFixture().f : fixture()
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Earlier text')
    const input = screen.getByLabelText('desktopAgent.message')
    const press = retainedPress(screen.getByRole('button', { name: `desktopAgent.${operation}` }))
    await act(async () => {
      input.props.onChangeText('Current text')
      press()
    })
    expect(f.execute.mock.calls.flatMap(([action]) => action.type === operation ? [action] : [])).toEqual([
      expect.objectContaining({ type: operation, text: 'Current text' }),
    ])
  } finally { await screen.unmount() }
})

it.each(['send', 'steer', 'saveDraft'] as const)('does not %s an earlier message when it is cleared before a render', async operation => {
  const f = operation === 'steer' ? steeringFixture().f : fixture()
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Earlier text')
    const input = screen.getByLabelText('desktopAgent.message')
    const press = retainedPress(screen.getByRole('button', { name: `desktopAgent.${operation}` }))
    await act(async () => {
      input.props.onChangeText('   ')
      press()
    })
    expect(f.execute.mock.calls.some(([action]) => action.type === operation)).toBe(false)
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', '   ')
    if (operation === 'saveDraft') expect(screen.queryByRole('button', { name: 'desktopAgent.saveDraft' })).toBeNull()
    else expect(screen.getByRole('button', { name: `desktopAgent.${operation}` })).toBeDisabled()
  } finally { await screen.unmount() }
})

it.each(['send', 'steer'] as const)('keeps the submitted message fixed while %s waits for session access', async operation => {
  const f = operation === 'steer' ? steeringFixture().f : fixture()
  const accessType = f.state.leasedSessions.includes(f.session.sessionId) ? 'renewSession' : 'acquireSession'
  let grant!: (value: unknown) => void
  const pending = new Promise(resolve => { grant = resolve })
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => action.type === accessType ? pending : execute(action))
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Submitted text')
    await fireEvent.press(screen.getByRole('button', { name: `desktopAgent.${operation}` }))
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ type: accessType }))
    expect(f.execute.mock.calls.some(([action]) => action.type === operation)).toBe(false)
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Next message')
    await act(async () => grant(leaseGranted))
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ type: operation, text: 'Submitted text' }))
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Next message')
  } finally {
    await act(async () => grant(leaseGranted))
    await screen.unmount()
  }
})

it.each(['send', 'steer'] as const)('keeps the next message typed while %s is awaiting its acknowledgement', async operation => {
  const f = operation === 'steer' ? steeringFixture().f : fixture()
  let acknowledge!: (value: unknown) => void
  const pending = new Promise(resolve => { acknowledge = resolve })
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(action => action.type === operation ? pending : execute(action))
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Submitted text')
    await fireEvent.press(screen.getByRole('button', { name: `desktopAgent.${operation}` }))
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ type: operation, text: 'Submitted text' }))
    await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Next message')
    await act(async () => acknowledge({ message: { submitResponse: { result: { durableReceipt: {
      commandId: `${operation}-a`, sessionId: f.session.sessionId, status: 1,
    } } } } }))
    expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Next message')
  } finally {
    await act(async () => acknowledge({}))
    await screen.unmount()
  }
})

it.each(['lease denied', 'not admitted'] as const)('keeps the message when sending is %s', async failure => {
  const f = fixture()
  const execute = f.execute.getMockImplementation()!
  f.execute.mockImplementation(async action => {
    if (action.type === 'renewSession' && failure === 'lease denied') return { message: { leaseResponse: { result: { denied: {} } } } }
    if (action.type === 'send') return { message: { submitResponse: { result: { notAdmitted: {} } } } }
    return execute(action)
  })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Keep this')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.send' }))
  expect(screen.getByText(failure === 'lease denied' ? 'desktopAgent.sessionAccessUnavailable' : 'desktopAgent.error')).toBeTruthy()
  expect(screen.getByLabelText('desktopAgent.message')).toHaveProp('value', 'Keep this')
  expect(f.execute.mock.calls.some(([action]) => action.type === 'send')).toBe(failure === 'not admitted')
  await screen.unmount()
})

it('uses native model option handles and hides a stale selection after the revision changes', async () => {
  const f = fixture()
  f.state = { ...f.state, leasedSessions: [] }
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.modelSettings' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.models' }))
  await waitFor(() => expect(screen.getByText('Offline B')).toBeTruthy())
  expect(f.execute.mock.calls.some(([action]) => action.type === 'acquireSession')).toBe(false)
  await fireEvent.press(screen.getByText('Offline B'))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.applyModel' }))
  expect(f.execute.mock.calls.map(([action]) => action).filter(action => ['acquireSession', 'setModel'].includes(action.type))).toEqual([
    { type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '7' },
    { type: 'setModel', sessionId: 'remote-session', sessionRevision: '7', modelRevision: '3', catalogRevision: 'catalog-3', kind: 1, optionId: 'opaque-b' },
  ])
  f.session = { ...f.session, modelConfiguration: { ...f.session.modelConfiguration!, modelRevision: '4' } }
  await screen.rerender(element())
  expect(screen.queryByRole('button', { name: 'desktopAgent.applyModel' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.getByText('desktopAgent.actualUnreported')).toBeTruthy()
  await screen.unmount()
})

it('displays the recorded turn binding separately from an upstream actual model report', async () => {
  const f = fixture()
  f.session = { ...f.session, activeTurnModelBinding: { modelRevision: '2', selectionDigest: [], requested: f.session.modelConfiguration!.selectors },
    activeTurnModelReport: { kind: 2, providerDisplayName: 'Fixture provider', modelDisplayId: 'fixture/actual', fallbackReported: true } }
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  expect(screen.queryByText(/desktopAgent.boundTurnModel/)).toBeNull()
  expect(screen.queryByText('desktopAgent.actualModel · Fixture provider · fixture/actual')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.getByText(/desktopAgent.boundTurnModel/)).toBeTruthy()
  expect(screen.getByText('desktopAgent.actualModel · Fixture provider · fixture/actual')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.actualUnreported')).toBeNull()
  await screen.unmount()
})

it('labels a rerouted report as a target and omits an empty provider separator', async () => {
  const f = fixture()
  f.session = { ...f.session, activeTurnModelReport: { kind: 3, providerDisplayName: '', modelDisplayId: 'codex/target', fallbackReported: false } }
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.getByText('desktopAgent.routeTarget · codex/target')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.actualModel · codex/target')).toBeNull()
  expect(screen.queryByText('desktopAgent.routeTarget ·  · codex/target')).toBeNull()
  await screen.unmount()
})

it('includes a reported provider for a rerouted target', async () => {
  const f = fixture()
  f.session = { ...f.session, activeTurnModelReport: { kind: 3, providerDisplayName: 'Fixture provider', modelDisplayId: 'codex/target', fallbackReported: false } }
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.getByText('desktopAgent.routeTarget · Fixture provider · codex/target')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.actualModel · Fixture provider · codex/target')).toBeNull()
  await screen.unmount()
})

it('omits an empty provider separator for an actual model report', async () => {
  const f = fixture()
  f.session = { ...f.session, activeTurnModelReport: { kind: 2, providerDisplayName: '', modelDisplayId: 'fixture/actual', fallbackReported: true } }
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.getByText('desktopAgent.actualModel · fixture/actual')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.actualModel ·  · fixture/actual')).toBeNull()
  await screen.unmount()
})

it('keeps model revisions and receipt history behind session details', async () => {
  const f = fixture()
  f.state = { ...f.state, receipts: [{ sessionId: f.session.sessionId, commandId: 'receipt-a', status: 5, operation: 2 }] as unknown as DesktopNativeView['receipts'] }
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  const receiptLabel = 'desktopAgent.unknownOperation.2 · desktopAgent.commandState.5'
  expect(screen.getByText('Offline A')).toBeTruthy()
  expect(screen.getByLabelText('desktopAgent.message')).toBeTruthy()
  expect(screen.queryByText('desktopAgent.confirmedModel')).toBeNull()
  expect(screen.queryByText(receiptLabel)).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.models' })).toBeNull()
  expect(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' })).toBeCollapsed()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.getByText('desktopAgent.confirmedModel')).toBeTruthy()
  expect(screen.getByText(receiptLabel)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'desktopAgent.hideDetails' })).toBeExpanded()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.hideDetails' }))
  expect(screen.queryByText(receiptLabel)).toBeNull()
  await screen.unmount()
})

it.each([
  { presentationComplete: false },
  { containsRedactedSecret: true },
  { displayExpiresAtUnixMs: '1' },
])('shows details on demand and keeps unavailable approval disabled: %j', async approvalGuard => {
  const f = waitingFor({ control: { approval: makeApproval(approvalGuard) } }, { control: { question } })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  expect(screen.getByText('Run tests')).toBeTruthy()
  expect(screen.getByText(question.prompt)).toBeTruthy()
  expect(screen.queryByText('Command: python -m unittest')).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.allowOnce' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' }))
  expect(screen.getByText('Verify the requested change')).toBeTruthy()
  expect(screen.getByText('tests/test_intervals.py')).toBeTruthy()
  expect(screen.getByText('Run project tests')).toBeTruthy()
  expect(screen.getByText('Command: python -m unittest')).toBeTruthy()
  expect(screen.getByText('Review the project change')).toBeTruthy()
  const allow = screen.getByRole('button', { name: 'desktopAgent.allowOnce' })
  expect(allow).toBeDisabled()
  const deny = screen.getByRole('button', { name: 'desktopAgent.deny' })
  if (approvalGuard.displayExpiresAtUnixMs) expect(deny).toBeDisabled()
  else expect(deny).toBeEnabled()
  await fireEvent.press(allow)
  expect(f.execute.mock.calls.some(([action]) => action.type === 'acquireSession' || action.type === 'approve')).toBe(false)
  await screen.unmount()
})

it('acquires access only on an explicit approval decision and submits it once', async () => {
  const f = waitingFor({ control: { approval: makeApproval() } })
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' }))
  expect(f.execute.mock.calls.some(([action]) => action.type === 'acquireSession' || action.type === 'approve')).toBe(false)
  const allow = screen.getByRole('button', { name: 'desktopAgent.allowOnce' })
  const pressAllow = retainedPress(allow)
  await act(async () => { pressAllow(); pressAllow() })
  expect(f.execute.mock.calls.map(([action]) => action).filter(action => ['acquireSession', 'approve'].includes(action.type))).toEqual([
    { type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '7' },
    { type: 'approve', sessionId: 'remote-session', sessionRevision: '7', approvalId: 'approval-a', decision: 1 },
  ])
  expect(screen.getByText('desktopAgent.actionPending')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'desktopAgent.allowOnce' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'desktopAgent.stop' })).toBeEnabled()
  await screen.unmount()
})

it('expires the open approval review without waiting for another Bridge snapshot', async () => {
  jest.useFakeTimers()
  try {
    const approval = makeApproval({ displayExpiresAtUnixMs: String(Date.now() + 1000) })
    const f = waitingFor({ control: { approval } })
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' }))
    const allow = screen.getByRole('button', { name: 'desktopAgent.allowOnce' })
    const deny = screen.getByRole('button', { name: 'desktopAgent.deny' })
    await act(() => { jest.advanceTimersByTime(999) })
    expect(allow).toBeEnabled()
    expect(deny).toBeEnabled()
    expect(screen.queryByText('desktopAgent.approvalExpired')).toBeNull()

    await act(() => { jest.advanceTimersByTime(1) })
    expect(screen.queryByText('desktopAgent.approvalExpired')).not.toBeNull()
    expect(allow).toBeDisabled()
    expect(deny).toBeDisabled()
    await fireEvent.press(allow)
    await fireEvent.press(deny)
    expect(f.execute.mock.calls.some(([action]) => action.type === 'acquireSession' || action.type === 'approve')).toBe(false)
    expect(f.refresh).not.toHaveBeenCalled()
    await screen.unmount()
  } finally { jest.useRealTimers() }
})

it('expires an approval that reaches its deadline while the review is opening', async () => {
  jest.useFakeTimers()
  try {
    const deadline = Date.now() + 1000
    const f = waitingFor({ control: { approval: makeApproval({ displayExpiresAtUnixMs: String(deadline) }) } })
    const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
    mockOnApprovalReviewCommit = () => jest.setSystemTime(deadline)
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' }))
    await act(() => { jest.advanceTimersByTime(0) })

    expect(screen.queryByText('desktopAgent.approvalExpired')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'desktopAgent.allowOnce' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'desktopAgent.deny' })).toBeDisabled()
    expect(f.execute.mock.calls.some(([action]) => action.type === 'acquireSession' || action.type === 'approve')).toBe(false)
    expect(f.refresh).not.toHaveBeenCalled()
    await screen.unmount()
  } finally {
    mockOnApprovalReviewCommit = undefined
    jest.useRealTimers()
  }
})

it('requires a fresh review when an approval changes during access acquisition', async () => {
  const f = waitingFor({ control: { approval: makeApproval() } })
  const execute = f.execute.getMockImplementation()!
  let grant!: (response: unknown) => void
  f.execute.mockImplementation(action => action.type === 'acquireSession' ? new Promise(resolve => { grant = resolve }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.allowOnce' }))
  f.session = { ...f.session, sessionRevision: '8', pendingControls: [{ control: { approval: makeApproval({ requestRevision: '2', contentDigest: [2] }) } }] }
  await screen.rerender(element())
  await act(async () => grant(leaseGranted))
  expect(f.execute.mock.calls.some(([action]) => action.type === 'approve')).toBe(false)
  expect(screen.getByText('desktopAgent.sessionChanged')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'desktopAgent.allowOnce' })).toBeNull()
  expect(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' })).toBeCollapsed()
  await screen.unmount()
})

it('keeps an answer on denial and lets one explicit retry submit the original request', async () => {
  const f = waitingFor({ control: { question } })
  const execute = f.execute.getMockImplementation()!
  let granted = false
  f.execute.mockImplementation(action => action.type === 'acquireSession' && !granted
    ? Promise.resolve({ message: { leaseResponse: { result: { denied: {} } } } }) : execute(action))
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.changeText(screen.getByLabelText('File name'), 'tests/test_intervals.py')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(screen.getByText('desktopAgent.sessionAccessUnavailable')).toBeTruthy()
  expect(screen.getByLabelText('File name')).toHaveProp('value', 'tests/test_intervals.py')
  expect(f.execute.mock.calls.filter(([action]) => action.type === 'answer')).toHaveLength(0)
  granted = true
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(f.execute.mock.calls.map(([action]) => action).filter(action => action.type === 'answer')).toEqual([
    { type: 'answer', sessionId: 'remote-session', sessionRevision: '7', questionId: 'question-a',
      answers: [{ fieldId: 'file', value: { value: { text: 'tests/test_intervals.py' } } }] },
  ])
  await screen.unmount()
})

it.each([
  { identity: 'unchanged question identity', questionId: 'question-a', schemaRevision: '1', reset: false },
  { identity: 'a different question ID', questionId: 'question-b', schemaRevision: '1', reset: true },
  { identity: 'a different schema revision', questionId: 'question-a', schemaRevision: '2', reset: true },
])('scopes an answer draft to $identity across fresh snapshots', async ({ questionId, schemaRevision, reset }) => {
  const f = waitingFor({ control: { question } })
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  try {
    await fireEvent.changeText(screen.getByLabelText('File name'), 'earlier.py')
    f.session = { ...f.session, sessionRevision: '8', pendingControls: [{ control: { question: {
      ...question, questionId, schemaRevision, fields: question.fields.map(field => ({ ...field })),
    } } }] }
    await screen.rerender(element())

    expect(screen.getByLabelText('File name')).toHaveProp('value', reset ? '' : 'earlier.py')
    const submit = () => screen.getByRole('button', { name: 'desktopAgent.answer' })
    if (reset) {
      expect(submit()).toBeDisabled()
      await fireEvent.press(submit())
    } else {
      expect(submit()).toBeEnabled()
    }
    expect(f.execute.mock.calls.some(([action]) => ['acquireSession', 'renewSession', 'answer'].includes(action.type))).toBe(false)

    if (reset) await fireEvent.changeText(screen.getByLabelText('File name'), 'current.py')
    await fireEvent.press(submit())
    expect(f.execute.mock.calls.map(([action]) => action).filter(action => action.type === 'answer')).toEqual([
      { type: 'answer', sessionId: 'remote-session', sessionRevision: '8', questionId,
        answers: [{ fieldId: 'file', value: { value: { text: reset ? 'current.py' : 'earlier.py' } } }] },
    ])
  } finally { await screen.unmount() }
})

it.each(['native state', 'displayed snapshot'] as const)('rechecks the %s before sending an answer after access acquisition', async source => {
  const f = waitingFor({ control: { question } })
  f.session = { ...f.session, pendingQuestionCount: 1 }
  const initial = { ...f.state, sessions: [f.session] }
  const readState = f.port.state
  const execute = f.execute.getMockImplementation()!
  let grant!: (response: unknown) => void
  let releaseState!: (state: DesktopNativeView) => void
  let acquired = false
  let reads = 0
  f.execute.mockImplementation(action => {
    if (action.type === 'acquireSession' && !acquired) {
      acquired = true
      return new Promise(resolve => { grant = resolve })
    }
    return execute(action)
  })
  f.port.state = () => source === 'displayed snapshot' && ++reads === 2
    ? new Promise(resolve => { releaseState = resolve }) : readState()
  const nextSession = { ...f.session, sessionRevision: '8', controlRevision: '12', pendingQuestionCount: 2,
    pendingControls: [...f.session.pendingControls, { control: { question: {
      ...question, questionId: 'question-b', prompt: 'Where should I write the output?',
      fields: [{ ...question.fields[0]!, fieldId: 'directory', label: 'Output directory' }],
    } } }],
  }
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  try {
    await fireEvent.changeText(screen.getByLabelText('File name'), 'earlier.py')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(f.execute).toHaveBeenCalledWith({ type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '7' })
    if (source === 'native state') f.session = nextSession
    await act(async () => grant(leaseGranted))
    if (source === 'displayed snapshot') {
      // A state read can return a snapshot captured before the latest render.
      expect(releaseState).toEqual(expect.any(Function))
      f.session = nextSession
      await screen.rerender(element())
      await act(async () => releaseState(initial))
    }

    expect(f.execute.mock.calls.some(([action]) => action.type === 'answer')).toBe(false)
    expect(screen.getByText('desktopAgent.sessionChanged')).toBeTruthy()
    expect(f.refresh).toHaveBeenCalledTimes(1)
    if (source === 'native state') await screen.rerender(element())
    expect(screen.getByLabelText('File name')).toHaveProp('value', 'earlier.py')
    expect(screen.getByLabelText('Output directory')).toHaveProp('value', '')

    await fireEvent.press(screen.getAllByRole('button', { name: 'desktopAgent.answer' })[0]!)
    expect(f.execute.mock.calls.map(([action]) => action).filter(action => action.type === 'answer')).toEqual([
      { type: 'answer', sessionId: 'remote-session', sessionRevision: '8', questionId: 'question-a',
        answers: [{ fieldId: 'file', value: { value: { text: 'earlier.py' } } }] },
    ])
  } finally { await screen.unmount() }
})

it('submits an answer after delayed access when a fresh snapshot keeps the reviewed question unchanged', async () => {
  const f = waitingFor({ control: { question } })
  const execute = f.execute.getMockImplementation()!
  let grant!: (response: unknown) => void
  f.execute.mockImplementation(action => action.type === 'acquireSession' ? new Promise(resolve => { grant = resolve }) : execute(action))
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  try {
    await fireEvent.changeText(screen.getByLabelText('File name'), 'reviewed.py')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(f.execute).toHaveBeenCalledWith({ type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '7' })
    f.session = { ...f.session, pendingControls: [{ control: { question: {
      ...question, fields: question.fields.map(field => ({ ...field })),
    } } }] }
    await screen.rerender(element())
    await act(async () => grant(leaseGranted))

    expect(screen.queryByText('desktopAgent.sessionChanged')).toBeNull()
    expect(f.execute.mock.calls.map(([action]) => action).filter(action => action.type === 'answer')).toEqual([
      { type: 'answer', sessionId: 'remote-session', sessionRevision: '7', questionId: 'question-a',
        answers: [{ fieldId: 'file', value: { value: { text: 'reviewed.py' } } }] },
    ])
  } finally { await screen.unmount() }
})

it('distinguishes the recovered answer from a later approval decision in session details', async () => {
  const f = waitingFor({ control: { question } })
  const element = () => <DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />
  const screen = await render(element())
  await fireEvent.changeText(screen.getByLabelText('File name'), 'tests/test_intervals.py')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(screen.getByText('desktopAgent.actionPending')).toBeTruthy()
  f.state = { ...f.state, connected: false }
  await screen.rerender(element())

  const answerReceipt = { sessionId: f.session.sessionId, commandId: 'answer-a', operation: 6, status: 5 }
  f.session = { ...f.session, sessionRevision: '8', pendingControls: [{ control: { approval: makeApproval() } }] }
  f.state = { ...f.state, connected: true, receipts: [answerReceipt] as unknown as DesktopNativeView['receipts'] }
  await screen.rerender(element())
  expect(screen.queryByText('desktopAgent.actionPending')).toBeNull()
  expect(f.execute.mock.calls.filter(([action]) => action.type === 'answer')).toHaveLength(1)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.reviewApproval' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.allowOnce' }))
  expect(f.execute.mock.calls.filter(([action]) => action.type === 'approve')).toHaveLength(1)
  f.state = { ...f.state, receipts: [
    { sessionId: f.session.sessionId, commandId: 'approve-a', operation: 5, status: 8 }, answerReceipt,
  ] as unknown as DesktopNativeView['receipts'] }
  await screen.rerender(element())

  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.sessionDetails' }))
  expect(screen.queryByText('desktopAgent.unknownOperation.6 · desktopAgent.commandState.5')).not.toBeNull()
  expect(screen.getByText('desktopAgent.unknownOperation.5 · desktopAgent.commandState.8')).toBeTruthy()
  expect(screen.queryByText(/answer-a|approve-a/)).toBeNull()
  await screen.unmount()
})

it('can stop immediately while an answer is waiting for access, without sending the answer afterward', async () => {
  const f = waitingFor({ control: { question } })
  const execute = f.execute.getMockImplementation()!
  let grant!: (response: unknown) => void
  f.execute.mockImplementation(action => action.type === 'acquireSession' ? new Promise(resolve => { grant = resolve }) : execute(action))
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.changeText(screen.getByLabelText('File name'), 'tests/test_intervals.py')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(f.execute).toHaveBeenCalledWith({ type: 'acquireSession', sessionId: 'remote-session', sessionRevision: '7' })
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.stop' }))
  expect(f.execute).toHaveBeenCalledWith({ type: 'stop', sessionId: 'remote-session', sessionRevision: '7', turnId: 'remote-turn' })
  await act(async () => grant(leaseGranted))
  expect(f.execute.mock.calls.some(([action]) => action.type === 'answer')).toBe(false)
  expect(screen.getByLabelText('File name')).toHaveProp('value', 'tests/test_intervals.py')
  await screen.unmount()
})

it('keeps a model confirmation warning visible while model settings are closed', async () => {
  const f = fixture()
  f.session = { ...f.session, modelConfiguration: { ...f.session.modelConfiguration!, selectors: [{ ...f.session.modelConfiguration!.selectors[0]!, reasonCode: 'DEPENDENCY_CHANGED' }] } }
  const screen = await render(<DesktopSessionView session={f.session} state={f.state} port={f.port} refresh={f.refresh} back={() => {}} />)
  await fireEvent.changeText(screen.getByLabelText('desktopAgent.message'), 'Please continue')
  expect(screen.getByText('desktopAgent.reconfirmDependent')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'desktopAgent.send' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'desktopAgent.modelSettings' })).toBeTruthy()
  await screen.unmount()
})
