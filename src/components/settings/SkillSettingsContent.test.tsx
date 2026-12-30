import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { SkillSettingsContent } from './SkillSettingsContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import type { AIProvider } from '@/types/providerContracts'
import { PROVIDER_PRESETS } from '@/modules/providers'
import { EMPTY_APP_TOAST_QUEUE, enqueueAppToast, type AppFeedbackOptions } from '@/components/ui/appFeedbackState'

let mockSkills: any[] = []
let mockEnabled = true
let mockProviders: AIProvider[] = []
let mockFocused = true
let mockWorkflowTemplates: any[] = []
const mockList = jest.fn()
const mockUpsert = jest.fn()
const mockConfirm = jest.fn()
const mockClipboard = jest.fn()
const mockImport = jest.fn()
const mockToast = jest.fn()
const mockDelete = jest.fn()
const mockClipboardWrite = jest.fn()
const mockFileWrite = jest.fn()
const mockFileDelete = jest.fn()
const mockShareAvailable = jest.fn()
const mockShare = jest.fn()
const mockPicker = jest.fn()
const mockImportRead = jest.fn()
const mockImportCleanup = jest.fn()
const mockReferences = jest.fn()
const mockToolchainCatalogRead = jest.fn()
const mockToolchainActionRequest = jest.fn()
const mockToolchainRegister = jest.fn()
let mockSkillActions: Record<string, () => void> = {}
// Keep provider selection and parameter policies real without loading unrelated runtimes.
jest.mock('@/modules/providers', () => ({
  ...jest.requireActual('@/modules/providers/providerRegistry'),
  ...jest.requireActual('@/modules/providers/providerParameterDefaults'),
  ...jest.requireActual('@/modules/providers/providerModelSelection'),
  ...jest.requireActual('@/modules/providers/providerModelCatalog'),
  ...jest.requireActual('@/modules/providers/providerCompatibilityCatalog'),
  ...jest.requireActual('@/modules/providers/providerFireworksReasoning'),
}))
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = require('react')
    const focused = mockFocused
    React.useEffect(() => focused ? callback() : undefined, [callback, focused])
  },
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('expo-clipboard', () => ({ getStringAsync: () => mockClipboard(), setStringAsync: (raw: string) => mockClipboardWrite(raw) }))
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///owned-cache/', documentDirectory: 'file:///documents/', EncodingType: { UTF8: 'utf8' },
  writeAsStringAsync: (...args: unknown[]) => mockFileWrite(...args), deleteAsync: (...args: unknown[]) => mockFileDelete(...args),
}))
jest.mock('expo-sharing', () => ({ isAvailableAsync: () => mockShareAvailable(), shareAsync: (...args: unknown[]) => mockShare(...args) }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: (...args: unknown[]) => mockPicker(...args) }))
jest.mock('@/platform/native/boundedImportFile', () => ({
  MAX_IMPORT_TEXT_FILE_BYTES: 20 * 1024 * 1024,
  isFileTooLargeError: (error: unknown) => error instanceof Error && error.message === 'error.fileTooLarge',
  readUtf8ImportFile: (...args: unknown[]) => mockImportRead(...args),
  deleteTemporaryImportCopy: (...args: unknown[]) => mockImportCleanup(...args),
}))
jest.mock('@/presentation/features/conversations/conversationSkillCommand', () => ({
  listSkills: () => mockList(), upsertSkill: (skill: unknown, options?: unknown) => options === undefined ? mockUpsert(skill) : mockUpsert(skill, options),
  deleteSkill: (id: string, options?: unknown) => mockDelete(id, options),
  exportSkill: () => 'portable skill',
  createBaseSkill: (skill: any) => ({ ...skill, id: skill.id ?? 'new', updatedAt: 2 }), importSkill: (raw: string) => mockImport(raw),
}))
jest.mock('@/bootstrap/androidWorkflowCatalog', () => ({ androidWorkflowCatalog: { list: () => mockWorkflowTemplates } }))
jest.mock('@/bootstrap/conversationToolCatalog', () => ({ listStaticConversationToolManifests: () => [] }))
jest.mock('@/bootstrap/settingsReferenceCatalog', () => ({ loadCapabilityReferenceCatalog: () => mockReferences() }))
const mockWorkflowStateSave = jest.fn()
const mockWorkflowSuggestionSave = jest.fn()
jest.mock('@/bootstrap/workflowSkills', () => ({
  isWorkflowSkill: (skill: any) => skill.workflow === true,
  isWorkflowSkillReviewRequired: () => false,
  getWorkflowSkillState: (skill: any) => skill.workflowState ?? 'disabled',
  extractWorkflowIdFromSkill: (skill: any) => skill.workflowId,
  extractWorkflowDefinitionsFromSkillSnapshot: () => [],
  mergeWorkflowSkillEditTags: (_: unknown, tags: unknown) => tags ?? [],
  buildWorkflowSkillReviewRequiredEdit: (_: unknown, skill: unknown) => skill,
  createWorkflowSkillSuggestion: (input: any) => ({ ok: true, skill: { workflow: true, workflowId: input.workflow.id, workflowState: 'disabled', id: `${input.workflow.id}-skill`, name: input.workflow.name, systemPrompt: 'Workflow prompt', tags: [], layer: 'advanced', priority: 20, updatedAt: 1 }, approvalSummary: 'Workflow approval' }),
  buildWorkflowSkillSavePreview: () => ({ requiredTools: [], acceptanceChecks: [], ragProfileRequirements: [], approvalSummary: 'Workflow approval' }),
  collectWorkflowRagProfileRequirements: () => [],
  saveApprovedWorkflowSkillState: (...args: unknown[]) => mockWorkflowStateSave(...args),
  saveApprovedWorkflowSkillSuggestion: (...args: unknown[]) => mockWorkflowSuggestionSave(...args),
}))
jest.mock('@/bootstrap/pluginManifest', () => ({}))
jest.mock('@/bootstrap/toolchainControlPlane', () => ({
  buildPersistedToolchainCatalogSnapshot: () => mockToolchainCatalogRead(),
  createPortableSkillToolchainManifest: (skill: any) => ({ id: skill.id }),
  createPortableSkillRegistrationActionRequest: (...args: unknown[]) => mockToolchainActionRequest(...args),
  applyAndPersistToolchainControlPlaneAction: (...args: unknown[]) => mockToolchainRegister(...args),
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ providers: mockProviders, settings: { skillsEnabled: mockEnabled }, updateSettings: jest.fn() }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('./SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { View, Pressable: MockPressable, Text, TextInput } = require('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: (props: any) => {
    if (props.accessibilityLabel === 'common.back') mockSkillActions.back = props.onPress
    return <MockPressable {...props} />
  }, IsleChip: Text, IsleInput: TextInput,
    IsleSelect: ({ options, onChange, disabled }: any) => <View>{options.map((option: any) => <MockPressable key={option.value} accessibilityLabel={option.label} disabled={disabled} onPress={() => onChange(option.value)}><Text>{option.label}</Text></MockPressable>)}</View>,
    IsleToggle: () => null, IsleListItem: ({ title, trailing }: any) => <View><Text>{title}</Text>{trailing}</View>,
    IsleButton: ({ label, ...props }: any) => {
      if (label === 'common.cancel') mockSkillActions.cancel = props.onPress
      if (label === 'skills.saveSkill' || label === 'settingsWorkspace.saving') mockSkillActions.save = props.onPress
      return <MockPressable accessibilityRole="button" {...props} accessibilityLabel={label}><Text>{label}</Text></MockPressable>
    },
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} />,
    useIsleDialog: () => ({ toast: mockToast, notice: mockToast, confirm: mockConfirm }),
  }
})

it('keeps catalog search and its list when an edited skill is saved or discarded', async () => {
  mockSkills.push({ ...mockSkills[0], id: 'other', name: 'Another skill', tags: ['research'] })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.changeText(screen.getByTestId('skill-catalog-search'), 'research')
  expect(screen.queryByText('Saved skill')).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Unsaved')
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByLabelText('skills.systemPrompt').props.value).toBe('Unsaved')
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByTestId('skill-catalog-search').props.value).toBe('research')
  expect(mockUpsert).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByLabelText('common.edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Saved revision')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(screen.getByTestId('skill-catalog-search').props.value).toBe('research')
  expect(screen.getByText('Saved revision')).toBeTruthy()
})
beforeEach(() => {
  jest.clearAllMocks()
  mockToast.mockReset()
  mockEnabled = true
  mockProviders = []
  mockFocused = true
  mockWorkflowTemplates = []
  mockSkillActions = {}
  mockList.mockReset().mockImplementation(async () => mockSkills)
  mockConfirm.mockResolvedValue(true)
  mockDelete.mockResolvedValue(undefined)
  mockClipboardWrite.mockResolvedValue(true)
  mockFileWrite.mockResolvedValue(undefined)
  mockFileDelete.mockResolvedValue(undefined)
  mockShareAvailable.mockResolvedValue(true)
  mockShare.mockResolvedValue(undefined)
  mockPicker.mockResolvedValue({ canceled: true })
  mockImportRead.mockResolvedValue('payload')
  mockImportCleanup.mockResolvedValue(undefined)
  mockReferences.mockReset().mockResolvedValue({ tools: [], knowledge: [] })
  mockToolchainCatalogRead.mockReset().mockResolvedValue({ registeredToolIds: [], androidControlPlane: { registeredToolCards: [] } })
  mockToolchainActionRequest.mockReset().mockReturnValue({ ok: true, request: { actionId: 'register-skill' } })
  mockToolchainRegister.mockReset().mockResolvedValue({ ok: true, application: { status: 'applied' } })
  mockWorkflowStateSave.mockReset().mockResolvedValue({ ok: true })
  mockWorkflowSuggestionSave.mockReset().mockResolvedValue({ ok: true, status: 'saved' })
  mockSkills = [{ id: 'existing', name: 'Saved skill', systemPrompt: 'Existing prompt', tags: [], layer: 'base', priority: 0, updatedAt: 1 }]
  mockUpsert.mockImplementation(async skill => { mockSkills = [...mockSkills.filter(item => item.id !== skill.id), skill]; return skill })
})

async function renderLiveSkillDraft() {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  return screen
}

it.each(['meeting', 'weekly', 'resume', 'compare', 'planner'])('offers %s as an editable personal draft without enrolling tools or data', async id => {
  mockEnabled = false
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  expect(screen.getByText('skills.personalTemplates.examples')).toBeTruthy()
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  const key = `skills.personalTemplates.${id}`
  await fireEvent.press(screen.getByLabelText(`${key}.name`))
  expect(screen.getByLabelText('skills.name')).toHaveProp('value', `${key}.name`)
  expect(screen.getByLabelText('skills.description')).toHaveProp('value', `${key}.description`)
  expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', `${key}.prompt\n\nskills.personalTemplates.sourceRules`)
  expect(mockUpsert).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'My revised instructions')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
    name: `${key}.name`, systemPrompt: 'My revised instructions', layer: 'base',
    enabledTools: undefined, knowledgeSources: undefined, providerId: undefined, firstUserMessage: undefined,
  }), { expectedSkill: null, signal: expect.any(AbortSignal) })
  expect(mockReferences).not.toHaveBeenCalled()
  expect(mockToolchainRegister).not.toHaveBeenCalled()
  expect(mockWorkflowSuggestionSave).not.toHaveBeenCalled()
  expect(screen.getByText('settingsSubsystem.paused')).toBeTruthy()
})

it('only replaces a changed draft after consent and never offers templates over a saved skill', async () => {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.press(screen.getByLabelText('skills.personalTemplates.meeting.name'))
  await fireEvent.press(screen.getByLabelText('skills.personalTemplates.weekly.name'))
  expect(mockConfirm).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('skills.name'), 'My draft')
  mockConfirm.mockResolvedValueOnce(false)
  const replace = () => fireEvent.press(screen.getByLabelText('skills.personalTemplates.planner.name'))
  await replace()
  expect(screen.getByLabelText('skills.name')).toHaveProp('value', 'My draft')
  await replace()
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText('skills.name')).toHaveProp('value', 'skills.personalTemplates.planner.name')
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('common.edit'))
  expect(screen.queryByLabelText('skills.personalTemplates.meeting.name')).toBeNull()
  expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', 'Existing prompt')
  expect(mockUpsert).not.toHaveBeenCalled()
})

it.each((['same', 'other', 'new'] as const).flatMap(visit =>
  (['fields', 'save', 'cancel'] as const).map(action => ({ visit, action })),
))('ignores retired skill editor controls on a $visit visit ($action)', async ({ visit, action }) => {
  const original = mockSkills[0]
  const other = { ...original, id: 'other', name: 'Other skill', systemPrompt: 'Other instructions', updatedAt: 0 }
  mockSkills.push(other)
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  try {
    await fireEvent.press(screen.getByTestId('settings-task-saved'))
    await fireEvent.press(screen.getAllByLabelText('common.edit')[0])
    await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
    const oldName = screen.getByLabelText('skills.name').props.onChangeText
    const oldPrompt = screen.getByLabelText('skills.systemPrompt').props.onChangeText
    const oldVariables = screen.getByLabelText('skills.variables').props.onChangeText
    const oldSave = mockSkillActions.save
    const oldCancel = mockSkillActions.cancel
    await fireEvent.press(screen.getByLabelText('common.back'))
    if (visit === 'new') {
      await fireEvent.press(screen.getByLabelText('common.back'))
      await fireEvent.press(screen.getByTestId('settings-task-edit'))
    } else {
      await fireEvent.press(screen.getAllByLabelText('common.edit')[visit === 'same' ? 0 : 1])
    }
    await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
    await fireEvent.changeText(screen.getByLabelText('skills.name'), 'Current draft name')
    await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Current draft instructions')
    await fireEvent.changeText(screen.getByLabelText('skills.variables'), '[{"name":"topic","type":"text"}]')
    mockConfirm.mockClear()
    mockToast.mockClear()
    const reads = mockList.mock.calls.length
    await act(async () => {
      if (action === 'fields') { oldName('Retired name'); oldPrompt('Retired instructions'); oldVariables('[]') }
      else if (action === 'save') oldSave()
      else oldCancel()
      await Promise.resolve()
    })
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(mockList).toHaveBeenCalledTimes(reads)
    expect(screen.getByLabelText('skills.name')).toHaveProp('value', 'Current draft name')
    expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', 'Current draft instructions')
    expect(screen.getByLabelText('skills.variables')).toHaveProp('value', '[{"name":"topic","type":"text"}]')
    await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
      id: visit === 'new' ? 'new' : visit === 'same' ? original.id : other.id,
      name: 'Current draft name', systemPrompt: 'Current draft instructions', variables: [{ name: 'topic', type: 'text' }],
    }), { expectedSkill: visit === 'new' ? null : visit === 'same' ? original : other, signal: expect.any(AbortSignal) })
    expect(screen.queryByLabelText('skills.systemPrompt')).toBeNull()
  } finally { await screen.unmount() }
})

it('blocks cancellation in the first pending skill save batch', async () => {
  let finish!: () => void
  mockUpsert.mockImplementationOnce((skill: object) => new Promise(resolve => {
    finish = () => { mockSkills = [...mockSkills, skill]; resolve(skill) }
  }))
  const screen = await renderLiveSkillDraft()
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Accepted instructions')
  const save = mockSkillActions.save
  const cancel = mockSkillActions.cancel
  try {
    await act(() => { save(); cancel() })
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', 'Accepted instructions')
    expect(screen.getByLabelText('settingsWorkspace.saving')).toBeDisabled()
  } finally {
    await act(async () => { finish(); await Promise.resolve() })
  }
  expect(screen.queryByLabelText('skills.systemPrompt')).toBeNull()
  expect(screen.getByText('Accepted instructions')).toBeTruthy()
  await screen.unmount()
})

it.each([
  ['skills.name', 'Latest skill name', 'cancel'],
  ['skills.name', 'Latest skill name', 'back'],
  ['skills.description', 'Latest description', 'cancel'],
  ['skills.description', 'Latest description', 'back'],
  ['skills.systemPrompt', 'Latest instructions', 'cancel'],
  ['skills.systemPrompt', 'Latest instructions', 'back'],
  ['skills.variables', '[{"name":"topic","type":"text"}]', 'cancel'],
  ['skills.variables', '[{"name":"topic","type":"text"}]', 'back'],
])('reviews a live skill draft in %s with %s before same-batch %s and releases its restored baseline', async (label, value, action) => {
  const screen = await renderLiveSkillDraft()
  mockConfirm.mockResolvedValueOnce(false)
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText(value)
    mockSkillActions[action]()
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText(label)).toHaveProp('value', value)
  expect(mockUpsert).not.toHaveBeenCalled()
  mockConfirm.mockClear()
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText('')
    mockSkillActions[action]()
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(screen.queryByLabelText('skills.systemPrompt')).toBeNull()
})

it.each([
  ['cancel', false], ['cancel', true], ['back', false], ['back', true],
] as const)('rejects a stale live skill draft %s approval after further edits (restored: %s)', async (action, restored) => {
  const screen = await renderLiveSkillDraft()
  let approve!: (value: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Reviewed instructions')
  await act(async () => { mockSkillActions[action]() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await act(async () => {
    const field = screen.getByLabelText('skills.systemPrompt')
    field.props.onChangeText('Latest instructions')
    if (restored) field.props.onChangeText('Reviewed instructions')
    approve(true)
    await Promise.resolve()
  })
  expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', restored ? 'Reviewed instructions' : 'Latest instructions')
  expect(mockUpsert).not.toHaveBeenCalled()
  await act(async () => { mockSkillActions[action]() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(screen.queryByLabelText('skills.systemPrompt')).toBeNull()
})

it('saves the latest live skill draft when its required prompt and metadata change in the same batch', async () => {
  const screen = await renderLiveSkillDraft()
  await act(async () => {
    screen.getByLabelText('skills.name').props.onChangeText('  Latest skill  ')
    screen.getByLabelText('skills.systemPrompt').props.onChangeText('  Latest instructions  ')
    screen.getByLabelText('skills.description').props.onChangeText('  Latest description  ')
    screen.getByLabelText('skills.tags').props.onChangeText('review, latest')
    mockSkillActions.save()
    await Promise.resolve()
  })
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
    name: 'Latest skill', systemPrompt: 'Latest instructions', description: 'Latest description', tags: ['review', 'latest'],
  }), expect.objectContaining({ expectedSkill: null }))
  expect(screen.queryByLabelText('skills.systemPrompt')).toBeNull()
  expect(screen.getByText('Latest skill')).toBeTruthy()
})

it('rejects an empty live skill prompt when clearing and saving share a batch', async () => {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('common.edit'))
  await act(async () => {
    screen.getByLabelText('skills.systemPrompt').props.onChangeText(' ')
    mockSkillActions.save()
    await Promise.resolve()
  })
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', ' ')
  expect(screen.getByRole('alert')).toHaveTextContent('skills.promptRequired')
})

it.each([false, true])('keeps a newer live skill draft after a pending save and rebases its next write (restored: %s)', async restored => {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('common.edit'))
  let finish!: () => void
  let saved: unknown
  mockUpsert.mockImplementationOnce((skill: object) => new Promise(resolve => {
    saved = { ...skill, version: '5' }
    finish = () => resolve(saved)
  }))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), ' Saved instructions ')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await act(async () => {
    const field = screen.getByLabelText('skills.systemPrompt')
    field.props.onChangeText('Latest instructions')
    if (restored) field.props.onChangeText(' Saved instructions ')
    finish()
    await Promise.resolve()
  })
  expect(screen.getByLabelText('skills.systemPrompt')).toHaveProp('value', restored ? ' Saved instructions ' : 'Latest instructions')
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.updated' }))
  mockConfirm.mockResolvedValueOnce(false)
  await act(async () => { mockSkillActions.cancel() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
    id: 'existing', systemPrompt: restored ? 'Saved instructions' : 'Latest instructions',
  }), expect.objectContaining({ expectedSkill: saved }))
})

it('continues a newly saved live skill draft using the created record on its next save', async () => {
  const screen = await renderLiveSkillDraft()
  let finish!: () => void
  let saved: unknown
  mockUpsert.mockImplementationOnce((skill: object) => new Promise(resolve => {
    saved = { ...skill, version: '1', createdAt: 10 }
    finish = () => resolve(saved)
  }))
  await fireEvent.changeText(screen.getByLabelText('skills.name'), 'First name')
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'New instructions')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'First name' }),
    expect.objectContaining({ expectedSkill: null }))
  await act(async () => {
    screen.getByLabelText('skills.name').props.onChangeText('Latest name')
    finish()
    await Promise.resolve()
  })
  expect(screen.getByLabelText('skills.name')).toHaveProp('value', 'Latest name')
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.created' }))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledTimes(2)
  expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({
    id: 'new', name: 'Latest name', systemPrompt: 'New instructions', version: '1', createdAt: 10,
  }), expect.objectContaining({ expectedSkill: saved }))
  expect(screen.queryByLabelText('skills.systemPrompt')).toBeNull()
  expect(screen.getByText('Latest name')).toBeTruthy()
})

it('updates save feedback after invalid fields are corrected, a write fails, and the same draft is retried', async () => {
  let feedback = EMPTY_APP_TOAST_QUEUE
  let id = 0
  mockToast.mockImplementation((options: AppFeedbackOptions) => {
    feedback = enqueueAppToast(feedback, { ...options, id: ++id, occurrences: 1 })
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(feedback.active?.title).toBe('skills.promptRequired')
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Keep the original instructions')
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  await fireEvent.changeText(screen.getByLabelText('skills.variables'), '{}')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(feedback.active?.title).toBe('skills.variablesInvalid')
  expect(mockUpsert).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('skills.variables'), '[]')
  mockUpsert.mockRejectedValueOnce(new Error('write failed'))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(feedback.active?.title).toBe('settingsWorkspace.saveFailed')
  expect(feedback.pending).toEqual([])
  expect(screen.getByLabelText('skills.systemPrompt').props.value).toBe('Keep the original instructions')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(feedback.active?.title).toBe('skills.created')
  expect(feedback.pending).toEqual([])
})

it('does not reuse a previous successful reference catalog while a reopened editor reload is pending or failed', async () => {
  mockReferences.mockResolvedValueOnce({ tools: [{ value: 'old-tool', label: 'Previously available tool' }], knowledge: [] })
  let reject!: (error: Error) => void
  const pending = new Promise((_resolve, no) => { reject = no })
  mockReferences.mockReturnValueOnce(pending)
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  const advanced = () => screen.getByRole('button', { name: /^settingsWorkspace\.advanced\./ })
  await fireEvent.press(advanced())
  expect(screen.getByLabelText('Previously available tool')).toBeEnabled()
  await fireEvent.press(advanced())
  await fireEvent.press(advanced())
  expect(mockReferences).toHaveBeenCalledTimes(2)
  expect(screen.getByText('common.loading')).toBeTruthy()
  expect(screen.getByLabelText('Previously available tool')).toBeDisabled()
  await act(async () => { reject(new Error('read unavailable')); await pending.catch(() => undefined) })
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(screen.getByLabelText('Previously available tool')).toBeDisabled()
  mockReferences.mockResolvedValueOnce({ tools: [{ value: 'old-tool', label: 'Previously available tool' }], knowledge: [] })
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  expect(screen.getByLabelText('Previously available tool')).toBeEnabled()
  await screen.unmount()
})
it('keeps the master pause and local read failures visible in subviews with a direct retry', async () => {
  mockEnabled = false
  mockList.mockRejectedValueOnce(new Error('local read failed'))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  expect(screen.getByText('settingsSubsystem.paused')).toBeTruthy()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('Saved skill')).toBeTruthy()
  await fireEvent.press(screen.getByLabelText('common.edit'))
  expect(screen.getByText('settingsSubsystem.paused')).toBeTruthy()
})

it('has one saved-skill entry and drops the editing object on a clean return before creation', async () => {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  expect(screen.queryByText('Saved skill')).toBeNull()
  expect(screen.getAllByTestId('settings-task-saved')).toHaveLength(1)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  expect(screen.getAllByText('Saved skill')).toHaveLength(1)
  await fireEvent.press(screen.getByLabelText('common.edit'))
  expect(screen.getByLabelText('skills.name').props.value).toBe('Saved skill')
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByText('Saved skill')).toBeTruthy()
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  expect(screen.getByLabelText('skills.name').props.value).toBe('')
  await fireEvent.changeText(screen.getByLabelText('skills.name'), 'New skill')
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'New prompt')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'new', name: 'New skill' }),
    expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
  expect(mockSkills.find(item => item.id === 'existing').systemPrompt).toBe('Existing prompt')
})
it('selects discovered credential-group models and aliases even when the top-level model list is empty', async () => {
  mockProviders = [{ id: 'p', name: 'Saved provider', type: PROVIDER_PRESETS.find(preset => preset.id === 'custom-endpoint')!.type, apiKey: '', enabled: true, models: [],
    modelAliases: [{ alias: 'Friendly model', model: 'group-model' }],
    credentialGroups: [{ id: 'g', label: 'Saved key', apiKey: '', enabled: true, lastModelSyncStatus: 'ok', availableModels: ['group-model'] }] }]
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Local skill')
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  await fireEvent.press(screen.getByLabelText('Saved provider'))
  expect(screen.getByLabelText('group-model')).toBeTruthy()
  await fireEvent.press(screen.getByLabelText('Friendly model'))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'p', model: 'Friendly model' }),
    expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
})
it('retains unsaved edits when return is declined and keeps failed saves retryable', async () => {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Draft')
  mockConfirm.mockResolvedValue(false)
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByLabelText('skills.systemPrompt').props.value).toBe('Draft')
  mockUpsert.mockRejectedValueOnce(new Error('write failed'))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(screen.getByLabelText('skills.systemPrompt').props.value).toBe('Draft')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert.mock.calls[0][0].id).toBe(mockUpsert.mock.calls[1][0].id)
})
it('serializes clipboard imports and surfaces write failure without losing the retry entry', async () => {
  mockClipboard.mockResolvedValue('payload')
  mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], id: 'imported' } })
  let reject!: (error: Error) => void
  mockUpsert.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByLabelText('common.back'))
  expect(screen.getByLabelText('skills.importClipboard')).toBeTruthy()
  await act(() => reject(new Error('disk full')))
  expect(screen.getByRole('alert')).toBeTruthy()
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  expect(mockUpsert).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each((['clipboard', 'file'] as const).flatMap(source =>
  ([false, true] as const).map(replacement => ({ source, replacement })),
))('keeps a committed $source skill import visible after readback fails (replacement: $replacement)', async ({ source, replacement }) => {
  const original = mockSkills[0]
  const imported = { ...original, id: replacement ? original.id : 'imported', name: 'Imported name', systemPrompt: 'Imported instructions' }
  const saved = { ...imported, name: 'Normalized saved name', updatedAt: 2 }
  mockClipboard.mockResolvedValue('payload')
  mockPicker.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///owned-cache/import.json', name: 'import.json' }] })
  mockImport.mockReturnValue({ ok: true, skill: imported })
  mockUpsert.mockImplementationOnce(async () => {
    mockSkills = [...mockSkills.filter(skill => skill.id !== saved.id), saved]
    mockList.mockRejectedValueOnce(new Error('catalog temporarily unavailable'))
    return saved
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText(source === 'clipboard' ? 'skills.importClipboard' : 'settings.chooseFile'))
  expect(mockUpsert).toHaveBeenCalledWith(imported, { expectedSkill: replacement ? original : null, signal: expect.any(AbortSignal) })
  expect(mockConfirm).toHaveBeenCalledTimes(replacement ? 1 : 0)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.imported' }))
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  expect(screen.getByText(saved.name)).toBeTruthy()
  expect(screen.getByText(saved.systemPrompt)).toBeTruthy()
  expect(screen.queryByText(imported.name)).toBeNull()
  expect(screen.queryAllByText(original.name)).toHaveLength(replacement ? 0 : 1)
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText(saved.name)).toBeTruthy()
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(replacement ? 1 : 0)
  expect(mockImport).toHaveBeenCalledTimes(1)
  expect(mockImportRead).toHaveBeenCalledTimes(source === 'file' ? 1 : 0)
  expect(mockImportCleanup).toHaveBeenCalledTimes(source === 'file' ? 1 : 0)
  expect(mockDelete).not.toHaveBeenCalled()
})

it('keeps an older skill registered when its catalog card is outside the display limit', async () => {
  const original = mockSkills[0]
  const other = { ...original, id: 'unregistered', name: 'Unregistered skill' }
  mockSkills.push(other)
  const visibleCards = Array.from({ length: 48 }, (_, index) => ({ kind: 'skill', toolId: `recent-skill-${index}` }))
  mockToolchainCatalogRead.mockResolvedValue({
    registeredToolIds: [original.id, ...visibleCards.map(card => card.toolId)],
    androidControlPlane: { registeredToolCards: visibleCards },
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  const originalCard = within(screen.getByTestId(`skill-card-${original.id}`))
  await fireEvent.press(originalCard.getByLabelText('capabilityExperience.moreActions'))
  expect(originalCard.queryByLabelText('skills.registerToolchain')).toBeNull()
  expect(originalCard.getByText('skills.toolchainRegistered')).toBeTruthy()
  const otherCard = within(screen.getByTestId(`skill-card-${other.id}`))
  await fireEvent.press(otherCard.getByLabelText('capabilityExperience.moreActions'))
  expect(otherCard.getByLabelText('skills.registerToolchain')).toBeEnabled()
  expect(mockToolchainActionRequest).not.toHaveBeenCalled()
  expect(mockToolchainRegister).not.toHaveBeenCalled()
  expect(mockUpsert).not.toHaveBeenCalled()
  await screen.unmount()
})

it('registers a selected skill outside the shared tool card window', async () => {
  const original = mockSkills[0]
  const selected = { ...original, id: 'selected-outside-window', name: 'Selected skill' }
  mockSkills = [...Array.from({ length: 41 }, (_, index) => ({ ...original, id: `earlier-${index}`, name: `Earlier skill ${index}` })), selected]
  const catalog = {
    registeredToolIds: [] as string[],
    androidControlPlane: {
      registeredToolCards: [],
      toolCards: Array.from({ length: 48 }, (_, index) => ({ id: `visible-tool-${index}` })),
    },
  }
  mockToolchainCatalogRead.mockResolvedValue(catalog)
  mockToolchainRegister.mockImplementationOnce(async () => {
    const savedCatalog = { ...catalog, registeredToolIds: [selected.id] }
    mockToolchainCatalogRead.mockResolvedValue(savedCatalog)
    return { ok: true, application: { status: 'applied' }, catalogSnapshot: savedCatalog }
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  try {
    await fireEvent.press(screen.getByTestId('settings-task-saved'))
    const selectedCard = () => within(screen.getByTestId(`skill-card-${selected.id}`))
    await fireEvent.press(selectedCard().getByLabelText('capabilityExperience.moreActions'))
    expect(selectedCard().getByLabelText('skills.registerToolchain')).toBeEnabled()
    await fireEvent.press(selectedCard().getByLabelText('skills.registerToolchain'))
    expect(mockToolchainActionRequest).toHaveBeenCalledTimes(1)
    expect(mockToolchainActionRequest).toHaveBeenCalledWith(selected)
    expect(mockToolchainRegister).toHaveBeenCalledTimes(1)
    expect(mockToolchainRegister).toHaveBeenCalledWith({ actionRequest: { actionId: 'register-skill' } })
    expect(selectedCard().queryByLabelText('skills.registerToolchain')).toBeNull()
    expect(selectedCard().getByText('skills.toolchainRegistered')).toBeTruthy()
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.toolchainRegistered', tone: 'mint' }))
    expect(mockUpsert).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it.each(['skills', 'toolchain'] as const)('keeps a committed toolchain registration visible after %s readback fails and retries only the read', async readSource => {
  const original = mockSkills[0]
  const other = { ...original, id: 'other', name: 'Other skill' }
  mockSkills.push(other)
  const registeredCatalog = { registeredToolIds: [original.id], androidControlPlane: { registeredToolCards: [{ kind: 'skill', toolId: original.id }] } }
  mockToolchainRegister.mockImplementationOnce(async () => {
    mockToolchainCatalogRead.mockResolvedValue(registeredCatalog)
    const failure = new Error('catalog temporarily unavailable')
    if (readSource === 'skills') mockList.mockRejectedValueOnce(failure)
    else mockToolchainCatalogRead.mockRejectedValueOnce(failure)
    return { ok: true, application: { status: 'applied' }, catalogSnapshot: registeredCatalog }
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  const targetCard = () => within(screen.getByTestId(`skill-card-${original.id}`))
  const otherCard = () => within(screen.getByTestId(`skill-card-${other.id}`))
  await fireEvent.press(targetCard().getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(targetCard().getByLabelText('skills.registerToolchain'))
  expect(mockToolchainActionRequest).toHaveBeenCalledWith(original)
  expect(mockToolchainRegister).toHaveBeenCalledWith({ actionRequest: { actionId: 'register-skill' } })
  expect(targetCard().queryByLabelText('skills.registerToolchain')).toBeNull()
  expect(targetCard().getByText('skills.toolchainRegistered')).toBeTruthy()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.toolchainRegistered', tone: 'mint' }))
  await fireEvent.press(otherCard().getByLabelText('capabilityExperience.moreActions'))
  expect(otherCard().getByLabelText('skills.registerToolchain')).toBeEnabled()
  const skillReads = mockList.mock.calls.length
  const catalogReads = mockToolchainCatalogRead.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(mockList).toHaveBeenCalledTimes(skillReads + 1)
  expect(mockToolchainCatalogRead).toHaveBeenCalledTimes(catalogReads + 1)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(targetCard().getByText('skills.toolchainRegistered')).toBeTruthy()
  expect(otherCard().getByLabelText('skills.registerToolchain')).toBeEnabled()
  expect(mockToolchainRegister).toHaveBeenCalledTimes(1)
  expect(mockToolchainActionRequest).toHaveBeenCalledTimes(1)
  expect(mockUpsert).not.toHaveBeenCalled()
  await screen.unmount()
})

it.each(['blocked', 'denied', 'reject'] as const)('does not mark a skill registered when toolchain persistence is %s', async outcome => {
  if (outcome === 'reject') mockToolchainRegister.mockRejectedValueOnce(new Error('storage unavailable'))
  else mockToolchainRegister.mockResolvedValueOnce({ ok: outcome === 'blocked', application: { status: 'blocked' } })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  const reads = mockToolchainCatalogRead.mock.calls.length
  await fireEvent.press(screen.getByLabelText('skills.registerToolchain'))
  expect(screen.getByLabelText('skills.registerToolchain')).toBeEnabled()
  expect(screen.queryByText('skills.toolchainRegistered')).toBeNull()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.toolchainRegistered' }))
  expect(mockToolchainRegister).toHaveBeenCalledTimes(1)
  expect(mockToolchainCatalogRead).toHaveBeenCalledTimes(reads + (outcome === 'reject' ? 0 : 1))
  if (outcome === 'reject') expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  else expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.toolchainRegistrationFailed', tone: 'amber' }))
  await screen.unmount()
})

it.each(['registration', 'readback'] as const)('does not notify or start another read after unmounting during toolchain %s', async stage => {
  const registeredCatalog = { registeredToolIds: [mockSkills[0].id], androidControlPlane: { registeredToolCards: [{ kind: 'skill', toolId: mockSkills[0].id }] } }
  const result = { ok: true, application: { status: 'applied' }, catalogSnapshot: registeredCatalog }
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  const initialSkillReads = mockList.mock.calls.length
  const initialCatalogReads = mockToolchainCatalogRead.mock.calls.length
  if (stage === 'registration') {
    mockToolchainRegister.mockImplementationOnce(async () => { await pending; return result })
  } else {
    mockToolchainRegister.mockResolvedValueOnce(result)
    mockToolchainCatalogRead.mockImplementationOnce(async () => { await pending; return registeredCatalog })
  }
  await fireEvent.press(screen.getByLabelText('skills.registerToolchain'))
  expect(mockToolchainRegister).toHaveBeenCalledTimes(1)
  const readbackCount = stage === 'readback' ? 1 : 0
  expect(mockList).toHaveBeenCalledTimes(initialSkillReads + readbackCount)
  expect(mockToolchainCatalogRead).toHaveBeenCalledTimes(initialCatalogReads + readbackCount)
  await screen.unmount()
  await act(async () => { finish(); await pending })
  expect(mockToast).not.toHaveBeenCalled()
  expect(mockList).toHaveBeenCalledTimes(initialSkillReads + readbackCount)
  expect(mockToolchainCatalogRead).toHaveBeenCalledTimes(initialCatalogReads + readbackCount)
  expect(mockToolchainRegister).toHaveBeenCalledTimes(1)
})

it('does not persist clipboard input that arrives after its screen unmounts', async () => {
  let resolve!: (raw: string) => void
  mockClipboard.mockImplementationOnce(() => new Promise<string>(settle => { resolve = settle }))
  mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], id: 'imported' } })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  await screen.unmount()
  await act(async () => { resolve('late payload'); await Promise.resolve() })
  expect(mockUpsert).not.toHaveBeenCalled()
})

it('does not delete a skill after the pending confirmation loses its screen lifetime', async () => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  const options = mockConfirm.mock.calls[0][0]
  await screen.unmount()
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockDelete).not.toHaveBeenCalled()
  expect(options.signal?.aborted).toBe(true)
})

it('keeps a committed skill deletion visible when catalog readback fails and retries only the read', async () => {
  const original = mockSkills[0]
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  mockDelete.mockImplementationOnce(async id => { mockSkills = mockSkills.filter(skill => skill.id !== id) })
  mockList.mockRejectedValueOnce(new Error('catalog temporarily unavailable'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockSkills).toEqual([])
  expect(screen.queryByText(original.name)).toBeNull()
  expect(screen.queryByLabelText('common.delete')).toBeNull()
  expect(screen.getByText('skills.empty')).toBeTruthy()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(mockDelete).toHaveBeenCalledWith(original.id, { expectedSkill: original, signal: expect.any(AbortSignal) })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.deleted', message: original.name }))
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('skills.empty')).toBeTruthy()
  expect(mockDelete).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockUpsert).not.toHaveBeenCalled()
})

it('keeps the saved skill visible when its deletion is rejected before persistence', async () => {
  const original = mockSkills[0]
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  mockDelete.mockRejectedValueOnce(Object.assign(new Error('concurrent edit'), { name: 'ConversationSkillConflictError' }))
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(mockSkills).toEqual([original])
  expect(screen.getByText(original.name)).toBeTruthy()
  expect(screen.getByLabelText('common.delete')).toBeEnabled()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.conflict')
  expect(mockList).toHaveBeenCalledTimes(reads)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.deleted' }))
})

it('requires an explicit cancelable confirmation before an import replaces a saved ID', async () => {
  mockClipboard.mockResolvedValue('payload')
  mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], systemPrompt: 'Imported replacement' } })
  mockConfirm.mockResolvedValue(false)
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger' }))
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockSkills[0].systemPrompt).toBe('Existing prompt')
})

it.each(['enabled', 'disabled'] as const)('keeps a committed workflow state change visible after readback fails (initial: %s)', async initialState => {
  const original = { ...mockSkills[0], workflow: true, workflowState: initialState }
  const other = { ...mockSkills[0], id: 'other', name: 'Other saved skill' }
  const nextState = initialState === 'enabled' ? 'disabled' : 'enabled'
  const saved = { ...original, workflowState: nextState, updatedAt: 2 }
  mockSkills = [original, other]
  mockWorkflowStateSave.mockImplementationOnce(async () => {
    mockSkills = [saved, other]
    mockList.mockRejectedValueOnce(new Error('catalog temporarily unavailable'))
    return { ok: true, status: 'saved', requiresUserApproval: true, skill: saved }
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-workflows'))
  const actionLabel = initialState === 'enabled' ? 'skills.disableWorkflow' : 'skills.enableWorkflow'
  const nextActionLabel = initialState === 'enabled' ? 'skills.enableWorkflow' : 'skills.disableWorkflow'
  await fireEvent.press(screen.getByLabelText(actionLabel))
  expect(mockWorkflowStateSave).toHaveBeenCalledWith(expect.objectContaining({
    skill: original, state: nextState, signal: expect.any(AbortSignal),
    approval: expect.objectContaining({ approved: true, approvedBy: 'settings' }),
  }))
  expect(original.workflowState).toBe(initialState)
  expect(screen.getByText(nextState === 'enabled' ? 'settings.enabled' : 'settings.disabled')).toBeTruthy()
  expect(screen.getByLabelText(nextActionLabel)).toBeEnabled()
  expect(screen.queryByLabelText(actionLabel)).toBeNull()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: nextState === 'enabled' ? 'skills.agentWorkflowEnabled' : 'skills.agentWorkflowDisabled' }))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  expect(screen.getByText(other.name)).toBeTruthy()
  expect(screen.queryByText(saved.name)).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-workflows'))
  expect(screen.getByText(saved.name)).toBeTruthy()
  expect(screen.getByLabelText(nextActionLabel)).toBeEnabled()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  expect(mockList).toHaveBeenCalledTimes(reads)
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByLabelText(nextActionLabel)).toBeEnabled()
  expect(mockWorkflowStateSave).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
})

it.each((['enabled', 'disabled'] as const).flatMap(initialState =>
  (['blocked', 'rejected'] as const).map(outcome => ({ initialState, outcome })),
))('keeps the original workflow state when saving is $outcome (initial: $initialState)', async ({ initialState, outcome }) => {
  const original = { ...mockSkills[0], workflow: true, workflowState: initialState }
  mockSkills = [original]
  if (outcome === 'blocked') mockWorkflowStateSave.mockResolvedValueOnce({ ok: false, status: 'blocked', requiresUserApproval: true, reason: 'missing_skill' })
  else mockWorkflowStateSave.mockRejectedValueOnce(new Error('storage unavailable'))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-workflows'))
  const actionLabel = initialState === 'enabled' ? 'skills.disableWorkflow' : 'skills.enableWorkflow'
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText(actionLabel))
  expect(screen.getByText(initialState === 'enabled' ? 'settings.enabled' : 'settings.disabled')).toBeTruthy()
  expect(screen.getByLabelText(actionLabel)).toBeEnabled()
  expect(mockSkills).toEqual([original])
  expect(mockWorkflowStateSave).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockList).toHaveBeenCalledTimes(reads)
  if (outcome === 'blocked') {
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.agentWorkflowStateBlocked', message: 'missing_skill' }))
    expect(screen.queryByRole('alert')).toBeNull()
  } else {
    expect(mockToast).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  }
})

it.each(['saved', 'already_saved'] as const)('keeps a committed workflow template visible after readback fails (%s)', async status => {
  const original = mockSkills[0]
  const workflow = { id: 'fixture-workflow', name: 'Fixture workflow', description: 'Reviewed workflow', acceptanceChecks: [], permissionCeiling: 'read-only', steps: [] }
  const saved = { ...original, id: `${workflow.id}-skill`, name: 'Normalized saved workflow', systemPrompt: 'Normalized workflow instructions', workflow: true, workflowId: workflow.id, workflowState: 'disabled', updatedAt: 2 }
  mockWorkflowTemplates = [workflow]
  mockSkills = status === 'already_saved' ? [original, saved] : [original]
  mockList.mockResolvedValueOnce([original])
  mockWorkflowSuggestionSave.mockImplementationOnce(async () => {
    if (status === 'saved') mockSkills = [...mockSkills, saved]
    mockList.mockRejectedValueOnce(new Error('catalog temporarily unavailable'))
    return { ok: true, status, requiresUserApproval: true, skill: saved, approvalSummary: 'Workflow approval' }
  })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-templates'))
  await fireEvent.press(screen.getByLabelText('skills.installWorkflowTemplate'))
  expect(mockWorkflowSuggestionSave).toHaveBeenCalledWith(expect.objectContaining({
    suggestion: expect.objectContaining({ skill: expect.objectContaining({ id: saved.id, name: workflow.name }) }),
    signal: expect.any(AbortSignal),
    approval: expect.objectContaining({ approved: true, approvedBy: 'settings-template' }),
  }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: status === 'already_saved' ? 'skills.workflowTemplateAlreadyInstalled' : 'skills.workflowTemplateInstalled' }))
  expect(screen.getByLabelText('skills.workflowTemplateAlreadyInstalled')).toBeDisabled()
  expect(screen.queryByLabelText('skills.installWorkflowTemplate')).toBeNull()
  expect(screen.queryByText('skills.workflowTemplateAvailable')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  await fireEvent.press(screen.getByLabelText('skills.workflowTemplateAlreadyInstalled'))
  expect(mockWorkflowSuggestionSave).toHaveBeenCalledTimes(1)
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-workflows'))
  expect(screen.getByText(saved.name)).toBeTruthy()
  expect(screen.getByText(saved.systemPrompt)).toBeTruthy()
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  expect(screen.getByText(original.name)).toBeTruthy()
  expect(screen.queryByText(saved.name)).toBeNull()
  expect(mockList).toHaveBeenCalledTimes(reads)
  expect(screen.getByRole('alert')).toHaveTextContent('settingsSubsystem.loadFailed')
  await fireEvent.press(screen.getByLabelText('common.retry'))
  expect(mockList).toHaveBeenCalledTimes(reads + 1)
  expect(screen.queryByRole('alert')).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-templates'))
  expect(screen.getByLabelText('skills.workflowTemplateAlreadyInstalled')).toBeDisabled()
  expect(mockWorkflowSuggestionSave).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
})

it.each(['blocked', 'rejected'] as const)('keeps a workflow template available when saving is %s', async outcome => {
  const original = mockSkills[0]
  mockWorkflowTemplates = [{ id: 'fixture-workflow', name: 'Fixture workflow', description: 'Reviewed workflow', acceptanceChecks: [], permissionCeiling: 'read-only', steps: [] }]
  if (outcome === 'blocked') mockWorkflowSuggestionSave.mockResolvedValueOnce({ ok: false, status: 'blocked', requiresUserApproval: true, reason: 'skill_id_conflict', approvalSummary: 'Workflow approval' })
  else mockWorkflowSuggestionSave.mockRejectedValueOnce(new Error('storage unavailable'))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-templates'))
  const reads = mockList.mock.calls.length
  await fireEvent.press(screen.getByLabelText('skills.installWorkflowTemplate'))
  expect(screen.getByLabelText('skills.installWorkflowTemplate')).toBeEnabled()
  expect(screen.getByText('skills.workflowTemplateAvailable')).toBeTruthy()
  expect(screen.queryByLabelText('skills.workflowTemplateAlreadyInstalled')).toBeNull()
  expect(mockSkills).toEqual([original])
  expect(mockWorkflowSuggestionSave).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockList).toHaveBeenCalledTimes(reads)
  if (outcome === 'blocked') {
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.workflowTemplateUnavailable', message: 'skill_id_conflict' }))
    expect(screen.queryByRole('alert')).toBeNull()
  } else {
    expect(mockToast).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  }
})

describe('skill confirmation focus lifetime', () => {
  type Action = 'import' | 'delete' | 'state' | 'template'
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
  }

  async function confirmationScreen(action: Action) {
    if (action === 'import') {
      mockClipboard.mockResolvedValue('payload')
      mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], systemPrompt: 'Reviewed import' } })
    }
    if (action === 'state') mockSkills = [{ ...mockSkills[0], workflow: true, workflowState: 'disabled' }]
    if (action === 'template') mockWorkflowTemplates = [{ id: 'fixture-workflow', name: 'Fixture workflow', description: 'Reviewed workflow', acceptanceChecks: [], permissionCeiling: 'read-only', steps: [] }]
    const element = () => <SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>
    const screen = await render(element())
    const task = action === 'delete' ? 'saved' : action === 'state' ? 'workflows' : action === 'template' ? 'templates' : 'import'
    await fireEvent.press(screen.getByTestId(`settings-task-${task}`))
    if (action === 'delete') await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
    const label = action === 'import' ? 'skills.importClipboard' : action === 'delete' ? 'common.delete' : action === 'state' ? 'skills.enableWorkflow' : 'skills.installWorkflowTemplate'
    const press = () => fireEvent.press(screen.getByLabelText(label))
    const adapter = action === 'import' ? mockUpsert : action === 'delete' ? mockDelete : action === 'state' ? mockWorkflowStateSave : mockWorkflowSuggestionSave
    return {
      screen, label, press, adapter,
      focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
      writeSignal: () => (action === 'state' || action === 'template' ? adapter.mock.calls[0][0].signal : adapter.mock.calls[0][1].signal) as AbortSignal,
    }
  }

  it.each(['import', 'delete', 'state', 'template'] as const)('retires an old %s approval on blur without releasing its pending lock', async action => {
    const confirmation = deferred<boolean>()
    mockConfirm.mockReturnValueOnce(confirmation.promise)
    if (action === 'delete') mockDelete.mockImplementationOnce(async id => { mockSkills = mockSkills.filter(skill => skill.id !== id) })
    const { screen, label, press, adapter, focus } = await confirmationScreen(action)
    try {
      await act(async () => { press() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
      const reads = mockList.mock.calls.length
      await focus(false)
      await focus(true)
      const retiredBeforeSettlement = signal.aborted
      expect(screen.getByLabelText(label)).toBeDisabled()
      await act(async () => { press() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(adapter).not.toHaveBeenCalled()
      expect(mockList).toHaveBeenCalledTimes(reads)

      await act(async () => { confirmation.resolve(true); await confirmation.promise })
      expect(adapter).not.toHaveBeenCalled()
      expect(mockList).toHaveBeenCalledTimes(reads)
      expect(mockToast).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByLabelText(label)).toBeEnabled()
      expect(retiredBeforeSettlement).toBe(true)

      await act(async () => { press() })
      await waitFor(() => expect(adapter).toHaveBeenCalledTimes(1))
      expect(mockConfirm).toHaveBeenCalledTimes(2)
      expect(mockConfirm.mock.calls[1][0].signal).not.toBe(signal)
      expect(mockConfirm.mock.calls[1][0].signal.aborted).toBe(false)
      if (action === 'delete') {
        await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.deleted' })))
        expect(mockSkills).toEqual([])
        expect(screen.getByText('skills.empty')).toBeTruthy()
        expect(screen.queryByLabelText(label)).toBeNull()
      } else {
        expect(screen.getByLabelText(label)).toBeEnabled()
      }
    } finally {
      await act(async () => { confirmation.resolve(false); await confirmation.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it.each(['import', 'delete'] as const)('does not show an expired %s confirmation error after refocus and accepts fresh consent', async action => {
    const confirmation = deferred<boolean>()
    mockConfirm.mockReturnValueOnce(confirmation.promise)
    const { screen, label, press, adapter, focus } = await confirmationScreen(action)
    try {
      await act(async () => { press() })
      const reads = mockList.mock.calls.length
      await focus(false)
      await focus(true)
      await act(async () => { confirmation.reject(new Error('Owned confirmation rejected after blur')); await confirmation.promise.catch(() => undefined) })
      expect(adapter).not.toHaveBeenCalled()
      expect(mockList).toHaveBeenCalledTimes(reads)
      expect(mockToast).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByLabelText(label)).toBeEnabled()
      await act(async () => { press() })
      expect(adapter).toHaveBeenCalledTimes(1)
      expect(mockConfirm).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => { confirmation.resolve(false); await confirmation.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('does not open an import replacement confirmation if its catalog lookup finishes while blurred', async () => {
    mockClipboard.mockResolvedValue('payload')
    mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], systemPrompt: 'Reviewed import' } })
    let resolveCatalog!: (skills: typeof mockSkills) => void
    const catalog = new Promise<typeof mockSkills>(resolve => { resolveCatalog = resolve })
    const { screen, label, press, adapter, focus } = await confirmationScreen('import')
    mockList.mockReturnValueOnce(catalog)
    try {
      await act(async () => { press() })
      expect(mockList).toHaveBeenCalledTimes(2)
      await focus(false)
      await focus(true)
      expect(screen.getByLabelText(label)).toBeDisabled()
      await act(async () => { press() })
      await act(async () => { resolveCatalog(mockSkills); await catalog })
      expect(mockConfirm).not.toHaveBeenCalled()
      expect(adapter).not.toHaveBeenCalled()
      expect(mockToast).not.toHaveBeenCalled()
      await waitFor(() => expect(screen.getByLabelText(label)).toBeEnabled())

      expect(mockConfirm).not.toHaveBeenCalled()
      await act(async () => { press() })
      await waitFor(() => expect(adapter).toHaveBeenCalledTimes(1))
      expect(mockConfirm).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { resolveCatalog(mockSkills); await catalog })
      await screen.unmount()
    }
  })

  describe('import preparation focus lifetime', () => {
    async function importScreen() {
      const element = () => <SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>
      const screen = await render(element())
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      return {
        screen,
        focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
      }
    }

    function useFreshImportedSkill() {
      mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], id: 'fresh-skill', name: 'Fresh skill' } })
    }

    it('ignores clipboard text that arrives after blur/refocus, keeps the operation locked, then permits a fresh import', async () => {
      const clipboard = deferred<string>()
      mockClipboard.mockReturnValueOnce(clipboard.promise).mockResolvedValueOnce('payload')
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      const reads = mockList.mock.calls.length
      try {
        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        await focus(false)
        await focus(true)
        expect(screen.getByLabelText('skills.importClipboard')).toBeDisabled()
        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        await act(async () => { clipboard.resolve('payload'); await clipboard.promise })
        await waitFor(() => expect(screen.getByLabelText('skills.importClipboard')).toBeEnabled())
        expect(mockImport).not.toHaveBeenCalled()
        expect(mockList).toHaveBeenCalledTimes(reads)
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockUpsert).not.toHaveBeenCalled()
        expect(mockToast).not.toHaveBeenCalled()

        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'fresh-skill' }), expect.objectContaining({ expectedSkill: null }))
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { clipboard.resolve('payload'); await clipboard.promise })
        await screen.unmount()
      }
    })

    it('suppresses a clipboard read failure from a blurred operation and allows retry', async () => {
      const clipboard = deferred<string>()
      mockClipboard.mockReturnValueOnce(clipboard.promise).mockResolvedValueOnce('payload')
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      try {
        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        await focus(false)
        await focus(true)
        expect(screen.getByLabelText('skills.importClipboard')).toBeDisabled()
        await act(async () => { clipboard.reject(new Error('Clipboard unavailable')); await clipboard.promise.catch(() => undefined) })
        await waitFor(() => expect(screen.getByLabelText('skills.importClipboard')).toBeEnabled())
        expect(screen.queryByRole('alert')).toBeNull()
        expect(mockImport).not.toHaveBeenCalled()
        expect(mockList).toHaveBeenCalledTimes(1)
        expect(mockUpsert).not.toHaveBeenCalled()
        expect(mockToast).not.toHaveBeenCalled()

        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { clipboard.resolve('payload'); await clipboard.promise.catch(() => undefined) })
        await screen.unmount()
      }
    })

    it('does not save an unconflicted skill when its catalog lookup finishes after blur/refocus', async () => {
      const catalog = deferred<typeof mockSkills>()
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      mockList.mockReturnValueOnce(catalog.promise)
      try {
        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        expect(mockList).toHaveBeenCalledTimes(2)
        await focus(false)
        await focus(true)
        expect(screen.getByLabelText('skills.importClipboard')).toBeDisabled()
        await act(async () => { catalog.resolve(mockSkills); await catalog.promise })
        await waitFor(() => expect(screen.getByLabelText('skills.importClipboard')).toBeEnabled())
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockUpsert).not.toHaveBeenCalled()
        expect(mockToast).not.toHaveBeenCalled()

        await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { catalog.resolve(mockSkills); await catalog.promise })
        await screen.unmount()
      }
    })

    it('cleans up a native picker result that arrives after blur/refocus without reading it', async () => {
      const selection = deferred<unknown>()
      const uri = 'file:///owned-cache/late-skill.json'
      mockPicker.mockReturnValueOnce(selection.promise).mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'late-skill.json' }] })
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      try {
        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await focus(false)
        await focus(true)
        expect(screen.getByLabelText('settings.chooseFile')).toBeDisabled()
        await act(async () => { selection.resolve({ canceled: false, assets: [{ uri, name: 'late-skill.json' }] }); await selection.promise })
        await waitFor(() => expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled())
        expect(mockImportCleanup).toHaveBeenCalledWith(uri, { assumeTemporaryCopy: true })
        expect(mockImportRead).not.toHaveBeenCalled()
        expect(mockImport).not.toHaveBeenCalled()
        expect(mockList).toHaveBeenCalledTimes(1)
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockUpsert).not.toHaveBeenCalled()
        expect(mockToast).not.toHaveBeenCalled()

        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        expect(mockImportRead).toHaveBeenCalledTimes(1)
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { selection.resolve({ canceled: true }); await selection.promise })
        await screen.unmount()
      }
    })

    it('ignores file contents that finish after blur/refocus, keeps the operation locked, then permits retry', async () => {
      const body = deferred<string>()
      mockPicker.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///owned-cache/slow.json', name: 'slow.json' }] })
      mockImportRead.mockReturnValueOnce(body.promise)
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      try {
        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockImportRead).toHaveBeenCalledTimes(1))
        const reads = mockList.mock.calls.length
        await focus(false)
        await focus(true)
        expect(screen.getByLabelText('settings.chooseFile')).toBeDisabled()
        await act(async () => { body.resolve('payload'); await body.promise })
        await waitFor(() => expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled())
        expect(mockImport).not.toHaveBeenCalled()
        expect(mockList).toHaveBeenCalledTimes(reads)
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockUpsert).not.toHaveBeenCalled()
        expect(mockToast).not.toHaveBeenCalled()

        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        expect(mockImport).toHaveBeenCalledWith('payload')
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { body.resolve('payload'); await body.promise })
        await screen.unmount()
      }
    })

    it('suppresses a file read failure from a blurred operation and allows retry', async () => {
      const body = deferred<string>()
      mockPicker.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///owned-cache/slow.json', name: 'slow.json' }] })
      mockImportRead.mockReturnValueOnce(body.promise)
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      try {
        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockImportRead).toHaveBeenCalledTimes(1))
        await focus(false)
        await focus(true)
        await act(async () => { body.reject(new Error('Read failed')); await body.promise.catch(() => undefined) })
        await waitFor(() => expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled())
        expect(screen.queryByRole('alert')).toBeNull()
        expect(mockImport).not.toHaveBeenCalled()
        expect(mockConfirm).not.toHaveBeenCalled()
        expect(mockUpsert).not.toHaveBeenCalled()
        expect(mockToast).not.toHaveBeenCalled()
        expect(mockImportCleanup).toHaveBeenCalledWith('file:///owned-cache/slow.json', { assumeTemporaryCopy: true })

        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        expect(mockImportRead).toHaveBeenCalledTimes(2)
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { body.resolve('payload'); await body.promise.catch(() => undefined) })
        await screen.unmount()
      }
    })

    it('reports and permits retry after a file import write fails following blur/refocus', async () => {
      const write = deferred<unknown>()
      mockPicker.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///owned-cache/write.json', name: 'write.json' }] })
      mockUpsert.mockReturnValueOnce(write.promise)
      useFreshImportedSkill()
      const { screen, focus } = await importScreen()
      try {
        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(1))
        await focus(false)
        await focus(true)
        expect(screen.getByLabelText('settings.chooseFile')).toBeDisabled()
        await act(async () => { write.reject(new Error('Write failed')); await write.promise.catch(() => undefined) })
        await waitFor(() => {
          expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
          expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled()
        })
        expect(mockToast).not.toHaveBeenCalled()
        expect(mockImport).toHaveBeenCalledTimes(1)

        await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
        await waitFor(() => expect(mockUpsert).toHaveBeenCalledTimes(2))
        expect(screen.queryByRole('alert')).toBeNull()
        expect(mockToast).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => { write.resolve(undefined); await write.promise.catch(() => undefined) })
        await screen.unmount()
      }
    })
  })

  it.each(['import', 'delete', 'state', 'template'] as const)('keeps an invoked %s write active and locked across blur until its real promise settles', async action => {
    const write = deferred<unknown>()
    const { screen, label, press, adapter, focus, writeSignal } = await confirmationScreen(action)
    adapter.mockReturnValueOnce(write.promise)
    try {
      await act(async () => { press() })
      expect(adapter).toHaveBeenCalledTimes(1)
      const signal = writeSignal()
      const reads = mockList.mock.calls.length
      await focus(false)
      await focus(true)
      expect(signal.aborted).toBe(false)
      expect(screen.getByLabelText(label)).toBeDisabled()
      await act(async () => { press() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(adapter).toHaveBeenCalledTimes(1)
      expect(mockList).toHaveBeenCalledTimes(reads)
      expect(mockToast).not.toHaveBeenCalled()

      await act(async () => { write.resolve({ ok: true, status: 'saved' }); await write.promise })
      await waitFor(() => expect(screen.getByLabelText(label)).toBeEnabled())
      expect(signal.aborted).toBe(false)
      expect(adapter).toHaveBeenCalledTimes(1)
      expect(mockList).toHaveBeenCalledTimes(reads + 1)
      expect(mockToast).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { write.resolve({ ok: true, status: 'saved' }); await write.promise })
      await screen.unmount()
    }
  })
})

it('passes the captured saved skill to the canonical mutation boundary and keeps a conflict retryable', async () => {
  const original = { ...mockSkills[0], tags: [...mockSkills[0].tags] }
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('common.edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Unsaved revision')
  mockUpsert.mockRejectedValueOnce(Object.assign(new Error('changed'), { name: 'ConversationSkillConflictError' }))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'existing', systemPrompt: 'Unsaved revision' }),
    expect.objectContaining({ expectedSkill: original, signal: expect.anything() }),
  )
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.conflict')
  expect(screen.getByLabelText('skills.systemPrompt').props.value).toBe('Unsaved revision')
})

it('does not replace a current saved summary with a late initial catalog read', async () => {
  let resolve!: (skills: any[]) => void
  mockList.mockImplementationOnce(() => new Promise<any[]>(settle => { resolve = settle }))
  mockClipboard.mockResolvedValue('payload')
  mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], id: 'imported', name: 'Imported skill' } })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  await act(async () => { resolve([]); await Promise.resolve() })
  await fireEvent.press(screen.getByLabelText('common.back'))
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  expect(screen.getByText('Imported skill')).toBeTruthy()
  expect(screen.getByText('Saved skill')).toBeTruthy()
})

it('keeps a newly saved skill visible when the initial catalog read finishes late', async () => {
  let resolve!: (skills: any[]) => void
  mockList.mockImplementationOnce(() => new Promise<any[]>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.name'), 'New saved skill')
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Saved prompt')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  await act(async () => { resolve([]); await Promise.resolve() })
  expect(screen.getByTestId('settings-task-editor-saved')).toBeTruthy()
  expect(screen.getByText('New saved skill')).toBeTruthy()
})

it('does not start file export or sharing after a pending clipboard copy loses its screen lifetime', async () => {
  let resolve!: () => void
  mockClipboardWrite.mockImplementationOnce(() => new Promise<void>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(screen.getByLabelText('common.share'))
  await screen.unmount()
  await act(async () => { resolve(); await Promise.resolve() })
  expect(mockFileWrite).not.toHaveBeenCalled()
  expect(mockShare).not.toHaveBeenCalled()
})

it.each(['success', 'false', 'reject'] as const)('confirms a native export clipboard fallback only when it succeeded: %s', async outcome => {
  mockShareAvailable.mockResolvedValueOnce(false)
  if (outcome === 'reject') mockClipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'))
  else mockClipboardWrite.mockResolvedValueOnce(outcome === 'success')
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(screen.getByLabelText('common.share'))
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockFileDelete).toHaveBeenCalled()
  if (outcome === 'success') expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.exported', tone: 'mint' }))
  else {
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'mint' }))
    expect(screen.getByText('skills.exportFailed')).toBeTruthy()
  }
})

it('reports native sharing separately from a clipboard copy that did not succeed', async () => {
  mockClipboardWrite.mockResolvedValueOnce(false)
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(screen.getByLabelText('common.share'))
  expect(mockShare).toHaveBeenCalledTimes(1)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.exportSharePrepared', tone: 'mint' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.exported' }))
})

it.each(['resolved', 'rejected', 'unmounted resolved', 'unmounted rejected'] as const)('retains the skill file handed to sharing after %s', async outcome => {
  const files = new Map<string, string>()
  const original = JSON.stringify(mockSkills)
  let resolveShare!: () => void, rejectShare!: (error: Error) => void
  const sharing = new Promise<void>((resolve, reject) => { resolveShare = resolve; rejectShare = reject })
  mockShare.mockReturnValueOnce(sharing)
  mockFileWrite.mockImplementationOnce(async (uri: string, text: string) => { files.set(uri, text) })
  mockFileDelete.mockImplementation(async (uri: string) => { files.delete(uri) })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  const unmounted = outcome.startsWith('unmounted')
  try {
    await fireEvent.press(screen.getByTestId('settings-task-saved'))
    await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
    await fireEvent.press(screen.getByLabelText('common.share'))
    expect(mockShare).toHaveBeenCalledTimes(1)
    const uri = mockShare.mock.calls[0][0]
    expect(files.get(uri)).toBe('portable skill')
    expect(mockFileDelete).not.toHaveBeenCalled()
    if (unmounted) await screen.unmount()
    await act(async () => {
      if (outcome.endsWith('rejected')) rejectShare(new Error('Share sheet error'))
      else resolveShare()
      await sharing.catch(() => undefined)
    })
    expect(files.get(uri)).toBe('portable skill')
    expect(mockFileDelete).not.toHaveBeenCalled()
    expect(JSON.stringify(mockSkills)).toBe(original)
    if (unmounted) expect(mockToast).not.toHaveBeenCalled()
    else if (outcome === 'resolved') expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.exportSharePrepared', tone: 'mint' }))
    else {
      expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'mint' }))
      expect(screen.getByText('skills.exportFailed')).toBeTruthy()
    }
  } finally {
    await act(async () => { resolveShare(); await sharing.catch(() => undefined) })
    if (!unmounted) await screen.unmount()
    mockFileDelete.mockReset().mockResolvedValue(undefined)
  }
})

it('removes its partial skill export after a write failure and leaves saved skills available', async () => {
  const files = new Map<string, string>()
  const original = JSON.stringify(mockSkills)
  mockFileWrite.mockImplementationOnce(async (uri: string) => { files.set(uri, 'Partial file'); throw new Error('Disk full') })
  mockFileDelete.mockImplementationOnce(async (uri: string) => { files.delete(uri) })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  try {
    await fireEvent.press(screen.getByTestId('settings-task-saved'))
    await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
    await fireEvent.press(screen.getByLabelText('common.share'))
    const uri = mockFileWrite.mock.calls[0][0]
    expect(mockFileDelete.mock.calls).toEqual([[uri, { idempotent: true }]])
    expect(files.size).toBe(0)
    expect(mockShare).not.toHaveBeenCalled()
    expect(screen.getByText('skills.exportFailed')).toBeTruthy()
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'mint' }))
    expect(JSON.stringify(mockSkills)).toBe(original)
    expect(screen.getByText('Saved skill')).toBeTruthy()
  } finally { await screen.unmount() }
})

it('cleans its bounded temporary export and never opens sharing after a cancelled file write', async () => {
  let resolve!: () => void
  mockFileWrite.mockImplementationOnce(() => new Promise<void>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(screen.getByLabelText('common.share'))
  const uri = mockFileWrite.mock.calls[0][0]
  expect(uri).toMatch(/^file:\/\/\/owned-cache\/Saved-skill-[\w.-]+\.isleskill$/)
  await screen.unmount()
  await act(async () => { resolve(); await Promise.resolve() })
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockFileDelete).toHaveBeenCalledWith(uri, { idempotent: true })
})

it('cleans a late picker-owned copy without reading or saving it after unmount', async () => {
  let resolve!: (result: unknown) => void
  mockPicker.mockImplementationOnce(() => new Promise(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
  await screen.unmount()
  await act(async () => { resolve({ canceled: false, assets: [{ uri: 'file:///owned-cache/import.json', name: 'import.json' }] }); await Promise.resolve() })
  expect(mockImportRead).not.toHaveBeenCalled()
  expect(mockUpsert).not.toHaveBeenCalled()
  expect(mockImportCleanup).toHaveBeenCalledWith('file:///owned-cache/import.json', { assumeTemporaryCopy: true })
})

it('keeps an import replacement conflict visible and preserves the competing skill', async () => {
  const original = { ...mockSkills[0], tags: [...mockSkills[0].tags] }
  mockClipboard.mockResolvedValue('payload')
  mockImport.mockReturnValue({ ok: true, skill: { ...original, systemPrompt: 'Imported replacement' } })
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  mockUpsert.mockRejectedValueOnce(Object.assign(new Error('changed'), { name: 'ConversationSkillConflictError' }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('skills.importClipboard'))
  mockSkills = [{ ...original, systemPrompt: 'Competing edit' }]
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockUpsert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ expectedSkill: original }))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.conflict')
  expect(mockSkills[0].systemPrompt).toBe('Competing edit')
})

it('keeps a failed file-import save retryable instead of reporting it as malformed JSON', async () => {
  mockPicker.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///owned-cache/import.json', name: 'import.json' }] })
  mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], id: 'imported' } })
  mockUpsert.mockRejectedValueOnce(new Error('disk full'))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.saveFailed')
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'skills.importJsonFailed' }))
  expect(mockImportCleanup).toHaveBeenCalledWith('file:///owned-cache/import.json', { assumeTemporaryCopy: true })
  await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
  expect(screen.queryByRole('alert')).toBeNull()
})

describe('Web Skill file selection', () => {
  const { readUtf8ImportFile, MAX_IMPORT_TEXT_FILE_BYTES } = jest.requireActual<typeof import('@/platform/native/boundedImportFile')>('@/platform/native/boundedImportFile')
  const makeInput = () => Object.assign(new EventTarget(), { files: [] as File[], showPicker: jest.fn(), remove: jest.fn() })
  let inputs: ReturnType<typeof makeInput>[]
  let attached: Set<ReturnType<typeof makeInput>>
  let restorePlatform: () => void
  let restoreDocument: () => void
  let createUrl: jest.SpyInstance
  let revokeUrl: jest.SpyInstance

  beforeEach(() => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    restorePlatform = () => platform.restore()
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
    restoreDocument = () => {
      if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
      else Reflect.deleteProperty(globalThis, 'document')
    }
    inputs = []; attached = new Set()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      createElement: () => {
        const input = makeInput()
        input.remove.mockImplementation(() => attached.delete(input))
        inputs.push(input)
        return input
      },
      body: { appendChild: (input: ReturnType<typeof makeInput>) => attached.add(input) },
    } })
    createUrl = jest.spyOn(URL, 'createObjectURL')
    revokeUrl = jest.spyOn(URL, 'revokeObjectURL')
    mockPicker.mockReset().mockResolvedValue({ canceled: true, assets: null })
    mockImportRead.mockReset().mockImplementation(readUtf8ImportFile)
    mockImportCleanup.mockReset().mockResolvedValue(undefined)
    mockImport.mockReset().mockReturnValue({ ok: true, message: 'Imported fixture', skill: { ...mockSkills[0], id: 'imported' } })
  })

  afterEach(() => {
    restoreDocument(); restorePlatform()
    createUrl.mockRestore(); revokeUrl.mockRestore()
    mockPicker.mockReset(); mockImportRead.mockReset(); mockImportCleanup.mockReset(); mockImport.mockReset()
  })

  function fileImportHandler(screen: Awaited<ReturnType<typeof render>>): () => void {
    let fiber = screen.getByRole('button', { name: 'settings.chooseFile' }).unstable_fiber
    while (fiber) {
      const onPress = fiber.memoizedProps?.onPress
      if (typeof onPress === 'function') return onPress
      fiber = fiber.return
    }
    throw new Error('Missing Skill file import handler')
  }

  async function selectFile(input: ReturnType<typeof makeInput>, file: File) {
    await act(async () => {
      input.files = [file]
      input.dispatchEvent(new Event('change'))
      await Promise.resolve()
      const read = mockImportRead.mock.results.at(-1)
      if (read?.type === 'return') await Promise.resolve(read.value).catch(() => undefined)
    })
  }

  it('opens synchronously once and imports a selected File directly without temporary URLs', async () => {
    const file = new File(['payload'], 'local.isleskill', { type: 'application/json' })
    const arrayBuffer = jest.spyOn(file, 'arrayBuffer')
    const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
    try {
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      const choose = fileImportHandler(screen)
      await act(() => {
        choose()
        expect(inputs).toHaveLength(1)
        expect(inputs[0].showPicker).toHaveBeenCalledTimes(1)
        choose()
        expect(inputs).toHaveLength(1)
      })
      expect(inputs[0]).toMatchObject({ type: 'file', hidden: true })
      expect(Reflect.get(inputs[0], 'accept').split(',')).toEqual(expect.arrayContaining([
        '.isleskill', '.json', '.txt', '.md', 'application/json', 'text/json', 'text/plain', 'text/markdown', '*/*',
      ]))
      expect(screen.getByLabelText('settings.chooseFile')).toBeDisabled()
      await selectFile(inputs[0], file)
      expect(inputs[0].remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(mockImportRead).toHaveBeenCalledWith('', expect.objectContaining({ file, size: file.size, limitBytes: MAX_IMPORT_TEXT_FILE_BYTES, signal: expect.anything() }))
      expect(arrayBuffer).toHaveBeenCalledTimes(1)
      expect(mockImport).toHaveBeenCalledWith('payload')
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'imported' }), expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
      expect(mockPicker).not.toHaveBeenCalled()
      expect(createUrl).not.toHaveBeenCalled()
      expect(revokeUrl).not.toHaveBeenCalled()
      expect(mockImportCleanup).not.toHaveBeenCalled()
      expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled()
    } finally { await screen.unmount() }
  })

  it('removes a canceled input without reading or saving and permits another selection', async () => {
    const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
    try {
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(1)
      await act(() => inputs[0].dispatchEvent(new Event('cancel')))
      expect(inputs[0].remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(mockImportRead).not.toHaveBeenCalled()
      expect(mockImport).not.toHaveBeenCalled()
      expect(mockUpsert).not.toHaveBeenCalled()
      expect(mockToast).not.toHaveBeenCalled()
      expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled()
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(2)
      await selectFile(inputs[1], new File(['payload'], 'SKILL.md', { type: 'text/markdown' }))
      expect(attached.size).toBe(0)
      expect(mockImportRead).toHaveBeenCalledTimes(1)
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      expect(mockPicker).not.toHaveBeenCalled()
      expect(mockImportCleanup).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('releases an unanswered picker on unmount and ignores old selection events during a fresh import', async () => {
    const stale = new File(['stale'], 'old.isleskill')
    const staleText = jest.spyOn(stale, 'arrayBuffer')
    const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
    let unmounted = false
    let reopened: Awaited<ReturnType<typeof render>> | undefined
    try {
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(1)
      const retired = inputs[0]
      await screen.unmount(); unmounted = true
      expect(retired.remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      reopened = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
      await fireEvent.press(reopened.getByTestId('settings-task-import'))
      await fireEvent.press(reopened.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(2)
      await act(() => {
        retired.files = [stale]
        retired.dispatchEvent(new Event('change'))
        retired.dispatchEvent(new Event('cancel'))
      })
      expect(retired.remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(1)
      expect(staleText).not.toHaveBeenCalled()
      expect(mockImportRead).not.toHaveBeenCalled()
      expect(mockUpsert).not.toHaveBeenCalled()
      expect(reopened.getByLabelText('settings.chooseFile')).toBeDisabled()
      await selectFile(inputs[1], new File(['payload'], 'fresh.isleskill'))
      expect(attached.size).toBe(0)
      expect(mockImport).toHaveBeenCalledWith('payload')
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      expect(mockPicker).not.toHaveBeenCalled()
      expect(mockImportCleanup).not.toHaveBeenCalled()
    } finally {
      if (!unmounted) await screen.unmount()
      await reopened?.unmount()
    }
  })

  it('does not decode or import a pending File read after unmount', async () => {
    let finishRead!: (bytes: ArrayBuffer) => void
    const body = new Promise<ArrayBuffer>(resolve => { finishRead = resolve })
    const file = new File(['payload'], 'local.isleskill')
    const arrayBuffer = jest.spyOn(file, 'arrayBuffer').mockImplementation(() => body)
    const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
    let unmounted = false
    let decode: jest.SpyInstance | undefined
    try {
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(1)
      await act(() => {
        inputs[0].files = [file]
        inputs[0].dispatchEvent(new Event('change'))
      })
      expect(arrayBuffer).toHaveBeenCalledTimes(1)
      expect(inputs[0].remove).toHaveBeenCalledTimes(1)
      const reading = (mockImportRead.mock.results[0].value as Promise<string>).then(value => value, error => error)
      await screen.unmount(); unmounted = true
      decode = jest.spyOn(TextDecoder.prototype, 'decode')
      await act(async () => { finishRead(new TextEncoder().encode('payload').buffer); await reading })
      await expect(reading).resolves.toMatchObject({ name: 'AbortError' })
      expect(decode).not.toHaveBeenCalled()
      expect(mockImport).not.toHaveBeenCalled()
      expect(mockUpsert).not.toHaveBeenCalled()
      expect(mockToast).not.toHaveBeenCalled()
      expect(attached.size).toBe(0)
      expect(mockPicker).not.toHaveBeenCalled()
      expect(mockImportCleanup).not.toHaveBeenCalled()
    } finally {
      finishRead(new TextEncoder().encode('payload').buffer)
      decode?.mockRestore()
      if (!unmounted) await screen.unmount()
    }
  })

  it('does not import a skill when its source ends with a partial UTF-8 character', async () => {
    const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
    try {
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      await selectFile(inputs[0], new File(['Instructions: ', new Uint8Array([0xe4, 0xb8])], 'SKILL.md'))
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'skills.importJsonFailed' }))
      expect(mockImport).not.toHaveBeenCalled()
      expect(mockUpsert).not.toHaveBeenCalled()
      expect(attached.size).toBe(0)
    } finally { await screen.unmount() }
  })

  it('rejects an oversized File before reading and accepts a smaller file on retry', async () => {
    const large = new File([new Uint8Array(MAX_IMPORT_TEXT_FILE_BYTES + 1)], 'large.isleskill')
    const small = new File(['payload'], 'local.isleskill')
    const readLarge = jest.spyOn(large, 'arrayBuffer'), readSmall = jest.spyOn(small, 'arrayBuffer')
    const sliceLarge = jest.spyOn(large, 'slice')
    const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
    try {
      await fireEvent.press(screen.getByTestId('settings-task-import'))
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(1)
      await selectFile(inputs[0], large)
      expect(readLarge).not.toHaveBeenCalled()
      expect(sliceLarge).not.toHaveBeenCalled()
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'error.fileTooLarge', message: 'chat.fileTooLarge20' }))
      expect(mockImport).not.toHaveBeenCalled()
      expect(mockUpsert).not.toHaveBeenCalled()
      expect(attached.size).toBe(0)
      expect(screen.getByLabelText('settings.chooseFile')).toBeEnabled()
      await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
      expect(inputs).toHaveLength(2)
      await selectFile(inputs[1], small)
      expect(readSmall).toHaveBeenCalledTimes(1)
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(mockPicker).not.toHaveBeenCalled()
      expect(createUrl).not.toHaveBeenCalled()
      expect(revokeUrl).not.toHaveBeenCalled()
      expect(mockImportCleanup).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })
})

it('does not export outside its owned directory when an imported skill has an unsafe fallback ID', async () => {
  mockSkills = [{ ...mockSkills[0], name: '?', id: '../../private/data' }]
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-saved'))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  await fireEvent.press(screen.getByLabelText('common.share'))
  const uri = mockFileWrite.mock.calls[0][0]
  expect(uri).toMatch(/^file:\/\/\/owned-cache\/[\w.-]+\.isleskill$/)
  expect(uri).not.toContain('../')
  expect(mockShare).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: 'application/json' }))
  expect(mockFileDelete).not.toHaveBeenCalled()
})

it.each([['a', 'alpha.example:8443'], ['b', 'beta.example:8443']])('saves the selected same-name connection and its own model: %s', async (id, host) => {
  mockProviders = ['a', 'b'].map(connectionId => ({
    id: 'connection-' + connectionId, name: 'Same provider',
    type: PROVIDER_PRESETS.find(preset => preset.id === 'custom-endpoint')!.type,
    baseUrl: connectionId === 'a' ? 'https://alpha.example:8443/v1' : 'https://user:secret@beta.example:8443/private?token=hidden#internal',
    apiKey: '', enabled: true, lastModelSyncStatus: 'ok' as const, models: ['model-' + connectionId],
  }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Connection-specific instructions')
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  expect(screen.queryByText(/user:secret|private|token=hidden|internal/)).toBeNull()
  await fireEvent.press(screen.getByLabelText('Same provider · ' + host))
  expect(screen.queryByLabelText('model-' + (id === 'a' ? 'b' : 'a'))).toBeNull()
  await fireEvent.press(screen.getByLabelText('model-' + id))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({
    providerId: 'connection-' + id, model: 'model-' + id, systemPrompt: 'Connection-specific instructions',
  }), expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
})

it('keeps the same-host connection label bound to its provider after the list is reordered', async () => {
  mockProviders = ['b', 'a'].map(id => ({
    id: 'connection-' + id, name: 'Same provider',
    type: PROVIDER_PRESETS.find(preset => preset.id === 'custom-endpoint')!.type,
    baseUrl: 'https://shared.example:8443/v1', apiKey: '', enabled: true, lastModelSyncStatus: 'ok' as const, models: ['model-' + id],
  }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Keep connection identity')
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  await fireEvent.press(screen.getByLabelText('Same provider · shared.example:8443 · 1'))
  expect(screen.getByLabelText('model-a')).toBeTruthy()
  expect(screen.queryByLabelText('model-b')).toBeNull()
  mockProviders = [...mockProviders].reverse()
  await screen.rerender(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  expect(screen.getByText('Same provider · shared.example:8443 · 1')).toBeTruthy()
  expect(screen.getByLabelText('model-a')).toBeTruthy()
  expect(screen.queryByLabelText('model-b')).toBeNull()
  await fireEvent.press(screen.getByLabelText('model-a'))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'connection-a', model: 'model-a' }),
    expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
})

it('names both skill choices, keeps one selected option and persists changes with the other draft values', async () => {
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Keep these instructions')
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  expect(screen.getByTestId('skill-layer')).toHaveProp('accessibilityLabel', 'skills.layerLabel')
  expect(screen.getByTestId('skill-stack-policy')).toHaveProp('accessibilityLabel', 'skills.stackPolicyLabel')
  expect(screen.getByRole('radio', { name: 'skills.layer.base' })).toBeChecked()
  expect(screen.getByRole('radio', { name: 'skills.stackPolicy.append' })).toBeChecked()
  await fireEvent.press(screen.getByRole('radio', { name: 'skills.layer.adaptive' }))
  await fireEvent.press(screen.getByRole('radio', { name: 'skills.stackPolicy.override' }))
  expect(screen.getByRole('radio', { name: 'skills.layer.base' })).not.toBeChecked()
  expect(screen.getByRole('radio', { name: 'skills.layer.advanced' })).not.toBeChecked()
  expect(screen.getByRole('radio', { name: 'skills.layer.adaptive' })).toBeChecked()
  expect(screen.getByRole('radio', { name: 'skills.stackPolicy.append' })).not.toBeChecked()
  expect(screen.getByRole('radio', { name: 'skills.stackPolicy.override' })).toBeChecked()
  expect(screen.getByLabelText('skills.systemPrompt').props.value).toBe('Keep these instructions')
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ layer: 'adaptive', stackPolicy: 'override', priority: 40, systemPrompt: 'Keep these instructions' }),
    expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
})

it('blocks changing either skill choice while its selected values are being saved', async () => {
  let finish!: (value: any) => void
  mockUpsert.mockImplementationOnce((skill: any) => new Promise(resolve => { finish = () => resolve(skill) }))
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-edit'))
  await fireEvent.changeText(screen.getByLabelText('skills.systemPrompt'), 'Save these instructions')
  await fireEvent.press(screen.getByText('settingsWorkspace.advanced'))
  await fireEvent.press(screen.getByRole('radio', { name: 'skills.layer.advanced' }))
  await fireEvent.press(screen.getByLabelText('skills.saveSkill'))
  expect(screen.getAllByRole('radio')).toHaveLength(5)
  for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled()
  await fireEvent.press(screen.getByRole('radio', { name: 'skills.layer.adaptive' }))
  await fireEvent.press(screen.getByRole('radio', { name: 'skills.stackPolicy.override' }))
  expect(screen.getByRole('radio', { name: 'skills.layer.advanced' })).toBeChecked()
  expect(screen.getByRole('radio', { name: 'skills.stackPolicy.append' })).toBeChecked()
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ layer: 'advanced', stackPolicy: 'append', priority: 20 }),
    expect.objectContaining({ expectedSkill: null, signal: expect.anything() }))
  await act(async () => { finish(undefined) })
})
