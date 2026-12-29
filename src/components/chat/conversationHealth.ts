import type { TFunction } from 'i18next'

import { resolveProviderModelAliasAccess, type ProviderModelAccessInput } from '@/bootstrap/providerModelAccess'
import { getHostedProviderSupportIssue } from '@/bootstrap/providerPolicies'
import { composeUserFacingError, isUserFacingErrorCode, userFacingErrorCodeKey } from '@/core'
import { isModelRoutingPlanTarget, normalizeModelRoutingPlan, sameModelRoute, type ModelRouteTarget } from '@/core/modelRoutingPlan'
import { chooseCredentialForModel, isProviderHttpCopyOnlyCode, type CredentialSelection } from '@/modules/providers'
import { hasConversationModelPreference } from '@/modules/conversations'
import { resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'
import { getModelConfig } from '@/types/modelCatalog'
import { getProviderConfigIssue } from '@/types/providerBaseUrls'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider, ChatErrorCode, ProviderOperationCode } from '@/types/providerContracts'
import { getProviderDisplayModel, resolveProviderModelAlias } from '@/utils/providerModels'

import { providerHasSpecificPolicyModel } from './chatModelSelection'

export interface ConversationHealth {
  code: 'provider_missing' | ChatErrorCode | ProviderOperationCode | null
  title: string
  description: string
  inheritedExpired: boolean
  providerId?: string
}

export async function resolveConversationHealth(
  conversation: Conversation | null,
  providers: AIProvider[],
  hydrateProviderKey: (id: string) => Promise<AIProvider | null>,
  t: TFunction,
  settings?: ProviderModelAccessInput['settings']
): Promise<ConversationHealth | null> {
  if (!conversation || conversation.providerId === 'local-setup') return null
  if (!hasConversationModelPreference(conversation)) return {
    code: 'provider_missing', title: t('chat.noAvailableModels'),
    description: t('chat.configureProviderBeforeChat'), inheritedExpired: false,
  }
  const plan = normalizeModelRoutingPlan(conversation.routingPlan)
  if (plan?.mode === 'group' && plan.group && isModelRoutingPlanTarget(plan, conversation)) {
    // Configuration readiness does not allocate a member, advance key rotation,
    // or grant the confirmation required when the request is actually sent.
    const members = [conversation, ...plan.group.members.filter(member => !sameModelRoute(member, conversation))]
    let preferredIssue: ConversationHealth | undefined
    for (const member of members) {
      const result = await resolveTargetHealth(member, providers, hydrateProviderKey, t, settings, plan.group.model)
      if (result.code === null) return result
      preferredIssue ??= result
    }
    return preferredIssue ?? null
  }
  return resolveTargetHealth(conversation, providers, hydrateProviderKey, t, settings)
}

async function resolveTargetHealth(
  target: ModelRouteTarget,
  providers: AIProvider[],
  hydrateProviderKey: (id: string) => Promise<AIProvider | null>,
  t: TFunction,
  settings?: ProviderModelAccessInput['settings'],
  groupModel?: string,
): Promise<ConversationHealth> {
  const provider = providers.find((item) => item.id === target.providerId)
  const inheritedExpired = false
  if (!provider) {
    return {
      code: 'provider_missing',
      title: inheritedExpired ? t('chat.providerInheritedMissing') : t('chat.providerMissing'),
      description: t('chat.providerMissingDescription', { providerId: target.providerId }),
      inheritedExpired,
      providerId: target.providerId,
    }
  }
  const providerDisplayName = resolveProviderDisplayName(provider, t('providerSettings.customProvider'))
  if (!provider.enabled) {
    return health('disabled_provider', inheritedExpired, provider.id, providerDisplayName, t('chat.providerDisabledDescription'), t)
  }
  const upstreamModel = resolveProviderModelAlias(provider, target.model)
  const access = resolveProviderModelAliasAccess({ provider, model: target.model, settings })
  if (!access.allowed || groupModel !== undefined && upstreamModel !== groupModel) {
    return health('model_unavailable', inheritedExpired, provider.id, providerDisplayName, t('chat.modelNotInProvider', { model: target.model, provider: providerDisplayName }), t)
  }
  if (!providerHasSpecificPolicyModel(provider, target.model, settings)) {
    return health('model_unavailable', inheritedExpired, provider.id, providerDisplayName, t('chat.modelNotInProvider', { model: target.model, provider: providerDisplayName }), t)
  }
  const keyedProvider = await hydrateProviderKey(provider.id)
  if (!keyedProvider) {
    return health('missing_key', inheritedExpired, provider.id, providerDisplayName, t('chat.providerMissingKey'), t)
  }
  let credential: CredentialSelection
  try { credential = chooseCredentialForModel(keyedProvider, target.model) }
  catch { return health('missing_key', inheritedExpired, provider.id, providerDisplayName, t('chat.providerMissingKey'), t) }
  if (!credential.apiKey.trim()) {
    return health('missing_key', inheritedExpired, provider.id, providerDisplayName, t('chat.providerMissingKey'), t)
  }
  const selected = { ...keyedProvider, apiKey: credential.apiKey, apiKeySource: credential.source }
  const issue = getProviderConfigIssue(selected, selected.apiKey)
  if (issue) {
    return health(issue.code, inheritedExpired, provider.id, providerDisplayName, t(issue.messageKey ?? issue.message, { defaultValue: issue.message }), t)
  }
  const hostedIssue = getHostedProviderSupportIssue(selected, 'chat')
  if (hostedIssue) {
    return health('endpoint_unavailable', inheritedExpired, provider.id, providerDisplayName, hostedIssue.message, t)
  }
  const testedModel = provider.lastTestModel ? resolveProviderModelAlias(provider, provider.lastTestModel) : undefined
  if (provider.lastTestStatus === 'bad' && (!testedModel || testedModel === upstreamModel)) {
    const code = provider.lastTestCode && provider.lastTestCode !== 'ok' ? provider.lastTestCode : 'unknown'
    return health(code, inheritedExpired, provider.id, providerDisplayName, describeProviderTestFailure(code, provider.lastTestMessage, t), t)
  }
  const config = getModelConfig(upstreamModel, provider.type, provider)
  if (config.deprecated) {
    return health('model_unavailable', inheritedExpired, provider.id, providerDisplayName, t('chat.modelDeprecated', { model: getProviderDisplayModel(provider, target.model) }), t)
  }
  return { code: null, title: '', description: '', inheritedExpired, providerId: provider.id }
}

/**
 * A provider test result is persisted as a pre-rendered sentence, so replaying it
 * verbatim would freeze the copy at the language that was active when the test ran.
 * The headline is rebuilt from the persisted code instead, and the stored sentence is
 * kept only as technical detail behind it.
 */
function describeProviderTestFailure(code: ProviderOperationCode, lastTestMessage: string | undefined, t: TFunction): string {
  const headline = isUserFacingErrorCode(code) ? t(userFacingErrorCodeKey(code)) : t('chat.lastTestFailed')
  // A copy-only code already says everything the stored sentence said, in the language
  // selected right now rather than the one the test ran in.
  return composeUserFacingError(headline, isProviderHttpCopyOnlyCode(code) ? undefined : lastTestMessage)
}

function health(
  code: ConversationHealth['code'],
  inheritedExpired: boolean,
  providerId: string,
  providerName: string,
  description: string,
  t: TFunction
): ConversationHealth {
  return {
    code,
    title: inheritedExpired ? t('chat.inheritedConfigExpired') : t('chat.conversationConfigIssue'),
    description: `${providerName}: ${description}`,
    inheritedExpired,
    providerId,
  }
}
