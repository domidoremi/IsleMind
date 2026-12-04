import type { AIModel, ModelDeploymentField, ModelDeploymentValues, ModelFieldEvidence, ModelReasoningMode,
  ProviderModelConfigurationContext, ProviderModelDeploymentConfiguration, ProviderModelDeploymentObservation,
  ProviderModelDeploymentObservations } from './providerContracts'

export const MODEL_DEPLOYMENT_FIELDS: readonly ModelDeploymentField[] = [
  'contextWindow', 'maxOutputTokens', 'maxTemperature', 'supportsVision', 'supportsFiles', 'supportsTools',
  'supportsStreaming', 'preferredEndpoint', 'reasoningMode', 'reasoningEfforts', 'supportedParameters',
]
export const MODEL_REASONING_MODES: readonly ModelReasoningMode[] = ['none', 'openai-effort', 'gemini-thinking-level',
  'gemini-thinking-budget', 'deepseek-thinking', 'anthropic-thinking', 'dashscope-thinking', 'kimi-thinking',
  'minimax-thinking', 'xai-reasoning-effort', 'groq-reasoning-effort', 'together-reasoning-effort',
  'fireworks-reasoning-effort', 'perplexity-reasoning-effort', 'cohere-reasoning-effort', 'cerebras-reasoning-effort',
  'sambanova-reasoning-effort', 'huggingface-reasoning-effort', 'deepinfra-reasoning-effort', 'siliconflow-thinking-budget']
export const MODEL_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const

export function parseProviderModelDeploymentConfiguration(value: unknown): ProviderModelDeploymentConfiguration | undefined {
  if (value === undefined) return undefined
  const models = configurationModels(value, 'islemind.provider-model-deployments.v1')
  const parsed: ProviderModelDeploymentConfiguration['models'] = {}
  for (const [id, fields] of Object.entries(models)) {
    validateModelId(id)
    if (!record(fields) || Object.keys(fields).some(key => !MODEL_DEPLOYMENT_FIELDS.includes(key as ModelDeploymentField))) invalid()
    const values: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(fields)) {
      if (field === undefined) continue
      if (key === 'contextWindow' || key === 'maxOutputTokens') {
        if (!positiveInteger(field)) invalid()
      } else if (key === 'maxTemperature') {
        if (typeof field !== 'number' || !Number.isFinite(field) || field < 0 || field > 2) invalid()
      } else if (key.startsWith('supports')) {
        if (typeof field !== 'boolean') invalid()
      } else if (key === 'preferredEndpoint') {
        if (field !== 'chat-completions' && field !== 'responses') invalid()
      } else if (key === 'reasoningMode') {
        if (!MODEL_REASONING_MODES.includes(field as ModelReasoningMode)) invalid()
      } else {
        if (!Array.isArray(field) || field.length > 128 || field.some(item => typeof item !== 'string'
          || !item.trim() || item !== item.trim() || item.length > 120 || /[\u0000-\u001f\u007f]/u.test(item))) invalid()
        if (key === 'reasoningEfforts' && field.some(item => !MODEL_REASONING_EFFORTS.includes(item as typeof MODEL_REASONING_EFFORTS[number]))) invalid()
      }
      values[key] = Array.isArray(field) ? [...new Set(field)] : field
    }
    if (values.reasoningMode === 'none' && Array.isArray(values.reasoningEfforts) && values.reasoningEfforts.length) invalid()
    if (Object.keys(values).length) parsed[id] = values as ModelDeploymentValues
  }
  return Object.keys(parsed).length ? { schema: 'islemind.provider-model-deployments.v1', models: parsed } : undefined
}

type ScopedObservations = Extract<ProviderModelDeploymentObservations, { schema: 'islemind.provider-model-observations.v2' }>
const scopeLimit = 128

export function parseProviderModelDeploymentObservations(value: unknown): ScopedObservations | undefined {
  if (value === undefined) return undefined
  const legacy = record(value) && value.schema === 'islemind.provider-model-observations.v1'
  const models = configurationModels(value, legacy ? 'islemind.provider-model-observations.v1' : 'islemind.provider-model-observations.v2')
  const parsed: ScopedObservations['models'] = {}
  for (const [id, fields] of Object.entries(models)) {
    validateModelId(id)
    const entries = legacy ? [fields] : fields
    if (!Array.isArray(entries) || !entries.length || entries.length > scopeLimit) invalid()
    const keys = new Set<string>()
    parsed[id] = entries.map(fields => {
      const entry = parseDeploymentObservation(fields)
      const key = JSON.stringify([entry.credentialGroupId, entry.upstreamProviderId])
      if (keys.has(key)) invalid()
      keys.add(key)
      return entry
    })
  }
  return Object.keys(parsed).length ? { schema: 'islemind.provider-model-observations.v2', models: parsed } : undefined
}

type DeploymentFeedback = Pick<ProviderModelConfigurationContext, 'modelDeploymentObservations'>

function parseDeploymentObservation(fields: unknown): ProviderModelDeploymentObservation {
  if (!record(fields) || Object.keys(fields).some(key => !['contextWindow', 'maxOutputTokens', 'observedAt', 'upstreamProviderId', 'credentialGroupId'].includes(key))
    || !positiveInteger(fields.observedAt) || fields.observedAt > 8640000000000000
    || (!positiveInteger(fields.contextWindow) && !positiveInteger(fields.maxOutputTokens))) invalid()
  if (fields.contextWindow !== undefined && !positiveInteger(fields.contextWindow)) invalid()
  if (fields.maxOutputTokens !== undefined && !positiveInteger(fields.maxOutputTokens)) invalid()
  if (fields.upstreamProviderId !== undefined) validateModelId(fields.upstreamProviderId)
  if (fields.credentialGroupId !== undefined) validateModelId(fields.credentialGroupId)
  return { ...fields } as unknown as ProviderModelDeploymentObservation
}

function sameObservationScope(left: ProviderModelDeploymentObservation, right: Pick<ProviderModelDeploymentObservation, 'credentialGroupId' | 'upstreamProviderId'>): boolean {
  return left.credentialGroupId === right.credentialGroupId && left.upstreamProviderId === right.upstreamProviderId
}

function observationsForModel(observations: ProviderModelDeploymentObservations | undefined, model: string): ProviderModelDeploymentObservation[] {
  if (!observations || !Object.hasOwn(observations.models, model)) return []
  return observations.schema === 'islemind.provider-model-observations.v1' ? [observations.models[model]] : observations.models[model]
}

export function readModelDeploymentObservation(feedback: DeploymentFeedback | undefined, model: string, credentialGroupId?: string, upstreamProviderId?: string) {
  const scope = { credentialGroupId, upstreamProviderId }
  return observationsForModel(feedback?.modelDeploymentObservations, model).find(item => sameObservationScope(item, scope))
}

export function withModelDeploymentObservation(feedback: DeploymentFeedback, model: string, entry: ProviderModelDeploymentObservation): ScopedObservations | undefined {
  validateModelId(model)
  const current = feedback.modelDeploymentObservations
  const models = current?.schema === 'islemind.provider-model-observations.v2' ? current.models : parseProviderModelDeploymentObservations(current)?.models
  const retained = (models?.[model] ?? []).filter(item => !sameObservationScope(item, entry))
  if ((retained.length >= scopeLimit) || (!Object.hasOwn(models ?? {}, model) && Object.keys(models ?? {}).length >= 2048)) return models && { schema: 'islemind.provider-model-observations.v2', models }
  return { schema: 'islemind.provider-model-observations.v2', models: { ...models, [model]: [...retained, parseDeploymentObservation(entry)] } }
}

export function filterModelDeploymentObservations(current: ProviderModelDeploymentObservations | undefined,
  retain: (model: string, item: ProviderModelDeploymentObservation) => boolean): ProviderModelDeploymentObservations | undefined {
  if (!current) return undefined
  if (current.schema === 'islemind.provider-model-observations.v1') {
    const models = Object.fromEntries(Object.entries(current.models).filter(([model, item]) => retain(model, item)))
    return Object.keys(models).length ? { ...current, models } : undefined
  }
  const models = Object.fromEntries(Object.entries(current.models).map(([model, items]) => [model, items.filter(item => retain(model, item))] as const)
    .filter(([, items]) => items.length))
  return Object.keys(models).length ? { ...current, models } : undefined
}

/** Field-level declarations, with a compatibility fallback for old remote snapshots. */
export function modelFieldIsDeploymentDeclared(model: { source?: string; fieldEvidence?: AIModel['fieldEvidence'] }, field: ModelDeploymentField): boolean {
  const evidence = model.fieldEvidence?.[field]
  return evidence ? ['provider', 'manual', 'observed'].includes(evidence.source) : model.source === 'remote'
}

export function modelReasoningIsExplicitlyDisabled(model: Pick<AIModel, 'reasoningMode' | 'reasoningEfforts' | 'source' | 'fieldEvidence'>): boolean {
  return model.reasoningMode === 'none' || model.reasoningEfforts?.length === 0 && modelFieldIsDeploymentDeclared(model, 'reasoningEfforts')
}

export function modelDeploymentCredentialSource(provider: Pick<ProviderModelConfigurationContext, 'apiKey' | 'apiKeySource' | 'credentialGroups'>) {
  if (provider.apiKeySource) return provider.apiKeySource
  const key = provider.apiKey?.trim()
  if (!key) return undefined
  const group = provider.credentialGroups?.find(item => item.apiKey?.trim() === key)
  return group ? group.source ?? { kind: 'group' as const, groupId: group.id } : { kind: 'primary' as const }
}

export function applyModelDeploymentConfiguration(base: AIModel, context: ProviderModelConfigurationContext): AIModel {
  const manual = context.modelDeploymentOverrides?.models[base.id]
  const source = modelDeploymentCredentialSource(context)
  const observed = source && source.kind !== 'none' ? readModelDeploymentObservation(context, base.id,
    source.kind === 'group' ? source.groupId : undefined, base.upstreamProvider?.id) : undefined
  if (!manual && !observed) return base
  const fieldEvidence = { ...base.fieldEvidence }
  const result: AIModel = { ...base, fieldEvidence, maxOutputTokens: base.outputTokenLimit?.tokens ?? base.maxOutputTokens }
  if (manual?.reasoningMode !== undefined && manual.reasoningMode !== base.reasoningMode) {
    result.reasoningEffortWireValues = undefined
    if (manual.reasoningEfforts === undefined) {
      result.reasoningEfforts = undefined
      delete fieldEvidence.reasoningEfforts
    }
  }
  for (const field of MODEL_DEPLOYMENT_FIELDS) {
    const value = manual?.[field]
    const bound = field === 'contextWindow' || field === 'maxOutputTokens' ? observed?.[field] : undefined
    if (value === undefined && bound === undefined) continue
    let effective = value ?? result[field]
    let evidence: ModelFieldEvidence = value !== undefined ? { source: 'manual' }
      : fieldEvidence[field] ?? { source: base.source === 'remote' ? 'provider' : 'inferred' }
    // Manual values can correct advertised metadata; explicit server feedback remains binding.
    if (bound !== undefined && (effective === undefined || typeof effective === 'number' && bound < effective
      || value === undefined && (evidence.source === 'inferred' || evidence.source === 'unknown'))) {
      effective = bound
      evidence = { source: 'observed', verifiedAt: new Date(observed!.observedAt).toISOString() }
    }
    Object.assign(result, { [field]: Array.isArray(effective) ? [...effective] : effective })
    fieldEvidence[field] = evidence
  }
  result.maxTokens = result.contextWindow
  const resolvedOutputLimit = result.maxOutputTokens
  result.maxOutputTokens = Math.min(result.maxOutputTokens, result.contextWindow)
  result.defaultMaxTokens = Math.min(result.defaultMaxTokens, result.maxOutputTokens)
  if (manual?.maxOutputTokens !== undefined || observed?.maxOutputTokens !== undefined) {
    const source = fieldEvidence.maxOutputTokens?.source
    if (source === 'observed' || source === 'manual') result.outputTokenLimit = { tokens: resolvedOutputLimit, source }
  }
  if (result.outputTokenLimit && result.outputTokenLimit.tokens > result.contextWindow && modelFieldIsDeploymentDeclared(result, 'contextWindow')) {
    const source = fieldEvidence.contextWindow?.source
    result.outputTokenLimit = { tokens: result.contextWindow,
      source: source === 'manual' || source === 'observed' ? source : result.outputTokenLimit.source }
    fieldEvidence.maxOutputTokens = fieldEvidence.contextWindow
  }
  if (result.reasoningMode === 'none') result.reasoningEfforts = []
  return result
}

function configurationModels(value: unknown, schema: string): Record<string, unknown> {
  if (!record(value) || value.schema !== schema || !record(value.models)
    || Object.keys(value).some(key => key !== 'schema' && key !== 'models') || Object.keys(value.models).length > 2048) invalid()
  return value.models as Record<string, unknown>
}
function validateModelId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 240 || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) invalid()
}
function positiveInteger(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function invalid(): never { throw new Error('Invalid model deployment configuration.') }
