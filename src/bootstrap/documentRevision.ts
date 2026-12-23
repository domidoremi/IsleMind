import { createDocumentRevisionService, DocumentRevisionError, sameDocumentRevisionTarget, type DocumentRevisionTarget } from '@/modules/documents'
import { assertProviderSelectionConfiguration, ProviderConfigurationConflictError, ProviderContextCapacityError, ProviderExecutionTargetObserverError,
  snapshotProviderConfiguration, type ProviderRuntimeCompletionResult } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { getProviderEffectiveBaseUrl } from '@/types/providerBaseUrls'
import { readModelDeploymentObservation } from '@/types/modelDeployment'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import { safeHttpUrl } from '@/utils/sourceUrlSafety'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import { getPolicyAllowedProviderModels } from './providerModelAccess'
import { knowledgeRepository } from './knowledgeRepository'
import { captureProviderModelDeploymentFeedbackScope } from './providerModelDeploymentFeedback'
import { streamProviderChat } from './providerRuntime'

function targetsFor(providers: readonly AIProvider[], settings: Settings): DocumentRevisionTarget[] {
  const proxy = settings.proxyMode === 'custom-base-url' ? safeHttpUrl(settings.proxyBaseUrl)
    : settings.proxyMode === 'system-detected' ? 'system' : undefined
  if (settings.proxyMode === 'custom-base-url' && !proxy) return []
  return providers.filter((provider) => provider.enabled).flatMap((provider) => {
    const destination = safeHttpUrl(getProviderEffectiveBaseUrl(provider))
    if (!destination) return []
    return getPolicyAllowedProviderModels(provider, settings, { limit: 100 }).map((model) => ({
      providerId: provider.id, providerName: provider.name, model,
      upstreamModel: resolveProviderModelAlias(provider, model), destination, ...(proxy ? { proxy } : {}),
    }))
  })
}

function listTargets() {
  const { providers, settings } = useSettingsStore.getState()
  return targetsFor(providers, settings)
}

export const documentRevision = createDocumentRevisionService({
  getConversation: (id) => useChatStore.getState().conversations.find((item) => item.id === id),
  ensureConversation: async (id, signal) => {
    await useChatStore.getState().ensureLoaded(id, signal)
  },
  readMessageText: readVisibleChatMessageText,
  listDocuments: options => knowledgeRepository.listDocuments(options),
  readLocalSource: (reference, options) => knowledgeRepository.readLocalSource(reference, options),
  listTargets,
  async generate({ target, systemPrompt, userPrompt, signal, assertSourcesCurrent }) {
    const state = useSettingsStore.getState()
    const expected = snapshotProviderConfiguration(state.providers.find(item => item.id === target.providerId))
    if (!expected) throw new DocumentRevisionError('targetChanged')
    const checkConfiguration = captureProviderModelDeploymentFeedbackScope()
    const checkRequest = () => {
      const { providers, settings } = useSettingsStore.getState()
      const current = providers.find(item => item.id === target.providerId)
      try {
        checkConfiguration()
        assertProviderSelectionConfiguration(current, expected)
      } catch { throw new DocumentRevisionError('targetChanged') }
      if (!current || !targetsFor([current], settings).some(item => sameDocumentRevisionTarget(item, target))) {
        throw new DocumentRevisionError('targetChanged')
      }
      assertSourcesCurrent()
      return { current, settings }
    }
    const provider = await state.hydrateProviderKey(target.providerId, { signal, providers: [expected] }).catch(error => {
      if (signal.aborted) throw cancelled()
      if (error instanceof ProviderConfigurationConflictError) throw new DocumentRevisionError('targetChanged')
      throw error
    })
    if (signal.aborted) throw cancelled()
    const { settings } = checkRequest()
    if (!provider || !targetsFor([provider], settings).some((item) => sameDocumentRevisionTarget(item, target))) throw new DocumentRevisionError('targetChanged')
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, 120_000)
    try {
      let completed: ProviderRuntimeCompletionResult | undefined
      let failure: Error | undefined
      const handle = await streamProviderChat({
        provider, model: target.model, systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        // The runtime binds the sending key before clamping output and checking the assembled request.
        maxTokens: 4096, temperature: 0.2, generationParameterSources: { temperature: 'internal-policy', maxTokens: 'internal-policy' },
        stream: false, signal: controller.signal, webSearchMode: 'off', allowFallback: false,
        remoteCompactEligible: false, usageContext: { source: 'other' },
        settings: { ...settings, remoteCompactMode: 'off', modelContextCompressionEnabled: false, upstreamMaxRetries: 0 },
        readCurrentDeploymentLimits(providerId, model, credentialGroupId, upstreamProviderId) {
          const { current } = checkRequest()
          if (providerId !== target.providerId || model !== target.upstreamModel) throw new DocumentRevisionError('targetChanged')
          return readModelDeploymentObservation(current, model, credentialGroupId, upstreamProviderId)
        },
      }, () => undefined, (result) => { completed = result }, (error) => { failure = error })
      await handle.done
      if (signal.aborted) throw cancelled()
      if (failure instanceof ProviderContextCapacityError || failure instanceof ProviderExecutionTargetObserverError) throw failure
      if (controller.signal.aborted || failure || !completed || completed.providerToolCalls?.length) throw new DocumentRevisionError('generationFailed')
      return completed.text
    } catch (error) {
      if (signal.aborted) throw cancelled()
      const rejection = error instanceof ProviderExecutionTargetObserverError ? error.cause : error
      if (rejection instanceof DocumentRevisionError) throw rejection
      if (rejection instanceof ProviderContextCapacityError) {
        if (rejection.code === 'context_capacity') throw new DocumentRevisionError('inputTooLong')
        if (rejection.code === 'max_tokens_exceeded') {
          throw Object.assign(new DocumentRevisionError('generationFailed'), { cause: rejection })
        }
      }
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  },
})

function cancelled() { const error = new Error('Document revision cancelled'); error.name = 'AbortError'; return error }
