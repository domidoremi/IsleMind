import { act, fireEvent, render, renderHook } from '@testing-library/react-native'
import { AppState, Pressable, type AppStateStatus } from 'react-native'
import { IsleDialogProvider, useIsleDialog } from '@/components/ui/isle/Dialog'
import { createInstance, type TFunction } from 'i18next'
import en from '@/i18n/resources/en.json'
import ja from '@/i18n/resources/ja.json'
import zhCN from '@/i18n/resources/zh-CN.json'
import { resolveComposerInitialDraft } from './composerDraftState'
import { knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import { applySkillStack, createBaseSkill, extractSkillVariables, listSkills, upsertSkill } from '@/presentation/features/conversations/conversationSkillCommand'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { SkillDefinition } from '@/types/skillContracts'
import { invalidateComposerSourceCache } from './chatComposerSourceCache'
import { useChatComposerSourceState } from './chatComposerSourceState'

jest.mock('@/bootstrap/knowledgeRepository', () => ({
  knowledgeRepository: { listDocuments: jest.fn(), listMemories: jest.fn() },
}))
jest.mock('@/presentation/features/conversations/conversationSkillCommand', () => ({
  ...jest.requireActual('@/presentation/features/conversations/conversationSkillCommand'),
  applySkillStack: jest.fn(), createBaseSkill: jest.fn(), extractSkillVariables: jest.fn(), listSkills: jest.fn(), upsertSkill: jest.fn(),
}))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isDark: false }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))

function options(): Parameters<typeof useChatComposerSourceState>[0] {
  return {
    active: true, runtimeConversation: null, providers: [], settings: { memoryEnabled: true, knowledgeEnabled: true },
    setup: { setupConversation: { ...conversation, id: '__setup__' }, applySetupSkill: jest.fn(() => true) },
    modelAccessHasRules: false, modelAccessSettings: {}, t: ((key: string) => key) as TFunction,
    applyQuickStartDraft: jest.fn(), onOpenKnowledge: jest.fn(), onOpenModelPicker: jest.fn(),
    switchConversationModel: jest.fn(), updateConversation: jest.fn(() => true),
    dialog: {
      confirm: jest.fn(), notice: jest.fn(), toast: jest.fn(), banner: jest.fn(), dismissBanner: jest.fn(),
      hasPendingDialogs: jest.fn(), subscribeDialogs: jest.fn(),
    },
  }
}

function deferSkillConfirmation(dialog: ReturnType<typeof options>['dialog']) {
  const confirm = Promise.withResolvers<boolean>()
  jest.mocked(dialog.confirm).mockImplementationOnce(async ({ validate }) => (await confirm.promise) && validate?.() === undefined)
  return confirm
}

const skill: SkillDefinition = {
  schema: 'islemind.skill.v1', id: 'added', name: 'New skill', description: '', layer: 'base',
  tags: [], priority: 1, systemPrompt: 'Skill prompt', variables: [], createdAt: 1, updatedAt: 1,
}

const conversation = {
  id: 'chat', title: 'Chat', providerId: null, model: null, systemPrompt: 'Original prompt',
  temperature: 0, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1,
}

const memo = {
  schema: 'islemind.knowledge-memory-record.v1', id: 'memo', content: 'Remember', status: 'active',
  scope: { kind: 'user', id: 'local-user' }, sourceMessageIds: [], sourceKind: 'manual',
  sensitivity: 'normal', createdAt: 1, updatedAt: 1,
} as const

beforeEach(() => {
  jest.clearAllMocks()
  invalidateComposerSourceCache()
  jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([memo])
  jest.mocked(createBaseSkill).mockReturnValue(skill)
  jest.mocked(upsertSkill).mockResolvedValue(skill)
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce([]).mockResolvedValue([skill])
  jest.mocked(extractSkillVariables).mockImplementation(item => item.variables?.map(variable => variable.name) ?? [])
  jest.mocked(applySkillStack).mockImplementation(({ skills: [item], variables }) => ({
    snapshot: { skillIds: [item.id], names: [item.name], systemPrompt: item.systemPrompt, variables: variables ?? {}, firstUserMessage: item.firstUserMessage },
    conversationUpdates: { systemPrompt: item.systemPrompt },
  }))
})

it('offers every selectable skill to slash search and applies the matching late entry', async () => {
  const earlier = Array.from({ length: 9 }, (_, i) => ({ ...skill, id: 'earlier-' + i }))
  const target = { ...skill, name: 'Storyboard', description: 'Outline a scene', firstUserMessage: 'Start a scene' }
  const approved = ['agent-workflow', 'approval:user-visible']
  jest.mocked(listSkills).mockReset().mockResolvedValue([
    { ...skill, id: 'disabled', tags: [...approved, 'workflow-status:disabled'] },
    ...earlier,
    { ...skill, id: 'pending', tags: [...approved, 'workflow-import:review-required'] },
    target,
  ])
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const props = {
    ...options(), runtimeConversation: conversation,
    t: ((key: string, params?: { name?: string }) => params?.name ?? key) as TFunction,
  }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const commands = view.result.current.composerCommands
  expect(commands.map(item => item.id)).toEqual([
    'model-picker', 'knowledge-import', ...earlier.map(item => 'skill-' + item.id), 'skill-' + target.id,
  ])
  const match = commands.find(item => item.label === target.name)
  expect(match?.description).toBe(target.description)
  await act(async () => { match?.run?.() })
  expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ skills: [target] }))
  expect(props.applyQuickStartDraft).toHaveBeenCalledTimes(1)
  const [initialDraft, initialAttachments, restoreInitialDraftIfEmpty = false] = jest.mocked(props.applyQuickStartDraft).mock.calls[0]
  const restore = (currentContent: string, currentAttachmentCount: number) => resolveComposerInitialDraft({
    initialDraft, initialAttachments, restoreInitialDraftIfEmpty, currentContent, currentAttachmentCount,
  })
  expect(restore('Keep this paragraph ', 0).kind).toBe('preserve-current')
  expect(restore('', 1).kind).toBe('preserve-current')
  expect(restore('   ', 0)).toMatchObject({ kind: 'apply', content: target.firstUserMessage, attachments: [] })
  await view.rerender({ ...props, settings: { commandPaletteEnabled: false } })
  expect(view.result.current.composerCommands).toEqual([])
  expect(view.result.current.composerReferences.map(item => item.id)).toContain(target.id)
})

it('finds a later same-name skill by its bound model and switches only the chosen target after reordering', async () => {
  const models = Array.from({ length: 7 }, (_, i) => 'writer-' + (i + 1))
  const provider = { id: 'private-provider', name: 'Work', type: 'openai' as const, apiKey: '', models, enabled: true, modelCatalogKnown: true }
  const entries = models.map((model, i) => ({ ...skill, id: 'private-skill-' + i, name: '周报', description: '汇总进度', providerId: provider.id, model }))
  const last = entries[6]
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce(entries).mockResolvedValue([...entries].reverse())
  const props = { ...options(), runtimeConversation: conversation, providers: [provider],
    t: ((key: string, params?: { name?: string }) => params?.name ?? key) as TFunction }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    const matches = () => view.result.current.composerCommands.filter(item => item.label.includes(last.model))
    expect(view.result.current.composerCommands.slice(0, 6).some(item => item.id === 'skill-' + last.id)).toBe(false)
    expect(matches().map(item => item.id)).toEqual(['skill-' + last.id])
    expect(matches()[0].label).toContain(last.name)
    expect(matches()[0].description).toContain(last.description)
    await act(() => view.result.current.refreshSkills())
    expect(matches().map(item => item.id)).toEqual(['skill-' + last.id])
    expect(props.switchConversationModel).not.toHaveBeenCalled()
    const snapshot = { skillIds: [last.id], names: [last.name], systemPrompt: last.systemPrompt, variables: {}, providerId: provider.id, model: last.model }
    jest.mocked(applySkillStack).mockReturnValueOnce({ snapshot, conversationUpdates: { skillSnapshot: snapshot } })
    jest.mocked(props.switchConversationModel).mockReturnValueOnce(true)
    await act(async () => { matches()[0].run?.() })
    expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ skills: [last] }))
    expect(props.switchConversationModel).toHaveBeenCalledTimes(1)
    expect(props.switchConversationModel).toHaveBeenCalledWith(conversation.id, provider.id, last.model, {
      rememberPreference: false, skillUpdates: { skillSnapshot: snapshot },
    })
  } finally { await view.unmount() }
})

it('distinguishes same-name skill connections, follows display edits and keeps partial bindings literal', async () => {
  const common = { ...skill, name: 'Review', description: 'Check results', model: 'writer' }
  const choice = { type: 'openai' as const, name: 'Work', apiKey: '', models: ['writer'], enabled: true, modelCatalogKnown: true }
  const providers = ['west', 'east'].map(side => ({ ...choice, id: 'private-' + side, baseUrl: 'https://' + side + '.example.test/private-path' }))
  const entries = providers.map(({ id }) => ({ ...common, id, providerId: id }))
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  jest.mocked(listSkills).mockReset().mockResolvedValue([...entries,
    { ...common, id: 'provider-only', providerId: providers[0].id, model: undefined },
    { ...common, id: 'model-only' }, { ...common, id: 'removed', providerId: 'private-missing' },
    { ...entries[0], id: 'single', name: 'Summary' },
  ])
  const props = options()
  props.providers = providers
  props.settings.modelDisplayAliases = providers.map(({ id }) => ({ providerId: id, modelId: 'writer', displayName: 'Assistant' }))
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    const command = (id: string) => view.result.current.composerCommands.find(item => item.id === 'skill-' + id)!
    const text = (id: string) => [command(id).label, command(id).description].join(' ')
    expect(text(entries[0].id)).toContain('Work · west.example.test')
    expect(text(entries[1].id)).toContain('Work · east.example.test')
    expect(text(entries[1].id)).toContain('Assistant')
    expect(text(entries[1].id)).toContain('writer')
    expect(text('provider-only')).toContain('west.example.test')
    expect(text('provider-only')).not.toMatch(/writer|Assistant/)
    expect(text('model-only')).toContain('writer')
    expect(text('model-only')).not.toMatch(/Work|Assistant/)
    expect(text('removed')).toContain('routing.connectionMissing')
    expect(command('single')).toMatchObject({ label: 'skills.switchSkill', description: common.description })
    expect(view.result.current.composerCommands.map(({ label, description }) => [label, description]).flat().join(' '))
      .not.toMatch(/private-|Skill prompt/)
    await view.rerender({ ...props, providers: [...providers].reverse(), settings: { ...props.settings, modelDisplayAliases: [] } })
    expect(text(entries[1].id)).toContain('east.example.test')
    expect(text(entries[1].id)).not.toContain('Assistant')
    expect(applySkillStack).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

function savedWorkflow(id: string, tool: string, permissionCeiling: 'read-only' | 'read-write'): SkillDefinition {
  const definition = {
    schema: 'islemind.workflow.v2', id, name: 'Weekly review', description: 'Review notes for ' + id,
    enabled: true, permissionCeiling, triggerHints: [], acceptanceChecks: [], createdAt: 1, updatedAt: 1,
    steps: [{ id: 'one', title: 'Review', toolRequest: { toolId: tool, arguments: { query: 'Private argument' } } }],
  }
  return {
    ...skill, id: 'skill-' + id, name: definition.name, description: 'Saved from a visible agent run.',
    layer: 'advanced', enabledTools: [tool], tags: ['agent-workflow', 'approval:user-visible', 'workflow:' + id],
    systemPrompt: 'Private prompt\nWorkflow definition:\n' + JSON.stringify(definition),
  }
}

async function renderWorkflowCommands(skills: SkillDefinition[], setup: boolean, locale = 'en') {
  const i18n = createInstance()
  await i18n.init({ lng: locale, resources: { en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN } } })
  const t = i18n.getFixedT(locale)
  const props = { ...options(), t, runtimeConversation: setup ? null : conversation }
  jest.mocked(listSkills).mockReset().mockResolvedValue(skills)
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  function Chat() {
    const dialog = useIsleDialog()
    const { composerCommands } = useChatComposerSourceState({ ...props, dialog })
    return <>{composerCommands.slice(2).map(item => (
      <Pressable key={item.id} testID={item.id} accessibilityLabel={item.description} onPress={() => item.run?.()} />
    ))}</>
  }
  const screen = await render(<IsleDialogProvider><Chat /></IsleDialogProvider>)
  await screen.findByTestId('skill-' + skills[0].id)
  return { screen, t, props }
}

it.each([
  { locale: 'en', setup: false }, { locale: 'ja', setup: true }, { locale: 'zh-CN', setup: false },
])('reviews a same-name workflow for the chosen chat before applying it ($locale)', async ({ locale, setup }) => {
  const first = savedWorkflow('reading', 'notes.read', 'read-only')
  const second = savedWorkflow('editing', 'notes.edit', 'read-write')
  const { screen, t, props } = await renderWorkflowCommands([first, second], setup, locale)
  const command = screen.getByTestId('skill-' + second.id)
  const preview = command.props.accessibilityLabel
  await fireEvent.press(command)
  expect(applySkillStack).not.toHaveBeenCalled()
  expect(preview).toContain('notes.edit')
  expect(preview).toContain(second.description)
  expect(screen.getByText(t(setup ? 'scenes.newConversation' : 'chat.currentConversationOnly'))).toBeVisible()
  expect(screen.getByText(t('trace.meta.workflowPermissionCeiling', {
    value: t('capabilityExperience.workflowPermissions.read-write'),
  }))).toBeVisible()
  expect(screen.getByText(t('capabilityExperience.skillScope'))).toBeVisible()
  expect(screen.getByText(t('trace.meta.workflowOutput', { value: t('capabilityExperience.workflowOutputs.reply') }))).toBeVisible()
  expect(screen.getByText('notes.edit')).toBeVisible()
  expect(screen.getByText('Review notes for editing')).toBeVisible()
  expect(screen.queryByText(/notes.read|Private prompt|Private argument|approval:user-visible/)).toBeNull()
  await fireEvent.press(screen.getByText(t('common.cancel')))
  expect(applySkillStack).not.toHaveBeenCalled()
  expect(props.setup!.applySetupSkill).not.toHaveBeenCalled()
  expect(props.updateConversation).not.toHaveBeenCalled()
  expect(props.switchConversationModel).not.toHaveBeenCalled()
  expect(props.applyQuickStartDraft).not.toHaveBeenCalled()

  await fireEvent.press(screen.getByTestId('skill-' + first.id))
  expect(screen.getByText('notes.read')).toBeVisible()
  expect(screen.queryByText('notes.edit')).toBeNull()
  await fireEvent.press(screen.getByText(t('scenes.apply')))
  expect(applySkillStack).toHaveBeenCalledTimes(1)
  expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ skills: [first] }))
  expect(props.setup!.applySetupSkill).toHaveBeenCalledTimes(setup ? 1 : 0)
  expect(props.updateConversation).toHaveBeenCalledTimes(setup ? 0 : 1)
})

it('reviews a workflow and corrects its variables in a single dialog', async () => {
  const workflow = savedWorkflow('reading', 'notes.read', 'read-only')
  workflow.variables = [{ name: 'subject', type: 'text', required: true }]
  workflow.firstUserMessage = 'Start the review'
  const { screen, props, t } = await renderWorkflowCommands([workflow], false)
  await fireEvent.press(screen.getByTestId('skill-' + workflow.id))
  const confirm = () => fireEvent.press(screen.getByText(t('scenes.apply')))
  await confirm()
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.getByText('notes.read')).toBeVisible()
  expect(applySkillStack).not.toHaveBeenCalled()
  expect(props.applyQuickStartDraft).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByPlaceholderText('subject'), 'Quarterly notes')
  await confirm()
  expect(applySkillStack).toHaveBeenCalledTimes(1)
  expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ variables: { subject: 'Quarterly notes' } }))
  expect(props.applyQuickStartDraft).toHaveBeenCalledTimes(1)
  expect(props.applyQuickStartDraft).toHaveBeenCalledWith(workflow.firstUserMessage, [], true)
})

it.each(['missing', 'unrelated', 'ambiguous'])('never infers workflow permissions from tags or a %s definition', async state => {
  const workflow = savedWorkflow('editing', 'notes.edit', 'read-write')
  workflow.tags.push('permission:read-only')
  if (state === 'missing') workflow.systemPrompt = 'Private prompt'
  if (state === 'unrelated') workflow.systemPrompt = savedWorkflow('another', 'other.tool', 'read-only').systemPrompt
  if (state === 'ambiguous') workflow.systemPrompt += '\n' + savedWorkflow('editing', 'other.tool', 'read-only').systemPrompt
  const { screen, t } = await renderWorkflowCommands([workflow], false)
  await fireEvent.press(screen.getByTestId('skill-' + workflow.id))
  expect(screen.getByText(t(state === 'ambiguous' ? 'trace.meta.workflowSelectionAmbiguous' : 'trace.meta.workflowInvalid'))).toBeVisible()
  expect(screen.getByText('notes.edit')).toBeVisible()
  expect(screen.queryByText(/permission ceiling|other.tool|Private prompt|permission:read-only/i)).toBeNull()
  await fireEvent.press(screen.getByText(t('common.cancel')))
  expect(applySkillStack).not.toHaveBeenCalled()
})

it('separates required tools from edited scope without exposing private tags, secrets or raw arguments', async () => {
  const workflow = savedWorkflow('editing', 'notes.edit', 'read-write')
  workflow.description = ''
  workflow.enabledTools = ['notes.read', 'notes.read', 'calendar:lookup', 'token=sample-only']
  const { screen, t } = await renderWorkflowCommands([workflow], false)
  const command = screen.getByTestId('skill-' + workflow.id)
  expect(command.props.accessibilityLabel).toContain('notes.read')
  expect(command.props.accessibilityLabel).not.toMatch(/sample-only|approval:user-visible|agent-workflow/)
  await fireEvent.press(command)
  expect(screen.getByText(t('messageBubble.saveAgentWorkflowMetricTools'))).toBeVisible()
  expect(screen.getByText('notes.edit')).toBeVisible()
  expect(screen.getByText(t('skills.enabledTools'))).toBeVisible()
  expect(screen.getByText('notes.read')).toBeVisible()
  expect(screen.getByText('calendar:lookup')).toBeVisible()
  expect(screen.getByText('[redacted]')).toBeVisible()
  expect(screen.queryByText(/sample-only|Private argument|approval:user-visible/)).toBeNull()
})

const notes = {
  schema: 'islemind.knowledge-document-record.v1', id: 'doc', title: 'Notes',
  status: 'ready', mimeType: 'text/plain', size: 32, chunkCount: 1, createdAt: 1, updatedAt: 1,
} as const

it('keeps each available source kind visible in the eight @ suggestions and the rest searchable', async () => {
  const skills = Array.from({ length: 10 }, (_, i) => ({ ...skill, id: 'skill-' + i }))
  jest.mocked(listSkills).mockReset().mockResolvedValue(skills)
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([notes])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const suggestions = () => view.result.current.composerReferences.slice(0, 8).map(item => item.id)
  expect(suggestions()).toEqual(expect.arrayContaining(['skill-0', 'doc', 'memo']))
  const commandRefs = skills.slice(2).reverse().map(({ id }) => ({ id, type: 'skill' as const }))
  await view.rerender({ ...props, runtimeConversation: { ...conversation, commandRefs } })
  expect(suggestions().slice(0, 3)).toEqual(['skill-9', 'skill-8', 'skill-7'])
  expect(suggestions()).toEqual(expect.arrayContaining(['doc', 'memo']))
  expect(view.result.current.composerReferences.map(item => item.id).sort()).toEqual(['doc', 'memo', ...skills.map(item => item.id)])
})

it('keeps older documents searchable by @ and promotes the live title rather than stale history', async () => {
  const recent = Array.from({ length: 25 }, (_, i) => ({ ...notes, id: 'doc-' + i, title: 'Notes ' + i }))
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([...recent, { ...notes, title: 'Archived notes' }])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const documents = () => view.result.current.composerReferences.filter(item => item.type === 'knowledge')
  expect(documents()).toHaveLength(26)
  expect(documents().at(-1)?.label).toBe('Archived notes')
  const commandRefs = ['deleted', notes.id].map(id => ({ id, type: 'knowledge' as const, label: 'Old title' }))
  await view.rerender({ ...props, runtimeConversation: { ...conversation, commandRefs } })
  expect(documents()[0]).toMatchObject({ id: notes.id, label: 'Archived notes' })
  expect(documents()).toHaveLength(26)
  expect(knowledgeRepository.listDocuments).toHaveBeenCalledTimes(1)
})

it('limits @ documents to ready user sources and the exact chat selection before applying history', async () => {
  const diagnostic = 'knowledge-self-test-1'
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([
    notes, { ...notes, id: 'similar', title: 'Other Notes' }, { ...notes, id: 'duplicate', title: 'Shared' },
    { ...notes, id: 'pending', status: 'extracting', title: 'Shared' }, { ...notes, id: 'error', status: 'error' },
    { ...notes, id: diagnostic },
  ])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const documents = () => view.result.current.composerReferences.filter(item => item.type === 'knowledge').map(item => item.id)
  expect(documents()).toEqual(['doc', 'similar', 'duplicate'])
  const selected = {
    ...conversation, commandRefs: [{ id: 'similar', type: 'knowledge' as const }],
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1' as const, knowledge: 'selected' as const },
  }
  await view.rerender({ ...props, runtimeConversation: { ...selected, knowledgeSources: ['doc', 'Shared', diagnostic, 'error'] } })
  expect(documents()).toEqual(['doc'])
  await view.rerender({ ...props, runtimeConversation: { ...selected, knowledgeSources: ['Other Notes'] } })
  expect(documents()).toEqual(['similar'])
  for (const knowledgeSources of [[], ['missing'], ['Shared']]) {
    await view.rerender({ ...props, runtimeConversation: { ...selected, knowledgeSources } })
    expect(documents()).toEqual([])
  }
  await view.rerender({ ...props, runtimeConversation: { ...selected, resourceScopeOverride: { ...selected.resourceScopeOverride, knowledge: 'none' } } })
  expect(documents()).toEqual([])
  expect(knowledgeRepository.listDocuments).toHaveBeenCalledTimes(1)
})

it('honors setup and legacy title scopes and removes @ documents when retrieval is turned off', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([notes, { ...notes, id: 'other', title: 'Other' }])
  const props = options()
  const setup = { setupConversation: { ...conversation, knowledgeSources: ['ote'] }, applySetupSkill: jest.fn() }
  const view = await renderHook(useChatComposerSourceState, { initialProps: { ...props, setup } })
  const references = () => view.result.current.composerReferences.map(item => item.id)
  expect(references()).toEqual(['doc', 'memo'])
  const chat = { ...props, setup, runtimeConversation: { ...conversation, knowledgeSources: ['OTHER'] } }
  await view.rerender(chat)
  expect(references()).toEqual(['other', 'memo'])
  for (const settings of [{ knowledgeEnabled: false }, { knowledgeEnabled: true, ragMode: 'off' as const }, {}]) {
    await view.rerender({ ...chat, settings: { memoryEnabled: true, ...settings } })
    expect(references()).toEqual(['memo'])
  }
  await view.rerender(chat)
  expect(references()).toEqual(['other', 'memo'])
  expect(knowledgeRepository.listDocuments).toHaveBeenCalledTimes(1)
})

it('scopes cached memories and recent @ references to the current chat without rereading storage', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const record = {
    schema: 'islemind.knowledge-memory-record.v1', status: 'active', content: 'Private note',
    sourceMessageIds: [], sourceKind: 'manual', sensitivity: 'normal', createdAt: 1, updatedAt: 1,
  } as const
  jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([
    { ...record, id: 'other', scope: { kind: 'conversation', id: 'other-chat' }, conversationId: conversation.id },
    { ...record, id: 'another-user', scope: { kind: 'user', id: 'other' } },
    { ...record, id: 'shared', scope: { kind: 'user', id: 'local-user' }, conversationId: 'other-chat' },
    { ...record, id: 'here', scope: { kind: 'conversation', id: conversation.id } },
    { ...record, id: 'review', scope: { kind: 'conversation', id: conversation.id }, status: 'pending' },
  ])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const references = () => view.result.current.composerReferences.map(item => item.id)
  const counted = () => view.result.current.memoryItems.map(item => item.id)
  expect(references()).toEqual(['shared'])
  expect(counted()).toEqual(['shared'])
  const commandRefs = ['other', 'review', 'here'].map(id => ({ id, type: 'memory' as const }))
  const chat = { ...props, runtimeConversation: { ...conversation, commandRefs } }
  await view.rerender(chat)
  expect(references()).toEqual(['here', 'shared'])
  expect(counted()).toEqual(['shared', 'here', 'review'])
  await view.rerender({ ...chat, runtimeConversation: { ...chat.runtimeConversation, id: 'other-chat' } })
  expect(references()).toEqual(['other', 'shared'])
  expect(counted()).toEqual(['other', 'shared'])
  await view.rerender(props)
  expect(references()).toEqual(['shared'])
  expect(knowledgeRepository.listMemories).toHaveBeenCalledTimes(1)
})

describe('memory validity in a retained chat', () => {
  const originalState = AppState.currentState
  beforeEach(() => {
    jest.useFakeTimers({ now: 1000 })
    AppState.currentState = 'active'
    jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  })
  afterEach(() => {
    AppState.currentState = originalState
    jest.useRealTimers()
  })

  it('switches @ suggestions at inclusive starts and exclusive ends, keeping pending reviews', async () => {
    jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([
      { ...memo, id: 'expired', validUntil: 1000 }, { ...memo, id: 'now', validFrom: 1000, validUntil: 1100 },
      { ...memo, id: 'next', validFrom: 1100, validUntil: 1200 }, { ...memo, id: 'review', status: 'pending', validFrom: 1300 },
    ])
    const commandRefs = ['expired', 'next'].map(id => ({ id, type: 'memory' as const }))
    const props = { ...options(), runtimeConversation: { ...conversation, commandRefs } }
    const view = await renderHook(useChatComposerSourceState, { initialProps: props })
    const references = () => view.result.current.composerReferences.map(item => item.id)
    const counted = () => view.result.current.memoryItems.map(item => item.id)
    expect(references()).toEqual(['now'])
    expect(counted()).toEqual(['now', 'review'])
    await act(() => jest.advanceTimersByTime(99))
    expect(references()).toEqual(['now'])
    await act(() => jest.advanceTimersByTime(1))
    expect(references()).toEqual(['next'])
    await act(() => jest.advanceTimersByTime(100))
    expect(references()).toEqual([])
    expect(counted()).toEqual(['review'])
    expect(knowledgeRepository.listMemories).toHaveBeenCalledTimes(1)
    await view.unmount()
  })

  it('keeps an eligible recent memory in the bounded @ list after newer memories fill it', async () => {
    const newer = Array.from({ length: 22 }, (_, index) => ({ ...memo, id: 'new-' + index }))
    const recent = { ...memo, id: 'recent', validUntil: 1100 }
    jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([
      ...newer, recent,
      { ...memo, id: 'pending', status: 'pending' },
      { ...memo, id: 'outside', scope: { kind: 'conversation', id: 'other-chat' } },
    ])
    const commandRefs = ['pending', 'outside', 'recent'].map(id => ({ id, type: 'memory' as const }))
    const props = { ...options(), runtimeConversation: { ...conversation, commandRefs } }
    const view = await renderHook(useChatComposerSourceState, { initialProps: props })
    const references = () => view.result.current.composerReferences.map(item => item.id)
    try {
      expect(references()).toEqual([recent.id, ...newer.slice(0, 19).map(item => item.id)])
      await act(() => jest.advanceTimersByTime(100))
      expect(references()).toEqual(newer.slice(0, 20).map(item => item.id))
      expect(knowledgeRepository.listMemories).toHaveBeenCalledTimes(1)
    } finally { await view.unmount() }
  })

  it('rechecks on foreground after suspension or a clock change and releases the listener on chat switch', async () => {
    const listeners = new Set<(state: AppStateStatus) => void>()
    const change = (state: AppStateStatus) => act(() => {
      AppState.currentState = state
      listeners.forEach(listener => listener(state))
    })
    jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([
      { ...memo, scope: { kind: 'conversation', id: conversation.id }, validUntil: 1200 },
    ])
    const props = { ...options(), runtimeConversation: conversation }
    await jest.mocked(AppState.addEventListener).withImplementation((event, listener) => {
      if (event === 'change') listeners.add(listener)
      return { remove: () => { listeners.delete(listener) } }
    }, async () => {
      const view = await renderHook(useChatComposerSourceState, { initialProps: props })
      const references = () => view.result.current.composerReferences.map(item => item.id)
      expect(references()).toEqual(['memo'])
      await change('background')
      await act(() => jest.advanceTimersByTime(300))
      expect(references()).toEqual(['memo'])
      await change('active')
      expect(references()).toEqual([])
      await change('background')
      jest.setSystemTime(1100)
      await change('active')
      expect(references()).toEqual(['memo'])
      await view.rerender({ ...props, runtimeConversation: { ...conversation, id: 'other' } })
      expect(references()).toEqual([])
      expect(listeners.size).toBe(0)
      expect(knowledgeRepository.listMemories).toHaveBeenCalledTimes(1)
      await view.unmount()
    })
  })

  it('rearms long deadlines without overflowing the native timeout', async () => {
    const delay = 2_147_483_647
    jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([{ ...memo, validFrom: Date.now() + delay + 100 }])
    const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
    expect(view.result.current.composerReferences).toEqual([])
    await act(() => jest.advanceTimersByTime(delay))
    expect(view.result.current.composerReferences).toEqual([])
    await act(() => jest.advanceTimersByTime(100))
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['memo'])
    await view.unmount()
  })
})

it('keeps the review count but hides memory suggestions when memory is off or unset', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  jest.mocked(listSkills).mockReset().mockResolvedValue([skill])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  for (const settings of [{ memoryEnabled: false }, {}]) {
    await view.rerender({ ...props, settings })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id])
    expect(view.result.current.memoryItems).toHaveLength(1)
  }
  await view.rerender(props)
  expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
})

it('uses only live @ labels and permissions, scoped by conversation and reference kind', async () => {
  jest.mocked(listSkills).mockReset().mockResolvedValue([{ ...skill, id: 'memo' }])
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const labels = () => view.result.current.composerReferences.map(item => item.label)
  const commandRefs = [
    { id: 'missing', type: 'knowledge' as const, label: 'Deleted item', value: 'old' },
    { id: 'memo', type: 'memory' as const, label: 'Old label', value: 'old' },
    { id: 'memo', type: 'memory' as const }, { id: 'memo', type: 'skill' as const },
  ]
  const selected = { ...props, runtimeConversation: { ...conversation, commandRefs } }
  await view.rerender(selected)
  expect(labels()).toEqual(['Remember', skill.name])
  await view.rerender({ ...selected, settings: { ...props.settings, skillsEnabled: false } })
  expect(labels()).toEqual(['Remember'])
  await view.rerender({ ...props, runtimeConversation: { ...conversation, id: 'other' } })
  expect(labels()).toEqual([skill.name, 'Remember'])
})

it('distinguishes @ model choices from same-named connections without changing the inserted labels', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const model = 'shared-model'
  const connection = { name: 'Work', type: 'openai' as const, apiKey: '', models: [model], enabled: true, modelCatalogKnown: true }
  const providers = [
    { ...connection, id: 'west-1', baseUrl: 'https://west.example.test/manual/v1' },
    { ...connection, id: 'west-2', baseUrl: 'https://west.example.test/backup/v1' },
    { ...connection, id: 'east', baseUrl: 'https://east.example.test/manual/v1' },
  ]
  const props = options()
  props.providers = providers
  props.settings.modelDisplayAliases = providers.map(({ id }) => ({ providerId: id, modelId: model, displayName: 'Assistant' }))
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const models = () => view.result.current.composerReferences.filter(item => item.type === 'model')
    .map(({ label, value, metadata }) => [label, value, metadata?.providerName])
  const westBackup = ['Assistant', model, 'Work · west.example.test · 2']
  const east = ['Assistant', model, 'Work · east.example.test']
  try {
    expect(models()).toEqual([['Assistant', model, 'Work · west.example.test · 1'], westBackup, east])
    await view.rerender({ ...props, modelAccessSettings: { providerBlocklist: ['west-1'] } })
    expect(models()).toEqual([westBackup, east])
  } finally { await view.unmount() }
})

it.each(['existing', 'create'] as const)('applies a skill to the unsent setup draft without a store update (%s)', async action => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const template = { ...skill, firstUserMessage: 'Start here' }
  jest.mocked(listSkills).mockReset().mockResolvedValue(action === 'existing' ? [template] : [])
  jest.mocked(upsertSkill).mockResolvedValue(template)
  const props = options()
  const setup = props.setup
  if (!setup) throw new Error('setup fixture is missing')
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    const id = action === 'existing' ? `skill-${skill.id}` : 'create-skill'
    await act(async () => { view.result.current.composerCommands.find(item => item.id === id)?.run?.() })
    expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ conversation: setup.setupConversation, skills: [template] }))
    expect(setup.applySetupSkill).toHaveBeenCalledWith({ systemPrompt: skill.systemPrompt })
    expect(props.switchConversationModel).not.toHaveBeenCalled()
    expect(props.updateConversation).not.toHaveBeenCalled()
    expect(props.applyQuickStartDraft).toHaveBeenCalledWith(template.firstUserMessage, [], true)
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'skills.applied' }))
  } finally { await view.unmount() }
})

it.each(['accepted', 'unavailable', 'cancelled', 'switched'] as const)('checks the setup model and variable confirmation before replacing a draft (%s)', async state => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const template = { ...skill, model: 'new', firstUserMessage: 'Draft', variables: [{ name: 'subject', type: 'text' as const }] }
  jest.mocked(listSkills).mockReset().mockResolvedValue([template])
  const props = options()
  const setup = props.setup
  if (!setup) throw new Error('setup fixture is missing')
  setup.setupConversation = { ...setup.setupConversation, providerId: 'p', model: 'old' }
  jest.mocked(setup.applySetupSkill).mockReturnValue(state !== 'unavailable')
  props.providers = [{ id: 'p', type: 'openai', name: 'P', apiKey: '', models: ['old', 'new'], enabled: state !== 'unavailable', modelCatalogKnown: true }]
  const confirm = deferSkillConfirmation(props.dialog)
  const snapshot = { skillIds: [skill.id], names: [skill.name], systemPrompt: skill.systemPrompt, variables: {}, model: 'new', firstUserMessage: 'Draft' }
  const conversationUpdates = { skillSnapshot: snapshot, systemPrompt: skill.systemPrompt, model: 'new' }
  jest.mocked(applySkillStack).mockReturnValue({ snapshot, conversationUpdates })
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    view.result.current.composerCommands.find(item => item.id === `skill-${skill.id}`)?.run?.()
    expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
    if (state === 'switched') await view.rerender({ ...props, runtimeConversation: conversation })
    await act(async () => { confirm.resolve(state !== 'cancelled') })
    if (state === 'accepted') {
      expect(setup.applySetupSkill).toHaveBeenCalledWith(conversationUpdates)
      expect(props.applyQuickStartDraft).toHaveBeenCalledWith('Draft', [], true)
    } else {
      expect(props.applyQuickStartDraft).not.toHaveBeenCalled()
      if (state === 'unavailable') {
        expect(setup.applySetupSkill).toHaveBeenCalledWith(conversationUpdates)
        expect(props.dialog.toast).toHaveBeenCalledWith({ title: 'skills.applyFailed', tone: 'amber' })
      } else {
        expect(setup.applySetupSkill).not.toHaveBeenCalled()
        expect(props.dialog.toast).not.toHaveBeenCalled()
      }
    }
    expect(props.switchConversationModel).not.toHaveBeenCalled()
    expect(props.updateConversation).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('hides skill creation, commands and references while skills are off, keeping other sources available', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const props = { ...options(), runtimeConversation: conversation, settings: { skillsEnabled: false, memoryEnabled: true } }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const commandIds = () => view.result.current.composerCommands.map(command => command.id)
  const referenceIds = () => view.result.current.composerReferences.map(item => item.id)
  try {
    expect(commandIds()).toEqual(['model-picker', 'knowledge-import'])
    await act(async () => { await view.result.current.refreshSkills() })
    expect(commandIds()).toEqual(['model-picker', 'knowledge-import'])
    expect(referenceIds()).toEqual(['memo'])
    await view.rerender({ ...props, settings: { ...props.settings, skillsEnabled: true } })
    expect(commandIds()).toContain(`skill-${skill.id}`)
    expect(referenceIds()).toEqual([skill.id, 'memo'])
    const apply = view.result.current.composerCommands.find(command => command.id === `skill-${skill.id}`)
    await view.rerender(props)
    await act(async () => { apply?.run?.() })
    expect(referenceIds()).toEqual(['memo'])
    expect(props.updateConversation).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('creates and applies just one default skill when the command repeats during the write', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const write = Promise.withResolvers<SkillDefinition>()
  jest.mocked(upsertSkill).mockReturnValue(write.promise)
  const props = { ...options(), runtimeConversation: conversation }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    const create = () => view.result.current.composerCommands.find(command => command.id === 'create-skill')?.run?.()
    create()
    await view.rerender({ ...props })
    create()
    await act(async () => { write.resolve(skill) })
    expect(upsertSkill).toHaveBeenCalledTimes(1)
    expect(props.updateConversation).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it.each(['current', 'reopened'] as const)('allows retry after a failed default skill write and only warns the originating chat (%s)', async state => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  // Reopening re-reads storage while the first, unsuccessful write is pending.
  jest.mocked(listSkills).mockReset().mockResolvedValue([])
  const write = Promise.withResolvers<SkillDefinition>()
  jest.mocked(upsertSkill).mockReturnValueOnce(write.promise)
  const props = { ...options(), runtimeConversation: conversation }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    const create = () => view.result.current.composerCommands.find(command => command.id === 'create-skill')?.run?.()
    create()
    if (state === 'reopened') {
      await view.rerender({ ...props, active: false })
      await view.rerender(props)
    }
    await act(async () => { write.reject(new Error('Synthetic storage failure')) })
    expect(props.updateConversation).not.toHaveBeenCalled()
    expect(props.dialog.toast).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
    if (state === 'current') expect(props.dialog.toast).toHaveBeenCalledWith({ title: 'skills.createDefaultFailed', tone: 'amber' })
    await act(async () => { create() })
    expect(upsertSkill).toHaveBeenCalledTimes(2)
    expect(props.updateConversation).toHaveBeenCalledTimes(1)
    expect(view.result.current.composerCommands.map(command => command.id)).toContain(`skill-${skill.id}`)
  } finally { await view.unmount() }
})

it.each(['current', 'reopened', 'restored', 'disabled'] as const)('keeps the saved default skill and only applies it to the original active chat (%s)', async state => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const write = Promise.withResolvers<SkillDefinition>()
  jest.mocked(upsertSkill).mockReturnValueOnce(write.promise)
  const props = { ...options(), runtimeConversation: conversation }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    view.result.current.composerCommands.find(command => command.id === 'create-skill')?.run?.()
    expect(upsertSkill).toHaveBeenCalledTimes(1)
    if (state === 'reopened') {
      await view.rerender({ ...props, active: false })
      await view.rerender({ ...props, runtimeConversation: { ...conversation, systemPrompt: 'New prompt' } })
    }
    if (state === 'restored') await act(() => withConversationStoreRestore(async () => undefined))
    if (state === 'disabled') {
      await view.rerender({ ...props, settings: { skillsEnabled: false } })
      await view.rerender(props)
    }
    await act(async () => { write.resolve(skill) })
    expect(view.result.current.composerCommands.map(command => command.id)).toContain(`skill-${skill.id}`)
    expect(props.updateConversation).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
    expect(props.dialog.toast).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
    if (state === 'current') expect(props.updateConversation).toHaveBeenCalledWith(conversation.id, { systemPrompt: skill.systemPrompt })
  } finally { await view.unmount() }
})

it('does not resurrect a default skill missing from the restored store after a late save', async () => {
  const write = Promise.withResolvers<SkillDefinition>()
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  jest.mocked(listSkills).mockReset().mockResolvedValue([])
  jest.mocked(upsertSkill).mockReturnValueOnce(write.promise)
  const props = { ...options(), runtimeConversation: conversation }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  view.result.current.composerCommands.find(command => command.id === 'create-skill')?.run?.()
  expect(upsertSkill).toHaveBeenCalledTimes(1)
  await act(() => withConversationStoreRestore(async () => undefined))
  await act(async () => { write.resolve(skill) })
  expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['memo'])
  expect(view.result.current.composerCommands.map(item => item.id)).toContain('create-skill')
  expect(props.updateConversation).not.toHaveBeenCalled()
})

it.each(['confirmed', 'cancelled', 'switched', 'restored', 'unmounted', 'disabled'] as const)('scopes a skill variable prompt and its draft to the active chat (%s)', async state => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const template = { ...skill, firstUserMessage: 'Start here', variables: [{ name: 'subject', type: 'text' as const }] }
  jest.mocked(listSkills).mockReset().mockResolvedValue([template])
  const props = { ...options(), runtimeConversation: conversation }
  const confirm = deferSkillConfirmation(props.dialog)
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    const command = view.result.current.composerCommands.find(item => item.id === `skill-${skill.id}`)
    command?.run?.()
    expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
    const signal = jest.mocked(props.dialog.confirm).mock.calls[0][0].signal
    if (state === 'switched') await view.rerender({ ...props, runtimeConversation: { ...conversation, id: 'other' } })
    if (state === 'disabled') await view.rerender({ ...props, settings: { skillsEnabled: false } })
    if (state === 'restored') await act(() => withConversationStoreRestore(async () => undefined))
    if (state === 'unmounted') await view.unmount()
    await act(async () => { confirm.resolve(state !== 'cancelled') })
    const applied = state === 'confirmed' ? 1 : 0
    expect(props.updateConversation).toHaveBeenCalledTimes(applied)
    expect(props.applyQuickStartDraft).toHaveBeenCalledTimes(applied)
    expect(props.dialog.toast).toHaveBeenCalledTimes(applied)
    if (state === 'confirmed') expect(props.applyQuickStartDraft).toHaveBeenCalledWith(template.firstUserMessage, [], true)
    if (state !== 'confirmed' && state !== 'cancelled') {
      expect(signal?.aborted).toBe(true)
      command?.run?.()
      expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
    }
  } finally { if (state !== 'unmounted') await view.unmount() }
})

it.each([
  [{ name: 'style', type: 'choice' as const, options: [] }],
  [{ name: 'topic', type: 'text' as const }, { name: 'topic', type: 'number' as const }],
  [{ name: 'invalid name', type: 'text' as const }],
  Array.from({ length: 65 }, (_, i) => ({ name: 'item' + i, type: 'text' as const })),
].map(variables => ({ variables })))('rejects an unusable skill declaration before opening or applying it ($#)', async ({ variables }) => {
  jest.mocked(listSkills).mockReset().mockResolvedValue([{ ...skill, variables }])
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const props = { ...options(), runtimeConversation: conversation }
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  await act(async () => { view.result.current.composerCommands.find(item => item.id === 'skill-added')?.run?.() })
  expect(props.dialog.toast).toHaveBeenCalledWith({ title: 'scenes.issues.skill-variable', tone: 'amber' })
  expect(props.dialog.confirm).not.toHaveBeenCalled()
  expect(applySkillStack).not.toHaveBeenCalled()
  expect(props.updateConversation).not.toHaveBeenCalled()
  expect(props.applyQuickStartDraft).not.toHaveBeenCalled()
})

it('keeps the skill form open for corrections and applies typed values only once', async () => {
  const template: SkillDefinition = { ...skill, firstUserMessage: 'Draft', variables: [
    { name: 'count', label: 'Pages', type: 'number', defaultValue: 0, required: true },
    { name: 'publish', label: 'Share', type: 'boolean', defaultValue: false, required: true },
    { name: 'notify', label: 'Notify', type: 'boolean', defaultValue: true },
    { name: 'tone', label: 'Style', type: 'choice', options: ['brief', 'formal'], required: true },
    { name: 'subject', type: 'text', required: true },
  ] }
  jest.mocked(listSkills).mockReset().mockResolvedValue([template])
  jest.mocked(extractSkillVariables).mockReturnValue(['count', 'notify', 'publish', 'tone', 'subject', 'optional'])
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const props = { ...options(), runtimeConversation: conversation }
  function Chat() {
    const dialog = useIsleDialog()
    const { composerCommands } = useChatComposerSourceState({ ...props, dialog })
    const command = composerCommands.find(item => item.id === 'skill-added')
    return command ? <Pressable testID="apply-skill" onPress={() => command.run?.()} /> : null
  }
  const screen = await render(<IsleDialogProvider><Chat /></IsleDialogProvider>)
  await fireEvent.press(await screen.findByTestId('apply-skill'))
  const confirm = () => fireEvent.press(screen.getByText('common.confirm'))
  await confirm()
  expect(applySkillStack).not.toHaveBeenCalled()
  expect(props.applyQuickStartDraft).not.toHaveBeenCalled()
  expect(screen.getByRole('alert', { name: /scenes.required/ })).toBeTruthy()
  const count = screen.getByDisplayValue('0')
  await fireEvent.changeText(count, '2x')
  expect(screen.queryByRole('alert', { name: /scenes.required/ })).toBeNull()
  await fireEvent.changeText(screen.getByPlaceholderText('optional'), '   ')
  await fireEvent.changeText(screen.getByPlaceholderText('subject'), '  Topic  ')
  await fireEvent.press(screen.getByLabelText(/^Notify/))
  await fireEvent.press(screen.getByLabelText('common.none'))
  await fireEvent.press(screen.getByLabelText(/^Style/))
  await fireEvent.press(screen.getByText('formal'))
  await confirm()
  expect(screen.getByText('desktopAgent.questionNumberInvalid')).toBeTruthy()
  expect(screen.getByDisplayValue('  Topic  ')).toBeTruthy()
  expect(props.updateConversation).not.toHaveBeenCalled()
  await fireEvent.changeText(count, '-2.5')
  await confirm()
  expect(applySkillStack).toHaveBeenCalledTimes(1)
  expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ variables: {
    count: -2.5, notify: '', publish: false, tone: 'formal', subject: '  Topic  ', optional: '   ',
  } }))
  expect(props.updateConversation).toHaveBeenCalledTimes(1)
  expect(props.applyQuickStartDraft).toHaveBeenCalledWith('Draft', [], true)
})

it('keeps the draft when the chat rejects a skill after variable confirmation', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const template = { ...skill, firstUserMessage: 'Start here', variables: [{ name: 'subject', type: 'text' as const }] }
  jest.mocked(listSkills).mockReset().mockResolvedValue([template])
  const props = { ...options(), runtimeConversation: conversation }
  const confirm = deferSkillConfirmation(props.dialog)
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    view.result.current.composerCommands.find(item => item.id === `skill-${skill.id}`)?.run?.()
    expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
    jest.mocked(props.updateConversation).mockReturnValueOnce(false)
    await act(async () => { confirm.resolve(true) })
    expect(props.updateConversation).toHaveBeenCalledWith(conversation.id, { systemPrompt: skill.systemPrompt })
    expect(props.applyQuickStartDraft).not.toHaveBeenCalled()
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith({ title: 'skills.chatUnavailable', tone: 'amber' })
  } finally { await view.unmount() }
})

it.each([
  { name: 'both fields', binding: { providerId: 'p', model: 'gpt-4o' }, current: {}, accepted: true },
  { name: 'provider only', binding: { providerId: 'p' }, current: { providerId: 'old', model: 'gpt-4o' }, accepted: true },
  { name: 'model only', binding: { model: 'short' }, current: { providerId: 'p', model: 'old' }, accepted: true },
  { name: 'missing provider', binding: { model: 'gpt-4o' }, current: {}, accepted: false },
  { name: 'missing model', binding: { providerId: 'p' }, current: {}, accepted: false },
  { name: 'new provider lacks current model', binding: { providerId: 'p' }, current: { model: 'unknown' }, accepted: false },
  { name: 'current provider lacks new model', binding: { model: 'unknown' }, current: { providerId: 'p' }, accepted: false },
  { name: 'disabled provider', binding: { providerId: 'p', model: 'gpt-4o' }, current: {}, accepted: false, disabled: true },
  { name: 'blocked alias target', binding: { model: 'short' }, current: { providerId: 'p' }, accepted: false, blocked: true },
  { name: 'switch refused', binding: { providerId: 'p', model: 'gpt-4o' }, current: {}, accepted: false, refused: true },
])('applies a skill and its draft only with a usable model binding ($name)', async ({ binding, current, accepted, disabled, blocked, refused }) => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const provider = { id: 'p', type: 'openai' as const, name: 'P', apiKey: '', models: ['gpt-4o'], enabled: !disabled,
    modelCatalogKnown: true, modelAliases: [{ alias: 'short', model: 'gpt-4o' }] }
  const boundSkill = { ...skill, ...binding, firstUserMessage: 'Start here' }
  const snapshot = {
    skillIds: [skill.id], names: [skill.name], systemPrompt: skill.systemPrompt, variables: {},
    ...binding, firstUserMessage: boundSkill.firstUserMessage,
  }
  const conversationUpdates = { skillSnapshot: snapshot, systemPrompt: skill.systemPrompt, ...binding }
  jest.mocked(listSkills).mockReset().mockResolvedValue([boundSkill])
  jest.mocked(applySkillStack).mockReturnValueOnce({ snapshot, conversationUpdates })
  const props = { ...options(), runtimeConversation: { ...conversation, ...current }, providers: [provider],
    modelAccessSettings: blocked ? { modelBlocklist: ['gpt-4o'] } : {} }
  jest.mocked(props.switchConversationModel).mockReturnValueOnce(!refused)
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    await act(async () => { view.result.current.composerCommands.find(item => item.id === `skill-${skill.id}`)?.run?.() })
    expect(props.updateConversation).not.toHaveBeenCalled()
    if (accepted || refused) {
      expect(props.switchConversationModel).toHaveBeenCalledWith(conversation.id, provider.id, binding.model ?? 'gpt-4o', {
        rememberPreference: false, skillUpdates: conversationUpdates,
      })
    } else expect(props.switchConversationModel).not.toHaveBeenCalled()
    expect(props.applyQuickStartDraft).toHaveBeenCalledTimes(accepted ? 1 : 0)
    if (accepted) expect(props.applyQuickStartDraft).toHaveBeenCalledWith(boundSkill.firstUserMessage, [], true)
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: accepted ? 'skills.applied' : 'skills.applyFailed' }))
  } finally { await view.unmount() }
})

it.each(['chat', 'setup', 'blocked'] as const)('resolves a partial skill binding against the current route at confirmation (%s)', async state => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const template = { ...skill, model: 'writer', variables: [{ name: 'subject', type: 'text' as const }] }
  jest.mocked(listSkills).mockReset().mockResolvedValue([template])
  const snapshot = { skillIds: [skill.id], names: [skill.name], variables: {}, systemPrompt: skill.systemPrompt,
    model: 'writer', firstUserMessage: 'Draft' }
  const updates = { skillSnapshot: snapshot, systemPrompt: skill.systemPrompt, model: 'writer' }
  jest.mocked(applySkillStack).mockReturnValueOnce({ snapshot, conversationUpdates: updates })
  const props = options()
  const confirm = deferSkillConfirmation(props.dialog)
  const target = (providerId: string) => ({ ...conversation, providerId, model: 'reader' })
  const forProvider = (id: string) => ({
    ...props,
    runtimeConversation: state === 'setup' ? null : target(id),
    setup: state === 'setup' ? { setupConversation: target(id), applySetupSkill: jest.fn(() => true) } : undefined,
    providers: [{ id, name: id, type: 'openai' as const, apiKey: '', enabled: true, models: ['reader', 'writer'], modelCatalogKnown: true }],
    modelAccessSettings: state === 'blocked' && id === 'current' ? { modelBlocklist: ['writer'] } : {},
  })
  const original = forProvider('old')
  const current = forProvider('current')
  jest.mocked(props.switchConversationModel).mockReturnValue(true)
  const view = await renderHook(useChatComposerSourceState, { initialProps: original })
  view.result.current.composerCommands.find(item => item.id === 'skill-added')?.run?.()
  await view.rerender(current)
  await act(async () => { confirm.resolve(true) })
  expect(applySkillStack).toHaveBeenCalledWith(expect.objectContaining({ conversation: target('current'), providers: current.providers }))
  if (state === 'chat') {
    expect(props.switchConversationModel).toHaveBeenCalledWith(conversation.id, 'current', 'writer', {
      rememberPreference: false, skillUpdates: updates,
    })
  } else expect(props.switchConversationModel).not.toHaveBeenCalled()
  if (state === 'setup') {
    expect(original.setup?.applySetupSkill).not.toHaveBeenCalled()
    expect(current.setup?.applySetupSkill).toHaveBeenCalledWith(updates)
  }
  expect(props.applyQuickStartDraft).toHaveBeenCalledTimes(state === 'blocked' ? 0 : 1)
})

it.each(['same', 'edited', 'disabled', 'removed'] as const)('checks the selected skill after a refresh while filling variables (%s)', async state => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const template = { ...skill, tags: ['agent-workflow', 'approval:user-visible'], firstUserMessage: 'Draft',
    variables: [{ name: 'subject', type: 'text' as const }] }
  const refreshed = { ...template, variables: [{ type: 'text' as const, name: 'subject' }] }
  if (state === 'edited') refreshed.systemPrompt = 'Updated without a timestamp change'
  if (state === 'disabled') refreshed.tags = [...template.tags, 'workflow-status:disabled']
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce([template]).mockResolvedValue(state === 'removed' ? [] : [refreshed])
  const props = { ...options(), runtimeConversation: conversation }
  const confirm = deferSkillConfirmation(props.dialog)
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const command = view.result.current.composerCommands.find(item => item.id === 'skill-added')
  command?.run?.()
  await act(async () => { await view.result.current.refreshSkills() })
  await act(async () => { confirm.resolve(true) })
  const applied = state === 'same' ? 1 : 0
  expect(applySkillStack).toHaveBeenCalledTimes(applied)
  expect(props.updateConversation).toHaveBeenCalledTimes(applied)
  expect(props.applyQuickStartDraft).toHaveBeenCalledTimes(applied)
  if (!applied) {
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'amber' }))
    command?.run?.()
    expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
  }
})

it.each(['earlier', 'later'] as const)('keeps the latest skill refresh when the %s read finishes first', async first => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const earlier = Promise.withResolvers<SkillDefinition[]>()
  const later = Promise.withResolvers<SkillDefinition[]>()
  const newerSkill = { ...skill, id: 'newer', name: 'Newer skill' }
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    jest.mocked(listSkills).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise)
    const earlierRefresh = view.result.current.refreshSkills()
    const laterRefresh = view.result.current.refreshSkills()
    if (first === 'earlier') {
      await act(async () => { earlier.resolve([skill]); await earlierRefresh })
      expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['memo'])
    }
    await act(async () => { later.resolve([newerSkill]); await laterRefresh })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['newer', 'memo'])
    await act(async () => { earlier.resolve([skill]); await earlierRefresh })
    expect(view.result.current.composerCommands.map(item => item.id)).toContain('skill-newer')
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['newer', 'memo'])
  } finally { await view.unmount() }
})

it.each(['empty', 'saved', 'complete'] as const)('keeps saved skills and a new default skill after an earlier %s refresh result', async result => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const earlier = Promise.withResolvers<SkillDefinition[]>()
  const savedSkill = { ...skill, id: 'saved', name: 'Saved workflow' }
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    jest.mocked(listSkills).mockReturnValueOnce(earlier.promise).mockResolvedValueOnce([skill, savedSkill])
    const refresh = view.result.current.refreshSkills()
    await act(async () => { view.result.current.composerCommands.find(item => item.id === 'create-skill')?.run?.() })
    expect(upsertSkill).toHaveBeenCalledTimes(1)
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
    await act(async () => {
      earlier.resolve(result === 'empty' ? [] : result === 'saved' ? [savedSkill] : [skill, savedSkill])
      await refresh
    })
    expect(view.result.current.composerCommands.map(item => item.id)).toContain(`skill-${skill.id}`)
    expect(view.result.current.composerCommands.map(item => item.id)).toContain(`skill-${savedSkill.id}`)
    expect(view.result.current.composerCommands.map(item => item.id)).not.toContain('create-skill')
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, savedSkill.id, 'memo'])
    expect(listSkills).toHaveBeenCalledTimes(3)
  } finally { await view.unmount() }
})

it('keeps a new default skill and reports a failed refresh retry', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const earlier = Promise.withResolvers<SkillDefinition[]>()
  const savedSkill = { ...skill, id: 'saved', name: 'Saved workflow' }
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    jest.mocked(listSkills).mockReturnValueOnce(earlier.promise).mockRejectedValueOnce(new Error('Retry failed'))
    const refresh = view.result.current.refreshSkills()
    await act(async () => { view.result.current.composerCommands.find(item => item.id === 'create-skill')?.run?.() })
    const failedRefresh = expect(refresh).rejects.toThrow('Retry failed')
    await act(async () => { earlier.resolve([savedSkill]); await failedRefresh })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
    jest.mocked(listSkills).mockResolvedValueOnce([skill, savedSkill])
    await act(async () => { await view.result.current.refreshSkills() })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, savedSkill.id, 'memo'])
  } finally { await view.unmount() }
})

it('does not let an older refresh replace skills after the latest refresh fails', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const earlier = Promise.withResolvers<SkillDefinition[]>()
  const later = Promise.withResolvers<SkillDefinition[]>()
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    jest.mocked(listSkills).mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise)
    const earlierRefresh = view.result.current.refreshSkills()
    const laterRefresh = view.result.current.refreshSkills()
    const failedRefresh = expect(laterRefresh).rejects.toThrow('Latest read failed')
    await act(async () => { later.reject(new Error('Latest read failed')); await failedRefresh })
    await act(async () => { earlier.resolve([skill]); await earlierRefresh })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['memo'])
    await act(async () => { await view.result.current.refreshSkills() })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
  } finally { await view.unmount() }
})

it('keeps initial sources available when a newer skill refresh fails', async () => {
  const documents = Promise.withResolvers<void>()
  jest.mocked(knowledgeRepository.listDocuments).mockImplementation(async () => { await documents.promise; return [] })
  jest.mocked(listSkills).mockReset().mockResolvedValue([skill])
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    jest.mocked(listSkills).mockRejectedValueOnce(new Error('Refresh failed'))
    await act(async () => { await expect(view.result.current.refreshSkills()).rejects.toThrow('Refresh failed') })
    await act(async () => { documents.resolve() })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
  } finally { await view.unmount() }
})

it.each(['reopen', 'restore', 'restore while unmounted'] as const)('withholds old references and skill commands until sources reload after %s', async change => {
  const documents = Promise.withResolvers<Awaited<ReturnType<typeof knowledgeRepository.listDocuments>>>()
  const old = { schema: 'islemind.knowledge-document-record.v1' as const, id: 'old', title: 'Removed',
    status: 'ready' as const, mimeType: 'text/plain', size: 32, chunkCount: 1, createdAt: 1, updatedAt: 1 }
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValueOnce([old]).mockReturnValue(documents.promise)
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce([skill]).mockResolvedValue([{ ...skill, id: 'replacement' }])
  const props = options()
  let view = await renderHook(useChatComposerSourceState, { initialProps: props })
  const references = () => view.result.current.composerReferences.map(item => item.id)
  expect(references()).toEqual([skill.id, 'old', 'memo'])
  const oldCommand = view.result.current.composerCommands.find(item => item.id === 'skill-added')
  expect(oldCommand).toBeDefined()
  jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([])
  if (change === 'reopen') {
    await view.rerender({ ...props, active: false })
    expect(view.result.current.memoryItems).toEqual([])
    await view.rerender(props)
  } else {
    if (change === 'restore while unmounted') await view.unmount()
    await act(() => withConversationStoreRestore(async () => undefined))
    if (change === 'restore while unmounted') view = await renderHook(useChatComposerSourceState, { initialProps: props })
  }
  expect(references()).toEqual([])
  expect(view.result.current.memoryItems).toEqual([])
  expect(view.result.current.composerCommands.map(command => command.id)).toContain('model-picker')
  expect(view.result.current.composerCommands.map(command => command.id)).not.toContain('skill-added')
  await act(async () => { oldCommand?.run?.() })
  expect(applySkillStack).not.toHaveBeenCalled()
  await act(async () => { documents.resolve([{ ...old, id: 'current', title: 'New' }]) })
  expect(references()).toEqual(['replacement', 'current'])
  expect(knowledgeRepository.listDocuments).toHaveBeenCalledTimes(2)
})

it('pauses source reads during restore and ignores an older explicit skill refresh', async () => {
  const refresh = Promise.withResolvers<SkillDefinition[]>()
  const restoring = Promise.withResolvers<void>()
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce([skill]).mockReturnValueOnce(refresh.promise)
    .mockResolvedValue([{ ...skill, id: 'replacement' }])
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  const pending = view.result.current.refreshSkills()
  let recovery: Promise<void> | undefined
  try {
    await act(async () => { recovery = withConversationStoreRestore(() => restoring.promise) })
    expect(view.result.current.composerReferences).toEqual([])
    expect(view.result.current.memoryItems).toEqual([])
    expect(listSkills).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { restoring.resolve(); await recovery })
    await act(async () => { refresh.resolve([skill]); await pending })
  }
  expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['replacement', 'memo'])
  expect(listSkills).toHaveBeenCalledTimes(3)
})

it('reloads a saved skill when reopening the chat after a failed list refresh', async () => {
  jest.mocked(knowledgeRepository.listDocuments).mockResolvedValue([])
  const props = options()
  const view = await renderHook(useChatComposerSourceState, { initialProps: props })
  try {
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual(['memo'])
    jest.mocked(listSkills).mockRejectedValueOnce(new Error('Skill list temporarily unavailable'))
    await expect(view.result.current.refreshSkills()).rejects.toThrow('Skill list temporarily unavailable')
    await view.rerender({ ...props, active: false })
    await view.rerender(props)
    expect(view.result.current.composerCommands.map(item => item.id)).toContain(`skill-${skill.id}`)
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
  } finally { await view.unmount() }
})

it('keeps other saved skills after creating a default skill during source loading', async () => {
  const documents = Promise.withResolvers<void>()
  jest.mocked(knowledgeRepository.listDocuments).mockImplementation(async () => {
    await documents.promise
    return [{ schema: 'islemind.knowledge-document-record.v1', id: 'doc', title: 'Notes',
      status: 'ready', mimeType: 'text/plain', size: 32, chunkCount: 1, createdAt: 1, updatedAt: 1 }]
  })
  const savedSkill = { ...skill, id: 'saved', name: 'Saved workflow' }
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce([savedSkill]).mockResolvedValue([skill, savedSkill])
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    expect(view.result.current.composerReferences).toEqual([])
    const create = view.result.current.composerCommands.find(item => item.id === 'create-skill')
    expect(create).toBeDefined()
    await act(async () => { create?.run?.() })
    expect(upsertSkill).toHaveBeenCalledTimes(1)
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id])
    await act(async () => { documents.resolve() })
    expect(view.result.current.composerCommands.map(item => item.id)).toContain(`skill-${savedSkill.id}`)
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, savedSkill.id, 'doc', 'memo'])
  } finally {
    await act(async () => { documents.resolve() })
    await view.unmount()
  }
})

it('keeps a newer explicit skill refresh after a default skill restarts pending sources', async () => {
  const documents = Promise.withResolvers<void>()
  const write = Promise.withResolvers<SkillDefinition>()
  const earlier = Promise.withResolvers<SkillDefinition[]>()
  const savedSkill = { ...skill, id: 'saved', name: 'Saved workflow' }
  const sourceRead = Promise.withResolvers<void>()
  jest.mocked(knowledgeRepository.listDocuments).mockImplementation(async () => {
    await documents.promise
    return []
  })
  jest.mocked(upsertSkill).mockReturnValueOnce(write.promise)
  jest.mocked(listSkills).mockReset().mockResolvedValueOnce([savedSkill])
    .mockReturnValueOnce(earlier.promise)
    .mockImplementationOnce(async () => { sourceRead.resolve(); return [skill, savedSkill] })
    .mockResolvedValue([skill])
  const view = await renderHook(useChatComposerSourceState, { initialProps: options() })
  try {
    await act(async () => {
      view.result.current.composerCommands.find(item => item.id === 'create-skill')?.run?.()
      const refresh = view.result.current.refreshSkills()
      write.resolve(skill)
      await sourceRead.promise
      earlier.resolve([savedSkill])
      await refresh
    })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id])
    await act(async () => { documents.resolve() })
    expect(view.result.current.composerReferences.map(item => item.id)).toEqual([skill.id, 'memo'])
    expect(view.result.current.composerCommands.map(item => item.id)).not.toContain(`skill-${savedSkill.id}`)
  } finally {
    write.resolve(skill)
    earlier.resolve([savedSkill])
    await act(async () => { documents.resolve() })
    await view.unmount()
  }
})

it.each(['create', 'refresh'] as const)('keeps references for active readers when skills change during loading (%s)', async action => {
  const gate = Promise.withResolvers<void>()
  jest.mocked(knowledgeRepository.listDocuments).mockImplementation(async () => {
    await gate.promise
    return [{ schema: 'islemind.knowledge-document-record.v1', id: 'doc', title: 'Notes',
      status: 'ready', mimeType: 'text/plain', size: 32, chunkCount: 1, createdAt: 1, updatedAt: 1 }]
  })
  const props = options()
  const first = await renderHook(useChatComposerSourceState, { initialProps: props })
  const second = await renderHook(useChatComposerSourceState, { initialProps: props })
  const leaving = await renderHook(useChatComposerSourceState, { initialProps: props })
  expect(knowledgeRepository.listDocuments).toHaveBeenCalledTimes(1)
  await leaving.rerender({ ...props, active: false })
  await act(async () => {
    if (action === 'create') first.result.current.composerCommands.find(command => command.id === 'create-skill')?.run?.()
    else await first.result.current.refreshSkills()
  })
  expect(first.result.current.composerReferences.map(item => item.id)).toEqual(['added'])
  expect(knowledgeRepository.listDocuments).toHaveBeenCalledTimes(2)
  await act(async () => { gate.resolve() })
  expect(leaving.result.current.memoryItems).toEqual([])
  for (const { result } of [first, second]) {
    expect(result.current.composerReferences.map(item => item.id)).toEqual(['added', 'doc', 'memo'])
    expect(result.current.memoryItems).toHaveLength(1)
  }
})
