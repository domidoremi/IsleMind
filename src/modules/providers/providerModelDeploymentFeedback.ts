import type { AIProvider, ProviderModelDeploymentObservation } from '@/types/providerContracts'
import { modelDeploymentCredentialSource, readModelDeploymentObservation, withModelDeploymentObservation } from '@/types/modelDeployment'

/** Accept only explicit server limits from parameter errors, never requested/input token counts. */
export function reportedModelDeploymentLimits(status: number, text: string): { contextWindow?: number; maxOutputTokens?: number } | undefined {
  if (![400, 409, 413, 422].includes(status) || text.length > 65536) return undefined
  let message: string
  try {
    const parsed = JSON.parse(text)
    message = typeof parsed?.error?.message === 'string' ? parsed.error.message : typeof parsed?.message === 'string' ? parsed.message : ''
  } catch { return undefined }
  const context = /(?:maximum context length|maximum context window|context window limit|model(?:'s)? maximum context length)(?:\s+is|\s+of|\s*[:=])?\s*([\d,]+)\s*(?:tokens?\b|[.;])/iu.exec(message)
  const output = /(?:maximum (?:number of )?(?:output|completion) tokens?|max(?:imum)?[_ ]output[_ ]tokens?(?: limit)?)(?:\s+is|\s+of|\s*[:=])?\s*([\d,]+)\s*(?:tokens?\b|[.;]|$)/iu.exec(message)
    ?? /(?:max_tokens|max_completion_tokens|max_output_tokens)[^\n]{0,80}?(?:must be|should be)\s*(?:less than or equal to|<=|at most)\s*([\d,]+)(?:\D|$)/iu.exec(message)
  const read = (match: RegExpExecArray | null) => {
    const value = match ? Number(match[1].replace(/,/gu, '')) : undefined
    return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
  }
  const contextWindow = read(context)
  const maxOutputTokens = read(output)
  return contextWindow !== undefined || maxOutputTokens !== undefined ? { contextWindow, maxOutputTokens } : undefined
}

export function withReportedModelDeploymentLimits(provider: AIProvider, model: string, limits: NonNullable<ReturnType<typeof reportedModelDeploymentLimits>>, now = Date.now()): AIProvider {
  const upstreamProviderId = provider.modelConfigs?.find(item => item.id === model)?.upstreamProvider?.id
  const source = modelDeploymentCredentialSource(provider)
  if (!source || source.kind === 'none') return provider
  const credentialGroupId = source.kind === 'group' ? source.groupId : undefined
  const retained = readModelDeploymentObservation(provider, model, credentialGroupId, upstreamProviderId)
  const bound = (old: number | undefined, next: number | undefined) => next === undefined ? old : old === undefined ? next : Math.min(old, next)
  const entry: ProviderModelDeploymentObservation = { observedAt: now, upstreamProviderId, credentialGroupId,
    contextWindow: bound(retained?.contextWindow, limits.contextWindow), maxOutputTokens: bound(retained?.maxOutputTokens, limits.maxOutputTokens) }
  return { ...provider, modelDeploymentObservations: withModelDeploymentObservation(provider, model, entry) }
}
