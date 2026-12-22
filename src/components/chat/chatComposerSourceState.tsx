import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TFunction } from 'i18next'

import type { ComposerCommand } from '@/components/chat/Composer'
import type { useIsleDialog } from '@/components/ui/isle'
import { isSkillSelectableWithWorkflowSkillState } from '@/bootstrap/workflowSkills'
import { hasProviderModelAccessRules } from '@/bootstrap/providerModelAccess'
import { knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import { applySkillStack, createBaseSkill, extractSkillVariables, listSkills, upsertSkill } from '@/presentation/features/conversations/conversationSkillCommand'
import type { Attachment, CommandReference, Conversation, ConversationSkillUpdates } from '@/types/chatContracts'
import type { MemoryItem } from '@/types/contextContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { SettingsModelDisplayAlias } from '@/types/settingsContracts'
import type { SkillDefinition } from '@/types/skillContracts'

import { buildComposerCommands, buildComposerReferences, collectSkillVariableDefaults, orderComposerReferences } from './chatComposerData'
import { invalidateComposerSourceCache, loadComposerSourceSnapshot, type ComposerSourceSnapshot } from './chatComposerSourceCache'
import { providerHasSpecificPolicyModel, type ModelAccessSettings } from './chatModelSelection'
import { SkillVariableDialogBody } from './SkillVariableDialogBody'
import { useChatMessageLifetime } from './useChatMessageLifetime'

type ComposerSourceDialog = ReturnType<typeof useIsleDialog>
type ApplyStarterDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void

async function listComposerKnowledgeDocuments(signal?: AbortSignal) {
  return (await knowledgeRepository.listDocuments({ signal })).map(({ schema: _schema, ...document }) => document)
}

async function listComposerMemories(signal?: AbortSignal): Promise<MemoryItem[]> {
  return (await knowledgeRepository.listMemories({ statuses: ['active', 'pending'], signal }))
    .map(({ schema: _schema, ...memory }) => memory)
}

interface ComposerSourceSettings {
  commandPaletteEnabled?: boolean
  modelDisplayAliases?: SettingsModelDisplayAlias[]
  skillsEnabled?: boolean
}

interface ChatComposerSourceStateOptions {
  active: boolean
  applyQuickStartDraft: ApplyStarterDraft
  dialog: ComposerSourceDialog
  modelAccessHasRules: boolean
  modelAccessSettings: ModelAccessSettings
  onOpenKnowledge: () => void
  onOpenModelPicker: () => void
  providers: AIProvider[]
  runtimeConversation: Conversation | null
  setup?: {
    setupConversation: Conversation
    applySetupSkill: (updates: ConversationSkillUpdates) => boolean
  }
  settings: ComposerSourceSettings
  switchConversationModel: (id: string, providerId: string, model: string, options: { rememberPreference: false; skillUpdates: ConversationSkillUpdates }) => boolean
  t: TFunction
  updateConversation: (id: string, updates: Partial<Conversation>) => boolean
}

export interface ChatComposerSourceState {
  composerCommands: ComposerCommand[]
  composerReferences: CommandReference[]
  memoryItems: MemoryItem[]
  refreshSkills: () => Promise<void>
}

export function useChatComposerSourceState({
  active,
  applyQuickStartDraft,
  dialog,
  modelAccessHasRules,
  modelAccessSettings,
  onOpenKnowledge,
  onOpenModelPicker,
  providers,
  runtimeConversation,
  setup,
  settings,
  switchConversationModel,
  t,
  updateConversation,
}: ChatComposerSourceStateOptions): ChatComposerSourceState {
  const [skills, setSkills] = useState<SkillDefinition[]>([])
  const [knowledgeDocuments, setKnowledgeDocuments] = useState<Awaited<ReturnType<typeof listComposerKnowledgeDocuments>>>([])
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([])
  const [sourceLoadRevision, setSourceLoadRevision] = useState(0)
  const sourceLoadPromiseRef = useRef<Promise<ComposerSourceSnapshot> | null>(null)
  const pendingSourceSkillsRevisionRef = useRef<number | null>(null)
  const skillsCommitRevisionRef = useRef(0)
  const skillsRefreshRevisionRef = useRef(0)
  const creatingDefaultSkillRef = useRef(false)
  const skillsEnabled = settings.skillsEnabled ?? true
  const lifetime = useChatMessageLifetime(active && skillsEnabled, runtimeConversation?.id ?? '__setup__')
  const selectableSkills = useMemo(() => skillsEnabled ? skills.filter(isSkillSelectableWithWorkflowSkillState) : [], [skills, skillsEnabled])

  const collectSkillVariableValues = useCallback(async (nextSkills: SkillDefinition[], signal: AbortSignal): Promise<Record<string, string | number | boolean> | null> => {
    const defaults = collectSkillVariableDefaults(nextSkills)
    const variableNames = Array.from(new Set(nextSkills.flatMap((skill) => extractSkillVariables(skill)))).sort()
    if (!variableNames.length) return defaults
    const valuesRef = { current: Object.fromEntries(variableNames.map((name) => [name, String(defaults[name] ?? '')])) as Record<string, string> }
    const confirmed = await dialog.confirm({
      signal,
      title: t('skills.fillVariables'),
      message: t('skills.fillVariablesMessage'),
      confirmLabel: t('common.confirm'),
      cancelLabel: t('common.cancel'),
      renderBody: () => (
        <SkillVariableDialogBody
          variableNames={variableNames}
          initialValues={valuesRef.current}
          onChange={(values) => {
            valuesRef.current = values
          }}
        />
      ),
    })
    if (!confirmed) return null
    return { ...defaults, ...valuesRef.current }
  }, [dialog, t])

  const applySkillToActiveConversation = useCallback(async (nextSkills: SkillDefinition[], signal: AbortSignal) => {
    if (signal.aborted || !nextSkills.length || (!runtimeConversation && !setup)) return
    const variableValues = await collectSkillVariableValues(nextSkills, signal)
    if (signal.aborted || !variableValues) return
    const targetConversation = runtimeConversation ?? setup?.setupConversation
    if (!targetConversation) return
    const result = applySkillStack({ conversation: targetConversation, providers, skills: nextSkills, variables: variableValues })
    if (!runtimeConversation) {
      if (!setup?.applySetupSkill(result.conversationUpdates)) {
        dialog.toast({ title: t('skills.applyFailed'), tone: 'amber' })
        return
      }
      if (result.snapshot.firstUserMessage?.trim()) applyQuickStartDraft(result.snapshot.firstUserMessage)
      dialog.toast({ title: t('skills.applied'), message: result.snapshot.names.join(' + '), tone: 'mint' })
      return
    }
    if (result.snapshot.providerId || result.snapshot.model) {
      const providerId = result.snapshot.providerId ?? targetConversation.providerId
      const model = result.snapshot.model ?? targetConversation.model
      const provider = providerId ? providers.find((item) => item.id === providerId) : undefined
      const switched = provider && model && provider.enabled &&
        providerHasSpecificPolicyModel(provider, model, modelAccessSettings) &&
        switchConversationModel(targetConversation.id, provider.id, model, { rememberPreference: false, skillUpdates: result.conversationUpdates })
      if (!switched) {
        dialog.toast({ title: t('skills.applyFailed'), tone: 'amber' })
        return
      }
    } else if (!updateConversation(targetConversation.id, result.conversationUpdates)) {
      dialog.toast({ title: t('skills.chatUnavailable'), tone: 'amber' })
      return
    }
    if (result.snapshot.firstUserMessage?.trim()) applyQuickStartDraft(result.snapshot.firstUserMessage)
    dialog.toast({ title: t('skills.applied'), message: result.snapshot.names.join(' + '), tone: 'mint' })
  }, [
    applyQuickStartDraft,
    collectSkillVariableValues,
    dialog,
    modelAccessSettings,
    providers,
    runtimeConversation,
    setup,
    switchConversationModel,
    t,
    updateConversation,
  ])

  const createDefaultSkill = useCallback(async () => {
    const { signal } = lifetime.controller
    if (signal.aborted || creatingDefaultSkillRef.current) return
    creatingDefaultSkillRef.current = true
    let skill: SkillDefinition
    try {
      skill = await upsertSkill(createBaseSkill({
        name: t('skills.defaultChineseName'),
        systemPrompt: t('skills.defaultChinesePrompt'),
        tags: ['language', 'zh-CN'],
        priority: 10,
      }))
    } catch {
      if (!signal.aborted) dialog.toast({ title: t('skills.createDefaultFailed'), tone: 'amber' })
      return
    } finally {
      creatingDefaultSkillRef.current = false
    }
    skillsCommitRevisionRef.current += 1
    invalidateComposerSourceCache()
    setSkills((items) => [skill, ...items.filter((item) => item.id !== skill.id)])
    if (sourceLoadPromiseRef.current) {
      pendingSourceSkillsRevisionRef.current = skillsCommitRevisionRef.current
      setSourceLoadRevision((revision) => revision + 1)
    }
    // The saved skill is shared. Only the originating chat may apply it.
    await applySkillToActiveConversation([skill], signal)
  }, [applySkillToActiveConversation, dialog, lifetime, t])

  const refreshSkills = useCallback(async () => {
    // The workflow is already saved. Reopening must retry even if this read fails.
    invalidateComposerSourceCache()
    const refreshRevision = ++skillsRefreshRevisionRef.current
    while (true) {
      const skillsRevisionAtLoadStart = skillsCommitRevisionRef.current
      const nextSkills = await listSkills()
      if (refreshRevision !== skillsRefreshRevisionRef.current) return
      if (skillsRevisionAtLoadStart !== skillsCommitRevisionRef.current) continue
      skillsCommitRevisionRef.current += 1
      setSkills(nextSkills)
      return
    }
  }, [])

  const composerCommands = useMemo(
    () => !active
      ? []
      : (settings.commandPaletteEnabled ?? true) ? buildComposerCommands({
      skills: selectableSkills,
      t,
      onOpenKnowledge,
      onOpenModelPicker,
      onApplySkill: (skill) => void applySkillToActiveConversation([skill], lifetime.controller.signal),
      onCreateDefaultSkill: skillsEnabled ? () => void createDefaultSkill() : undefined,
    }) : [],
    [
      active,
      applySkillToActiveConversation,
      createDefaultSkill,
      lifetime,
      onOpenKnowledge,
      onOpenModelPicker,
      selectableSkills,
      settings.commandPaletteEnabled,
      skillsEnabled,
      t,
    ]
  )

  const availableReferences = useMemo(
    () => !active ? [] : buildComposerReferences({
      providers,
      skills: selectableSkills,
      knowledgeDocuments,
      memoryItems,
      settings: modelAccessSettings,
      modelDisplayAliases: settings.modelDisplayAliases,
      providerFallbackName: t('providerSettings.customProvider'),
      hasRules: modelAccessHasRules || hasProviderModelAccessRules(modelAccessSettings),
    }),
    [active, knowledgeDocuments, memoryItems, modelAccessHasRules, modelAccessSettings, providers, selectableSkills, settings.modelDisplayAliases, t]
  )
  const composerReferences = useMemo(
    () => orderComposerReferences(availableReferences, runtimeConversation?.commandRefs),
    [availableReferences, runtimeConversation?.commandRefs],
  )

  useEffect(() => {
    if (!active) {
      pendingSourceSkillsRevisionRef.current = null
      return
    }
    let cancelled = false
    const controller = new AbortController()
    // A refresh completed after saving must still take priority over this reload.
    const skillsRevisionAtLoadStart = pendingSourceSkillsRevisionRef.current ?? skillsCommitRevisionRef.current
    pendingSourceSkillsRevisionRef.current = null
    const loadPromise = sourceLoadPromiseRef.current ??= loadComposerSourceSnapshot({
      loadSkills: listSkills,
      loadDocuments: listComposerKnowledgeDocuments,
      loadMemories: listComposerMemories,
    }, controller.signal, 'reload')
    void loadPromise.then(({ skills, documents, memories }) => {
      if (cancelled || controller.signal.aborted) return
      if (sourceLoadPromiseRef.current === loadPromise) sourceLoadPromiseRef.current = null
      if (skillsCommitRevisionRef.current === skillsRevisionAtLoadStart) setSkills(skills)
      setKnowledgeDocuments(documents)
      setMemoryItems(memories)
    }).catch(() => {
      if (!cancelled && sourceLoadPromiseRef.current === loadPromise) sourceLoadPromiseRef.current = null
    })
    return () => {
      cancelled = true
      controller.abort()
      if (sourceLoadPromiseRef.current === loadPromise) {
        sourceLoadPromiseRef.current = null
      }
    }
  }, [active, sourceLoadRevision])

  return {
    composerCommands,
    composerReferences,
    memoryItems,
    refreshSkills,
  }
}
