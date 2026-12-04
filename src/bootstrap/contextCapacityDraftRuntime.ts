import { conversationMessageRequestText, isConversationTextAttachment, parseDocumentTextSnapshot, selectConversationRequestMessages } from '@/modules/conversations'
import { buildAssistantContextPlanReceipt, createContextPlanningPolicy, projectContextCapacity } from '@/modules/assistant-runtime'
import { resolveConversationContextSettings, resolveConversationSceneSettings } from '@/modules/conversations'
import { credentialCanUseProviderModel } from '@/modules/providers'
import { packChatMessages } from './contextPacking'
import { decideRemoteCompact } from './providerRemoteCompact'
import { resolveConversationGenerationParameterRequest, resolveConversationReasoningEffort } from './providerConversationGeneration'
import { resolveProviderModelExecutionProfile } from './providerModelExecutionProfile'
import { resolveProviderModelParametersForDispatch } from './providerModelParameterRuntime'
import { estimateTextTokens, resolveGenerationParameterSources, throwIfAborted } from '@/core'
import { buildSystemPrompt } from '@/services/promptEngineering'
import { modelFieldIsDeploymentDeclared, readModelDeploymentObservation } from '@/types/modelDeployment'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { AIProvider, ProviderCredentialSource } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'

const previewPlanner = createContextPlanningPolicy({
  packChatMessages,
  decideRemoteCompact,
  estimateTextTokens,
  emitRuntimeEvent: () => undefined,
})

function resolveDraftDeployment(provider: AIProvider, model: string, groupMemberCount: number) {
  if (groupMemberCount > 1) return { provider, uncertain: true }
  if (!provider.modelDeploymentObservations) return { provider, uncertain: false }
  const upstream = resolveProviderModelAlias(provider, model)
  const upstreamProviderId = provider.modelConfigs?.find(item => item.id === upstream)?.upstreamProvider?.id
  const groups = provider.credentialGroups ?? []
  const options: { id?: string; source: ProviderCredentialSource }[] = groups.length
    ? groups.filter(group => group.enabled && credentialCanUseProviderModel(provider, group, model, upstream))
      .map(group => ({ id: group.id, source: group.source ?? { kind: 'group', groupId: group.id } }))
    : [{ source: { kind: 'primary' } }]
  const hasObservation = ({ source }: { source: ProviderCredentialSource }) => source.kind !== 'none'
    && !!readModelDeploymentObservation(provider, upstream, source.kind === 'group' ? source.groupId : undefined, upstreamProviderId)
  if (!options.some(hasObservation)) return { provider, uncertain: false }
  // Saved metadata has no key values or live health. A group selector may skip the preference at admission.
  const preferred = provider.credentialSelection?.preferredGroupId
  const configured = (preferred === undefined ? undefined : options.find(option => option.id === preferred))
    ?? (options.length === 1 ? options[0] : undefined)
  if ((groupMemberCount && options.length > 1) || !configured || !hasObservation(configured)) return { provider, uncertain: true }
  return { provider: { ...provider, apiKeySource: configured.source }, uncertain: false }
}

/**
 * Estimate local packing of already-loaded messages and prepared saved-document text.
 * This cannot acquire sources, invoke tools, persist a run, or call a provider.
 */
export function previewDraftContextCapacity(input: {
  conversation: Conversation
  provider: AIProvider | undefined
  settings: Settings
  draft: { ready: boolean; text: string; attachmentCount: number; textAttachments?: readonly Attachment[] } | undefined
  capturedAt: number
}) {
  const { conversation, draft } = input
  if (!draft?.ready) return { kind: 'draft-unavailable' as const }
  if (!input.provider || input.provider.id !== conversation.providerId || !conversation.model) return { kind: 'draft-unbound' as const }
  if (conversation.messages.some(message => message.status === 'streaming' || message.status === 'sending')) {
    return { kind: 'draft-busy' as const }
  }
  const groupMemberCount = conversation.routingPlan?.group?.members.length ?? 0
  const { provider, uncertain } = resolveDraftDeployment(input.provider, conversation.model, groupMemberCount)
  const profile = resolveProviderModelExecutionProfile({ provider, model: conversation.model, reasoningEffort: conversation.reasoningEffort })
  const settings = resolveConversationSceneSettings(resolveConversationContextSettings(input.settings, conversation), conversation)
  const parameters = resolveConversationGenerationParameterRequest({ conversation: { ...conversation, model: conversation.model }, provider, model: profile.upstreamModel, modelConfig: profile.modelConfig, settings })
  const reasoningEffort = resolveConversationReasoningEffort(provider, conversation.model, conversation.reasoningEffort)
  const { maxTokens } = resolveProviderModelParametersForDispatch({
    ...parameters, provider, model: profile.upstreamModel, requestedModel: conversation.model, reasoningEffort, settings,
    generationParameterSources: resolveGenerationParameterSources({ values: conversation, overrides: conversation.generationParameterOverrides }),
  })
  const selected = selectConversationRequestMessages(conversation)
  let draftRequestText: string
  let textDocuments
  try {
    draftRequestText = conversationMessageRequestText({ role: 'user', content: draft.text, attachments: draft.textAttachments })
    textDocuments = (draft.textAttachments ?? []).map(attachment => {
      const snapshot = parseDocumentTextSnapshot(attachment.textSnapshot)
      return { attachmentId: attachment.id, documentId: snapshot.documentId, title: snapshot.title, updatedAt: snapshot.updatedAt,
        characters: Array.from(snapshot.text).length, estimatedTokens: estimateTextTokens(snapshot.text) }
    })
  } catch {
    return { kind: 'draft-documents-failed' as const }
  }
  const messages = selected
    .filter(message => message.role === 'user' || message.role === 'assistant' && message.status === 'done')
    .map(message => ({ role: message.role as 'user' | 'assistant', content: message.role === 'user'
      ? conversationMessageRequestText(message) : message.responseText ?? message.content }))
  if (draft.text.trim() || draft.attachmentCount > 0) messages.push({ role: 'user', content: draftRequestText })
  const plan = previewPlanner.planChatContext({
    messages,
    draft: { text: draftRequestText },
    provider,
    providerType: provider.type,
    model: profile.upstreamModel,
    modelManifest: profile.modelConfig,
    modelContextWindow: profile.modelConfig.contextWindow,
    maxOutputTokens: maxTokens,
    reasoningEffort,
    systemPrompt: buildSystemPrompt({
      baseSystemPrompt: conversation.systemPrompt, language: settings.language, modelConfig: profile.modelConfig,
      provider, hasMemory: false, hasKnowledge: false, hasWeb: false, retrievalSources: [],
    }),
    usesOpenAIResponses: profile.adapter.protocol === 'openai-responses',
    // A draft cannot know whether sending will use a richer route that supports remote compaction.
    settings: { ...settings, remoteCompactMode: 'off' },
    // Text documents are already counted in message text; only binary payloads remain unmeasured.
    attachmentCount: Math.max(0, draft.attachmentCount - (draft.textAttachments?.length ?? 0))
      + selected.reduce((count, message) => count + (message.attachments?.filter(item => !isConversationTextAttachment(item)).length ?? 0), 0),
  })
  const receipt = buildAssistantContextPlanReceipt({
    providerId: provider.id, model: profile.upstreamModel, conversationId: conversation.id,
    plan, activePrompt: plan.packed, settings, conversation,
  })
  // An absent window or inferred family default cannot establish a capacity or overrun.
  const hasKnownWindow = !uncertain && (profile.modelConfig.source !== 'inferred' || modelFieldIsDeploymentDeclared(profile.modelConfig, 'contextWindow'))
    && Number.isFinite(profile.modelConfig.contextWindow) && profile.modelConfig.contextWindow > 0
  const previewReceipt = hasKnownWindow ? receipt : {
    ...receipt,
    budget: { ...receipt.budget, modelContextWindow: 0 },
    failureCodes: receipt.failureCodes.filter(code => code !== 'context_budget_overrun'),
  }
  return {
    kind: 'ready' as const,
    view: projectContextCapacity({ runId: `draft:${conversation.id}`, capturedAt: input.capturedAt, receipt: previewReceipt }),
    requestedModel: conversation.model,
    draftCharacters: Array.from(draft.text).length,
    textDocuments,
    historyTextDocumentCount: selected.reduce((count, message) => count + (message.attachments?.filter(item => item.textSnapshot).length ?? 0), 0),
  }
}

/** Explicit preview only: read the selected committed documents through the same capture boundary as Send. */
export async function readDraftContextTextAttachments(attachments: readonly Attachment[], options: { signal: AbortSignal }): Promise<Attachment[]> {
  throwIfAborted(options.signal)
  if (!attachments.length) return []
  const { prepareConversationTextAttachments } = await import('./conversationTextAttachments')
  throwIfAborted(options.signal)
  return prepareConversationTextAttachments(attachments, options)
}

export type DraftContextCapacityResult = ReturnType<typeof previewDraftContextCapacity>
