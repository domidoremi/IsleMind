/** Host-side attribution only. These identities never enter a provider payload. */
export const USAGE_EXECUTION_SCHEMA = 'islemind.request-execution.v1' as const
export const USAGE_LINK_ID_MAX_LENGTH = 256

export interface UsageExecutionReference {
  readonly schema: typeof USAGE_EXECUTION_SCHEMA
  readonly logicalRequestId: string
  readonly requestStartedAt: number
  readonly responseExecutionId?: string
  readonly parentRequestId?: string
  readonly messageId?: string
  readonly routingPlan?: {
    readonly id: string
    readonly name: string
    readonly primaryProviderId: string
    readonly primaryModel: string
    readonly mode?: 'group'
    readonly selectedProviderId?: string
    readonly selectedModel?: string
  }
}

export interface ReportedProviderExecution {
  readonly model: string
  /** The response field that supplied the model, independent of catalog declarations. */
  readonly source: 'response.model' | 'response.modelVersion' | 'response.message.model'
}

export function isUsageExecutionIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value)
}

/** An exact ID that can be persisted and round-tripped through a usage link. */
export function isUsageLinkIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= USAGE_LINK_ID_MAX_LENGTH
    && value.trim() === value && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
}

export function isUsageExecutionReference(value: unknown): value is UsageExecutionReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const reference = value as Record<string, unknown>
  return reference.schema === USAGE_EXECUTION_SCHEMA
    && Object.keys(reference).every(key => ['schema', 'logicalRequestId', 'requestStartedAt', 'responseExecutionId', 'parentRequestId', 'messageId', 'routingPlan'].includes(key))
    && (reference.routingPlan === undefined || validRoutingReceipt(reference.routingPlan))
    && isUsageExecutionIdentity(reference.logicalRequestId)
    && typeof reference.requestStartedAt === 'number' && Number.isSafeInteger(reference.requestStartedAt) && reference.requestStartedAt >= 0
    && ['responseExecutionId', 'parentRequestId'].every(key =>
      reference[key] === undefined || isUsageExecutionIdentity(reference[key]))
    // Keep existing receipts readable even if a historical message ID cannot be used in a route.
    && (reference.messageId === undefined || isUsageExecutionIdentity(reference.messageId) || isUsageLinkIdentity(reference.messageId))
    && reference.parentRequestId !== reference.logicalRequestId
}

function validRoutingReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const plan = value as Record<string, unknown>
  const group = plan.mode === 'group'
  const fields: [string, number][] = [['id', 120], ['name', 80], ['primaryProviderId', 120], ['primaryModel', 240],
    ...(group ? [['selectedProviderId', 120], ['selectedModel', 240]] as [string, number][] : [])]
  return Object.keys(plan).length === (group ? 7 : 4) && fields.every(([key, limit]) => {
    const text = plan[key as string]
    return typeof text === 'string' && text.trim() === text && text.length > 0 && text.length <= (limit as number) && !/[\u0000-\u001f\u007f]/u.test(text)
  })
}
