import type { ChatRequest, StreamEvent } from '@/core'
import type { ProviderExecutionTargetObserver } from './providerExecutionTarget'

export const PROVIDER_CAPABILITIES = [
  'chat',
  'vision',
  'files',
  'audio',
  'tools',
  'native-search',
  'structured-output',
] as const

export type ProviderCapability = typeof PROVIDER_CAPABILITIES[number]

export interface ProviderFallbackRoute {
  providerId: string
  model: string
}

export interface ProviderGatewayOptions {
  signal: AbortSignal
  /** Actual wire target, not the gateway's candidate; never an ordinary stream event. */
  onExecutionTarget?: ProviderExecutionTargetObserver
  /**
   * Ordered alternatives to try only when the selected adapter fails before
   * emitting an event. The primary provider always remains first.
   */
  fallbackProviderIds?: readonly string[]
  /**
   * Route-level alternatives can select a compatible model rather than
   * assuming every fallback provider accepts the primary request model.
   */
  fallbackRoutes?: readonly ProviderFallbackRoute[]
  resolveFallbackRoutes?: (request: ChatRequest) => readonly ProviderFallbackRoute[]
  onRouteSelected?: (route: ProviderFallbackRoute) => void | Promise<void>
}

export interface ProviderAdapter {
  providerId: string
  /**
   * The adapter's protocol-level capabilities. Unspecified adapters remain
   * compatible with the walking skeleton and are treated as chat-only.
   */
  capabilities?: readonly ProviderCapability[]
  stream(request: ChatRequest, options: ProviderGatewayOptions): AsyncIterable<StreamEvent>
}

export interface ProviderDescriptor {
  id: string
  capabilities: readonly ProviderCapability[]
}

export interface ProviderGateway {
  stream(request: ChatRequest, options: ProviderGatewayOptions): AsyncIterable<StreamEvent>
  describe(providerId: string): ProviderDescriptor | undefined
  /** Side-effect-free check for a definite capability rejection on the bound route. */
  rejectsBoundRequestCapabilities?(request: ChatRequest): boolean
}

/** Provider-neutral configuration used by the active same-provider fallback policy. */
export interface ProviderFallbackModelDescriptor {
  id: string
  deprecated?: boolean
  capabilities?: readonly ProviderCapability[]
}

export interface ProviderFallbackCredentialDescriptor {
  enabled: boolean
  hasCredential: boolean
  availableModels?: readonly string[]
}

export interface SameProviderFallbackDescriptor {
  providerId: string
  enabled: boolean
  models: readonly ProviderFallbackModelDescriptor[]
  credentials: readonly ProviderFallbackCredentialDescriptor[]
}
