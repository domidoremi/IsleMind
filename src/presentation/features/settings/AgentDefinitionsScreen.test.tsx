import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { createAgentDefinition, createAgentDefinitionManagement } from '@/modules/assistant-runtime'
import { AgentDefinitionConflictError, type AgentDefinitionManagement } from '@/modules/assistant-runtime'
import { AgentDefinitionsScreen as AgentDefinitionsContent } from './AgentDefinitionsScreen'
import { SettingsEditBoundary } from '@/components/settings/SettingsEditBoundary'
import { useImperativeHandle, type ComponentProps } from 'react'
import { Text } from '@/components/ui/AppText'
import { Platform, Pressable } from 'react-native'
import { useNavigationLeave } from '@/presentation/app-shell/AppNavigationContext'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { EMPTY_APP_TOAST_QUEUE, enqueueAppToast, type AppFeedbackOptions } from '@/components/ui/appFeedbackState'

const mockOpenDestination = jest.fn()
let mockLeaveDraft: ReturnType<typeof useNavigationLeave>
let mockDraftPresses: Record<string, () => void> = {}
let mockDraftSelections: Record<string, (value: string) => void> = {}
function GlobalNavigationProbe() {
  const leave = useNavigationLeave()
  mockLeaveDraft = leave
  return <Pressable testID="global-destination" onPress={() => { void leave(mockOpenDestination) }} />
}

function AgentDefinitionsScreen(props: ComponentProps<typeof AgentDefinitionsContent>) {
  return <SettingsEditBoundary><AgentDefinitionsContent {...props} /><GlobalNavigationProbe /></SettingsEditBoundary>
}
import type { AIProvider } from '@/types/providerContracts'

const mockTranslate = (key: string, values?: Record<string, unknown>) => {
  if (key === 'agents.exportWarning' || key === 'agents.deleteMessage') return `${key}:${values?.name}:${values?.revision}`
  if (key === 'capabilityExperience.agentScope') return `${key}:${values?.tools}/${values?.knowledge}/${values?.skills}`
  return values?.name ? `${key}:${values.name}` : key
}
const mockConfirm = jest.fn().mockResolvedValue(true)
const mockToast = jest.fn()
const mockDispatch = jest.fn()
const mockPreventRemove = jest.fn()
let mockFocused = true
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: mockDispatch, addListener: jest.fn() }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (...args: unknown[]) => mockPreventRemove(...args) }))
const mockProvider: AIProvider = { id: 'provider', name: 'Provider', type: 'openai-compatible', apiKey: '', enabled: true, baseUrl: '', models: ['model'] }
const mockState = { providers: [mockProvider], settings: { hapticsEnabled: false } }
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: unknown) => unknown) => select(mockState) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isLiquidGlass: false }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => {
  const actual = jest.requireActual('@/components/ui/isle')
  const ActualButton = actual.IsleButton
  const ActualPressable = actual.IslePressable
  const ActualSelect = actual.IsleSelect
  return { ...actual, useIsleDialog: () => ({ confirm: mockConfirm, toast: mockToast }),
    IsleButton: (props: any) => {
      mockDraftPresses[props.label] = props.onPress
      return <ActualButton {...props} />
    },
    IslePressable: (props: any) => {
      if (props.accessibilityLabel) mockDraftPresses[props.accessibilityLabel] = props.onPress
      return <ActualPressable {...props} />
    },
    IsleSelect: (props: any) => {
      mockDraftSelections[props.accessibilityLabel] = props.onChange
      return <ActualSelect {...props} />
    },
  }
})

function fixture() {
  const original = createAgentDefinition({ id: 'agent', name: 'Research', providerId: 'provider', modelId: 'model' })
  const management = {
    list: jest.fn().mockResolvedValue([original]), get: jest.fn().mockResolvedValue(original),
    save: jest.fn<ReturnType<AgentDefinitionManagement['save']>, Parameters<AgentDefinitionManagement['save']>>()
      .mockImplementation(async (definition, source) => ({ ...definition, revision: (source?.revision ?? 0) + 1 })),
    remove: jest.fn().mockResolvedValue(undefined), clear: jest.fn(), newDraft: jest.fn((input) => createAgentDefinition({ ...input, id: 'new-agent' })),
    importDraft: jest.fn().mockResolvedValue({ ...original, id: 'imported-agent', allowedToolIds: ['search'] }),
    exportSaved: jest.fn().mockResolvedValue('prepared'),
  }
  return { original, management }
}
beforeEach(() => { jest.clearAllMocks(); mockFocused = true; mockToast.mockReset(); mockConfirm.mockReset().mockResolvedValue(true); mockState.providers = [mockProvider]; mockDraftPresses = {}; mockDraftSelections = {} })

type LiveDraftAction = 'local close' | 'workspace back' | 'global navigation' | 'route removal'
const liveDraftActions: LiveDraftAction[] = ['local close', 'workspace back', 'global navigation', 'route removal']
function requestLiveDraftAction(action: LiveDraftAction) {
  if (action === 'local close') (mockDraftPresses['common.cancel'] ?? mockDraftPresses['capabilityExperience.backToList'])()
  else if (action === 'workspace back') mockDraftPresses['common.back']()
  else if (action === 'global navigation') void mockLeaveDraft(mockOpenDestination)
  else {
    const [, remove] = mockPreventRemove.mock.calls.at(-1)!
    remove({ data: { action: { type: 'GO_BACK' } } })
  }
}
async function renderLiveAgentDraft() {
  const { original, management } = fixture()
  const resolveModelBinding = jest.fn((provider: AIProvider, modelId: string) => ({
    providerId: provider.id, modelId, actionCapability: 'native_tool_calling' as const, capabilityRevision: 'synthetic-binding-revision',
  }))
  const view = await render(<AgentDefinitionsScreen management={management} resolveModelBinding={resolveModelBinding} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  return { view, original, management, resolveModelBinding }
}

it.each(liveDraftActions)('protects the first live Agent draft before same-batch %s', async action => {
  const { view, management } = await renderLiveAgentDraft()
  mockConfirm.mockResolvedValueOnce(false)
  await act(async () => {
    view.getByLabelText('agents.fields.name').props.onChangeText('Unsaved name')
    requestLiveDraftAction(action)
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByLabelText('agents.fields.name')).toHaveProp('value', 'Unsaved name')
  expect(mockOpenDestination).not.toHaveBeenCalled()
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(management.save).not.toHaveBeenCalled()
  await act(async () => { requestLiveDraftAction(action); await Promise.resolve() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(view.queryByLabelText('agents.fields.name')).toBeNull()
  expect(mockOpenDestination).toHaveBeenCalledTimes(action === 'global navigation' ? 1 : 0)
  expect(mockDispatch).toHaveBeenCalledTimes(action === 'route removal' ? 1 : 0)
  await view.unmount()
})

it.each(liveDraftActions.flatMap(action => [false, true].map(restored => ({ action, restored }))))(
  'rejects stale live Agent draft $action consent after same-batch input (restored: $restored)', async ({ action, restored }) => {
    const { view } = await renderLiveAgentDraft()
    await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Reviewed name')
    let approve!: (accepted: boolean) => void
    mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
    await act(async () => { requestLiveDraftAction(action) })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await act(async () => {
      const field = view.getByLabelText('agents.fields.name')
      field.props.onChangeText('Newer name')
      if (restored) field.props.onChangeText('Reviewed name')
      approve(true)
      await Promise.resolve()
    })
    expect(mockOpenDestination).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(view.getByLabelText('agents.fields.name')).toHaveProp('value', restored ? 'Reviewed name' : 'Newer name')
    await act(async () => { requestLiveDraftAction(action); await Promise.resolve() })
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(view.queryByLabelText('agents.fields.name')).toBeNull()
    await view.unmount()
  },
)

it.each(['provider', 'model', 'action capability', 'reviewer mode', 'capability binding'] as const)(
  'protects a live Agent draft %s edit before same-batch navigation', async kind => {
    mockState.providers = [{ ...mockProvider, modelCatalogKnown: true, models: ['model', 'other-model'] },
      { ...mockProvider, id: 'synthetic-next-provider', name: 'Next provider', modelCatalogKnown: true, models: ['next-model'] }]
    const { view, management } = await renderLiveAgentDraft()
    if (kind === 'reviewer mode') await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
    mockConfirm.mockResolvedValueOnce(false)
    await act(async () => {
      if (kind === 'provider') mockDraftSelections['agents.fields.providerId']('synthetic-next-provider')
      else if (kind === 'model') mockDraftSelections['agents.fields.modelId']('other-model')
      else if (kind === 'action capability') mockDraftSelections['agents.actionCapability']('native_tool_calling')
      else if (kind === 'reviewer mode') mockDraftSelections['agents.reviewer']('read_only')
      else mockDraftPresses['agents.bindCapabilities']()
      void mockLeaveDraft(mockOpenDestination)
      await Promise.resolve()
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockOpenDestination).not.toHaveBeenCalled()
    expect(view.getByLabelText('agents.fields.name')).toHaveProp('value', 'Research')
    expect(management.save).not.toHaveBeenCalled()
    await view.unmount()
  },
)

it('saves the latest live Agent draft text and selectors from one input batch', async () => {
  const { original, management } = fixture()
  const opened = { ...original, reviewerPolicy: { mode: 'read_only' as const, agentId: 'synthetic-reviewer', maxReviews: 1 } }
  management.get.mockResolvedValue(opened)
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Earlier name')
  await act(async () => {
    view.getByLabelText('agents.fields.name').props.onChangeText('  Latest name  ')
    view.getByLabelText('agents.fields.instructions').props.onChangeText('Latest instructions')
    mockDraftSelections['agents.actionCapability']('native_tool_calling')
    mockDraftSelections['agents.reviewer']('off')
    mockDraftPresses['common.save']()
    await Promise.resolve()
  })
  expect(management.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'Latest name', instructions: 'Latest instructions',
    modelBinding: expect.objectContaining({ actionCapability: 'native_tool_calling' }), reviewerPolicy: { mode: 'off', maxReviews: 0 },
  }), opened, expect.any(AbortSignal))
  expect(view.getByLabelText('agents.fields.name')).toHaveProp('value', 'Latest name')
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.saved' }))
  await act(async () => { void mockLeaveDraft(mockOpenDestination); await Promise.resolve() })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockOpenDestination).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('resolves and saves the latest live Agent draft provider binding in the same batch', async () => {
  const nextProvider = { ...mockProvider, id: 'synthetic-next-provider', name: 'Next provider', modelCatalogKnown: true, models: ['next-model'] }
  mockState.providers = [mockProvider, nextProvider]
  const { view, management, original, resolveModelBinding } = await renderLiveAgentDraft()
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Earlier name')
  await act(async () => {
    mockDraftSelections['agents.fields.providerId'](nextProvider.id)
    mockDraftPresses['agents.bindCapabilities']()
    mockDraftPresses['common.save']()
    await Promise.resolve()
  })
  expect(resolveModelBinding).toHaveBeenCalledWith(nextProvider, 'next-model')
  expect(management.save).toHaveBeenCalledWith(expect.objectContaining({ modelBinding: {
    providerId: nextProvider.id, modelId: 'next-model', actionCapability: 'native_tool_calling', capabilityRevision: 'synthetic-binding-revision',
  } }), original, expect.any(AbortSignal))
  await view.unmount()
})

it.each([false, true])('preserves a newer live Agent draft when an earlier save completes (restored: %s)', async restored => {
  const { view, original, management } = await renderLiveAgentDraft()
  let finish!: (saved: typeof original) => void
  management.save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), ' Reviewed name ')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(management.save).toHaveBeenCalledTimes(1)
  const reviewed = management.save.mock.calls[0][0]
  await act(async () => {
    const field = view.getByLabelText('agents.fields.name')
    field.props.onChangeText('Newer name')
    if (restored) field.props.onChangeText(' Reviewed name ')
    finish({ ...reviewed, revision: 2 })
    await Promise.resolve()
  })
  expect(view.getByLabelText('agents.fields.name')).toHaveProp('value', restored ? ' Reviewed name ' : 'Newer name')
  expect(view.queryByText('agents.saved')).toBeNull()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.saved' }))
  mockConfirm.mockResolvedValueOnce(false)
  await act(async () => { void mockLeaveDraft(mockOpenDestination); await Promise.resolve() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockOpenDestination).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(management.save).toHaveBeenLastCalledWith(expect.objectContaining({ name: restored ? 'Reviewed name' : 'Newer name', revision: 2 }),
    { ...reviewed, revision: 2 }, expect.any(AbortSignal))
  await view.unmount()
})

it('starts with a selectable discovered group model rather than an internal placeholder ID', async () => {
  mockState.providers = [{ ...mockProvider, models: [], credentialGroups: [
    { id: 'g', label: 'Saved key', apiKey: '', enabled: true, lastModelSyncStatus: 'ok', availableModels: ['group-model'] },
  ] }]
  const { management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.create' }))
  await waitFor(() => expect(management.newDraft).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'group-model' })))
  expect(view.getByRole('button', { name: 'agents.fields.modelId · group-model' })).toBeTruthy()
  expect(view.queryByLabelText('agents.fields.modelId')).toBeNull()
})

it('protects the same draft through global navigation and keeps the filtered catalog on local return', async () => {
  const { management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await fireEvent.changeText(view.getByTestId('agent-definitions-search'), 'Research')
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  expect(view.queryByTestId('agent-definitions-search')).toBeNull()
  expect(view.queryByRole('button', { name: 'agents.create' })).toBeNull()
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Local draft')
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('global-destination'))
  expect(mockOpenDestination).not.toHaveBeenCalled()
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Local draft')
  await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
  expect(view.getByTestId('agent-definitions-search').props.value).toBe('Research')
  expect(management.save).not.toHaveBeenCalled()
})

it('renders saved definitions and management-only disclosure; explicit Save uses the opened definition', async () => {
  const { original, management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await waitFor(() => expect(view.getByText('Research')).toBeTruthy())
  expect(view.getByText('agents.managementOnly')).toBeTruthy()
  expect(management.list).toHaveBeenCalledWith({ afterId: '', limit: 21 })
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await waitFor(() => expect(view.getByLabelText('agents.fields.name')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Updated')
  expect(management.save).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(management.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'Updated' }), original, expect.anything()))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.saved', tone: 'mint', replaceKey: expect.any(String) }))
  await view.unmount()
})

it.each([20, 21])('paginates %i saved assistants without opening an empty page', async total => {
  const { original, management } = fixture()
  const saved = Array.from({ length: total }, (_, index) => ({
    ...original, id: `agent-${String(index + 1).padStart(2, '0')}`, name: `Assistant ${index + 1}`,
  }))
  management.list.mockImplementation(async ({ afterId = '', limit = 20 }: { afterId?: string; limit?: number } = {}) =>
    saved.filter(item => item.id > afterId).slice(0, limit))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByTestId('agent-definition-agent-20')
  expect(view.getAllByTestId(/^agent-definition-agent-/)).toHaveLength(20)
  expect(view.queryByTestId('agent-definition-agent-21')).toBeNull()
  const next = () => view.getByRole('button', { name: 'agents.nextPage' })
  if (total === 21) {
    expect(next()).toBeEnabled()
    await fireEvent.press(next())
    expect(management.list).toHaveBeenLastCalledWith(expect.objectContaining({ afterId: 'agent-20' }))
    expect(await view.findByTestId('agent-definition-agent-21')).toBeTruthy()
    expect(view.getAllByTestId(/^agent-definition-agent-/)).toHaveLength(1)
  }
  expect(next()).toBeDisabled()
})

it.each([
  { name: 'NFC names with an NFD query', savedName: 'Caf\u00e9', query: 'Cafe\u0301' },
  { name: 'NFD names with an NFC query', savedName: 'Cafe\u0301', query: 'Caf\u00e9' },
])('finds $name without changing the saved spelling or ignoring accents', async ({ savedName, query }) => {
  const { management } = fixture()
  const saved = createAgentDefinition({ id: 'cafe-agent', name: savedName, providerId: 'provider', modelId: 'model' })
  const unaccented = createAgentDefinition({ id: 'plain-agent', name: 'Cafe', providerId: 'provider', modelId: 'model' })
  management.list.mockResolvedValue([saved, unaccented])
  const view = await render(<AgentDefinitionsScreen management={management} />)
  try {
    await view.findByTestId('agent-definition-cafe-agent')
    expect(view.getByTestId('agent-definition-plain-agent')).toBeTruthy()
    await fireEvent.changeText(view.getByTestId('agent-definitions-search'), query)
    expect(await view.findByTestId('agent-definition-cafe-agent')).toBeTruthy()
    expect(view.queryByTestId('agent-definition-plain-agent')).toBeNull()
    expect(view.getByTestId('agent-definitions-search')).toHaveProp('value', query)
    expect(saved.name).toBe(savedName)
    expect(management.save).not.toHaveBeenCalled()
    expect(management.remove).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each([20, 21])('paginates %i matching assistants across the catalog rather than the current browse page', async total => {
  const { original, management } = fixture()
  const saved = Array.from({ length: 65 }, (_, index) => {
    const row = index + 1
    const matches = (row <= 40 && row % 2 === 0) || (row === 62 && total === 21)
    return { ...original, id: `agent-${String(row).padStart(2, '0')}`, name: `${matches ? 'Équipe' : 'Other'} ${row}` }
  })
  management.list.mockImplementation(async ({ afterId = '', limit = 20 }: { afterId?: string; limit?: number } = {}) =>
    saved.filter(item => item.id > afterId).slice(0, limit))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  const next = () => view.getByRole('button', { name: 'agents.nextPage' })
  await view.findByTestId('agent-definition-agent-20')
  await fireEvent.press(next())
  await view.findByTestId('agent-definition-agent-21')

  const search = view.getByTestId('agent-definitions-search')
  await fireEvent.changeText(search, '  ÉQUIPE  ')
  await view.findByTestId('agent-definition-agent-02')
  expect(view.getAllByTestId(/^agent-definition-agent-/)).toHaveLength(20)
  expect(view.getByTestId('agent-definition-agent-40')).toBeTruthy()
  expect(view.queryByTestId('agent-definition-agent-62')).toBeNull()
  if (total === 21) {
    expect(next()).toBeEnabled()
    await fireEvent.press(next())
    await view.findByTestId('agent-definition-agent-62')
    expect(view.getAllByTestId(/^agent-definition-agent-/)).toHaveLength(1)
  }
  expect(next()).toBeDisabled()

  await fireEvent.changeText(search, '')
  await view.findByTestId('agent-definition-agent-01')
  expect(view.getAllByTestId(/^agent-definition-agent-/)).toHaveLength(20)
})

it('returns to the previous search results page after deleting the only result on the last page', async () => {
  const { original, management } = fixture()
  let saved = Array.from({ length: 41 }, (_, index) => ({
    ...original, id: `agent-${String(index + 1).padStart(2, '0')}`, name: `Assistant ${index + 1}`,
  }))
  management.list.mockImplementation(async ({ afterId = '', limit = 20 }: { afterId?: string; limit?: number } = {}) =>
    saved.filter(item => item.id > afterId).slice(0, limit))
  const last = saved[40]
  management.remove.mockImplementationOnce(async (reviewed: typeof original) => { saved = saved.filter(item => item.id !== reviewed.id) })
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByTestId('agent-definition-agent-20')
  const search = () => view.getByTestId('agent-definitions-search')
  const next = () => view.getByRole('button', { name: 'agents.nextPage' })
  await fireEvent.changeText(search(), 'Assistant')
  await waitFor(() => expect(next()).toBeEnabled())
  await fireEvent.press(next())
  await view.findByTestId('agent-definition-agent-40')
  await fireEvent.press(next())
  await view.findByTestId('agent-definition-agent-41')

  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
  await view.findByText('agents.deleted')
  await waitFor(() => expect(view.queryByTestId('agent-definition-agent-21')).not.toBeNull())
  expect(management.remove).toHaveBeenCalledTimes(1)
  expect(management.remove).toHaveBeenCalledWith(last, expect.any(AbortSignal))
  expect(view.getByTestId('agent-definition-agent-40')).toBeTruthy()
  expect(view.queryByText('capabilityExperience.noResults')).toBeNull()
  expect(search().props.value).toBe('Assistant')
  expect(next()).toBeDisabled()
})

it('stops scanning a replaced search and keeps the newer results when the old read finishes last', async () => {
  const { original, management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  const search = view.getByTestId('agent-definitions-search')
  await view.findByText('Research')

  let settle!: (rows: typeof original[]) => void
  const pending = new Promise<typeof original[]>(resolve => { settle = resolve })
  let batchSize = 0
  management.list.mockImplementationOnce(({ limit }: { limit: number }) => { batchSize = limit; return pending })
  await fireEvent.changeText(search, 'Previous query')
  expect(view.queryByText('Research')).toBeNull()
  expect(view.queryByText('capabilityExperience.noResults')).toBeNull()

  // A full batch without a match would start a second read if it still owned the request.
  expect(batchSize).toBeGreaterThan(0)
  await fireEvent.changeText(search, 'Provider')
  await view.findByText('Research')
  const reads = management.list.mock.calls.length
  await act(async () => {
    settle(Array.from({ length: batchSize }, (_, index) => ({ ...original, id: `retired-${String(index).padStart(2, '0')}` })))
    await pending
  })
  expect(management.list).toHaveBeenCalledTimes(reads)
  expect(view.getByText('Research')).toBeTruthy()
})

it('offers retry if a later search batch fails and only shows no matches after a successful read', async () => {
  const { original, management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  const search = view.getByTestId('agent-definitions-search')
  await view.findByText('Research')
  management.list
    .mockImplementationOnce(async ({ limit }: { limit: number }) =>
      Array.from({ length: limit }, (_, index) => ({ ...original, id: `agent-${String(index).padStart(2, '0')}` })))
    .mockRejectedValueOnce(new Error('Could not read the remaining records'))
  await fireEvent.changeText(search, 'Unmatched')
  await view.findByText('agents.readFailed')
  expect(view.queryByText('capabilityExperience.noResults')).toBeNull()

  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  await view.findByText('capabilityExperience.noResults')
  expect(view.queryByText('agents.readFailed')).toBeNull()
  expect(view.getByTestId('agent-definitions-search').props.value).toBe('Unmatched')
})

it('imports a preview without saving and disables declared tools for text-only models', async () => {
  const { management } = fixture()
  const loadReferences = jest.fn().mockResolvedValue({ tools: [], knowledge: [], skills: [], agents: [] })
  const view = await render(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.import' }))
  await waitFor(() => expect(view.getByText('agents.importPreview')).toBeTruthy())
  expect(view.getByText('agents.textOnlyWarning')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
  expect(view.getByRole('button', { name: 'settingsReferences.manual agents.fields.allowedToolIds' })).toBeDisabled()
  await waitFor(() => expect(view.getByText('search · agents.unresolved')).toBeTruthy())
  expect(management.save).not.toHaveBeenCalled()
  await view.unmount()
})

it.each([
  { outcome: 'resolved', retirement: 'blur' },
  { outcome: 'rejected', retirement: 'blur' },
  { outcome: 'resolved', retirement: 'management replacement' },
  { outcome: 'rejected', retirement: 'management replacement' },
] as const)('ignores a $outcome import after $retirement while a fresh import owns the page', async ({ outcome, retirement }) => {
  const { original, management } = fixture()
  const currentManagement = retirement === 'management replacement' ? fixture().management : management
  let resolveOld!: (value: typeof original) => void
  let rejectOld!: (error: Error) => void
  const oldImport = new Promise<typeof original>((resolve, reject) => { resolveOld = resolve; rejectOld = reject })
  let resolveCurrent!: (value: typeof original) => void
  const currentImport = new Promise<typeof original>(resolve => { resolveCurrent = resolve })
  management.importDraft.mockReturnValueOnce(oldImport)
  currentManagement.importDraft.mockReturnValueOnce(currentImport)
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByRole('button', { name: 'agents.import' }))
  const oldSignal = management.importDraft.mock.calls[0][0] as AbortSignal

  if (retirement === 'blur') {
    mockFocused = false
    await view.rerender(<AgentDefinitionsScreen management={management} />)
    expect(oldSignal.aborted).toBe(true)
    expect(view.getByRole('button', { name: 'agents.import' })).toBeEnabled()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    mockFocused = true
  }
  await view.rerender(<AgentDefinitionsScreen management={currentManagement} />)
  expect(oldSignal.aborted).toBe(true)
  expect(view.getByRole('button', { name: 'agents.import' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'agents.import' }))
  const currentSignal = currentManagement.importDraft.mock.calls.at(-1)![0] as AbortSignal
  expect(currentSignal).not.toBe(oldSignal)
  expect(currentSignal.aborted).toBe(false)

  await act(async () => {
    if (outcome === 'resolved') resolveOld({ ...original, id: 'retired-import', name: 'Retired preview' })
    else rejectOld(new Error('Retired file read failed'))
    await oldImport.catch(() => undefined)
  })
  expect(view.queryByLabelText('agents.fields.name')).toBeNull()
  expect(view.queryByText('agents.importPreview')).toBeNull()
  expect(view.queryByText('agents.importFailed')).toBeNull()
  expect(view.getByRole('button', { name: 'agents.import' })).toBeDisabled()
  await fireEvent.press(view.getByTestId('global-destination'))
  expect(mockOpenDestination).not.toHaveBeenCalled()

  await act(async () => {
    resolveCurrent({ ...original, id: 'current-import', name: 'Fresh preview' })
    await currentImport
  })
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Fresh preview')
  expect(view.getByText('agents.importPreview')).toBeTruthy()
  expect(currentManagement.importDraft).toHaveBeenCalledTimes(retirement === 'blur' ? 2 : 1)
  expect(currentManagement.save).not.toHaveBeenCalled()
  await view.unmount()
  expect(currentSignal.aborted).toBe(true)
})

it('ignores a retired edit read while a newly focused import is pending', async () => {
  const { original, management } = fixture()
  let resolveRead!: (value: typeof original) => void
  const pendingRead = new Promise<typeof original>(resolve => { resolveRead = resolve })
  management.get.mockReturnValueOnce(pendingRead)
  let resolveImport!: (value: typeof original) => void
  const pendingImport = new Promise<typeof original>(resolve => { resolveImport = resolve })
  management.importDraft.mockReturnValueOnce(pendingImport)
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  mockFocused = false
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  mockFocused = true
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.import' }))
  await act(async () => { resolveRead(original); await pendingRead })
  expect(view.queryByLabelText('agents.fields.name')).toBeNull()
  expect(view.getByRole('button', { name: 'agents.import' })).toBeDisabled()
  await act(async () => { resolveImport({ ...original, name: 'Fresh preview' }); await pendingImport })
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Fresh preview')
  await view.unmount()
})

it('preserves the draft after a save commits off screen and rereads the saved list on refocus', async () => {
  const { original, management } = fixture()
  let stored = original
  management.list.mockImplementation(async () => [stored])
  let finishSave!: () => void
  const pendingSave = new Promise<void>(resolve => { finishSave = resolve })
  management.save.mockImplementationOnce(async definition => {
    await pendingSave
    stored = { ...definition, revision: 2 }
    return stored
  })
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Saved while away')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  const saveSignal = management.save.mock.calls[0][2] as AbortSignal
  mockFocused = false
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  expect(saveSignal.aborted).toBe(true)
  expect(view.getByRole('button', { name: 'common.save' })).toBeEnabled()
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('global-destination'))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.discardTitle' }))
  expect(mockOpenDestination).not.toHaveBeenCalled()
  await act(async () => { finishSave(); await pendingSave })
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Saved while away')
  expect(view.queryByText('agents.saved')).toBeNull()
  expect(mockToast).not.toHaveBeenCalled()

  mockFocused = true
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  expect(view.getByRole('button', { name: 'common.save' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
  expect(await view.findByText('Saved while away')).toBeTruthy()
  expect(management.list).toHaveBeenCalledTimes(2)
  await view.unmount()
})

it('keeps a refocused reference catalog and draft when an older reference read fails', async () => {
  const { management } = fixture()
  let rejectOld!: (error: Error) => void
  const oldReferences = new Promise((_resolve, reject) => { rejectOld = reject })
  const loadReferences = jest.fn().mockReturnValueOnce(oldReferences).mockResolvedValue({
    tools: [], knowledge: [{ value: 'current-doc', label: 'Current notes' }], skills: [], agents: [],
  })
  const view = await render(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.create' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Keep this draft')
  await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
  expect(loadReferences).toHaveBeenCalledTimes(1)
  mockFocused = false
  await view.rerender(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  mockFocused = true
  await view.rerender(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  await waitFor(() => expect(loadReferences).toHaveBeenCalledTimes(2))
  await act(async () => { rejectOld(new Error('Retired catalog read failed')); await oldReferences.catch(() => undefined) })
  expect(view.queryByText('settingsSubsystem.loadFailed')).toBeNull()
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Keep this draft')
  const chooseNotes = view.getAllByRole('button', { name: 'settingsReferences.choose' })[1]
  expect(chooseNotes).toBeEnabled()
  await fireEvent.press(chooseNotes)
  expect(view.getByLabelText('Current notes')).toBeTruthy()
  await view.unmount()
})

it('counts and saves manually entered references with full-width commas as displayed', async () => {
  const { original, management } = fixture()
  const loadReferences = jest.fn().mockResolvedValue({ tools: [], skills: [], agents: [], knowledge: [
    { value: 'notes', label: 'Saved notes' }, { value: 'guide', label: 'Saved guide' },
  ] })
  const view = await render(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
  await waitFor(() => expect(loadReferences).toHaveBeenCalled())
  await fireEvent.press(view.getByRole('button', { name: 'settingsReferences.manual agents.fields.knowledgeIds' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.knowledgeIds'), 'notes，guide')
  expect(view.getByText('Saved notes')).toBeTruthy()
  expect(view.getByText('Saved guide')).toBeTruthy()
  expect(view.getByText('capabilityExperience.agentScope:0/2/0')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(management.save).toHaveBeenCalledWith(expect.objectContaining({ knowledgeIds: ['notes', 'guide'] }), original, expect.anything())
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.saved' }))
  await view.unmount()
})

describe('editable Agent copies', () => {
  it.each(['focused', 'outside', 'failed'] as const)('announces a prepared copy without losing or stealing Web focus: %s', async outcome => {
    const { management } = fixture()
    const body = {}, outside = {}
    const listeners = new Set<(event: { target: object }) => void>()
    const ownerDocument = { body, activeElement: body,
      addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
      removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
    }
    const trigger = { ownerDocument }
    const preview = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = preview }) }
    const native = require('react-native') as typeof import('react-native')
    const OriginalText = native.Text
    function PreviewFocusHost({ ref, ...props }: ComponentProps<typeof Text>) {
      useImperativeHandle(ref, () => preview as unknown as import('react-native').Text)
      return <OriginalText {...props} />
    }
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const text = jest.spyOn(native, 'Text', 'get').mockReturnValue(function FocusHost(props: ComponentProps<typeof Text>) {
      return props.children === 'agents.copyPreview' ? <PreviewFocusHost {...props} /> : <OriginalText {...props} />
    } as unknown as typeof native.Text)
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<AgentDefinitionsScreen management={management} />)
      await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
      ownerDocument.activeElement = outcome === 'outside' ? outside : trigger
      if (outcome === 'failed') management.newDraft.mockImplementationOnce(() => { throw new Error('Identity unavailable') })
      await fireEvent(view.getByRole('button', { name: 'agents.editCopy' }), 'press', { currentTarget: trigger, nativeEvent: { type: 'click', detail: 0 } })
      expect(preview.focus).toHaveBeenCalledTimes(outcome === 'focused' ? 1 : 0)
      expect(listeners.size).toBe(0)
      expect(management.save).not.toHaveBeenCalled()
      if (outcome === 'failed') expect(view.getByRole('alert')).toHaveTextContent('agents.copyFailed')
      else expect(view.getByText('agents.copyPreview')).toBeTruthy()
    } finally { await view?.unmount(); text.mockRestore(); platform.restore() }
  })

  it.each([false, true])('prepares an independent unsaved copy of an existing definition, including live edits: %s', async edited => {
    const { original, management } = fixture()
    Object.assign(original, {
      revision: 3, instructions: 'Original instructions', allowedToolIds: ['search'], knowledgeIds: ['notes'], skillIds: ['skill'],
      delegateAgentIds: ['delegate'], reviewerPolicy: { mode: 'read_only', agentId: 'reviewer', maxReviews: 2 },
      budget: { modelRequests: 6, tools: 8, tokens: 1200, activeMs: 120000, amountUsd: 1.5 },
      children: { maxConcurrent: 1, maxTotal: 2, maxDepth: 1 },
    })
    const before = JSON.stringify(original)
    const view = await render(<AgentDefinitionsScreen management={management} />)
    await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
    if (edited) {
      await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Research variation')
      await fireEvent.changeText(view.getByLabelText('agents.fields.instructions'), 'Draft instructions')
    }
    await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
    expect(view.getByText('agents.copyPreview')).toBeTruthy()
    expect(view.queryByRole('button', { name: 'agents.editCopy' })).toBeNull()
    expect(management.newDraft).toHaveBeenCalledTimes(1)
    expect(management.save).not.toHaveBeenCalled()
    expect(management.remove).not.toHaveBeenCalled()
    expect(management.importDraft).not.toHaveBeenCalled()
    expect(management.exportSaved).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
    expect(management.save).toHaveBeenCalledTimes(1)
    expect(management.save).toHaveBeenCalledWith({ ...original, id: 'new-agent', revision: 1,
      ...(edited ? { name: 'Research variation', instructions: 'Draft instructions' } : {}),
    }, undefined, expect.any(AbortSignal))
    expect(JSON.stringify(original)).toBe(before)
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.saved' }))
    await view.unmount()
  })

  it('guards and discards a copied draft without changing its original or the catalog query', async () => {
    const { management } = fixture()
    const view = await render(<AgentDefinitionsScreen management={management} />)
    await fireEvent.changeText(view.getByTestId('agent-definitions-search'), 'Research')
    await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
    await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
    mockConfirm.mockResolvedValueOnce(false)
    await fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
    expect(view.getByLabelText('agents.fields.name').props.value).toBe('Research')
    await fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
    expect(view.getByTestId('agent-definitions-search').props.value).toBe('Research')
    expect(view.getByText('Research')).toBeTruthy()
    expect(management.save).not.toHaveBeenCalled()
    expect(management.remove).not.toHaveBeenCalled()
    await view.unmount()
  })

  it('blocks copying during a save and keeps the original draft retryable when copy preparation fails', async () => {
    const { management } = fixture()
    let reject!: (reason: Error) => void
    management.save.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    const view = await render(<AgentDefinitionsScreen management={management} />)
    await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
    await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Unsaved variation')
    await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
    expect(view.getByRole('button', { name: 'agents.editCopy' })).toBeDisabled()
    await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
    expect(management.newDraft).not.toHaveBeenCalled()
    await act(() => reject(new Error('Save unavailable')))
    management.newDraft.mockImplementationOnce(() => { throw new Error('Identity unavailable') })
    await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
    expect(view.getByRole('alert')).toHaveTextContent('agents.copyFailed')
    expect(view.getByLabelText('agents.fields.name').props.value).toBe('Unsaved variation')
    expect(management.save).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
    expect(view.getByText('agents.copyPreview')).toBeTruthy()
    expect(view.getByLabelText('agents.fields.name').props.value).toBe('Unsaved variation')
    expect(management.save).toHaveBeenCalledTimes(1)
    await view.unmount()
  })
})

it('rejects invalid draft budgets locally and preserves a conflicted edit instead of overwriting', async () => {
  let feedback = EMPTY_APP_TOAST_QUEUE
  let id = 0
  mockToast.mockImplementation((options: AppFeedbackOptions) => {
    feedback = enqueueAppToast(feedback, { ...options, id: ++id, occurrences: 1 })
  })
  const { management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await waitFor(() => expect(view.getByText('Research')).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
  await waitFor(() => expect(view.getByLabelText('agents.fields.tokens')).toBeTruthy())
  await fireEvent.changeText(view.getByLabelText('agents.fields.tokens'), '-1')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(view.getByText('agents.invalid')).toBeTruthy())
  expect(view.getByRole('alert')).toHaveTextContent('agents.invalid')
  expect(feedback.active?.message).toBe('agents.invalid')
  expect(management.save).not.toHaveBeenCalled()
  await fireEvent.changeText(view.getByLabelText('agents.fields.tokens'), '1000')
  management.save.mockRejectedValueOnce(new AgentDefinitionConflictError())
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(view.getByText('agents.conflict')).toBeTruthy())
  expect(view.getByRole('alert')).toHaveTextContent('agents.conflict')
  expect(feedback.active?.title).toBe('agents.conflict')
  expect(feedback.pending).toEqual([])
  expect(view.getByLabelText('agents.fields.tokens').props.value).toBe('1000')
  expect(view.queryByRole('button', { name: 'common.save' })).toBeNull()
  management.newDraft.mockImplementationOnce(() => { throw new Error('Identity unavailable') })
  await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
  expect(view.getByRole('alert')).toHaveTextContent('agents.copyFailed')
  expect(view.getByLabelText('agents.fields.tokens').props.value).toBe('1000')
  await fireEvent.press(view.getByRole('button', { name: 'agents.editCopy' }))
  expect(view.getByText('agents.copyPreview')).toBeTruthy()
  expect(management.save).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(management.save).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'new-agent',
    budget: expect.objectContaining({ tokens: 1000 }) }), undefined, expect.any(AbortSignal))
  await view.unmount()
})

it('refreshes a replaced definition without exporting it until the user confirms the new version', async () => {
  const { management: repository, original } = fixture()
  const files = { selectJsonFile: jest.fn(), exportJsonFile: jest.fn().mockResolvedValue({ uri: 'local-file' }) }
  const management = createAgentDefinitionManagement({ repository, files, newId: () => 'unused' })
  const replacement = { ...original, name: 'Updated', revision: 2, instructions: 'New instructions' }
  let approve!: (accepted: boolean) => void
  const pending = new Promise<boolean>(resolve => { approve = resolve })
  mockConfirm.mockReturnValueOnce(pending)
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: 'agents.export' }))
  repository.get.mockResolvedValue(replacement)
  repository.list.mockResolvedValue([replacement])
  await act(async () => { approve(true); await pending })

  expect(files.exportJsonFile).not.toHaveBeenCalled()
  expect(mockConfirm.mock.calls[0][0].message).toBe('agents.exportWarning:Research:1')
  expect(view.getByRole('alert')).toHaveTextContent('agents.exportConflict')
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.exportConflict', tone: 'danger' }))
  await view.findByText('Updated')
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: 'agents.export' }))
  expect(mockConfirm.mock.calls[1][0].message).toBe('agents.exportWarning:Updated:2')
  expect(files.exportJsonFile).toHaveBeenCalledTimes(1)
  expect(JSON.parse(files.exportJsonFile.mock.calls[0][0])).toEqual(replacement)
  expect(view.queryByText('agents.exportConflict')).toBeNull()
  expect(view.getByText('agents.exported')).toBeTruthy()
  expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'agents.exported', replaceKey: mockToast.mock.calls[0][0].replaceKey }))
  await view.unmount()
})

it.each([
  ['android', 'downloads', 'exportDownloads', 'mint'],
  ['android', 'downloadsWithoutSharing', 'exportDownloadsWithoutSharing', 'amber'],
  ['android', 'prepared', 'exportShareOnly', 'amber'],
  ['web', 'prepared', 'exportBrowser', 'mint'],
] as const)('shows the privacy warning and actual %s export result: %s', async (os, outcome, key, tone) => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  try {
    const { management } = fixture()
    management.exportSaved.mockResolvedValueOnce(outcome)
    const view = await render(<AgentDefinitionsScreen management={management} />)
    await view.findByText('Research')
    await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
    await fireEvent.press(view.getByRole('button', { name: 'agents.export' }))
    const warning = 'agents.exportWarning:Research:1'
    expect(mockConfirm.mock.calls[0][0].message).toBe(os === 'android' ? warning + '\n\nagents.exportDownloadsWarning' : warning)
    expect(management.exportSaved).toHaveBeenCalledTimes(1)
    expect(view.getByText('agents.' + key)).toHaveProp('accessibilityLiveRegion', 'polite')
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.' + key, tone }))
    expect(view.queryByText('agents.exported')).toBeNull()
    await view.unmount()
  } finally { platform.restore() }
})

it('reports a failed export without showing private file paths or claiming a saved copy', async () => {
  const { management } = fixture()
  management.exportSaved.mockRejectedValueOnce(new Error('file:///private/agent.json'))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: 'agents.export' }))
  expect(view.getByRole('alert')).toHaveTextContent('agents.exportFailed')
  expect(mockToast).toHaveBeenCalledTimes(1)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agents.exportFailed', tone: 'danger' }))
  expect(JSON.stringify(mockToast.mock.calls)).not.toContain('file:///private/')
  expect(view.queryByText('agents.exportDownloads')).toBeNull()
  await view.unmount()
})

it('requires confirmation for local export and deletion, and does not act after cancelling', async () => {
  const { original, management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await waitFor(() => expect(view.getByText('Research')).toBeTruthy())
  mockConfirm.mockResolvedValue(false)
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: 'agents.export' }))
  await act(async () => { await Promise.resolve() })
  expect(management.exportSaved).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
  await act(async () => { await Promise.resolve() })
  expect(management.remove).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValue(true)
  await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm.mock.calls.at(-1)[0].message).toBe('agents.deleteMessage:Research:1')
  await waitFor(() => expect(management.remove).toHaveBeenCalledWith(original, expect.any(AbortSignal)))
  await view.unmount()
})

it('keeps storage errors distinct from an empty catalog', async () => {
  const { management } = fixture()
  management.list.mockRejectedValue(new Error('storage failure'))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await waitFor(() => expect(view.getByText('agents.readFailed')).toBeTruthy())
  expect(view.queryByText('agents.empty')).toBeNull()
  await view.unmount()
})

it('guards route Back and preserves a draft when discard is declined', async () => {
  const { management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await waitFor(() => expect(view.getByText('Research')).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Unsaved')
  const [blocked, remove] = mockPreventRemove.mock.calls.at(-1)!
  expect(blocked).toBe(true)
  const action = { type: 'GO_BACK' }
  mockConfirm.mockResolvedValueOnce(false)
  await act(async () => { remove({ data: { action } }); await Promise.resolve() })
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Unsaved')
  await act(async () => { remove({ data: { action } }); await Promise.resolve() })
  expect(mockDispatch).toHaveBeenCalledWith(action)
  await view.unmount()
})

it('loads references on demand, retries local read failure and saves selected IDs without authorizing tools', async () => {
  const { management } = fixture()
  const loadReferences = jest.fn().mockRejectedValueOnce(new Error('read failed')).mockResolvedValue({
    tools: [{ value: 'builtin:info', label: 'App information' }], knowledge: [{ value: 'doc-1', label: 'Project notes' }], skills: [], agents: [],
  })
  const view = await render(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.create' }))
  expect(loadReferences).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'settingsWorkspace.advanced' }))
  await waitFor(() => expect(view.getByText('settingsSubsystem.loadFailed')).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(loadReferences).toHaveBeenCalledTimes(2))
  const selectors = view.getAllByRole('button', { name: 'settingsReferences.choose' })
  expect(selectors[0]).toBeDisabled()
  await fireEvent.press(selectors[1])
  await fireEvent.press(view.getByLabelText('Project notes'))
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(management.save).toHaveBeenCalledWith(expect.objectContaining({ knowledgeIds: ['doc-1'], allowedToolIds: [] }), undefined, expect.anything()))
  await view.unmount()
})

it('blocks cached Agent reference choices while catalog reload is pending or failed and restores them only after retry', async () => {
  const { management } = fixture()
  const catalog = { tools: [], knowledge: [{ value: 'doc', label: 'Previously loaded notes' }], skills: [], agents: [] }
  let reject!: (error: Error) => void
  const pending = new Promise((_resolve, no) => { reject = no })
  const loadReferences = jest.fn().mockResolvedValueOnce(catalog).mockReturnValueOnce(pending).mockResolvedValueOnce(catalog)
  const view = await render(<AgentDefinitionsScreen management={management} loadReferences={loadReferences} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.create' }))
  const advanced = () => view.getByRole('button', { name: 'settingsWorkspace.advanced' })
  await fireEvent.press(advanced())
  await waitFor(() => expect(loadReferences).toHaveBeenCalledTimes(1))
  const chooseNotes = () => view.getAllByRole('button', { name: 'settingsReferences.choose' })[1]
  expect(chooseNotes()).toBeEnabled()
  await fireEvent.press(advanced())
  await fireEvent.press(advanced())
  expect(loadReferences).toHaveBeenCalledTimes(2)
  expect(chooseNotes()).toBeDisabled()
  expect(view.getByText('common.loading')).toBeTruthy()
  expect(view.getByRole('button', { name: 'common.save' })).toBeDisabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(management.save).not.toHaveBeenCalled()
  await act(async () => { reject(new Error('read unavailable')); await pending.catch(() => undefined) })
  expect(view.getByText('settingsSubsystem.loadFailed')).toBeTruthy()
  expect(chooseNotes()).toBeDisabled()
  expect(view.getByRole('button', { name: 'common.save' })).toBeEnabled()
  expect(management.save).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(chooseNotes()).toBeEnabled()
  await fireEvent.press(chooseNotes())
  await fireEvent.press(view.getByLabelText('Previously loaded notes'))
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(management.save).toHaveBeenCalledWith(expect.objectContaining({ knowledgeIds: ['doc'], allowedToolIds: [] }), undefined, expect.anything())
  await view.unmount()
})

it('does not queue duplicate route discard prompts for the same dirty editor', async () => {
  const { management } = fixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Unsaved')
  const [, remove] = mockPreventRemove.mock.calls.at(-1)!
  const action = { type: 'GO_BACK' }
  await act(async () => { remove({ data: { action } }); remove({ data: { action } }) })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await act(async () => { resolve(false); await Promise.resolve() })
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Unsaved')
  await view.unmount()
})

it.each([
  ['agents.export', 'exportSaved'],
  ['common.delete', 'remove'],
] as const)('does not start %s after a pending confirmation loses its screen lifetime', async (label, method) => {
  const { management } = fixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await waitFor(() => expect(view.getByText('Research')).toBeTruthy())
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: label }))
  const options = mockConfirm.mock.calls[0][0]
  await view.unmount()
  expect(options.signal.aborted).toBe(true)
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(management[method]).not.toHaveBeenCalled()
})

it.each([
  ['agents.export', 'exportSaved'],
  ['common.delete', 'remove'],
] as const)('cancels %s consent on blur and accepts a fresh request after refocus', async (label, method) => {
  const { management } = fixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: label }))
  const options = mockConfirm.mock.calls[0][0]
  mockFocused = false
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  mockFocused = true
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(options.signal.aborted).toBe(true)
  expect(management[method]).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByRole('button', { name: label }))
  expect(management[method]).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it.each([
  { label: 'agents.export', method: 'exportSaved', retirement: 'blur' },
  { label: 'common.delete', method: 'remove', retirement: 'blur' },
  { label: 'agents.export', method: 'exportSaved', retirement: 'management replacement' },
  { label: 'common.delete', method: 'remove', retirement: 'management replacement' },
] as const)('keeps fresh $label consent pending when old consent resolves after $retirement', async ({ label, method, retirement }) => {
  const { management } = fixture()
  const currentManagement = retirement === 'management replacement' ? fixture().management : management
  let resolveOld!: (approved: boolean) => void
  let resolveCurrent!: (approved: boolean) => void
  const oldConsent = new Promise<boolean>(resolve => { resolveOld = resolve })
  const currentConsent = new Promise<boolean>(resolve => { resolveCurrent = resolve })
  mockConfirm.mockReturnValueOnce(oldConsent).mockReturnValueOnce(currentConsent)
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: label }))
  const oldSignal = mockConfirm.mock.calls[0][0].signal as AbortSignal
  if (retirement === 'blur') {
    mockFocused = false
    await view.rerender(<AgentDefinitionsScreen management={management} />)
    mockFocused = true
  }
  await view.rerender(<AgentDefinitionsScreen management={currentManagement} />)
  expect(oldSignal.aborted).toBe(true)
  if (retirement === 'management replacement') {
    await view.findByText('Research')
    await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  }
  await fireEvent.press(view.getByRole('button', { name: label }))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  const currentSignal = mockConfirm.mock.calls[1][0].signal as AbortSignal
  expect(currentSignal).not.toBe(oldSignal)
  await act(async () => { resolveOld(true); await oldConsent })
  expect(management[method]).not.toHaveBeenCalled()
  expect(currentManagement[method]).not.toHaveBeenCalled()
  expect(view.getByRole('button', { name: label })).toBeDisabled()
  expect(currentSignal.aborted).toBe(false)
  await act(async () => { resolveCurrent(true); await currentConsent })
  expect(currentManagement[method]).toHaveBeenCalledTimes(1)
  expect(currentManagement[method].mock.calls[0].at(-1)).toBe(currentSignal)
  await view.unmount()
})

it.each(['resolved', 'rejected'] as const)('ignores a %s export after its confirmed operation loses focus', async outcome => {
  const { management } = fixture()
  let resolveExport!: (outcome: 'downloads') => void
  let rejectExport!: (error: Error) => void
  const pendingExport = new Promise<'downloads'>((resolve, reject) => { resolveExport = resolve; rejectExport = reject })
  management.exportSaved.mockReturnValueOnce(pendingExport)
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await view.findByText('Research')
  await fireEvent.press(view.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(view.getByRole('button', { name: 'agents.export' }))
  const exportSignal = management.exportSaved.mock.calls[0][1] as AbortSignal
  mockFocused = false
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  expect(exportSignal.aborted).toBe(true)
  mockFocused = true
  await view.rerender(<AgentDefinitionsScreen management={management} />)
  await act(async () => {
    if (outcome === 'resolved') resolveExport('downloads')
    else rejectExport(new Error('Retired export failed'))
    await pendingExport.catch(() => undefined)
  })
  expect(view.queryByText('agents.exported')).toBeNull()
  expect(view.queryByText('agents.exportDownloads')).toBeNull()
  expect(mockToast).not.toHaveBeenCalled()
  expect(view.queryByText('agents.exportFailed')).toBeNull()
  expect(view.getByRole('button', { name: 'agents.import' })).toBeEnabled()
  await view.unmount()
})

it('keeps a dirty Agent draft when the route prompt fails and allows a fresh prompt', async () => {
  const { management } = fixture()
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Unsaved')
  const [, remove] = mockPreventRemove.mock.calls.at(-1)!
  const action = { type: 'GO_BACK' }
  mockConfirm.mockRejectedValueOnce(new Error('prompt unavailable'))
  await act(async () => { remove({ data: { action } }); await Promise.resolve() })
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Unsaved')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { remove({ data: { action } }); await Promise.resolve() })
  expect(mockDispatch).toHaveBeenCalledWith(action)
  await view.unmount()
})

it('rejects route consent after the Agent draft changes and returns to the same text', async () => {
  const { management } = fixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const view = await render(<AgentDefinitionsScreen management={management} />)
  await fireEvent.press(view.getByRole('button', { name: 'agents.editNamed:Research' }))
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Reviewed')
  const [, remove] = mockPreventRemove.mock.calls.at(-1)!
  const action = { type: 'GO_BACK' }
  await act(async () => { remove({ data: { action } }) })
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Changed')
  await fireEvent.changeText(view.getByLabelText('agents.fields.name'), 'Reviewed')
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(view.getByLabelText('agents.fields.name').props.value).toBe('Reviewed')
  mockConfirm.mockResolvedValueOnce(true)
  const [, freshRemove] = mockPreventRemove.mock.calls.at(-1)!
  await act(async () => { freshRemove({ data: { action } }); await Promise.resolve() })
  expect(mockDispatch).toHaveBeenCalledWith(action)
  await view.unmount()
})
