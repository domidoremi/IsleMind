import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { View } from 'react-native'
import type { TFunction } from 'i18next'

import type { ComposerCommand } from '@/components/chat/Composer'
import type { useIsleDialog } from '@/components/ui/isle'
import { isSkillSelectableWithWorkflowSkillState } from '@/bootstrap/workflowSkills'
import { hasProviderModelAccessRules } from '@/bootstrap/providerModelAccess'
import { knowledgeRepository } from '@/bootstrap/knowledgeRepository'
import { filterReferenceDocuments } from '@/modules/knowledge'
import { applySkillStack, createBaseSkill, extractSkillVariables, listSkills, matchesSkillDefinition, upsertSkill } from '@/presentation/features/conversations/conversationSkillCommand'
import { parseSkillVariableDraft, skillVariableFields } from '@/presentation/features/conversations/skillVariableDraft'
import type { Attachment, CommandReference, Conversation, ConversationSkillUpdates } from '@/types/chatContracts'
import type { MemoryItem } from '@/types/contextContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings, SettingsModelDisplayAlias } from '@/types/settingsContracts'
import type { SkillDefinition } from '@/types/skillContracts'

import {
  buildComposerCommands, buildComposerMemoryReferences, buildComposerReferences, buildComposerWorkflowReview,
  collectSkillVariableDefaults, orderComposerReferences,
} from './chatComposerData'
import { invalidateComposerSourceCache, loadComposerSourceSnapshot, type ComposerSourceSnapshot } from './chatComposerSourceCache'
import { providerHasSpecificPolicyModel, type ModelAccessSettings } from './chatModelSelection'
import { SkillVariableDialogBody } from './SkillVariableDialogBody'
import { WorkflowSkillSaveReview } from './WorkflowSkillSaveReview'
import { useChatMessageLifetime } from './useChatMessageLifetime'
import { useComposerMemoryWindow } from './useComposerMemoryWindow'

type ComposerSourceDialog = ReturnType<typeof useIsleDialog>
type ApplyStarterDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void

async function listComposerKnowledgeDocuments(signal?: AbortSignal) {
  return (await knowledgeRepository.listDocuments({ signal })).map(({ schema: _schema, ...document }) => document)
}

async function listComposerMemories(signal?: AbortSignal): Promise<ComposerSourceSnapshot['memories']> {
  return (await knowledgeRepository.listMemories({ statuses: ['active', 'pending'], signal }))
    .map(({ schema: _schema, ...memory }) => memory)
}

interface ComposerSourceSettings extends Pick<Settings, 'knowledgeEnabled' | 'ragMode'> {
  commandPaletteEnabled?: boolean
  memoryEnabled?: boolean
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

export function useChatComposerSourceState(options: ChatComposerSourceStateOptions): ChatComposerSourceState {
  const {
    active: pageActive, dialog, modelAccessHasRules, modelAccessSettings, onOpenKnowledge, onOpenModelPicker,
    providers, runtimeConversation, settings, t,
  } = options
  const [skills, setSkills] = useState<SkillDefinition[]>([])
  const [knowledgeDocuments, setKnowledgeDocuments] = useState<Awaited<ReturnType<typeof listComposerKnowledgeDocuments>>>([])
  const [memories, setMemories] = useState<ComposerSourceSnapshot['memories']>([])
  const [sourceLoadRevision, setSourceLoadRevision] = useState(0)
  const sourceLoadPromiseRef = useRef<Promise<ComposerSourceSnapshot> | null>(null)
  const pendingSourceSkillsRevisionRef = useRef<number | null>(null)
  const skillsCommitRevisionRef = useRef(0)
  const skillsRefreshRevisionRef = useRef(0)
  const creatingDefaultSkillRef = useRef(false)
  const skillsEnabled = settings.skillsEnabled ?? true
  const lifetime = useChatMessageLifetime(pageActive && skillsEnabled, runtimeConversation?.id)
  const sourceRevision = pageActive ? lifetime.revision : null
  const active = sourceRevision !== null
  const [displayedRevision, setDisplayedRevision] = useState(sourceRevision)
  const wasActive = useRef(pageActive)

  // Never bind the new chat lifetime to commands from the previous source lists.
  if (displayedRevision !== sourceRevision) {
    setDisplayedRevision(sourceRevision)
    setSkills([])
    setKnowledgeDocuments([])
    setMemories([])
  }

  useLayoutEffect(() => {
    // A retained chat can return from editing sources before the cache TTL expires.
    if (pageActive && !wasActive.current) invalidateComposerSourceCache()
    wasActive.current = pageActive
    return () => {
      skillsRefreshRevisionRef.current += 1
      pendingSourceSkillsRevisionRef.current = null
    }
  }, [pageActive, sourceRevision])

  const selectableSkills = useMemo(() => skillsEnabled ? skills.filter(isSkillSelectableWithWorkflowSkillState) : [], [skills, skillsEnabled])
  // A form can outlive a model change or a skill refresh within the same chat.
  const skillTarget = useRef({ options, selectableSkills })
  useLayoutEffect(() => { skillTarget.current = { options, selectableSkills } }, [options, selectableSkills])

  const confirmSkillApplication = useCallback(async (
    skill: SkillDefinition, isSetup: boolean, signal: AbortSignal,
  ): Promise<Record<string, string | number | boolean> | null> => {
    const fields = skillVariableFields([skill], extractSkillVariables)
    if (!fields) {
      dialog.toast({ title: t('scenes.issues.skill-variable', { label: skill.name }), tone: 'amber' })
      return null
    }
    const defaults = collectSkillVariableDefaults([skill])
    const review = buildComposerWorkflowReview(skill, isSetup, t)
    if (!fields.length && !review) return defaults
    const drafts = Object.fromEntries(fields.map(({ name }) => [name, Object.hasOwn(defaults, name) ? String(defaults[name]) : '']))
    let accepted: Record<string, string | number | boolean> | null = null
    const confirmed = await dialog.confirm({
      signal,
      title: review ? t('skills.switchSkill', { name: skill.name }) : t('skills.fillVariables'),
      message: [
        review && t('capabilityExperience.skillScope'),
        fields.length > 0 && t('skills.fillVariablesMessage'),
      ].filter(Boolean).join('\n'),
      confirmLabel: t(review ? 'scenes.apply' : 'common.confirm'),
      cancelLabel: t('common.cancel'),
      validate: () => {
        const values = { ...defaults }
        for (const field of fields) {
          const text = drafts[field.name]
          const value = parseSkillVariableDraft(field, text)
          if (value === undefined) {
            const label = field.label?.trim() || field.name
            if (!text.trim()) return [label, t('scenes.required')].join(' · ')
            return field.type === 'number' ? t('desktopAgent.questionNumberInvalid', { field: label })
              : t('scenes.issues.skill-variable', { label })
          }
          values[field.name] = value
        }
        accepted = values
        return undefined
      },
      renderBody: clearValidation => <View style={{ gap: 14 }}>
        {review ? <WorkflowSkillSaveReview sections={review} /> : null}
        {fields.length ? <SkillVariableDialogBody fields={fields} initialValues={drafts}
          onChange={(name, value) => { drafts[name] = value; clearValidation?.() }} /> : null}
      </View>,
    })
    return confirmed ? accepted : null
  }, [dialog, t])

  const applySkillToActiveConversation = useCallback(async (skill: SkillDefinition, signal: AbortSignal, source: 'command' | 'created') => {
    function currentTarget() {
      if (signal.aborted) return
      const { options, selectableSkills } = skillTarget.current
      const targetConversation = options.runtimeConversation ?? options.setup?.setupConversation
      if (!targetConversation) return
      // A newly saved default is applied before its list update has rendered.
      if (source === 'command' && !matchesSkillDefinition(selectableSkills.find(item => item.id === skill.id), skill)) {
        dialog.toast({ title: t('scenes.issues.skill-missing', { label: skill.name }), tone: 'amber' })
        return
      }
      return { options, targetConversation }
    }
    const initial = currentTarget()
    if (!initial) return
    const variableValues = await confirmSkillApplication(skill, !initial.options.runtimeConversation, signal)
    if (!variableValues) return
    const target = currentTarget()
    if (!target) return
    const { targetConversation } = target
    const {
      runtimeConversation, setup, providers, modelAccessSettings, switchConversationModel, updateConversation, applyQuickStartDraft,
    } = target.options
    const result = applySkillStack({ conversation: targetConversation, providers, skills: [skill], variables: variableValues })
    if (!runtimeConversation) {
      if (!setup?.applySetupSkill(result.conversationUpdates)) {
        dialog.toast({ title: t('skills.applyFailed'), tone: 'amber' })
        return
      }
    } else if (result.snapshot.providerId || result.snapshot.model) {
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
    if (result.snapshot.firstUserMessage?.trim()) applyQuickStartDraft(result.snapshot.firstUserMessage, [], true)
    dialog.toast({ title: t('skills.applied'), message: result.snapshot.names.join(' + '), tone: 'mint' })
  }, [confirmSkillApplication, dialog, t])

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
    if (signal.aborted) {
      // The write finished outside its originating chat. Reconcile with storage
      // instead of inserting a possibly pre-restore skill into the current list.
      setSourceLoadRevision((revision) => revision + 1)
      return
    }
    setSkills((items) => [skill, ...items.filter((item) => item.id !== skill.id)])
    if (sourceLoadPromiseRef.current) {
      pendingSourceSkillsRevisionRef.current = skillsCommitRevisionRef.current
      setSourceLoadRevision((revision) => revision + 1)
    }
    // The saved skill is shared. Only the originating chat may apply it.
    await applySkillToActiveConversation(skill, signal, 'created')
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
      providers,
      modelDisplayAliases: settings.modelDisplayAliases,
      t,
      onOpenKnowledge,
      onOpenModelPicker,
      onApplySkill: (skill) => void applySkillToActiveConversation(skill, lifetime.controller.signal, 'command'),
      onCreateDefaultSkill: skillsEnabled ? () => void createDefaultSkill() : undefined,
    }) : [],
    [
      active,
      applySkillToActiveConversation,
      createDefaultSkill,
      lifetime,
      onOpenKnowledge,
      onOpenModelPicker,
      providers,
      selectableSkills,
      settings.commandPaletteEnabled,
      settings.modelDisplayAliases,
      skillsEnabled,
      t,
    ]
  )

  const memoryItems = useComposerMemoryWindow(memories, runtimeConversation?.id)
  const referenceHistory = runtimeConversation?.commandRefs
  const memoryReferences = useMemo(() => active && settings.memoryEnabled === true
    ? buildComposerMemoryReferences(memoryItems, referenceHistory)
    : [], [active, memoryItems, referenceHistory, settings.memoryEnabled])
  const target = runtimeConversation ?? options.setup?.setupConversation
  const knowledgeMode = target?.resourceScopeOverride?.knowledge
  const knowledgeSources = target?.knowledgeSources ?? (knowledgeMode === 'selected' ? undefined : target?.skillSnapshot?.knowledgeSources)
  const referenceDocuments = useMemo(() => settings.knowledgeEnabled && settings.ragMode !== 'off'
    ? filterReferenceDocuments(knowledgeDocuments, knowledgeMode, knowledgeSources)
    : [], [knowledgeDocuments, knowledgeMode, knowledgeSources, settings.knowledgeEnabled, settings.ragMode])

  const availableReferences = useMemo(
    () => !active ? [] : buildComposerReferences({
      providers,
      skills: selectableSkills,
      knowledgeDocuments: referenceDocuments,
      settings: modelAccessSettings,
      modelDisplayAliases: settings.modelDisplayAliases,
      providerFallbackName: t('providerSettings.customProvider'),
      hasRules: modelAccessHasRules || hasProviderModelAccessRules(modelAccessSettings),
    }),
    [active, referenceDocuments, modelAccessHasRules, modelAccessSettings, providers, selectableSkills, settings.modelDisplayAliases, t]
  )
  const composerReferences = useMemo(
    () => orderComposerReferences([...availableReferences, ...memoryReferences], referenceHistory),
    [availableReferences, memoryReferences, referenceHistory],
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
      setMemories(memories)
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
  }, [active, sourceRevision, sourceLoadRevision])

  return {
    composerCommands,
    composerReferences,
    memoryItems,
    refreshSkills,
  }
}
