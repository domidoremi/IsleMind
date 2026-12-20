import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import type { DesktopAction, DesktopLinkPort, DesktopNativeView } from '@/modules/desktop-link'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { DesktopAgentScreen } from './DesktopAgentScreen'

let mockFamily: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
const mockSessionRenders: Array<{ sessionId: string; port: DesktopLinkPort }> = []

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors(mockMode, mockFamily) }) }))
jest.mock('@/presentation/layout/useWorkspaceLayout', () => ({ useWorkspaceLayout: () => ({ maxWidth: 640, gutter: 16 }) }))
jest.mock('@/components/ui/AppScrollView', () => ({ FlatList: require('react-native').FlatList }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: require('react-native').View }))
jest.mock('./DesktopSessionView', () => ({ DesktopSessionView: ({ session, port, back }: { session: { sessionId: string }; port: DesktopLinkPort; back(): void }) => {
  const { Text } = require('react-native')
  mockSessionRenders.push({ sessionId: session.sessionId, port })
  return <Text onPress={back}>{`session:${session.sessionId}`}</Text>
} }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, View } = require('react-native')
  return {
    IsleButton: ({ label, ...props }: { label: string }) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>,
    IsleListItem: ({ title, description, onPress }: { title: string; description: string; onPress?: () => void }) => <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress}><Text>{title}</Text><Text>{description}</Text></Pressable>,
    IsleSelect: ({ accessibilityLabel, value }: { accessibilityLabel: string; value: string }) => <View accessibilityLabel={accessibilityLabel}><Text>{value}</Text></View>,
  }
})

function port(available = false, overrides: Partial<DesktopNativeView> = {}): DesktopLinkPort {
  const view = { connected: false, pendingCommands: [], receipts: [], sessions: [], sessionSummaries: [], drafts: [], devices: [], relayRoutes: [], sas: null, bootstrap: null, ...overrides } as unknown as DesktopNativeView
  return {
    available: async () => available,
    state: async () => view,
    execute: async () => ({}),
    scanPairing: async () => { Object.assign(view, { sas: '12345678' }); return '12345678' },
  }
}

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

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses semantic type for the $family/$mode session overview', async ({ family, mode }) => {
    mockFamily = family; mockMode = mode
    const screen = await render(<DesktopAgentScreen port={port(true, { connected: true })} />)
    await screen.findByText('desktopAgent.online')
    const colors = getColors(mode, family)
    expect(screen.getByText('desktopAgent.online')).toHaveStyle({
      ...colors.design!.semantic.typography.body,
      color: colors.textSecondary,
    })
    expect(screen.getByText('desktopAgent.sessions')).toHaveStyle({
      ...colors.design!.semantic.typography.title,
      color: colors.text,
    })
    await screen.unmount()
  },
)

const listedSession: DesktopNativeView['sessionSummaries'][number] = {
  sessionId: 'one', displayTitle: 'Fix the calendar', state: 2,
  environmentId: 'env', projectId: 'project', agentProfileId: 'opaque-agent-id',
  agentInstanceId: null, runtimeEpoch: null, capabilityRevision: '1', activeTurnId: null,
  scopeRevision: '1', sessionRevision: '1', controlRevision: '1', lastActivityUnixMs: '0',
  pendingApprovals: 0, pendingQuestions: 0, modelRevision: '0', modelStatus: 0,
}

function connectedView(permissions = [1, 2]): DesktopNativeView {
  return {
    connected: true, pendingCommands: [], receipts: [], sessions: [], sessionSummaries: [], drafts: [], devices: [], relayRoutes: [], sas: null,
    bootstrap: { deviceId: 'computer-a', bridgeIdentityEpoch: 'epoch-a', grantSnapshot: { clientDeviceId: 'phone', pairingEpoch: 'pair-a', grantRevision: '1' }, agentCatalog: {
      grantRevision: '1', capabilityCatalogRevision: '1', nextPageCursor: '', entries: [{
        project: { environmentId: 'env', projectId: 'project', displayName: 'My project', scopeRevision: '1' },
        agentProfile: { agentProfileId: 'opaque-agent-id', displayName: 'Coding assistant', capabilityRevision: '1' }, permissions,
      }],
    } },
  } as unknown as DesktopNativeView
}

it('connects from the focused offline page, then opens a listed session', async () => {
  const native = port(true, { devices: [{ deviceId: 'technical-device-id', endpoint: 'tcp://computer' }] })
  let view = await native.state()
  const execute = jest.fn(async (action: DesktopAction) => {
    if (action.type === 'connect') view = connectedView()
    if (action.type === 'sessions') {
      view = { ...view, sessionSummaries: [listedSession] }
      return { message: { sessionsPage: { sessions: view.sessionSummaries, nextPageCursor: '' } } }
    }
    if (action.type === 'session') {
      view = { ...view, sessions: [{ sessionId: action.sessionId }] as unknown as DesktopNativeView['sessions'] }
      return { message: { sessionSnapshot: view.sessions[0] } }
    }
    return {}
  })
  const screen = await render(<DesktopAgentScreen port={{ ...native, state: async () => view, execute }} />)
  const connect = await screen.findByRole('button', { name: 'desktopAgent.connectComputer' })
  expect(screen.queryByLabelText('desktopAgent.firstMessage')).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.newSession' })).toBeNull()
  expect(screen.queryByText(/technical-device-id/)).toBeNull()
  await fireEvent.press(connect)
  await fireEvent.press(await screen.findByRole('button', { name: 'Fix the calendar' }))
  await screen.findByText('session:one')
  await screen.unmount()
})

it('does not request sessions when a connection finishes after leaving', async () => {
  let finishConnect!: () => void
  const connecting = new Promise<void>(resolve => { finishConnect = resolve })
  const execute = jest.fn(async (action: DesktopAction) => {
    if (action.type === 'connect') { await connecting; return {} }
    return { message: { sessionsPage: { sessions: [], nextPageCursor: '' } } }
  })
  const native = port(true, { devices: [{ deviceId: 'computer-a', endpoint: 'tcp://computer' }] })
  const screen = await render(<DesktopAgentScreen port={{ ...native, execute }} />)
  await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.connectComputer' }))
  expect(execute.mock.calls.map(([action]) => action)).toEqual([{ type: 'connect', deviceId: 'computer-a' }])

  await screen.unmount()
  await act(async () => { finishConnect() })

  expect(execute.mock.calls.map(([action]) => action)).toEqual([{ type: 'connect', deviceId: 'computer-a' }])
})

it('never renders an old session with a replacement port', async () => {
  mockSessionRenders.length = 0
  const session = { sessionId: 'old-session', state: 2 } as DesktopNativeView['sessions'][number]
  const native = {
    ...port(true, { ...connectedView(), sessions: [session] }),
    execute: jest.fn(async () => ({ message: { sessionSnapshot: session } })),
  }
  const screen = await render(<DesktopAgentScreen port={native} />)
  await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.untitledSession' }))
  expect(screen.getByText('session:old-session')).toBeTruthy()
  expect(mockSessionRenders).toContainEqual({ sessionId: 'old-session', port: native })

  const replacement = port(true, connectedView())
  await screen.rerender(<DesktopAgentScreen port={replacement} />)

  expect(mockSessionRenders.some(render => render.sessionId === 'old-session' && render.port === replacement)).toBe(false)
  expect(screen.queryByText('session:old-session')).toBeNull()
  expect(screen.getByRole('button', { name: 'desktopAgent.newSession' })).not.toBeDisabled()
  await screen.unmount()
})

it.each((['same pairing', 'disconnected', 'different pairing'] as const).flatMap(outcome =>
  (['session response', 'state read'] as const).map(phase => ({ outcome, phase }))))(
  'checks the current pairing before manually opening a session ($outcome, $phase)', async ({ outcome, phase }) => {
    jest.useFakeTimers()
    let resume!: () => void
    const delayed = new Promise<void>(resolve => { resume = resolve })
    try {
      const session = { sessionId: 'opened-session', state: 2 } as DesktopNativeView['sessions'][number]
      let view = { ...connectedView(), sessions: [session] }
      let opening = false
      let openingReadStarted = false
      const state = jest.fn(async () => {
        const snapshot = view
        if (opening && phase === 'state read' && !openingReadStarted) {
          openingReadStarted = true; await delayed
        }
        return snapshot
      })
      const execute = jest.fn(async (action: DesktopAction) => {
        if (action.type === 'session') {
          opening = true
          if (phase === 'session response') await delayed
          return { message: { sessionSnapshot: session } }
        }
        return {}
      })
      const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
      await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.untitledSession' }))
      expect(opening).toBe(true)
      expect(openingReadStarted).toBe(phase === 'state read')
      if (outcome === 'disconnected') view = { ...view, connected: false }
      if (outcome === 'different pairing') view = { ...view, bootstrap: { ...view.bootstrap!, bridgeIdentityEpoch: 'epoch-b' } }
      await act(() => { jest.advanceTimersByTime(750) })
      await act(async () => { resume() })

      if (outcome === 'same pairing') expect(screen.getByText('session:opened-session')).toBeTruthy()
      else {
        expect(screen.queryByText('session:opened-session')).toBeNull()
        expect(screen.getByText(outcome === 'disconnected' ? 'desktopAgent.offline' : 'desktopAgent.online')).toBeTruthy()
      }
      await screen.unmount()
    } finally { resume(); jest.useRealTimers() }
  },
)

it('clears a failed manual state read when a newer poll permits opening', async () => {
  jest.useFakeTimers()
  let finishOpening!: () => void
  let finishPoll!: () => void
  const openingResponse = new Promise<void>(resolve => { finishOpening = resolve })
  const pollResponse = new Promise<void>(resolve => { finishPoll = resolve })
  try {
    const session = { sessionId: 'opened-session', state: 2 } as DesktopNativeView['sessions'][number]
    const view = { ...connectedView(), sessions: [session] }
    let opening = false
    let openingReadStarted = false
    const state = jest.fn(async () => {
      if (opening && !openingReadStarted) {
        openingReadStarted = true; await openingResponse
        throw new Error('Opening read failed')
      }
      if (opening) await pollResponse
      return view
    })
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'session') { opening = true; return { message: { sessionSnapshot: session } } }
      return {}
    })
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
    await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.untitledSession' }))
    expect(openingReadStarted).toBe(true)
    const readsBeforePoll = state.mock.calls.length
    await act(() => { jest.advanceTimersByTime(750) })
    expect(state).toHaveBeenCalledTimes(readsBeforePoll + 1)
    await act(async () => { finishOpening(); finishPoll() })

    await fireEvent.press(screen.getByText('session:opened-session'))
    expect(screen.queryByText('desktopAgent.error')).toBeNull()
    await screen.unmount()
  } finally { finishOpening(); finishPoll(); jest.useRealTimers() }
})

it.each(['resolved', 'rejected'] as const)('retires a %s scan when the port changes and permits a new scan', async outcome => {
  let finishScan!: (code: string) => void
  let failScan!: (error: Error) => void
  const scanning = new Promise<string>((resolve, reject) => { finishScan = resolve; failScan = reject })
  const oldRead = jest.fn(port(true).state)
  const oldPort = { ...port(true), state: oldRead, scanPairing: jest.fn(() => scanning) }
  const replacement = port(true)
  let finishReplacement!: () => void
  const replacementScan = new Promise<void>(resolve => { finishReplacement = resolve })
  const scanPairing = jest.fn(async () => { await replacementScan; return replacement.scanPairing() })
  const screen = await render(<DesktopAgentScreen port={oldPort} />)
  await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.pair' }))
  expect(oldPort.scanPairing).toHaveBeenCalledTimes(1)

  await screen.rerender(<DesktopAgentScreen port={{ ...replacement, scanPairing }} />)
  const pair = screen.getByRole('button', { name: 'desktopAgent.pair' })
  expect(pair).not.toBeDisabled()
  await fireEvent.press(pair)
  expect(pair).toBeDisabled()

  await act(async () => {
    if (outcome === 'resolved') finishScan('87654321')
    else failScan(new Error('The previous scanner failed'))
  })

  expect(oldRead).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('desktopAgent.error')).toBeNull()
  expect(screen.queryByText('87654321')).toBeNull()
  expect(pair).toBeDisabled()
  await fireEvent.press(pair)
  expect(scanPairing).toHaveBeenCalledTimes(1)

  await act(async () => { finishReplacement() })
  await screen.findByText('12345678')
  expect(screen.getByRole('button', { name: 'desktopAgent.confirmPair' })).not.toBeDisabled()
  await screen.unmount()
})

it('keeps reading session snapshots while an earlier command receipt is delayed', async () => {
  jest.useFakeTimers()
  try {
    const sessionId = 'waiting-session'
    const session = { sessionId, state: 4 } as DesktopNativeView['sessions'][number]
    const summary = { ...listedSession, sessionId, displayTitle: 'Review project changes', state: 4 }
    let view = { ...connectedView(), pendingCommands: ['earlier-answer'] }
    let releaseStatus!: (value: unknown) => void
    const delayedStatus = new Promise(resolve => { releaseStatus = resolve })
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'status' && action.commandId === 'earlier-answer') return delayedStatus
      if (action.type === 'session' && action.sessionId === sessionId) {
        view = { ...view, sessions: [session] }
        return { message: { sessionSnapshot: session } }
      }
      return {}
    })
    const state = jest.fn(async () => view)
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
    expect(execute.mock.calls.map(([action]) => action)).toEqual([{ type: 'status', commandId: 'earlier-answer' }])
    view = { ...view, sessionSummaries: [summary], pendingCommands: ['later-operation'] }

    await act(() => { jest.advanceTimersByTime(750) })
    await fireEvent.press(screen.getByRole('button', { name: 'Review project changes' }))
    expect(screen.getByText(`session:${sessionId}`)).toBeTruthy()
    await act(() => { jest.advanceTimersByTime(1500) })
    expect(execute.mock.calls.map(([action]) => action)).toEqual([
      { type: 'status', commandId: 'earlier-answer' }, { type: 'session', sessionId },
    ])

    await act(async () => { releaseStatus({}) })
    await act(() => { jest.advanceTimersByTime(750) })
    expect(execute.mock.calls.map(([action]) => action)).toEqual([
      { type: 'status', commandId: 'earlier-answer' }, { type: 'session', sessionId }, { type: 'status', commandId: 'later-operation' },
    ])
    await screen.unmount()
  } finally { jest.useRealTimers() }
})

it.each(['unchanged', 'disconnected', 'reconnected', 'different pairing'] as const)(
  'only reports a status lookup failure for its current connection (%s)', async boundary => {
    jest.useFakeTimers()
    let view = { ...connectedView(), pendingCommands: ['waiting-command'] }
    let failLookup!: (error: Error) => void
    const lookup = new Promise<unknown>((_resolve, reject) => { failLookup = reject })
    let lookupCount = 0
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'status' && ++lookupCount === 1) return lookup
      return {}
    })
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state: async () => view, execute }} />)
    try {
      expect(execute).toHaveBeenCalledWith({ type: 'status', commandId: 'waiting-command' })
      if (boundary === 'disconnected' || boundary === 'reconnected') {
        view = { ...view, connected: false }
        await act(() => { jest.advanceTimersByTime(750) })
      }
      if (boundary === 'reconnected') view = { ...view, connected: true }
      if (boundary === 'different pairing') view = { ...view, bootstrap: { ...view.bootstrap!, bridgeIdentityEpoch: 'epoch-b' } }
      if (boundary === 'reconnected' || boundary === 'different pairing') await act(() => { jest.advanceTimersByTime(750) })
      await act(async () => { failLookup(new Error('Previous status response failed')) })
      if (boundary === 'unchanged') expect(screen.getByText('desktopAgent.error')).toBeTruthy()
      else expect(screen.queryByText('desktopAgent.error')).toBeNull()
    } finally { await screen.unmount(); jest.useRealTimers() }
  },
)

it.each((['reconnected', 'different pairing'] as const).flatMap(boundary =>
  (['success', 'failure'] as const).map(outcome => ({ boundary, outcome }))))(
  'keeps status lookups active after $boundary when the old lookup completes with $outcome', async ({ boundary, outcome }) => {
    jest.useFakeTimers()
    let view = { ...connectedView(), pendingCommands: ['old-command'] }
    let finishOld!: (value: unknown) => void; let failOld!: (error: Error) => void; let finishCurrent!: (value: unknown) => void
    const oldLookup = new Promise<unknown>((resolve, reject) => { finishOld = resolve; failOld = reject })
    const currentLookup = new Promise<unknown>(resolve => { finishCurrent = resolve })
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'status') return action.commandId === 'old-command' ? oldLookup : currentLookup
      return {}
    })
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state: async () => view, execute }} />)
    try {
      expect(execute).toHaveBeenCalledTimes(1)
      if (boundary === 'reconnected') {
        view = { ...view, connected: false }
        await act(() => { jest.advanceTimersByTime(750) })
      }
      view = { ...connectedView(), pendingCommands: ['current-command'],
        ...(boundary === 'different pairing' ? { bootstrap: { ...view.bootstrap!, bridgeIdentityEpoch: 'epoch-b' } } : {}),
      }
      await act(() => { jest.advanceTimersByTime(750) })
      expect(execute.mock.calls.map(([action]) => action)).toEqual([
        { type: 'status', commandId: 'old-command' }, { type: 'status', commandId: 'current-command' },
      ])
      await act(async () => { if (outcome === 'success') finishOld({}); else failOld(new Error('Old lookup failed')) })
      await act(() => { jest.advanceTimersByTime(750) })
      expect(execute).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('desktopAgent.error')).toBeNull()
      await act(async () => { finishCurrent({}) })
      await act(() => { jest.advanceTimersByTime(750) })
      expect(execute).toHaveBeenCalledTimes(3)
      expect(execute.mock.calls[2][0]).toEqual({ type: 'status', commandId: 'current-command' })
    } finally {
      await act(async () => { finishOld({}); finishCurrent({}) })
      await screen.unmount(); jest.useRealTimers()
    }
  },
)

it.each([false, true])('clears a recovered status lookup failure while preserving a pairing failure (%s)', async pairingFailed => {
  jest.useFakeTimers()
  let failLookup = true
  const execute = jest.fn(async () => {
    if (failLookup) throw new Error('Status temporarily unavailable')
    return {}
  })
  const scanPairing = jest.fn(async () => { throw new Error('Pairing failed') })
  const screen = await render(<DesktopAgentScreen port={{ ...port(true, { ...connectedView(), pendingCommands: ['waiting-command'] }), execute, scanPairing }} />)
  try {
    expect(screen.getByText('desktopAgent.error')).toBeTruthy()
    if (pairingFailed) {
      await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.connectionOptions' }))
      await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.pair' }))
      expect(scanPairing).toHaveBeenCalledTimes(1)
    }
    failLookup = false
    await act(() => { jest.advanceTimersByTime(750) })
    expect(execute).toHaveBeenCalledTimes(2)
    if (pairingFailed) expect(screen.getByText('desktopAgent.error')).toBeTruthy()
    else expect(screen.queryByText('desktopAgent.error')).toBeNull()
  } finally { await screen.unmount(); jest.useRealTimers() }
})

it.each(['disconnected', 'different pairing', 'pending commands finish'] as const)('clears a previous status lookup failure when %s', async boundary => {
  jest.useFakeTimers()
  let view = { ...connectedView(), pendingCommands: ['waiting-command'] }
  const execute = jest.fn(async () => { throw new Error('Previous lookup failed') })
  const screen = await render(<DesktopAgentScreen port={{ ...port(true), state: async () => view, execute }} />)
  try {
    expect(screen.getByText('desktopAgent.error')).toBeTruthy()
    view = { ...view, pendingCommands: [],
      ...(boundary === 'disconnected' ? { connected: false } : {}),
      ...(boundary === 'different pairing' ? { bootstrap: { ...view.bootstrap!, bridgeIdentityEpoch: 'epoch-b' } } : {}),
    }
    await act(() => { jest.advanceTimersByTime(750) })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('desktopAgent.error')).toBeNull()
  } finally { await screen.unmount(); jest.useRealTimers() }
})

it.each(['initial', 'later'] as const)('clears a failed %s state read after polling recovers', async phase => {
  jest.useFakeTimers()
  let failRead = phase === 'initial'
  const state = jest.fn(async () => {
    if (failRead) throw new Error('State temporarily unavailable')
    return connectedView()
  })
  const screen = await render(<DesktopAgentScreen port={{ ...port(true), state }} />)
  try {
    if (phase === 'later') {
      expect(screen.getByText('desktopAgent.online')).toBeTruthy()
      failRead = true
      await act(() => { jest.advanceTimersByTime(750) })
    }
    expect(screen.getByText('desktopAgent.error')).toBeTruthy()
    failRead = false
    await act(() => { jest.advanceTimersByTime(750) })
    expect(screen.getByText('desktopAgent.online')).toBeTruthy()
    expect(screen.queryByText('desktopAgent.error')).toBeNull()
  } finally { await screen.unmount(); jest.useRealTimers() }
})

it('keeps a pairing failure visible when background state reads recover', async () => {
  jest.useFakeTimers()
  let failRead = false
  const native = port(true)
  const state = jest.fn(async () => {
    if (failRead) throw new Error('State temporarily unavailable')
    return native.state()
  })
  const scanPairing = jest.fn(async () => { throw new Error('Pairing failed') })
  const screen = await render(<DesktopAgentScreen port={{ ...native, state, scanPairing }} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.pair' }))
    expect(scanPairing).toHaveBeenCalledTimes(1)
    expect(screen.getByText('desktopAgent.error')).toBeTruthy()
    failRead = true
    await act(() => { jest.advanceTimersByTime(750) })
    failRead = false
    await act(() => { jest.advanceTimersByTime(750) })
    expect(state).toHaveBeenCalledTimes(3)
    expect(screen.getByText('desktopAgent.offline')).toBeTruthy()
    expect(screen.getByText('desktopAgent.error')).toBeTruthy()
  } finally { await screen.unmount(); jest.useRealTimers() }
})

it('reads from a replacement port and ignores a late old snapshot', async () => {
  let finishOld!: (value: DesktopNativeView) => void
  const oldRead = new Promise<DesktopNativeView>(resolve => { finishOld = resolve })
  const execute = jest.fn(async () => ({}))
  const oldPort = { ...port(true), state: jest.fn(() => oldRead), execute }
  const replacement = port(true, connectedView())
  const screen = await render(<DesktopAgentScreen port={oldPort} />)
  expect(oldPort.state).toHaveBeenCalledTimes(1)
  await screen.rerender(<DesktopAgentScreen port={replacement} />)
  expect(screen.getByText('desktopAgent.online')).toBeTruthy()
  await act(async () => { finishOld({ ...await port(true).state(), connected: true, pendingCommands: ['old-command'] }) })

  expect(screen.getByRole('button', { name: 'desktopAgent.newSession' })).toBeTruthy()
  expect(execute).not.toHaveBeenCalled()
  await screen.unmount()
})

it('shows session titles and an empty-state hint without exposing creation for read-only access', async () => {
  const view = connectedView([1])
  const native = port(true, view)
  const screen = await render(<DesktopAgentScreen port={native} />)
  await screen.findByText('desktopAgent.emptySessionsReadOnly')
  expect(screen.queryByRole('button', { name: 'desktopAgent.newSession' })).toBeNull()
  await screen.unmount()
  const withSession = port(true, { ...view, sessionSummaries: [listedSession] })
  const list = await render(<DesktopAgentScreen port={withSession} />)
  await list.findByRole('button', { name: 'Fix the calendar' })
  expect(list.queryByText(/opaque-agent-id/)).toBeNull()
  await list.unmount()
})

it.each([true, false])('creates once and keeps an entry point if opening it initially fails (can open: %s)', async canOpen => {
  let view = connectedView()
  let canRead = canOpen
  const execute = jest.fn(async (action: DesktopAction) => {
    if (action.type === 'acquireCreate') return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
    if (action.type === 'create') {
      const receipt = { commandId: 'create-one', operation: 1, status: 5, sessionId: 'new-session' }
      view = { ...view, receipts: [receipt] as unknown as DesktopNativeView['receipts'] }
      return { message: { submitResponse: { result: { durableReceipt: receipt } } } }
    }
    if (action.type === 'session') {
      if (!canRead) throw new Error('Computer unavailable')
      view = { ...view, sessions: [{ sessionId: 'new-session' }] as unknown as DesktopNativeView['sessions'] }
      return { message: { sessionSnapshot: { sessionId: action.sessionId } } }
    }
    return {}
  })
  const screen = await render(<DesktopAgentScreen port={{ ...port(true), state: async () => view, execute }} />)
  const create = await screen.findByRole('button', { name: 'desktopAgent.newSession' })
  const pressCreate = retainedPress(create)
  await act(async () => { pressCreate(); pressCreate() })
  if (!canOpen) {
    await screen.findByText('desktopAgent.error')
    canRead = true
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.openCreatedSession' }))
  }
  await screen.findByText('session:new-session')
  expect(execute.mock.calls.filter(([action]) => action.type === 'acquireCreate')).toHaveLength(1)
  expect(execute.mock.calls.filter(([action]) => action.type === 'create')).toHaveLength(1)
  await screen.unmount()
})

it.each(['snapshot', 'error'] as const)('keeps a created session open when an earlier poll returns an old %s', async outcome => {
  jest.useFakeTimers()
  let finishOpening!: () => void
  let finishPoll!: () => void
  const openingResponse = new Promise<void>(resolve => { finishOpening = resolve })
  const pollResponse = new Promise<void>(resolve => { finishPoll = resolve })
  try {
    let view = connectedView()
    let opening = false
    let pollStarted = false
    const state = jest.fn(async () => {
      const snapshot = view
      if (opening && !pollStarted) {
        pollStarted = true
        await pollResponse
        if (outcome === 'error') throw new Error('Previous poll failed')
      }
      return snapshot
    })
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'acquireCreate') return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
      if (action.type === 'create') {
        const receipt = { commandId: 'create-one', operation: 1, status: 5, sessionId: 'new-session' }
        view = { ...view, receipts: [receipt] as unknown as DesktopNativeView['receipts'] }
        return { message: { submitResponse: { result: { durableReceipt: receipt } } } }
      }
      if (action.type === 'session') {
        opening = true
        await openingResponse
        const session = { sessionId: action.sessionId } as DesktopNativeView['sessions'][number]
        view = { ...view, sessions: [session] }
        return { message: { sessionSnapshot: session } }
      }
      return {}
    })
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
    await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
    expect(opening).toBe(true)
    await act(() => { jest.advanceTimersByTime(750) })
    expect(pollStarted).toBe(true)

    await act(async () => { finishOpening() })
    expect(screen.getByText('session:new-session')).toBeTruthy()
    await act(async () => { finishPoll() })

    expect(screen.getByText('session:new-session')).toBeTruthy()
    expect(screen.queryByTestId('desktop-agent-sessions')).toBeNull()
    await fireEvent.press(screen.getByText('session:new-session'))
    expect(screen.queryByText('desktopAgent.error')).toBeNull()
    await screen.unmount()
  } finally { finishOpening(); finishPoll(); jest.useRealTimers() }
})

it.each((['same pairing', 'disconnected', 'different pairing', 'failed poll', 'failed opening', 'failed reads'] as const).flatMap(outcome =>
  (['poll first', 'same turn'] as const).map(order => ({ outcome, order }))))(
  'uses the latest successful state for automatic opening ($outcome, $order)', async ({ outcome, order }) => {
    jest.useFakeTimers()
    let finishOpening!: () => void
    let finishPoll!: () => void
    const openingResponse = new Promise<void>(resolve => { finishOpening = resolve })
    const pollResponse = new Promise<void>(resolve => { finishPoll = resolve })
    try {
      let view = connectedView()
      let opening = false
      let openingReadStarted = false
      const state = jest.fn(async () => {
        const snapshot = view
        if (opening && !openingReadStarted) {
          openingReadStarted = true; await openingResponse
          if (outcome === 'failed opening' || outcome === 'failed reads') throw new Error('Opening read failed')
        }
        else if (opening) {
          await pollResponse
          if (outcome === 'failed poll' || outcome === 'failed reads') throw new Error('Newer poll failed')
        }
        return snapshot
      })
      const execute = jest.fn(async (action: DesktopAction) => {
        if (action.type === 'acquireCreate') return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
        if (action.type === 'create') {
          const receipt = { commandId: 'create-one', operation: 1, status: 5, sessionId: 'new-session' }
          view = { ...view, receipts: [receipt] as unknown as DesktopNativeView['receipts'] }
          return { message: { submitResponse: { result: { durableReceipt: receipt } } } }
        }
        if (action.type === 'session') {
          opening = true
          const session = { sessionId: action.sessionId } as DesktopNativeView['sessions'][number]
          view = { ...view, sessions: [session] }
          return { message: { sessionSnapshot: session } }
        }
        return {}
      })
      const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
      await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
      expect(openingReadStarted).toBe(true)
      if (outcome === 'disconnected') view = { ...view, connected: false, sessions: [] }
      if (outcome === 'different pairing') view = { ...connectedView(), bootstrap: { ...connectedView().bootstrap!, bridgeIdentityEpoch: 'epoch-b' } }
      const readsBeforePoll = state.mock.calls.length
      await act(() => { jest.advanceTimersByTime(750) })
      expect(state).toHaveBeenCalledTimes(readsBeforePoll + 1)

      if (order === 'poll first') {
        await act(async () => { finishPoll() })
        await act(async () => { finishOpening() })
      } else await act(async () => { finishOpening(); finishPoll() })

      if (outcome === 'same pairing' || outcome === 'failed poll' || outcome === 'failed opening') {
        expect(screen.getByText('session:new-session')).toBeTruthy()
        expect(screen.queryByText('desktopAgent.error')).toBeNull()
      } else {
        expect(screen.queryByText('session:new-session')).toBeNull()
        expect(screen.getByText(outcome === 'disconnected' ? 'desktopAgent.offline' : 'desktopAgent.online')).toBeTruthy()
        if (outcome === 'failed reads') {
          expect(screen.getByText('desktopAgent.error')).toBeTruthy()
          expect(screen.getByRole('button', { name: 'desktopAgent.openCreatedSession' })).toBeTruthy()
        }
      }
      await screen.unmount()
    } finally { finishOpening(); finishPoll(); jest.useRealTimers() }
  },
)

it.each((['leaving', 'changing ports'] as const).flatMap(boundary =>
  (['initial snapshot', 'control lease', 'final snapshot'] as const).map(phase => ({ boundary, phase }))))(
  'does not submit a creation after $boundary while the $phase is pending', async ({ boundary, phase }) => {
    jest.useFakeTimers()
    let resume!: () => void
    const delayed = new Promise<void>(resolve => { resume = resolve })
    try {
      const view = connectedView()
      let reads = 0
      const state = jest.fn(async () => {
        reads += 1
        if ((phase === 'initial snapshot' && reads === 2) || (phase === 'final snapshot' && reads === 3)) await delayed
        return view
      })
      const execute = jest.fn(async (action: DesktopAction) => {
        if (action.type === 'acquireCreate') {
          if (phase === 'control lease') await delayed
          return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
        }
        if (action.type === 'create') return { message: { submitResponse: { result: { durableReceipt: { commandId: 'create-after-leaving', operation: 1, status: 1 } } } } }
        return {}
      })
      const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
      await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
      const expectedActions = phase === 'initial snapshot' ? [] : [{ type: 'acquireCreate', catalogIndex: 0 }]
      const expectedReads = phase === 'final snapshot' ? 3 : 2
      expect(execute.mock.calls.map(([action]) => action)).toEqual(expectedActions)
      expect(state).toHaveBeenCalledTimes(expectedReads)

      if (boundary === 'leaving') await screen.unmount()
      else {
        await screen.rerender(<DesktopAgentScreen port={port(true, connectedView())} />)
        expect(screen.getByRole('button', { name: 'desktopAgent.newSession' })).not.toBeDisabled()
      }
      await act(async () => { resume() })

      expect(execute.mock.calls.map(([action]) => action)).toEqual(expectedActions)
      expect(state).toHaveBeenCalledTimes(expectedReads)
      if (boundary === 'changing ports') await screen.unmount()
    } finally { resume(); jest.useRealTimers() }
  },
)

it.each((['leaving', 'changing ports'] as const).flatMap(boundary =>
  (['session response', 'session snapshot'] as const).map(phase => ({ boundary, phase }))))(
  'retires automatic opening after $boundary while the $phase is pending', async ({ boundary, phase }) => {
    let resume!: () => void
    const delayed = new Promise<void>(resolve => { resume = resolve })
    let view = connectedView()
    let opening = false
    const state = jest.fn(async () => {
      if (opening && phase === 'session snapshot') await delayed
      return view
    })
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'acquireCreate') return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
      if (action.type === 'create') {
        const receipt = { commandId: 'create-one', operation: 1, status: 5, sessionId: 'old-session' }
        view = { ...view, receipts: [receipt] as unknown as DesktopNativeView['receipts'] }
        return { message: { submitResponse: { result: { durableReceipt: receipt } } } }
      }
      if (action.type === 'session') {
        opening = true
        if (phase === 'session response') await delayed
        const session = { sessionId: action.sessionId } as DesktopNativeView['sessions'][number]
        view = { ...view, sessions: [session] }
        return { message: { sessionSnapshot: session } }
      }
      return {}
    })
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
    await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
    expect(opening).toBe(true)
    const readsBeforeLeaving = state.mock.calls.length
    expect(readsBeforeLeaving).toBe(phase === 'session response' ? 4 : 5)

    if (boundary === 'leaving') await screen.unmount()
    else await screen.rerender(<DesktopAgentScreen port={port(true, connectedView())} />)
    await act(async () => { resume() })

    expect(state).toHaveBeenCalledTimes(readsBeforeLeaving)
    expect(execute.mock.calls.map(([action]) => action)).toEqual([
      { type: 'acquireCreate', catalogIndex: 0 }, { type: 'create', catalogIndex: 0 }, { type: 'session', sessionId: 'old-session' },
    ])
    if (boundary === 'changing ports') {
      expect(screen.getByRole('button', { name: 'desktopAgent.newSession' })).not.toBeDisabled()
      expect(screen.queryByText('session:old-session')).toBeNull()
      expect(screen.queryByText('desktopAgent.error')).toBeNull()
      await screen.unmount()
    }
  },
)

it('leaves an already submitted creation to the native outbox when its response fails after leaving', async () => {
  jest.useFakeTimers()
  let resume!: () => void
  const delayed = new Promise<void>(resolve => { resume = resolve })
  try {
    const state = jest.fn(async () => connectedView())
    const execute = jest.fn(async (action: DesktopAction) => {
      if (action.type === 'acquireCreate') return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
      if (action.type === 'create') { await delayed; throw new Error('Response lost after submission') }
      return {}
    })
    const screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
    await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
    const submittedActions = [{ type: 'acquireCreate', catalogIndex: 0 }, { type: 'create', catalogIndex: 0 }]
    expect(execute.mock.calls.map(([action]) => action)).toEqual(submittedActions)
    expect(state).toHaveBeenCalledTimes(3)

    await screen.unmount()
    await act(async () => { resume() })

    expect(execute.mock.calls.map(([action]) => action)).toEqual(submittedActions)
    expect(state).toHaveBeenCalledTimes(3)
  } finally { resume(); jest.useRealTimers() }
})

it.each(['denied', 'changed'] as const)('does not create when control is %s', async reason => {
  let view = connectedView()
  const execute = jest.fn(async (action: DesktopAction) => {
    if (action.type === 'acquireCreate') {
      if (reason === 'changed') view = { ...view, bootstrap: { ...view.bootstrap!, deviceId: 'another-computer' } }
      return { message: { leaseResponse: { result: reason === 'denied' ? { denied: { reason: 1 } } : { granted: { remainingTtlMs: 15000 } } } } }
    }
    return {}
  })
  const screen = await render(<DesktopAgentScreen port={{ ...port(true), state: async () => view, execute }} />)
  await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
  await screen.findByText('desktopAgent.error')
  expect(execute.mock.calls.some(([action]) => action.type === 'create')).toBe(false)
  await screen.unmount()
})

it.each((['initial snapshot', 'final snapshot'] as const).flatMap(phase =>
  (['project changed', 'disconnected', 'unchanged'] as const).map(boundary => ({ phase, boundary }))))(
  'rechecks the displayed creation target after an old $phase arrives ($boundary)', async ({ phase, boundary }) => {
    jest.useFakeTimers()
    let resume!: () => void
    const delayed = new Promise<void>(resolve => { resume = resolve })
    let screen: Awaited<ReturnType<typeof render>> | undefined
    try {
      let view = connectedView()
      let reads = 0
      const delayedRead = phase === 'initial snapshot' ? 2 : 3
      const state = jest.fn(async () => {
        const snapshot = view
        if (++reads === delayedRead) await delayed
        return snapshot
      })
      const execute = jest.fn(async (action: DesktopAction) => {
        if (action.type === 'acquireCreate') return { message: { leaseResponse: { result: { granted: { remainingTtlMs: 15000 } } } } }
        if (action.type === 'create') return { message: { submitResponse: { result: { durableReceipt: { commandId: 'create-current', operation: 1, status: 1 } } } } }
        return {}
      })
      screen = await render(<DesktopAgentScreen port={{ ...port(true), state, execute }} />)
      await fireEvent.press(await screen.findByRole('button', { name: 'desktopAgent.newSession' }))
      expect(state).toHaveBeenCalledTimes(delayedRead)

      const catalog = view.bootstrap!.agentCatalog!
      const entry = catalog.entries[0]!
      if (boundary === 'disconnected') {
        // A socket read failure marks the view offline while retaining its bootstrap.
        view = { ...view, connected: false }
      } else {
        // Catalog replacement covers the port contract, not a same-page reconnect flow.
        const changed = boundary === 'project changed'
        const projectId = changed ? 'project-b' : entry.project!.projectId
        view = { ...view, bootstrap: { ...view.bootstrap!, agentCatalog: { ...catalog,
          capabilityCatalogRevision: changed ? '2' : catalog.capabilityCatalogRevision,
          entries: [{ ...entry, project: { ...entry.project!, projectId } }],
        } }, sessionSummaries: [{ ...listedSession, projectId, sessionId: 'listed-session', displayTitle: 'Updated session list' }] }
      }
      await act(() => { jest.advanceTimersByTime(750) })
      if (boundary === 'disconnected') expect(screen.getByText('desktopAgent.offline')).toBeTruthy()
      else expect(screen.getByRole('button', { name: 'Updated session list' })).toBeTruthy()
      await act(async () => { resume() })

      const previousActions = phase === 'initial snapshot' ? [] : [{ type: 'acquireCreate', catalogIndex: 0 }]
      if (boundary !== 'unchanged') {
        expect(execute.mock.calls.map(([action]) => action)).toEqual(previousActions)
        expect(screen.getByText('desktopAgent.error')).toBeTruthy()
        if (boundary === 'disconnected') {
          expect(screen.queryByRole('button', { name: 'desktopAgent.newSession' })).toBeNull()
          expect(screen.queryByText('desktopAgent.creatingSession')).toBeNull()
          return
        }
        await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.newSession' }))
        expect(execute.mock.calls.map(([action]) => action)).toEqual([
          ...previousActions, { type: 'acquireCreate', catalogIndex: 0 }, { type: 'create', catalogIndex: 0 },
        ])
      } else {
        expect(execute.mock.calls.map(([action]) => action)).toEqual([
          { type: 'acquireCreate', catalogIndex: 0 }, { type: 'create', catalogIndex: 0 },
        ])
        expect(screen.queryByText('desktopAgent.error')).toBeNull()
      }
      expect(execute.mock.calls.filter(([action]) => action.type === 'create')).toHaveLength(1)
      expect(screen.getByText('desktopAgent.creatingSession')).toBeTruthy()
    } finally { resume(); await screen?.unmount(); jest.useRealTimers() }
  },
)

it('clears the previous pairing code before a retry and keeps it cleared when scanning fails', async () => {
  const native = port(true)
  let expired = false
  const state = async () => ({ ...await native.state(), ...(expired ? { sas: null } : {}) })
  let rejectScan!: (error: Error) => void
  const originalScan = native.scanPairing
  const scanPairing = jest.fn().mockImplementationOnce(originalScan).mockImplementationOnce(() => new Promise<string>((_, reject) => { rejectScan = reject }))
  const screen = await render(<DesktopAgentScreen port={{ ...native, state, scanPairing }} />)
  const pair = await screen.findByRole('button', { name: 'desktopAgent.pair' })
  await waitFor(() => expect(pair).not.toBeDisabled())
  await fireEvent.press(pair)
  await screen.findByText('12345678')
  expired = true
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.connectionOptions' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.refresh' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'desktopAgent.pair' })).not.toBeDisabled())
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.pair' }))
  expect(screen.queryByText('12345678')).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.confirmPair' })).toBeNull()
  await act(async () => { rejectScan(new Error('E_REMOTE_OPERATION')) })
  await screen.findByText('desktopAgent.error')
  expect(screen.queryByText('12345678')).toBeNull()
  expect(screen.queryByRole('button', { name: 'desktopAgent.confirmPair' })).toBeNull()
  await screen.unmount()
})

it('keeps an active pairing confirmable when scanning is pressed again', async () => {
  const native = port(true)
  const scanPairing = jest.fn(native.scanPairing)
  const execute = jest.fn(native.execute)
  const screen = await render(<DesktopAgentScreen port={{ ...native, scanPairing, execute }} />)
  const pair = await screen.findByRole('button', { name: 'desktopAgent.pair' })
  await waitFor(() => expect(pair).not.toBeDisabled())
  await fireEvent.press(pair)
  await screen.findByText('12345678')
  expect(screen.queryByRole('button', { name: 'desktopAgent.pair' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.connectionOptions' }))
  const blockedPair = screen.getByRole('button', { name: 'desktopAgent.pair' })
  expect(blockedPair).toBeDisabled()
  await fireEvent.press(blockedPair)
  expect(scanPairing).toHaveBeenCalledTimes(1)
  expect(screen.getByText('12345678')).toBeTruthy()
  const confirm = screen.getByRole('button', { name: 'desktopAgent.confirmPair' })
  await waitFor(() => expect(confirm).not.toBeDisabled())
  await fireEvent.press(confirm)
  await waitFor(() => expect(execute).toHaveBeenCalledWith({ type: 'confirmPairing', sas: '12345678' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'desktopAgent.confirmPair' })).toBeNull())
  await screen.unmount()
})

it('hides a pairing code when refreshed native state no longer has that pending handshake', async () => {
  const native = port(true)
  let expired = false
  const state = async () => ({ ...await native.state(), ...(expired ? { sas: null } : {}) })
  const screen = await render(<DesktopAgentScreen port={{ ...native, state }} />)
  const pair = await screen.findByRole('button', { name: 'desktopAgent.pair' })
  await waitFor(() => expect(pair).not.toBeDisabled())
  await fireEvent.press(pair)
  await screen.findByText('12345678')
  expired = true
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.connectionOptions' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.refresh' }))
  await waitFor(() => expect(screen.queryByText('12345678')).toBeNull())
  expect(screen.queryByRole('button', { name: 'desktopAgent.confirmPair' })).toBeNull()
  await screen.unmount()
})

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses semantic headline type for the pairing code in $family/$mode', async ({ family, mode }) => {
    mockFamily = family; mockMode = mode
    const screen = await render(<DesktopAgentScreen port={port(true)} />)
    const pair = await screen.findByRole('button', { name: 'desktopAgent.pair' })
    await waitFor(() => expect(pair).not.toBeDisabled())
    await fireEvent.press(pair)
    const code = await screen.findByText('12345678')
    const colors = getColors(mode, family)
    expect(code).toHaveStyle({
      ...colors.design!.semantic.typography.headline,
      color: colors.text,
      letterSpacing: 4,
    })
    await screen.unmount()
  },
)
