import type { TFunction } from 'i18next'

import type { ComposerCommand } from '@/components/chat/Composer'
import { hasProviderModelAccessRules } from '@/bootstrap/providerModelAccess'
import { extractWorkflowDefinitionsFromSkillSnapshot, extractWorkflowIdFromSkill, isWorkflowSkill } from '@/bootstrap/workflowSkills'
import { formatToolRequestIdentity } from '@/modules/integrations'
import { safeChatPromptText } from '@/services/chatAndroidUndoPrompt'
import type { CommandReference, Conversation } from '@/types/chatContracts'
import type { KnowledgeDocument, MemoryItem } from '@/types/contextContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { SettingsModelDisplayAlias } from '@/types/settingsContracts'
import type { SkillDefinition } from '@/types/skillContracts'
import { isProviderConversationReady } from '@/utils/providerModels'
import { normalizeSearchText } from '@/utils/text'

import {
  getPolicyAllowedProviderModels,
  hasOnlyHistoricalDefaultModels,
  providerHasPolicyAllowedModel,
  type ModelAccessSettings,
} from './chatModelSelection'
import { createChatConnectionLabels, resolveChatModelDisplayName } from './chatIdentityPresentation'
import { resolveProviderConnectionLabel, resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'

const COMPOSER_REFERENCE_MODEL_LIMIT = 12
const COMPOSER_REFERENCE_MEMORY_LIMIT = 20
export const COMPOSER_REFERENCE_HISTORY_LIMIT = 12

const WORKFLOW_REVIEW_TOOL_LIMIT = 64

function workflowToolLabels(tools: ReadonlySet<string>, limit: number, t: TFunction): string[] {
  // A qualified reference can contain two 240-character identity fields and a colon.
  const labels = [...tools].slice(0, limit).map(tool => safeChatPromptText(tool, 481)).filter(Boolean)
  if (tools.size > limit) labels.push(t('messageBubble.saveAgentWorkflowMoreTools', { count: tools.size - limit }))
  return labels
}

function skillCommandDescription(skill: SkillDefinition, t: TFunction): string {
  if (!isWorkflowSkill(skill)) return skill.description || skill.tags.join(', ') || t('skills.applyDescription')
  // Keep slash search inexpensive. Decode only the workflow the user actually selects.
  const tools = workflowToolLabels(new Set(skill.enabledTools), 2, t)
  return [...tools, safeChatPromptText(skill.description, 2000) || t('skills.applyDescription')].join(' · ')
}

export function buildComposerWorkflowReview(skill: SkillDefinition, isSetup: boolean, t: TFunction) {
  if (!isWorkflowSkill(skill)) return
  const definitions = extractWorkflowDefinitionsFromSkillSnapshot(skill)
  const workflow = definitions.length === 1 && definitions[0].enabled && definitions[0].id && definitions[0].id === extractWorkflowIdFromSkill(skill)
    ? definitions[0] : undefined
  const scope = new Set(skill.enabledTools)
  const tools = workflowToolLabels(scope, WORKFLOW_REVIEW_TOOL_LIMIT, t)
  const sections = [
    { label: t('scenes.target'), items: [t(isSetup ? 'scenes.newConversation' : 'chat.currentConversationOnly')] },
    { label: t('capabilityExperience.declaredScope'), items: workflow ? [
      t('trace.meta.workflowPermissionCeiling', { value: t(`capabilityExperience.workflowPermissions.${workflow.permissionCeiling}`) }),
      t('trace.meta.workflowOutput', { value: t(`capabilityExperience.workflowOutputs.${workflow.expectedOutput ?? 'reply'}`) }),
    ] : [t(definitions.length > 1 ? 'trace.meta.workflowSelectionAmbiguous' : 'trace.meta.workflowInvalid')] },
    { label: t('skills.enabledTools'), items: tools.length ? tools : [t('scenes.unrestricted')] },
  ]
  if (workflow) {
    // The editable skill scope need not match the tools required by the saved steps.
    const required = new Set(workflow.steps.map(step => formatToolRequestIdentity(step.toolRequest)).filter(Boolean))
    if (required.size && (required.size !== scope.size || [...required].some(tool => !scope.has(tool)))) {
      sections.push({ label: t('messageBubble.saveAgentWorkflowMetricTools'), items: workflowToolLabels(required, WORKFLOW_REVIEW_TOOL_LIMIT, t) })
    }
    if (workflow.description) sections.push({ label: t('skills.description'), items: [workflow.description] })
  }
  return sections
}

export function buildComposerCommands({
  skills,
  providers,
  modelDisplayAliases,
  t,
  onOpenKnowledge,
  onOpenModelPicker,
  onApplySkill,
  onCreateDefaultSkill,
}: {
  skills: SkillDefinition[]
  providers: readonly AIProvider[]
  modelDisplayAliases?: readonly SettingsModelDisplayAlias[]
  t: TFunction
  onOpenKnowledge: () => void
  onOpenModelPicker: () => void
  onApplySkill: (skill: SkillDefinition) => void
  onCreateDefaultSkill?: () => void
}): ComposerCommand[] {
  const nameCounts = new Map<string, number>()
  for (const skill of skills) {
    const key = normalizeSearchText(skill.name)
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
  }
  const { connection } = createChatConnectionLabels(providers, t('providerSettings.customProvider'), t('routing.connectionMissing'))
  const skillCommands = skills.map((skill) => {
    const command = {
      id: `skill-${skill.id}`,
      label: t('skills.switchSkill', { name: skill.name }),
      description: skillCommandDescription(skill, t),
      run: () => onApplySkill(skill),
    }
    if (nameCounts.get(normalizeSearchText(skill.name)) === 1 || isWorkflowSkill(skill)) return command
    // Show only the declared binding. A missing half follows the chat at application time.
    const providerName = skill.providerId ? connection(skill.providerId) : ''
    if (skill.model) {
      const provider = providers.find(item => item.id === skill.providerId)
      const display = resolveChatModelDisplayName(provider, skill.model, modelDisplayAliases)
      const includesId = display === skill.model || display.startsWith(`${skill.model} (`) || display.endsWith(`(${skill.model})`)
      command.label += ` · ${safeChatPromptText(includesId ? display : `${display} (${skill.model})`, 480)}`
      if (providerName) command.description = `${providerName} · ${command.description}`
    } else if (providerName) {
      command.label += ` · ${providerName}`
    }
    return command
  })
  return [
    { id: 'model-picker', label: t('chat.commandSwitchModel'), description: t('chat.commandSwitchModelDescription'), run: onOpenModelPicker },
    { id: 'knowledge-import', label: t('chat.importKnowledge'), description: t('chat.commandKnowledgeDescription'), run: onOpenKnowledge },
    ...skillCommands,
    ...(skills.length || !onCreateDefaultSkill ? [] : [{ id: 'create-skill', label: t('skills.createDefault'), description: t('skills.createDefaultDescription'), run: onCreateDefaultSkill }]),
  ]
}

export function buildComposerReferences({
  providers,
  skills,
  knowledgeDocuments,
  settings,
  modelDisplayAliases,
  providerFallbackName,
  hasRules = hasProviderModelAccessRules(settings),
}: {
  providers: AIProvider[]
  skills: SkillDefinition[]
  knowledgeDocuments: KnowledgeDocument[]
  settings: ModelAccessSettings
  modelDisplayAliases?: readonly SettingsModelDisplayAlias[]
  providerFallbackName: string
  hasRules?: boolean
}): CommandReference[] {
  const cleanedProviders = providers.filter((provider) =>
    provider.id !== 'local-setup' &&
    provider.enabled &&
    isProviderConversationReady(provider) &&
    !hasOnlyHistoricalDefaultModels(provider) &&
    (!hasRules || providerHasPolicyAllowedModel(provider, settings))
  )
  const providerRefs = cleanedProviders.map((provider) => ({
    id: provider.id,
    type: 'provider' as const,
    label: resolveProviderDisplayName(provider, providerFallbackName),
    value: provider.baseUrl ?? provider.id,
    metadata: { enabled: provider.enabled },
  }))
  const modelRefs = cleanedProviders.flatMap((provider) => {
    const providerName = resolveProviderConnectionLabel(provider, providers, providerFallbackName)
    return getPolicyAllowedProviderModels(provider, settings, { limit: COMPOSER_REFERENCE_MODEL_LIMIT }).map((model) => ({
      id: `${provider.id}:${model}`,
      type: 'model' as const,
      label: resolveChatModelDisplayName(provider, model, modelDisplayAliases),
      value: model,
      metadata: { providerId: provider.id, providerName },
    }))
  })
  const skillRefs = skills.map((skill) => ({
    id: skill.id,
    type: 'skill' as const,
    label: skill.name,
    value: skill.systemPrompt.slice(0, 120),
    metadata: { layer: skill.layer, tags: skill.tags },
  }))
  const knowledgeRefs = knowledgeDocuments.map((document) => ({
    id: document.id,
    type: 'knowledge' as const,
    label: document.title,
    value: document.sourceUri ?? document.id,
    metadata: { chunkCount: document.chunkCount },
  }))
  return [...providerRefs, ...modelRefs, ...skillRefs, ...knowledgeRefs]
}

export function buildComposerMemoryReferences(memoryItems: MemoryItem[], history: Conversation['commandRefs']): CommandReference[] {
  const recentIds = new Set(history?.slice(0, COMPOSER_REFERENCE_HISTORY_LIMIT)
    .flatMap(item => item?.type === 'memory' ? [item.id] : []))
  const candidates: { memory: MemoryItem; recent: boolean }[] = []
  let recentCount = 0
  // A live recent memory can reserve a slot beyond the newest sample, without widening search.
  for (const memory of memoryItems) {
    if (memory.status !== 'active') continue
    const recent = recentIds.delete(memory.id)
    if (recent) recentCount += 1
    if (recent || candidates.length < COMPOSER_REFERENCE_MEMORY_LIMIT) candidates.push({ memory, recent })
    if (!recentIds.size && candidates.length >= COMPOSER_REFERENCE_MEMORY_LIMIT) break
  }
  let remainingNewestSlots = COMPOSER_REFERENCE_MEMORY_LIMIT - recentCount
  return candidates.filter(({ recent }) => recent || remainingNewestSlots-- > 0).map(({ memory }) => ({
    id: memory.id,
    type: 'memory',
    label: memory.content.slice(0, 36),
    value: memory.content,
    metadata: { status: memory.status },
  }))
}

export function orderComposerReferences(references: CommandReference[], history: Conversation['commandRefs']): CommandReference[] {
  const recent = new Set<CommandReference>()
  for (const key of history?.slice(0, COMPOSER_REFERENCE_HISTORY_LIMIT) ?? []) {
    const live = references.find(item => item.type === key?.type && item.id === key.id)
    if (live) recent.add(live)
  }

  // Composer shows eight matches. Reserve space for each kind without trimming the search index.
  if (references.length <= 8 && !recent.size) return references
  const first = new Set([...recent].slice(0, 3))
  if (references.length > 8) {
    const visible = new Set([...first].map(item => item.type))
    for (const item of references) {
      if (visible.has(item.type)) continue
      visible.add(item.type)
      first.add(item)
    }
  }
  for (const item of recent) first.add(item)
  return [...first, ...references.filter(item => !first.has(item))]
}

export function collectSkillVariableDefaults(skills: SkillDefinition[]): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {}
  for (const skill of skills) {
    for (const variable of skill.variables ?? []) {
      if (variable.defaultValue !== undefined) {
        values[variable.name] = variable.defaultValue
      }
    }
  }
  return values
}
