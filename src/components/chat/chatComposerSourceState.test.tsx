import { act, renderHook } from '@testing-library/react-native'
import type { TFunction } from 'i18next'
import { knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import { createBaseSkill, listSkills, upsertSkill } from '@/presentation/features/conversations/conversationSkillCommand'
import type { SkillDefinition } from '@/types/skillContracts'
import { invalidateComposerSourceCache } from './chatComposerSourceCache'
import { useChatComposerSourceState } from './chatComposerSourceState'

jest.mock('@/bootstrap/knowledgeRepository', () => ({
  knowledgeRepository: { listDocuments: jest.fn(), listMemories: jest.fn() },
}))
jest.mock('@/presentation/features/conversations/conversationSkillCommand', () => ({
  createBaseSkill: jest.fn(), listSkills: jest.fn(), upsertSkill: jest.fn(),
}))
jest.mock('./SkillVariableDialogBody', () => ({ SkillVariableDialogBody: () => null }))

function options(): Parameters<typeof useChatComposerSourceState>[0] {
  return {
    active: true, runtimeConversation: null, providers: [], settings: {},
    modelAccessHasRules: false, modelAccessSettings: {}, t: ((key: string) => key) as TFunction,
    applyQuickStartDraft: jest.fn(), onOpenKnowledge: jest.fn(), onOpenModelPicker: jest.fn(),
    switchConversationModel: jest.fn(), updateConversation: jest.fn(),
    dialog: {
      confirm: jest.fn(), notice: jest.fn(), toast: jest.fn(), banner: jest.fn(), dismissBanner: jest.fn(),
      hasPendingDialogs: jest.fn(), subscribeDialogs: jest.fn(),
    },
  }
}

const skill: SkillDefinition = {
  schema: 'islemind.skill.v1', id: 'added', name: 'New skill', description: '', layer: 'base',
  tags: [], priority: 1, systemPrompt: '', variables: [], createdAt: 1, updatedAt: 1,
}

beforeEach(() => {
  jest.clearAllMocks()
  invalidateComposerSourceCache()
  jest.mocked(knowledgeRepository.listMemories).mockResolvedValue([{
    schema: 'islemind.knowledge-memory-record.v1', id: 'memo', content: 'Remember', status: 'active',
    scope: { kind: 'user', id: 'local' }, sourceMessageIds: [], sourceKind: 'manual',
    sensitivity: 'normal', createdAt: 1, updatedAt: 1,
  }])
  jest.mocked(createBaseSkill).mockReturnValue(skill)
  jest.mocked(upsertSkill).mockResolvedValue(skill)
  jest.mocked(listSkills).mockResolvedValueOnce([]).mockResolvedValue([skill])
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
