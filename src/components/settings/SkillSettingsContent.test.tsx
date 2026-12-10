import { act, fireEvent, render } from '@testing-library/react-native'
import { SkillSettingsContent } from './SkillSettingsContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import type { AIProvider } from '@/types/providerContracts'
import { PROVIDER_PRESETS } from '@/modules/providers'
import { EMPTY_APP_TOAST_QUEUE, enqueueAppToast, type AppFeedbackOptions } from '@/components/ui/appFeedbackState'

let mockSkills: any[] = []
let mockEnabled = true
let mockProviders: AIProvider[] = []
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
jest.mock('expo-router', () => ({ useNavigation: jest.fn() }))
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
jest.mock('@/bootstrap/androidWorkflowCatalog', () => ({ androidWorkflowCatalog: { list: () => [] } }))
jest.mock('@/bootstrap/conversationToolCatalog', () => ({ listStaticConversationToolManifests: () => [] }))
jest.mock('@/bootstrap/settingsReferenceCatalog', () => ({ loadCapabilityReferenceCatalog: () => mockReferences() }))
jest.mock('@/bootstrap/workflowSkills', () => ({ isWorkflowSkill: () => false, isWorkflowSkillReviewRequired: () => false, mergeWorkflowSkillEditTags: (_: unknown, tags: unknown) => tags ?? [], buildWorkflowSkillReviewRequiredEdit: (_: unknown, skill: unknown) => skill }))
jest.mock('@/bootstrap/pluginManifest', () => ({}))
jest.mock('@/bootstrap/toolchainControlPlane', () => ({ buildPersistedToolchainCatalogSnapshot: async () => ({ androidControlPlane: { registeredToolCards: [] } }), createPortableSkillToolchainManifest: (skill: any) => ({ id: skill.id }) }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ providers: mockProviders, settings: { skillsEnabled: mockEnabled }, updateSettings: jest.fn() }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('./SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { View, Pressable: MockPressable, Text, TextInput } = require('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: MockPressable, IsleChip: Text, IsleInput: TextInput,
    IsleSelect: ({ options, onChange, disabled }: any) => <View>{options.map((option: any) => <MockPressable key={option.value} accessibilityLabel={option.label} disabled={disabled} onPress={() => onChange(option.value)}><Text>{option.label}</Text></MockPressable>)}</View>,
    IsleToggle: () => null, IsleListItem: ({ title, trailing }: any) => <View><Text>{title}</Text>{trailing}</View>,
    IsleButton: ({ label, ...props }: any) => <MockPressable accessibilityRole="button" {...props} accessibilityLabel={label}><Text>{label}</Text></MockPressable>,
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
  mockSkills = [{ id: 'existing', name: 'Saved skill', systemPrompt: 'Existing prompt', tags: [], layer: 'base', priority: 0, updatedAt: 1 }]
  mockUpsert.mockImplementation(async skill => { mockSkills = [...mockSkills.filter(item => item.id !== skill.id), skill]; return skill })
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

it('does not encode or import a late browser file read after unmount and cleans its copy once', async () => {
  const { readUtf8ImportFile } = jest.requireActual('@/platform/native/boundedImportFile')
  let finishRead!: (text: string) => void
  const body = new Promise<string>(resolve => { finishRead = resolve })
  const text = jest.fn(() => body)
  const uri = 'blob:pending-skill-import'
  mockPicker.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: 'local.isleskill', size: 7, file: { size: 7, text } }] })
  mockImportRead.mockImplementationOnce(readUtf8ImportFile)
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
  expect(text).toHaveBeenCalledTimes(1)
  const reading = (mockImportRead.mock.results[0].value as Promise<string>).then(value => value, error => error)
  await screen.unmount()
  const encode = jest.spyOn(TextEncoder.prototype, 'encode')
  try {
    await act(async () => { finishRead('payload'); await reading })
    expect(encode).not.toHaveBeenCalled()
    await expect(reading).resolves.toMatchObject({ name: 'AbortError' })
    expect(mockImport).not.toHaveBeenCalled()
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(mockImportCleanup).toHaveBeenCalledTimes(1)
    expect(mockImportCleanup).toHaveBeenCalledWith(uri, { assumeTemporaryCopy: true })
  } finally { encode.mockRestore() }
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

it('rejects an oversized browser file without reading it and can import a smaller file next', async () => {
  const { readUtf8ImportFile, MAX_IMPORT_TEXT_FILE_BYTES } = jest.requireActual('@/platform/native/boundedImportFile')
  const readLarge = jest.fn(async () => 'oversized')
  const readSmall = jest.fn(async () => 'payload')
  const pick = (uri: string, size: number, read: () => Promise<string>) => async ({ base64 = true }) => {
    // Expo's web picker reads the file as Base64 before resolving by default.
    if (base64) await read()
    return { canceled: false, assets: [{ uri, size, name: 'local.isleskill', file: { size, text: read } }] }
  }
  mockPicker.mockImplementationOnce(pick('blob:large', MAX_IMPORT_TEXT_FILE_BYTES + 1, readLarge))
    .mockImplementationOnce(pick('blob:small', 7, readSmall))
  mockImportRead.mockImplementationOnce(readUtf8ImportFile).mockImplementationOnce(readUtf8ImportFile)
  mockImport.mockReturnValue({ ok: true, skill: { ...mockSkills[0], id: 'imported' } })
  const screen = await render(<SettingsEditBoundary><SkillSettingsContent /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('settings-task-import'))
  await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
  expect(readLarge).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'error.fileTooLarge' }))
  expect(mockUpsert).not.toHaveBeenCalled()

  await fireEvent.press(screen.getByLabelText('settings.chooseFile'))
  expect(readSmall).toHaveBeenCalledTimes(1)
  expect(mockUpsert).toHaveBeenCalledTimes(1)
  expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'imported' }), expect.anything())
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
