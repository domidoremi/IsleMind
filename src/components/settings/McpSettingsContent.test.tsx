import { act, fireEvent, render } from '@testing-library/react-native'
import { useLayoutEffect } from 'react'
import { McpSettingsContent } from './McpSettingsContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import { SettingsSectionContext, type SettingsTaskNavigation } from './SettingsSection'
import { McpCatalogConflictError } from '@/modules/integrations/mcpCatalogPolicy'
import { EMPTY_APP_TOAST_QUEUE, enqueueAppToast, type AppFeedbackOptions } from '@/components/ui/appFeedbackState'
import { useNavigationLeave } from '@/presentation/app-shell/AppNavigationContext'
const mockUpsert = jest.fn()
const mockRemove = jest.fn()
let mockServers: any[] = []
let mockPresets: any[] = []
let mockTarget: string | undefined = 'mcp-add'
let mockEnabled = true
let mockButtonPresses: Record<string, () => void> = {}
let mockLeaveDraft: ReturnType<typeof useNavigationLeave>
const mockDestination = jest.fn()
const mockDispatch = jest.fn()
const mockPreventRemove = jest.fn()
const mockRefreshManifest = jest.fn()
const mockToast = jest.fn()
const mockConfirm = jest.fn()
const mockNotice = jest.fn()
const mockList = jest.fn(async (_options?: unknown) => mockServers)
let mockFocused = true
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: mockDispatch }),
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (...args: unknown[]) => mockPreventRemove(...args) }))
jest.mock('@/bootstrap/mcpCatalog', () => ({ listMcpServersForSettings: (...args: unknown[]) => mockList(...args), refreshMcpManifest: (...args: unknown[]) => mockRefreshManifest(...args), upsertMcpServer: (...args: unknown[]) => mockUpsert(...args), removeMcpServer: (...args: unknown[]) => mockRemove(...args) }))
jest.mock('@/modules/integrations', () => ({ listMcpRemotePresets: () => mockPresets, normalizeMcpServerUrl: ({ url }: { url: string }) => url, McpCatalogConflictError: require('@/modules/integrations/mcpCatalogPolicy').McpCatalogConflictError }))
jest.mock('@/bootstrap/pluginManifest', () => ({ createPluginManifestFromMcpServer: () => ({ mcp: [], permissions: [], requiredCapabilities: [], review: { state: 'pending' } }), validatePluginManifest: () => ({ ok: true, errors: [], warnings: [] }) }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ settings: { mcpEnabled: mockEnabled }, updateSettings: jest.fn() }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: any) => key === 'settingsSubsystem.remoteSummary' ? `remote: ${values.enabled} enabled, ${values.disabled} disabled` : key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('./SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('./SettingsSection', () => ({ ...jest.requireActual('./SettingsSection'), useSettingsTarget: () => mockTarget, SettingsSection: ({ children }: any) => children }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable: MockPressable, Text, TextInput } = require('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: (props: any) => {
    if (props.accessibilityLabel) mockButtonPresses[props.accessibilityLabel] = props.onPress
    return <MockPressable {...props} />
  }, IsleChip: Text,
    IsleToggle: ({ title, active, onPress, disabled }: any) => {
      mockButtonPresses[title] = onPress
      return <MockPressable disabled={disabled} accessibilityRole="switch" accessibilityLabel={title} accessibilityState={{ checked: active, disabled }} onPress={onPress}><Text>{title}</Text></MockPressable>
    }, IsleListItem: ({ trailing }: any) => trailing ?? null,
    IsleButton: ({ label, ...props }: any) => {
      mockButtonPresses[label] = props.onPress
      return <MockPressable testID={`mcp-button-${label}`} {...props} accessibilityLabel={props.accessibilityLabel ?? label}><Text>{label}</Text></MockPressable>
    },
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} />,
    useIsleDialog: () => ({ toast: mockToast, confirm: mockConfirm, notice: mockNotice }),
  }
})

it('filters by public host, keeps the query on return, and keeps a clean configuration return in the same connection', async () => {
  mockTarget = undefined
  mockServers = [{ ...remoteServer(), url: 'https://example.invalid/private-path?key=synthetic-private' }]
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('mcp-search'), 'synthetic-private')
  expect(screen.queryByLabelText('Example MCP')).toBeNull()
  expect(screen.getByText('capabilityExperience.noResults')).toBeTruthy()
  expect(screen.queryByText('settingsUx.noRemoteTools')).toBeNull()
  await fireEvent.changeText(screen.getByTestId('mcp-search'), 'example.invalid')
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  expect(screen.queryByText(mockServers[0].url)).toBeNull()
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByTestId('mcp-server-detail-remote')).toBeTruthy()
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByTestId('mcp-search').props.value).toBe('example.invalid')
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('exposes busy tool approvals as disabled and keeps their captured state until persistence completes', async () => {
  mockTarget = undefined
  const tool = { name: 'selected', enabled: false }
  const original = { ...remoteServer(), tools: [tool], approvedToolNames: [] }
  mockServers = [original]
  const write = deferred<any>()
  mockUpsert.mockReturnValueOnce(write.promise)
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByRole('switch', { name: 'selected' }))
  expect(screen.getByRole('switch', { name: 'selected' })).toBeDisabled()
  expect(screen.getByRole('switch', { name: 'selected' }).props.accessibilityState.checked).toBe(false)
  await fireEvent.press(screen.getByRole('switch', { name: 'selected' }))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await act(() => { mockServers = [{ ...original, tools: [{ ...tool, enabled: true }], approvedToolNames: ['selected'] }]; write.resolve(mockServers[0]) })
  expect(screen.getByRole('switch', { name: 'selected' })).toBeEnabled()
  expect(screen.getByRole('switch', { name: 'selected' }).props.accessibilityState.checked).toBe(true)
})

type McpDetailAction = 'refresh' | 'server toggle' | 'tool toggle' | 'delete'
function captureMcpDetailAction(action: McpDetailAction): () => void {
  if (action === 'tool toggle') return mockButtonPresses['selected']
  return mockButtonPresses[action === 'refresh' ? 'settingsSubsystem.refreshManifest' : action === 'server toggle' ? 'mcp.disableServer' : 'common.delete']
}
function prepareMcpDetailServers() {
  mockTarget = undefined
  const original = { ...remoteServer(), tools: [{ name: 'selected', enabled: false }] }
  const other = { ...original, id: 'other', name: 'Other MCP', url: 'https://other.invalid/mcp' }
  mockServers = [original, other]
  mockUpsert.mockImplementation(async server => {
    mockServers = mockServers.map(item => item.id === server.id ? server : item)
    return server
  })
  mockRefreshManifest.mockImplementation(async server => {
    const next = { ...server, status: 'connected' }
    mockServers = mockServers.map(item => item.id === server.id ? next : item)
    return next
  })
  mockRemove.mockImplementation(async id => {
    mockServers = mockServers.filter(item => item.id !== id)
    return true
  })
  mockConfirm.mockResolvedValue(true)
  return { original, other }
}

it.each(['server toggle', 'tool toggle', 'delete'] as const)('keeps the committed MCP %s visible when catalog readback fails and retries only the read', async action => {
  const { original } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  mockList.mockRejectedValueOnce(new Error('catalog temporarily unavailable'))
  await act(() => captureMcpDetailAction(action)())
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  const saved = mockServers.find(server => server.id === original.id)
  if (action === 'server toggle') {
    expect(saved.enabled).toBe(false)
    expect(screen.getByLabelText('mcp.enableServer')).toBeTruthy()
    expect(screen.queryByLabelText('mcp.disableServer')).toBeNull()
  } else if (action === 'tool toggle') {
    expect(saved.approvedToolNames).toEqual(['selected'])
    expect(screen.getByRole('switch', { name: 'selected' }).props.accessibilityState.checked).toBe(true)
  } else {
    expect(saved).toBeUndefined()
    expect(screen.queryByLabelText(original.name)).toBeNull()
    expect(screen.getByLabelText('Other MCP')).toBeTruthy()
  }
  expect(mockUpsert).toHaveBeenCalledTimes(action === 'delete' ? 0 : 1)
  expect(mockRemove).toHaveBeenCalledTimes(action === 'delete' ? 1 : 0)
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(mockUpsert).toHaveBeenCalledTimes(action === 'delete' ? 0 : 1)
  expect(mockRemove).toHaveBeenCalledTimes(action === 'delete' ? 1 : 0)
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('keeps a new MCP connection detail open when a committed removal finishes its catalog readback', async () => {
  const { original, other } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  const read = deferred<any[]>()
  mockList.mockReturnValueOnce(read.promise)
  try {
    await act(() => captureMcpDetailAction('delete')())
    expect(mockRemove).toHaveBeenCalledTimes(1)
    expect(mockServers).toEqual([other])
    expect(screen.queryByTestId(`mcp-server-detail-${original.id}`)).toBeNull()
    await fireEvent.press(screen.getByLabelText(other.name))
    expect(screen.getByTestId(`mcp-server-detail-${other.id}`)).toBeTruthy()
    expect(screen.getByLabelText('mcp.refreshing')).toBeDisabled()
    await fireEvent.press(screen.getByLabelText('mcp.refreshing'))
    expect(mockRefreshManifest).not.toHaveBeenCalled()
    await act(async () => { read.resolve(mockServers); await read.promise })
    expect(screen.getByTestId(`mcp-server-detail-${other.id}`)).toBeTruthy()
    expect(screen.getByLabelText('settingsSubsystem.refreshManifest')).toBeEnabled()
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted', message: original.name }))
  } finally { read.resolve(mockServers) }
})

it('keeps the MCP connection and does not report deletion when the catalog declines removal', async () => {
  const { original } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  mockRemove.mockResolvedValueOnce(false)
  mockList.mockRejectedValueOnce(new Error('catalog temporarily unavailable'))
  await act(() => captureMcpDetailAction('delete')())
  expect(mockServers).toContain(original)
  expect(screen.getByTestId(`mcp-server-detail-${original.id}`)).toBeTruthy()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted' }))
  expect(screen.getByLabelText('common.delete')).toBeEnabled()
})

it.each((['refresh', 'server toggle', 'tool toggle', 'delete'] as const).flatMap(action => [false, true].map(sameServer => ({ action, sameServer }))))(
  'retires retained MCP detail $action on a new connection visit (same server: $sameServer)', async ({ action, sameServer }) => {
    const { original, other } = prepareMcpDetailServers()
    const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
    await fireEvent.press(screen.getByLabelText(original.name))
    const retained = captureMcpDetailAction(action)
    await fireEvent.press(screen.getByLabelText('common.back'))
    const current = sameServer ? original : other
    await fireEvent.press(screen.getByLabelText(current.name))
    const reads = mockList.mock.calls.length
    await act(async () => { retained(); await Promise.resolve() })
    expect(mockRefreshManifest).not.toHaveBeenCalled()
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(mockNotice).not.toHaveBeenCalled()
    expect(mockList).toHaveBeenCalledTimes(reads)
    expect(screen.getByTestId(`mcp-server-detail-${current.id}`)).toBeTruthy()
    await act(async () => { captureMcpDetailAction(action)(); await Promise.resolve() })
    expect(mockRefreshManifest).toHaveBeenCalledTimes(action === 'refresh' ? 1 : 0)
    expect(mockUpsert).toHaveBeenCalledTimes(action === 'server toggle' || action === 'tool toggle' ? 1 : 0)
    expect(mockRemove).toHaveBeenCalledTimes(action === 'delete' ? 1 : 0)
    expect(mockConfirm).toHaveBeenCalledTimes(action === 'delete' ? 1 : 0)
    if (action === 'refresh') expect(mockRefreshManifest).toHaveBeenCalledWith(current, { signal: expect.any(AbortSignal) })
    if (action === 'server toggle') expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: current.id, enabled: false }), { expectedServer: current, signal: expect.any(AbortSignal) })
    if (action === 'tool toggle') expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: current.id, approvedToolNames: ['selected'], tools: [{ name: 'selected', enabled: true }] }), { expectedServer: current, signal: expect.any(AbortSignal) })
    if (action === 'delete') expect(mockRemove).toHaveBeenCalledWith(current.id, { expectedServer: current, signal: expect.any(AbortSignal) })
    await screen.unmount()
  },
)

it.each([false, true].flatMap(sameServer => [false, true].map(editing => ({ sameServer, editing }))))(
  'retires a retained MCP configuration control on a new visit (same server: $sameServer, editing: $editing)', async ({ sameServer, editing }) => {
    const { original, other } = prepareMcpDetailServers()
    const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
    await fireEvent.press(screen.getByLabelText(original.name))
    const retainedConfigure = mockButtonPresses['settingsSubsystem.configuration']
    await fireEvent.press(screen.getByLabelText('common.back'))
    const current = sameServer ? original : other
    await fireEvent.press(screen.getByLabelText(current.name))
    if (editing) {
      await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
      await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Current draft')
      await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://current.invalid/configuration')
    }
    const reads = mockList.mock.calls.length
    await act(() => retainedConfigure())
    if (editing) {
      expect(screen.getByLabelText('mcp.name')).toHaveProp('value', 'Current draft')
      expect(screen.getByLabelText('mcp.url')).toHaveProp('value', 'https://current.invalid/configuration')
    } else {
      expect(screen.queryByTestId(`mcp-server-detail-${current.id}`)).toBeTruthy()
      expect(screen.queryByLabelText('mcp.name')).toBeNull()
      await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
      expect(screen.getByLabelText('mcp.url')).toHaveProp('value', current.url)
      await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Current configuration')
    }
    expect(mockList).toHaveBeenCalledTimes(reads)
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(mockRefreshManifest).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: current.id,
      name: editing ? 'Current draft' : 'Current configuration',
      url: editing ? 'https://current.invalid/configuration' : current.url,
    }), { expectedServer: current, signal: expect.any(AbortSignal) })
    expect(screen.getByTestId(`mcp-server-detail-${current.id}`)).toBeTruthy()
    await screen.unmount()
  },
)

it('rejects a retained MCP configuration control in the replacement layout', async () => {
  const { original, other } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /><McpDetailCommitProbe /></SettingsEditBoundary>)
  const selectOther = mockButtonPresses[other.name]
  await fireEvent.press(screen.getByLabelText(original.name))
  const retainedConfigure = mockButtonPresses['settingsSubsystem.configuration']
  let committed = false
  const onCommit = () => { committed = true; retainedConfigure() }
  await act(async () => {
    selectOther()
    await screen.rerender(<SettingsEditBoundary><McpSettingsContent /><McpDetailCommitProbe onCommit={onCommit} /></SettingsEditBoundary>)
  })
  expect(committed).toBe(true)
  expect(screen.queryByTestId(`mcp-server-detail-${other.id}`)).toBeTruthy()
  expect(screen.queryByLabelText('mcp.name')).toBeNull()
  expect(mockUpsert).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  expect(screen.getByLabelText('mcp.url')).toHaveProp('value', other.url)
  await screen.unmount()
})

it('blocks MCP configuration before the first pending mutation renders', async () => {
  const { original } = prepareMcpDetailServers()
  const write = deferred<void>()
  mockUpsert.mockImplementationOnce(async server => {
    await write.promise
    mockServers = mockServers.map(item => item.id === server.id ? server : item)
    return server
  })
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  const toggle = captureMcpDetailAction('server toggle')
  const configure = mockButtonPresses['settingsSubsystem.configuration']
  try {
    await act(() => { toggle(); configure() })
    expect(screen.queryByTestId(`mcp-server-detail-${original.id}`)).toBeTruthy()
    expect(screen.queryByLabelText('mcp.name')).toBeNull()
    expect(screen.getByLabelText('settingsSubsystem.configuration')).toBeDisabled()
    expect(mockUpsert).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { write.resolve(undefined); await write.promise })
  }
  expect(screen.getByLabelText('settingsSubsystem.configuration')).toBeEnabled()
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  expect(screen.getByLabelText('mcp.url')).toHaveProp('value', original.url)
  await screen.unmount()
})

it('opens the current MCP snapshot from a retained configuration control in the same detail view', async () => {
  const { original } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  const configure = mockButtonPresses['settingsSubsystem.configuration']
  await fireEvent.press(screen.getByLabelText('mcp.disableServer'))
  const current = mockServers.find(server => server.id === original.id)
  expect(current.enabled).toBe(false)
  await act(() => configure())
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Draft after toggle')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ id: original.id, name: 'Draft after toggle', enabled: false }), { expectedServer: current, signal: expect.any(AbortSignal) })
  expect(mockServers.find(server => server.id === original.id)?.enabled).toBe(false)
  await screen.unmount()
})

it('keeps built-in MCP details read-only without suppressing their explicit refresh', async () => {
  const { original } = prepareMcpDetailServers()
  const builtIn = { ...original, id: 'islemind-builtins', name: 'Built-in tools' }
  mockServers = [builtIn]
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  expect(screen.queryByTestId('mcp-search')).toBeNull()
  expect(screen.getByText('settingsUx.noRemoteTools')).toBeTruthy()
  await fireEvent.press(screen.getByTestId('settings-task-mcp-builtins'))
  expect(screen.queryByLabelText('settingsSubsystem.configuration')).toBeNull()
  expect(screen.getByRole('switch', { name: 'selected' })).toBeDisabled()
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.refreshManifest'))
  expect(mockRefreshManifest).toHaveBeenCalledWith(builtIn, { signal: expect.any(AbortSignal) })
  expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.connected' }))
  expect(mockUpsert).not.toHaveBeenCalled()
  await screen.unmount()
})

function McpDetailCommitProbe({ onCommit }: { onCommit?: () => void }) {
  useLayoutEffect(() => { onCommit?.() }, [onCommit])
  return null
}

it.each(['refresh', 'server toggle', 'tool toggle', 'delete'] as const)(
  'uses the current MCP snapshot from a retained %s control in the same detail view', async action => {
    const { original } = prepareMcpDetailServers()
    const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
    await fireEvent.press(screen.getByLabelText(original.name))
    const retained = captureMcpDetailAction(action)
    await fireEvent.press(screen.getByLabelText('settingsSubsystem.refreshManifest'))
    const current = mockServers.find(server => server.id === original.id)
    expect(current.status).toBe('connected')
    expect(current).not.toBe(original)

    await act(() => retained())
    if (action === 'refresh') expect(mockRefreshManifest).toHaveBeenLastCalledWith(current, { signal: expect.any(AbortSignal) })
    if (action === 'server toggle' || action === 'tool toggle') {
      expect(mockUpsert).toHaveBeenLastCalledWith(expect.anything(), { expectedServer: current, signal: expect.any(AbortSignal) })
    }
    if (action === 'delete') expect(mockRemove).toHaveBeenCalledWith(current.id, { expectedServer: current, signal: expect.any(AbortSignal) })
    await screen.unmount()
  },
)

it('toggles the current MCP approval from a retained tool control in the same detail view', async () => {
  const { original } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  const retainedToggle = captureMcpDetailAction('tool toggle')
  await fireEvent.press(screen.getByRole('switch', { name: 'selected' }))
  const current = mockServers.find(server => server.id === original.id)
  expect(current.approvedToolNames).toEqual(['selected'])
  expect(current.tools[0].enabled).toBe(true)

  await act(() => retainedToggle())
  expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
    approvedToolNames: [], tools: [{ name: 'selected', enabled: false }],
  }), { expectedServer: current, signal: expect.any(AbortSignal) })
  expect(screen.getByRole('switch', { name: 'selected' }).props.accessibilityState.checked).toBe(false)
  await screen.unmount()
})

it('retires a retained MCP tool control when refresh removes that tool', async () => {
  const { original } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByLabelText(original.name))
  const retainedToggle = captureMcpDetailAction('tool toggle')
  mockRefreshManifest.mockImplementationOnce(async server => {
    const next = { ...server, status: 'connected', tools: [] }
    mockServers = mockServers.map(item => item.id === server.id ? next : item)
    return next
  })
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.refreshManifest'))
  expect(screen.queryByRole('switch', { name: 'selected' })).toBeNull()
  const reads = mockList.mock.calls.length

  await act(() => retainedToggle())
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockList).toHaveBeenCalledTimes(reads)
  expect(mockServers.find(server => server.id === original.id)?.approvedToolNames).toEqual([])
  await screen.unmount()
})

it('rejects a retired MCP action in the replacement layout', async () => {
  const { original, other } = prepareMcpDetailServers()
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /><McpDetailCommitProbe /></SettingsEditBoundary>)
  const selectOther = mockButtonPresses[other.name]
  await fireEvent.press(screen.getByLabelText(original.name))
  const retainedToggle = captureMcpDetailAction('server toggle')
  let committed = false
  const onCommit = () => { committed = true; retainedToggle() }
  await act(async () => {
    selectOther()
    await screen.rerender(<SettingsEditBoundary><McpSettingsContent /><McpDetailCommitProbe onCommit={onCommit} /></SettingsEditBoundary>)
  })
  expect(committed).toBe(true)
  expect(screen.getByTestId(`mcp-server-detail-${other.id}`)).toBeTruthy()
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByLabelText('mcp.disableServer'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: other.id, enabled: false }), { expectedServer: other, signal: expect.any(AbortSignal) })
  await screen.unmount()
})

it('keeps an admitted MCP toggle locked through replacement of its detail view', async () => {
  const { original, other } = prepareMcpDetailServers()
  const write = deferred<void>()
  mockUpsert.mockImplementationOnce(async server => {
    await write.promise
    mockServers = mockServers.map(item => item.id === server.id ? server : item)
    return server
  })
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  const selectOther = mockButtonPresses[other.name]
  await fireEvent.press(screen.getByLabelText(original.name))
  await fireEvent.press(screen.getByLabelText('mcp.disableServer'))
  const signal = mockUpsert.mock.calls[0][1].signal
  await act(() => selectOther())
  expect(screen.getByTestId(`mcp-server-detail-${other.id}`)).toBeTruthy()
  expect(screen.getByLabelText('mcp.disableServer')).toBeDisabled()
  expect(signal.aborted).toBe(false)
  await act(() => captureMcpDetailAction('server toggle')())
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await act(async () => { write.resolve(undefined); await write.promise })
  expect(mockServers.find(server => server.id === original.id)?.enabled).toBe(false)
  expect(mockServers.find(server => server.id === other.id)?.enabled).toBe(true)
  expect(signal.aborted).toBe(false)
  expect(screen.getByLabelText('mcp.disableServer')).toBeEnabled()
  await fireEvent.press(screen.getByLabelText('mcp.disableServer'))
  expect(mockUpsert).toHaveBeenCalledTimes(2)
  expect(mockServers.find(server => server.id === other.id)?.enabled).toBe(false)
  await screen.unmount()
})

beforeEach(() => { mockServers = []; mockPresets = []; mockTarget = 'mcp-add'; mockEnabled = true; mockFocused = true; mockButtonPresses = {}; jest.clearAllMocks(); mockToast.mockReset(); mockList.mockReset().mockImplementation(async () => mockServers); mockConfirm.mockReset().mockResolvedValue(false) })

function LiveMcpNavigationProbe() { mockLeaveDraft = useNavigationLeave(); return null }

it.each((['server toggle', 'tool toggle', 'refresh'] as const).flatMap(action =>
  (['success', 'failure'] as const).map(outcome => ({ action, outcome })),
))('blocks same-batch global navigation during MCP $action until $outcome settles', async ({ action, outcome }) => {
  const { original } = prepareMcpDetailServers()
  const write = deferred<Error | undefined>()
  const persist = jest.fn(async (server: typeof original) => {
    const failure = await write.promise
    if (failure) throw failure
    const saved = action === 'refresh' ? { ...server, status: 'connected' } : server
    mockServers = mockServers.map(item => item.id === saved.id ? saved : item)
    return saved
  })
  if (action === 'refresh') mockRefreshManifest.mockImplementationOnce(persist)
  else mockUpsert.mockImplementationOnce(persist)
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /><LiveMcpNavigationProbe /></SettingsEditBoundary>)
  try {
    await fireEvent.press(screen.getByLabelText(original.name))
    await act(() => {
      captureMcpDetailAction(action)()
      expect(persist).toHaveBeenCalledTimes(1)
      void mockLeaveDraft(mockDestination)
      expect(mockDestination).not.toHaveBeenCalled()
    })
    await act(async () => { await mockLeaveDraft(mockDestination) })
    expect(mockDestination).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    await act(() => write.resolve(outcome === 'failure' ? new Error('Synthetic MCP operation failure') : undefined))
    expect(persist).toHaveBeenCalledTimes(1)
    expect(mockDestination).not.toHaveBeenCalled()
    await act(async () => { await mockLeaveDraft(mockDestination) })
    expect(mockDestination).toHaveBeenCalledTimes(1)
    expect(mockConfirm).not.toHaveBeenCalled()
  } finally {
    await act(() => write.resolve(undefined))
    await screen.unmount()
  }
})

it.each(['success', 'failure'] as const)('keeps same-batch MCP Save and navigation separate until %s settles', async outcome => {
  const { screen } = await renderLiveMcpDraft()
  const write = deferred<Error | undefined>()
  mockUpsert.mockImplementationOnce(async server => {
    const failure = await write.promise
    if (failure) throw failure
    mockServers = [server]
    return server
  })
  try {
    await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Reviewed MCP')
    await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://reviewed.invalid/mcp')
    await act(() => {
      mockButtonPresses['settingsWorkspace.save']()
      requestLiveMcpAction('cancel')
      requestLiveMcpAction('global navigation')
      requestLiveMcpAction('route removal')
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      expect(mockConfirm).not.toHaveBeenCalled()
      expect(mockDestination).not.toHaveBeenCalled()
      expect(mockDispatch).not.toHaveBeenCalled()
    })
    await act(() => write.resolve(outcome === 'failure' ? new Error('Synthetic MCP save failure') : undefined))
    expect(mockDestination).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
    if (outcome === 'failure') expect(screen.getByLabelText('mcp.name')).toHaveProp('value', 'Reviewed MCP')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { await mockLeaveDraft(mockDestination) })
    expect(mockConfirm).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0)
    expect(mockDestination).toHaveBeenCalledTimes(1)
    expect(mockUpsert).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => write.resolve(undefined))
    await screen.unmount()
  }
})

type LiveMcpAction = 'cancel' | 'workspace back' | 'global navigation' | 'route removal'
const liveMcpActions: LiveMcpAction[] = ['cancel', 'workspace back', 'global navigation', 'route removal']
function requestLiveMcpAction(action: LiveMcpAction) {
  if (action === 'cancel') mockButtonPresses['settingsWorkspace.cancel']()
  else if (action === 'workspace back') mockButtonPresses['common.back']()
  else if (action === 'global navigation') void mockLeaveDraft(mockDestination)
  else {
    const [, remove] = mockPreventRemove.mock.calls.at(-1)!
    remove({ data: { action: { type: 'GO_BACK' } } })
  }
}
async function renderLiveMcpDraft(editing = false) {
  const original = { ...remoteServer(), status: 'connected', tools: [{ name: 'previous-tool', enabled: true }], approvedToolNames: ['previous-tool'] }
  mockUpsert.mockImplementation(async value => { mockServers = [value]; return value })
  if (editing) { mockTarget = undefined; mockServers = [original] }
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /><LiveMcpNavigationProbe /></SettingsEditBoundary>)
  if (editing) {
    await fireEvent.press(screen.getByLabelText(original.name))
    await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  }
  return { screen, original }
}

it.each(liveMcpActions.flatMap(action => [false, true].map(editing => ({ action, editing }))))(
  'protects the first live MCP draft before same-batch $action (editing: $editing)', async ({ action, editing }) => {
    const { screen } = await renderLiveMcpDraft(editing)
    const label = editing ? 'mcp.url' : 'mcp.name'
    const value = editing ? 'https://latest.invalid/mcp' : 'Latest name'
    await act(async () => {
      screen.getByLabelText(label).props.onChangeText(value)
      requestLiveMcpAction(action)
      await Promise.resolve()
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockDestination).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(screen.getByLabelText(label)).toHaveProp('value', value)
    expect(mockUpsert).not.toHaveBeenCalled()
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { requestLiveMcpAction(action); await Promise.resolve() })
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(screen.queryByLabelText(label)).toBeNull()
    expect(mockDestination).toHaveBeenCalledTimes(action === 'global navigation' ? 1 : 0)
    expect(mockDispatch).toHaveBeenCalledTimes(action === 'route removal' ? 1 : 0)
    await screen.unmount()
  },
)

it.each(liveMcpActions.flatMap(action => [false, true].map(restored => ({ action, restored }))))(
  'rejects stale live MCP draft $action consent after same-batch input (restored: $restored)', async ({ action, restored }) => {
    const { screen } = await renderLiveMcpDraft(true)
    await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://reviewed.invalid/mcp')
    const approval = deferred<boolean>()
    mockConfirm.mockReturnValueOnce(approval.promise)
    await act(async () => { requestLiveMcpAction(action) })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await act(async () => {
      const field = screen.getByLabelText('mcp.url')
      field.props.onChangeText('https://newer.invalid/mcp')
      if (restored) field.props.onChangeText('https://reviewed.invalid/mcp')
      approval.resolve(true)
      await approval.promise
    })
    expect(mockDestination).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(screen.getByLabelText('mcp.url')).toHaveProp('value', restored ? 'https://reviewed.invalid/mcp' : 'https://newer.invalid/mcp')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { requestLiveMcpAction(action); await Promise.resolve() })
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(screen.queryByLabelText('mcp.url')).toBeNull()
    await screen.unmount()
  },
)

it.each([false, true])('saves the latest live MCP draft fields from one batch (editing: %s)', async editing => {
  const { screen, original } = await renderLiveMcpDraft(editing)
  await act(async () => {
    screen.getByLabelText('mcp.name').props.onChangeText('  Latest MCP  ')
    screen.getByLabelText('mcp.url').props.onChangeText('https://latest.invalid/mcp')
    mockButtonPresses['settingsWorkspace.save']()
    await Promise.resolve()
  })
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'Latest MCP', url: 'https://latest.invalid/mcp',
    status: 'disconnected', tools: [], resources: [], prompts: [], approvedToolNames: [],
    ...(editing ? { id: original.id, createdAt: original.createdAt } : {}),
  }), { expectedServer: editing ? original : null, signal: expect.any(AbortSignal) })
  expect(screen.queryByLabelText('mcp.name')).toBeNull()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: editing ? 'settingsWorkspace.saved' : 'mcp.added' }))
  await act(async () => { void mockLeaveDraft(mockDestination); await Promise.resolve() })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockDestination).toHaveBeenCalledTimes(1)
  expect(mockRefreshManifest).not.toHaveBeenCalled()
  await screen.unmount()
})

async function reopenMcpDraft(screen: Awaited<ReturnType<typeof render>>, editing: boolean) {
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
  if (editing) await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  else await fireEvent.press(screen.getByTestId('settings-task-mcp-add'))
}

it.each([false, true])('does not let a retained save submit a reopened MCP draft (editing: %s)', async editing => {
  const { screen } = await renderLiveMcpDraft(editing)
  const retainedSave = mockButtonPresses['settingsWorkspace.save']
  await reopenMcpDraft(screen, editing)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Current visit')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://current.invalid/mcp')
  await act(async () => { retainedSave(); await Promise.resolve() })
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(screen.getByLabelText('mcp.name')).toHaveProp('value', 'Current visit')
  expect(screen.getByLabelText('mcp.url')).toHaveProp('value', 'https://current.invalid/mcp')
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'Current visit', url: 'https://current.invalid/mcp' }), expect.any(Object))
  await screen.unmount()
})

it.each([false, true].flatMap(editing => ['mcp.name', 'mcp.url'].map(label => ({ editing, label }))))(
  'does not let a retained $label input replace a reopened MCP draft (editing: $editing)', async ({ editing, label }) => {
    const { screen } = await renderLiveMcpDraft(editing)
    const retainedInput = screen.getByLabelText(label).props.onChangeText
    await reopenMcpDraft(screen, editing)
    const current = label === 'mcp.name' ? 'Current visit' : 'https://current.invalid/mcp'
    await fireEvent.changeText(screen.getByLabelText(label), current)
    await act(() => retainedInput(label === 'mcp.name' ? 'Previous visit' : 'https://previous.invalid/mcp'))
    expect(screen.getByLabelText(label)).toHaveProp('value', current)
    await fireEvent.changeText(screen.getByLabelText(label), `${current}-latest`)
    expect(screen.getByLabelText(label)).toHaveProp('value', `${current}-latest`)
    expect(mockUpsert).not.toHaveBeenCalled()
    await screen.unmount()
  },
)

it.each([false, true])('does not let a retained cancel discard a reopened MCP draft (editing: %s)', async editing => {
  const { screen } = await renderLiveMcpDraft(editing)
  const retainedCancel = mockButtonPresses['settingsWorkspace.cancel']
  await reopenMcpDraft(screen, editing)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Current visit')
  mockConfirm.mockResolvedValue(true)
  await act(async () => { retainedCancel(); await Promise.resolve() })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(screen.getByLabelText('mcp.name')).toHaveProp('value', 'Current visit')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(screen.queryByLabelText('mcp.name')).toBeNull()
  expect(mockUpsert).not.toHaveBeenCalled()
  await screen.unmount()
})

it.each([false, true])('does not let a retained conflict reload discard a reopened MCP draft (editing: %s)', async editing => {
  const { screen, original } = await renderLiveMcpDraft(editing)
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://reviewed.invalid/mcp')
  mockUpsert.mockRejectedValueOnce(new McpCatalogConflictError(original.id))
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  const retainedReload = mockButtonPresses['settingsWorkspace.reload']
  mockConfirm.mockResolvedValueOnce(true)
  await reopenMcpDraft(screen, editing)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Current visit')
  const reads = mockList.mock.calls.length
  mockConfirm.mockClear().mockResolvedValue(true)
  await act(async () => { retainedReload(); await Promise.resolve() })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockList).toHaveBeenCalledTimes(reads)
  expect(screen.getByLabelText('mcp.name')).toHaveProp('value', 'Current visit')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.reload'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  if (editing) expect(screen.getByLabelText('mcp.name')).toHaveProp('value', original.name)
  else expect(screen.queryByLabelText('mcp.name')).toBeNull()
  await screen.unmount()
})

it.each([false, true].flatMap(editing => ['mcp.name', 'mcp.url'].flatMap(label => [false, true].map(restored => ({ editing, label, restored })))))(
  'keeps a newer live MCP draft after an earlier save (editing: $editing, field: $label, restored: $restored)', async ({ editing, label, restored }) => {
    const { screen } = await renderLiveMcpDraft(editing)
    await fireEvent.changeText(screen.getByLabelText('mcp.name'), ' Reviewed MCP ')
    await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://reviewed.invalid/mcp')
    const write = deferred<any>()
    mockUpsert.mockReturnValueOnce(write.promise)
    await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    const saved = { ...mockUpsert.mock.calls[0][0], updatedAt: 456 }
    const baseline = label === 'mcp.name' ? ' Reviewed MCP ' : 'https://reviewed.invalid/mcp'
    const latest = label === 'mcp.name' ? 'Newer MCP' : 'https://newer.invalid/mcp'
    await act(async () => {
      const field = screen.getByLabelText(label)
      field.props.onChangeText(latest)
      if (restored) field.props.onChangeText(baseline)
      mockServers = [saved]
      write.resolve(saved)
      await write.promise
    })
    expect(screen.getByLabelText(label)).toHaveProp('value', restored ? baseline : latest)
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/^(settingsWorkspace.saved|mcp.added)$/) }))
    expect(mockRefreshManifest).not.toHaveBeenCalled()
    await act(async () => { void mockLeaveDraft(mockDestination); await Promise.resolve() })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockDestination).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
    expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ id: saved.id,
      name: label === 'mcp.name' && !restored ? 'Newer MCP' : 'Reviewed MCP',
      url: label === 'mcp.url' && !restored ? 'https://newer.invalid/mcp' : 'https://reviewed.invalid/mcp',
    }), { expectedServer: saved, signal: expect.any(AbortSignal) })
    await screen.unmount()
  },
)

it.each(['mcp.name', 'mcp.url'])('reviews the first live MCP draft in %s before conflict reload and releases a restored baseline', async label => {
  const { screen, original } = await renderLiveMcpDraft(true)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Conflicted MCP')
  mockUpsert.mockRejectedValueOnce(new McpCatalogConflictError(original.id))
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), original.name)
  const baseline = screen.getByLabelText(label).props.value
  const reads = mockList.mock.calls.length
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText(label === 'mcp.name' ? 'New input' : 'https://newer.invalid/mcp')
    mockButtonPresses['settingsWorkspace.reload']()
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockList).toHaveBeenCalledTimes(reads)
  mockConfirm.mockClear()
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText(baseline)
    mockButtonPresses['settingsWorkspace.reload']()
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  expect(screen.getByLabelText(label)).toHaveProp('value', baseline)
  await screen.unmount()
})

it('shows only the current URL or save error in the form and queues only the successful retry', async () => {
  let feedback = EMPTY_APP_TOAST_QUEUE
  let id = 0
  mockToast.mockImplementation((options: AppFeedbackOptions) => {
    feedback = enqueueAppToast(feedback, { ...options, id: ++id, occurrences: 1 })
  })
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(screen.getByRole('alert')).toHaveTextContent('mcp.urlRequired')
  expect(feedback).toEqual(EMPTY_APP_TOAST_QUEUE)
  expect(mockUpsert).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'My server')
  expect(screen.getByRole('alert')).toHaveTextContent('mcp.urlRequired')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://example.invalid/mcp')
  expect(screen.queryByRole('alert')).toBeNull()
  mockUpsert.mockRejectedValueOnce(new Error('write failed'))
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(feedback).toEqual(EMPTY_APP_TOAST_QUEUE)
  expect(screen.getByLabelText('mcp.url').props.value).toBe('https://example.invalid/mcp')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), '')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(screen.getByRole('alert')).toHaveTextContent('mcp.urlRequired')
  expect(screen.queryByText('settingsWorkspace.saveFailed')).toBeNull()
  expect(feedback).toEqual(EMPTY_APP_TOAST_QUEUE)
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://example.invalid/mcp')
  mockUpsert.mockImplementationOnce(async value => value)
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(feedback.active?.title).toBe('mcp.added')
  expect(feedback.pending).toEqual([])
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([false, true])('limits URL warnings to the current form visit (editing: %s)', async editing => {
  const { screen } = await renderLiveMcpDraft(editing)
  if (editing) await fireEvent.changeText(screen.getByLabelText('mcp.url'), '')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(screen.getByRole('alert')).toHaveTextContent('mcp.urlRequired')
  if (editing) {
    await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
    expect(screen.getByRole('alert')).toHaveTextContent('mcp.urlRequired')
    mockConfirm.mockResolvedValueOnce(true)
  }
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.queryByText('mcp.urlRequired')).toBeNull()
  if (editing) await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  else await fireEvent.press(screen.getByTestId('settings-task-mcp-add'))
  expect(screen.getByLabelText('mcp.url')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(mockToast).not.toHaveBeenCalled()
  expect(mockUpsert).not.toHaveBeenCalled()
})

it('finds cached tools by name or description without refreshing or changing approval', async () => {
  mockTarget = undefined
  mockServers = [{ ...remoteServer(), tools: [
    { name: 'Read_Notes', description: 'Read saved notes', enabled: true },
    { name: 'write_note', description: '保存中文資料と日本語メモ', enabled: false },
    { name: 'list_folders', enabled: false },
  ], approvedToolNames: ['Read_Notes'] }]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  const reads = mockList.mock.calls.length
  const search = screen.getByTestId('mcp-tool-search')
  expect(search.props.accessibilityLabel).toBe('common.search · mcp.toolsTitle')
  expect(search.props.autoCapitalize).toBe('none')
  expect(search.props.autoCorrect).toBe(false)
  for (const query of ['  READ_NOTES  ', 'saved notes']) {
    await fireEvent.changeText(search, query)
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    expect(screen.getByRole('switch', { name: 'Read_Notes' }).props.accessibilityState.checked).toBe(true)
  }
  for (const query of ['中文資料', '日本語']) {
    await fireEvent.changeText(search, query)
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    expect(screen.getByRole('switch', { name: 'write_note' }).props.accessibilityState.checked).toBe(false)
  }
  await fireEvent.changeText(search, 'no matching cached tool')
  expect(screen.queryAllByRole('switch')).toHaveLength(0)
  expect(screen.getByText('capabilityExperience.noResults')).toBeTruthy()
  expect(screen.queryByText('mcp.noTools')).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.clear · mcp.toolsTitle'))
  expect(screen.getByTestId('mcp-tool-search').props.value).toBe('')
  expect(screen.getAllByRole('switch')).toHaveLength(3)
  expect(mockList).toHaveBeenCalledTimes(reads)
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockRemove).not.toHaveBeenCalled()
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('approves only a filtered tool and keeps approval when the search is cleared', async () => {
  mockTarget = undefined
  mockServers = [{ ...remoteServer(), tools: [
    { name: 'chosen', description: 'A selected local action', enabled: false },
    { name: 'unreviewed', enabled: true },
  ] }]
  mockUpsert.mockImplementation(async value => { mockServers = [value]; return value })
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.changeText(screen.getByTestId('mcp-tool-search'), 'selected local')
  await fireEvent.press(screen.getByRole('switch', { name: 'chosen' }))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ approvedToolNames: ['chosen'] }), {
    expectedServer: expect.objectContaining({ approvedToolNames: [] }), signal: expect.any(AbortSignal),
  })
  expect(screen.getByTestId('mcp-tool-search').props.value).toBe('selected local')
  expect(screen.queryByRole('switch', { name: 'unreviewed' })).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.clear · mcp.toolsTitle'))
  expect(screen.getByRole('switch', { name: 'chosen' }).props.accessibilityState.checked).toBe(true)
  expect(screen.getByRole('switch', { name: 'unreviewed' }).props.accessibilityState.checked).toBe(false)
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('keeps filtering available during an approval write and retains the query and approvals after failure', async () => {
  mockTarget = undefined
  const original = { ...remoteServer(), tools: [
    { name: 'chosen', description: 'selected action', enabled: false },
    { name: 'another', enabled: false },
  ] }
  mockServers = [original]
  let reject!: (reason: Error) => void
  mockUpsert.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.changeText(screen.getByTestId('mcp-tool-search'), 'selected action')
  await fireEvent.press(screen.getByRole('switch', { name: 'chosen' }))
  expect(screen.getByRole('switch', { name: 'chosen' })).toBeDisabled()
  await fireEvent.changeText(screen.getByTestId('mcp-tool-search'), 'another')
  expect(screen.queryByRole('switch', { name: 'chosen' })).toBeNull()
  expect(screen.getByRole('switch', { name: 'another' })).toBeDisabled()
  await fireEvent.press(screen.getByRole('switch', { name: 'another' }))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await act(() => reject(new Error('approval write failed')))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(screen.getByTestId('mcp-tool-search').props.value).toBe('another')
  expect(screen.getByRole('switch', { name: 'another' }).props.accessibilityState.checked).toBe(false)
  await fireEvent.changeText(screen.getByTestId('mcp-tool-search'), 'selected action')
  expect(screen.getByRole('switch', { name: 'chosen' }).props.accessibilityState.checked).toBe(false)
  mockUpsert.mockImplementation(async value => { mockServers = [value]; return value })
  await fireEvent.press(screen.getByRole('switch', { name: 'chosen' }))
  expect(mockUpsert).toHaveBeenCalledTimes(2)
  expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ approvedToolNames: ['chosen'] }), {
    expectedServer: original, signal: expect.any(AbortSignal),
  })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByTestId('mcp-tool-search').props.value).toBe('selected action')
  expect(screen.getByRole('switch', { name: 'chosen' }).props.accessibilityState.checked).toBe(true)
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('retains the tool query when folded but isolates it from another connection visit', async () => {
  mockTarget = undefined
  const tools = [{ name: 'chosen', enabled: false }, { name: 'another', enabled: false }]
  mockServers = [{ ...remoteServer(), tools }, { ...remoteServer(), id: 'other', name: 'Other MCP', tools }]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.changeText(screen.getByTestId('mcp-tool-search'), 'chosen')
  const disclosure = 'mcp.toolsTitle. mcp.toolsCollapsedDetail'
  await fireEvent.press(screen.getByLabelText(disclosure))
  expect(screen.queryByTestId('mcp-tool-search')).toBeNull()
  await fireEvent.press(screen.getByLabelText(disclosure))
  expect(screen.getByTestId('mcp-tool-search').props.value).toBe('chosen')
  expect(screen.queryByRole('switch', { name: 'another' })).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByLabelText('Other MCP'))
  expect(screen.getByTestId('mcp-tool-search').props.value).toBe('')
  expect(screen.getAllByRole('switch')).toHaveLength(2)
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('keeps a genuinely empty manifest distinct from a tool search with no matches', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  expect(screen.queryByTestId('mcp-tool-search')).toBeNull()
  expect(screen.getByText('capabilityExperience.noToolsYet')).toBeTruthy()
  expect(screen.queryByText('capabilityExperience.noResults')).toBeNull()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

function remoteServer() {
  return { id: 'remote', name: 'Example MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: true, status: 'disconnected', tools: [], resources: [], prompts: [], approvedToolNames: [], createdAt: 12 }
}
it('keeps a failed draft, prevents duplicate submit, and retries the same creation identity', async () => {
  let reject!: (reason: Error) => void
  mockUpsert.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  const screen = await render(<McpSettingsContent />)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Example')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://example.invalid/mcp')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.saving'))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await act(() => reject(new Error('write failed')))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(screen.getByLabelText('mcp.name').props.value).toBe('Example')
  const id = mockUpsert.mock.calls[0][0].id
  mockUpsert.mockImplementationOnce(async value => value)
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(mockUpsert.mock.calls[1][0].id).toBe(id)
  expect(screen.queryByLabelText('mcp.name')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})
it('preserves inputs after refused task exit; cancel requires an explicit discard', async () => {
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Unfinished')
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByLabelText('mcp.name').props.value).toBe('Unfinished')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
  expect(screen.getByLabelText('mcp.name').props.value).toBe('Unfinished')
  mockConfirm.mockResolvedValue(true)
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
  expect(screen.queryByLabelText('mcp.name')).toBeNull()
})

it('keeps a changed MCP endpoint when an older cancel prompt is accepted', async () => {
  const pending = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(pending.promise)
  const screen = await render(<SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Reviewed')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://reviewed.invalid/mcp')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://changed.invalid/mcp')
  await act(async () => { pending.resolve(true); await pending.promise })
  expect(screen.getByLabelText('mcp.url').props.value).toBe('https://changed.invalid/mcp')
  expect(mockUpsert).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.cancel'))
  expect(screen.queryByLabelText('mcp.url')).toBeNull()
})


it('waits for a successful catalog read before showing the empty state without search', async () => {
  mockTarget = undefined
  const initial = deferred<void>()
  mockList.mockImplementationOnce(async () => {
    await initial.promise
    throw new Error('read failed')
  })
  const screen = await render(<McpSettingsContent />)
  expect(screen.getByText('common.loading')).toBeTruthy()
  expect(screen.queryByText('settingsUx.noRemoteTools')).toBeNull()
  expect(screen.queryByTestId('mcp-search')).toBeNull()
  await act(async () => { initial.resolve() })
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(screen.queryByText('settingsUx.noRemoteTools')).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(screen.getByText('settingsUx.noRemoteTools')).toBeTruthy()
  expect(screen.queryByText('remote: 0 enabled, 0 disabled')).toBeNull()
  expect(screen.queryByText('settingsUx.configuredTools')).toBeNull()
  expect(screen.getByTestId('settings-task-mcp-add')).toBeEnabled()
  expect(screen.getByTestId('settings-task-mcp-presets')).toBeEnabled()
})

it('clears the filter when the last remote is removed, even if the next read fails', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.changeText(screen.getByTestId('mcp-search'), 'example')
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  mockConfirm.mockResolvedValueOnce(true)
  mockRemove.mockResolvedValueOnce(true)
  mockList.mockRejectedValueOnce(new Error('read failed'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(screen.queryByTestId('mcp-search')).toBeNull()
  expect(screen.queryByText('settingsUx.noRemoteTools')).toBeNull()
  mockServers = [{ ...remoteServer(), id: 'other', name: 'Other MCP', url: 'https://other.invalid/mcp' }]
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(screen.getByTestId('mcp-search').props.value).toBe('')
  expect(screen.getByLabelText('Other MCP')).toBeTruthy()
})

it('shows saved servers before setup and never treats opening the page as a connection request', async () => {
  mockTarget = undefined
  mockServers = [{ id: 'remote', name: 'Example MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: false, status: 'connected', tools: [], resources: [], prompts: [], approvedToolNames: [] }]
  const screen = await render(<McpSettingsContent />)
  expect(screen.getByText('Example MCP')).toBeTruthy()
  expect(screen.getByText('remote: 0 enabled, 1 disabled')).toBeTruthy()
  expect(screen.queryByLabelText('mcp.url')).toBeNull()
  expect(mockRefreshManifest).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  expect(screen.getByLabelText('mcp.enableServer')).toBeTruthy()
  expect(screen.queryByLabelText('mcp.enabled')).toBeNull()
})

it('edits an existing endpoint without carrying tool approvals across servers', async () => {
  mockTarget = undefined
  mockServers = [{ id: 'remote', name: 'Example MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: true, status: 'connected', tools: [{ name: 'old-tool', enabled: true }], resources: [], prompts: [], approvedToolNames: ['old-tool'], createdAt: 12 }]
  mockUpsert.mockImplementation(async value => value)
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  expect(screen.getByLabelText('mcp.url').props.keyboardType).toBe('url')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://other.invalid/mcp')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'remote', createdAt: 12, url: 'https://other.invalid/mcp', status: 'disconnected', approvedToolNames: [], tools: [] }), { expectedServer: mockServers[0], signal: expect.any(AbortSignal) })
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})


it('identifies each preset by name without lengthening visible install labels', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  mockPresets = [remoteServer(), { id: 'first', name: 'First', url: 'https://first.invalid/mcp' }, { id: 'second', name: 'Second', url: 'https://second.invalid/mcp' }]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByTestId('settings-task-mcp-presets'))
  expect(screen.getByLabelText('mcp.presetInstalledState · Example MCP')).toBeDisabled()
  expect(screen.getByLabelText('mcp.installPreset · First')).toBeEnabled()
  expect(screen.getByLabelText('mcp.installPreset · Second')).toBeEnabled()
  expect(screen.getAllByText('mcp.installPreset')).toHaveLength(2)
  expect(mockUpsert).not.toHaveBeenCalled()
})

it.each([false, true])('installs presets locally (enabled=%s), reports persistence failure, and retries without probing', async enabledOnInstall => {
  mockTarget = undefined
  mockPresets = [{ id: 'fixture', name: 'Fixture', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabledOnInstall }]
  mockUpsert.mockRejectedValueOnce(new Error('write failed'))
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByTestId('settings-task-mcp-presets'))
  await fireEvent.press(screen.getByLabelText('mcp.installPreset · Fixture'))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' }))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(mockRefreshManifest).not.toHaveBeenCalled()
  mockUpsert.mockImplementationOnce(async value => { mockServers = [value]; return value })
  await fireEvent.press(screen.getByLabelText('mcp.installPreset · Fixture'))
  expect(mockUpsert).toHaveBeenCalledTimes(2)
  expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
    enabled: enabledOnInstall, status: 'disconnected', tools: [], resources: [], prompts: [], approvedToolNames: [],
  }), { expectedServer: null, installPreset: true, signal: expect.any(AbortSignal) })
  expect(mockRefreshManifest).not.toHaveBeenCalled()
  expect(screen.getByLabelText('settingsSubsystem.refreshManifest')).toBeTruthy()
})

it('keeps the saved connection failure and global pause visible in server details', async () => {
  mockTarget = undefined
  mockEnabled = false
  mockServers = [{ id: 'remote', name: 'Failed MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: true, status: 'error', lastError: 'MCP request timed out', tools: [], resources: [], prompts: [], approvedToolNames: [] }]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Failed MCP'))
  expect(screen.getByRole('alert')).toHaveTextContent(/MCP request timed out/)
  expect(screen.getByText('settingsSubsystem.paused')).toBeTruthy()
  expect(screen.getByLabelText('settingsSubsystem.refreshManifest')).toBeTruthy()
})

it('approves only the chosen tool, not other enabled but unapproved cached tools', async () => {
  mockTarget = undefined
  mockServers = [{ id: 'remote', name: 'Tools MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: true, status: 'connected', tools: [{ name: 'chosen', enabled: true }, { name: 'unreviewed', enabled: true }], resources: [], prompts: [], approvedToolNames: [] }]
  mockUpsert.mockImplementation(async value => { mockServers = [value]; return value })
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Tools MCP'))
  expect(screen.getByLabelText('mcp.toolsTitle. mcp.toolsCollapsedDetail').props.accessibilityState.expanded).toBe(true)
  expect(screen.getByRole('switch', { name: 'chosen' }).props.accessibilityState.checked).toBe(false)
  await fireEvent.press(screen.getByRole('switch', { name: 'chosen' }))
  expect(mockUpsert.mock.calls.at(-1)).toEqual([expect.objectContaining({ approvedToolNames: ['chosen'] }), { expectedServer: expect.objectContaining({ approvedToolNames: [] }), signal: expect.any(AbortSignal) }])
  expect(screen.getByRole('switch', { name: 'chosen' }).props.accessibilityState.checked).toBe(true)
  expect(screen.getByRole('switch', { name: 'unreviewed' }).props.accessibilityState.checked).toBe(false)
  await fireEvent.press(screen.getByRole('switch', { name: 'chosen' }))
  expect(mockUpsert.mock.calls.at(-1)).toEqual([expect.objectContaining({ approvedToolNames: [] }), { expectedServer: expect.objectContaining({ approvedToolNames: ['chosen'] }), signal: expect.any(AbortSignal) }])
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('keeps a conflicted connection draft without reporting a successful save or connecting', async () => {
  mockTarget = undefined
  const original = { id: 'remote', name: 'Example MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: true, status: 'connected', tools: [], resources: [], prompts: [], approvedToolNames: [], createdAt: 12 }
  mockServers = [original]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.configuration'))
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'My unsaved edit')
  mockServers = [{ ...original, name: 'Concurrent saved edit', enabled: false }]
  mockUpsert.mockRejectedValueOnce(new McpCatalogConflictError('remote'))
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'My unsaved edit' }), { expectedServer: original, signal: expect.any(AbortSignal) })
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.conflict')
  expect(screen.getByLabelText('mcp.name').props.value).toBe('My unsaved edit')
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saved' }))
  expect(mockRefreshManifest).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.reload'))
  expect(screen.getByLabelText('mcp.name').props.value).toBe('My unsaved edit')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.reload'))
  expect(screen.getByLabelText('mcp.name').props.value).toBe('Concurrent saved edit')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('cancels removal without a write and binds approved deletion to the displayed snapshot', async () => {
  mockTarget = undefined
  const original = { id: 'remote', name: 'Example MCP', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabled: true, status: 'connected', tools: [], resources: [], prompts: [], approvedToolNames: [], createdAt: 12 }
  mockServers = [original]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockRemove).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  mockRemove.mockRejectedValueOnce(new McpCatalogConflictError('remote'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockRemove).toHaveBeenCalledWith('remote', { expectedServer: original, signal: expect.any(AbortSignal) })
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.conflict')
  expect(mockServers).toEqual([original])
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted' }))
})

it('does not turn a late removal approval after unmount into a catalog mutation', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const confirmation = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  const options = mockConfirm.mock.calls.at(-1)![0]
  await screen.unmount()
  await act(async () => { confirmation.resolve(true) })
  expect(mockRemove).not.toHaveBeenCalled()
  expect(options.signal).toBeInstanceOf(AbortSignal)
  expect(options.signal.aborted).toBe(true)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted' }))
})

it('retires removal consent on blur and accepts a fresh confirmation after refocus', async () => {
  mockTarget = undefined
  const original = remoteServer()
  mockServers = [original]
  const confirmation = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  const remove = mockButtonPresses['common.delete']
  await fireEvent.press(screen.getByLabelText('common.delete'))
  const options = mockConfirm.mock.calls.at(-1)![0]
  mockFocused = false
  await screen.rerender(<McpSettingsContent />)
  mockFocused = true
  await screen.rerender(<McpSettingsContent />)
  await act(() => remove())
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('common.delete')).toBeDisabled()
  await act(async () => { confirmation.resolve(true); await confirmation.promise })

  expect(mockRemove).not.toHaveBeenCalled()
  expect(options.signal.aborted).toBe(true)
  expect(mockServers).toEqual([original])
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted' }))
  expect(screen.getByLabelText('common.delete')).toBeEnabled()
  mockConfirm.mockResolvedValueOnce(true)
  mockRemove.mockImplementationOnce(async () => { mockServers = []; return true })
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockRemove).toHaveBeenCalledTimes(1)
  expect(mockRemove).toHaveBeenCalledWith(original.id, { expectedServer: original, signal: expect.any(AbortSignal) })
  expect(screen.queryByTestId('mcp-server-detail-remote')).toBeNull()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted' }))
})

it('finishes removal persistence already started before blur and keeps the operation locked', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const write = deferred<void>()
  mockConfirm.mockResolvedValueOnce(true)
  mockRemove.mockImplementationOnce(async () => { await write.promise; mockServers = []; return true })
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  const remove = mockButtonPresses['common.delete']
  const refresh = mockButtonPresses['settingsSubsystem.refreshManifest']
  try {
    await fireEvent.press(screen.getByLabelText('common.delete'))
    expect(mockRemove).toHaveBeenCalledTimes(1)
    const options = mockRemove.mock.calls.at(-1)![1]
    mockFocused = false
    await screen.rerender(<McpSettingsContent />)
    await act(() => { remove(); refresh() })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockRemove).toHaveBeenCalledTimes(1)
    expect(mockRefreshManifest).not.toHaveBeenCalled()
    expect(screen.getByLabelText('common.delete')).toBeDisabled()
    expect(options.signal.aborted).toBe(false)
    await act(async () => { write.resolve(); await write.promise })

    mockFocused = true
    await screen.rerender(<McpSettingsContent />)
    expect(mockServers).toEqual([])
    expect(screen.queryByTestId('mcp-server-detail-remote')).toBeNull()
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'mcp.deleted' }))
    expect(mockRemove).toHaveBeenCalledTimes(1)
    expect(options.signal.aborted).toBe(false)
    expect(screen.queryByRole('alert')).toBeNull()
  } finally { write.resolve() }
})

it('owns the removal prompt before awaiting approval and rejects duplicate clicks', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const confirmation = deferred<boolean>()
  mockConfirm.mockReturnValue(confirmation.promise)
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('common.delete')).toBeDisabled()
  await act(async () => { confirmation.resolve(false) })
  expect(mockRemove).not.toHaveBeenCalled()
  expect(screen.getByLabelText('common.delete')).toBeEnabled()
})

it('cancels explicit discovery on unmount without a late success notice or follow-up read', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const discovery = deferred<any>()
  mockRefreshManifest.mockReturnValueOnce(discovery.promise)
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('settingsSubsystem.refreshManifest'))
  const options = mockRefreshManifest.mock.calls.at(-1)![1]
  const reads = mockList.mock.calls.length
  await screen.unmount()
  await act(async () => { discovery.resolve({ ...remoteServer(), status: 'connected' }) })
  expect(options?.signal).toBeInstanceOf(AbortSignal)
  expect(options.signal.aborted).toBe(true)
  expect(mockList).toHaveBeenCalledTimes(reads)
  expect(mockNotice).not.toHaveBeenCalled()
})

it('keeps a successfully saved server when an older initial catalog read finishes later', async () => {
  const initial = deferred<any[]>()
  mockList.mockReturnValueOnce(initial.promise)
  mockUpsert.mockImplementationOnce(async value => { mockServers = [value]; return value })
  const screen = await render(<McpSettingsContent />)
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Saved current server')
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://example.invalid/current')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  expect(screen.getByLabelText('settingsSubsystem.refreshManifest')).toBeTruthy()
  await act(async () => { initial.resolve([]) })
  expect(screen.getByLabelText('settingsSubsystem.refreshManifest')).toBeTruthy()
  expect(mockRefreshManifest).not.toHaveBeenCalled()
})

it('ignores a retained preset install after returning to a new connection draft', async () => {
  mockTarget = undefined
  mockPresets = [{ id: 'fixture', name: 'Fixture', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabledOnInstall: false }]
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByTestId('settings-task-mcp-presets'))
  const retainedInstall = mockButtonPresses['mcp.installPreset']
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-mcp-add'))
  await fireEvent.changeText(screen.getByLabelText('mcp.name'), 'Current draft')
  await act(async () => { retainedInstall(); await Promise.resolve() })
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(screen.getByLabelText('mcp.name')).toHaveProp('value', 'Current draft')
  expect(mockToast).not.toHaveBeenCalled()
})

it('shares mutation exclusion between connection saves and preset installation', async () => {
  mockPresets = [{ id: 'fixture', name: 'Fixture', url: 'https://example.invalid/mcp', transport: 'streamable-http', enabledOnInstall: false }]
  const install = deferred<any>()
  const screen = await render(<McpSettingsContent />)
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://example.invalid/stale-save')
  const staleSave = mockButtonPresses['settingsWorkspace.save']
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-mcp-presets'))
  mockUpsert.mockReturnValueOnce(install.promise)
  await fireEvent.press(screen.getByLabelText('mcp.installPreset · Fixture'))
  expect(screen.getByLabelText('mcp.presetInstalling · Fixture')).toBeDisabled()
  await act(() => staleSave())
  const writes = mockUpsert.mock.calls.length
  await act(async () => { install.resolve({ ...remoteServer(), id: 'mcp-preset-fixture', enabled: false }) })
  expect(writes).toBe(1)
})

it('fails a rejected removal prompt closed and permits a subsequent cancel without a write', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  mockConfirm.mockRejectedValueOnce(new Error('dialog unavailable'))
  const screen = await render(<McpSettingsContent />)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockRemove).not.toHaveBeenCalled()
  expect(screen.getByLabelText('common.delete')).toBeEnabled()
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockRemove).not.toHaveBeenCalled()
})

it('reads a fresh catalog after save so invalidating the initial read does not leave loading forever', async () => {
  const initial = deferred<any[]>()
  mockList.mockReturnValueOnce(initial.promise)
  mockUpsert.mockImplementationOnce(async value => { mockServers = [value]; return value })
  const screen = await render(<McpSettingsContent />)
  await fireEvent.changeText(screen.getByLabelText('mcp.url'), 'https://example.invalid/current')
  await fireEvent.press(screen.getByLabelText('settingsWorkspace.save'))
  await act(() => initial.resolve([]))
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.queryByText('common.loading')).toBeNull()
  expect(screen.getByText('remote: 1 enabled, 0 disabled')).toBeTruthy()
  expect(mockList).toHaveBeenCalledTimes(2)
})

it('uses the connection name in shared task navigation and restores its list on Back without connecting', async () => {
  mockTarget = undefined
  mockServers = [remoteServer()]
  const resetScroll = jest.fn()
  let navigation: SettingsTaskNavigation | undefined
  const setTaskNavigation = jest.fn((value: SettingsTaskNavigation | undefined) => { navigation = value })
  const screen = await render(<SettingsSectionContext.Provider value={{ register: jest.fn(), resetScroll, setTaskNavigation }}>
    <SettingsEditBoundary><McpSettingsContent /></SettingsEditBoundary>
  </SettingsSectionContext.Provider>)
  await fireEvent.press(screen.getByLabelText('Example MCP'))
  expect(navigation?.title).toBe('Example MCP')
  expect(resetScroll).toHaveBeenLastCalledWith(false)
  expect(screen.getByTestId('mcp-server-detail-remote')).toBeTruthy()
  await act(() => navigation?.onBack())
  expect(navigation).toBeUndefined()
  expect(resetScroll).toHaveBeenLastCalledWith(true)
  expect(screen.queryByTestId('mcp-server-detail-remote')).toBeNull()
  expect(screen.getByLabelText('Example MCP')).toBeTruthy()
  expect(mockRefreshManifest).not.toHaveBeenCalled()
  expect(mockUpsert).not.toHaveBeenCalled()
})
