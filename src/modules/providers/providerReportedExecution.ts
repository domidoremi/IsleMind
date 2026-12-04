import { containsSensitiveText, type ReportedProviderExecution } from '@/core'
import type { AIProvider } from '@/types/providerContracts'
import { isBedrockRuntimeProvider, parseBedrockRuntimeCredentials } from './providerAwsBedrockRouting'

export type ProviderReportedModelFilter = (model: string) => boolean

export function createProviderReportedModelFilter(provider: AIProvider): ProviderReportedModelFilter {
  const keys = new Set([provider.apiKey, ...(provider.credentialGroups ?? []).map(group => group.apiKey)]
    .map(key => key?.trim()).filter((key): key is string => !!key))
  if (keys.size && isBedrockRuntimeProvider(provider)) {
    for (const key of [...keys]) {
      const credentials = parseBedrockRuntimeCredentials(key)
      if (!credentials) continue
      keys.add(credentials.accessKeyId)
      keys.add(credentials.secretAccessKey)
      if (credentials.sessionToken) keys.add(credentials.sessionToken)
    }
  }
  return model => {
    for (const key of keys) if (model.includes(key)) return false
    return true
  }
}

/** Read explicit response metadata only; route names and model catalogs are not execution evidence. */
export function extractReportedProviderExecution(value: unknown,
  allowModel?: ProviderReportedModelFilter): ReportedProviderExecution | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const payload = value as Record<string, unknown>
  const response = record(payload.response) ?? payload
  if (safeModel(response.model, allowModel)) return { model: response.model, source: 'response.model' }
  if (safeModel(response.modelVersion, allowModel)) return { model: response.modelVersion, source: 'response.modelVersion' }
  const message = record(response.message)
  if (message && safeModel(message.model, allowModel)) return { model: message.model, source: 'response.message.model' }
  return undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function safeModel(value: unknown, allowModel: ProviderReportedModelFilter | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 240
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value)
    && !containsSensitiveText(value) && (allowModel?.(value) ?? true)
}
