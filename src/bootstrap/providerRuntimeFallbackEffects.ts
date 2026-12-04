import {
  buildProviderFallbackDecisionEvent,
  classifyProviderFailure,
  type ProviderFailoverDecision,
  type ProviderFailoverRoute,
  type ProviderFailureClassification,
  type ProviderFallbackCandidateBuildResult,
  type ProviderRuntimeChatRequest,
  type ProviderChatSelection,
} from '@/modules/providers'
import {
  recordProviderRuntimeRouteFailure,
  recordProviderRuntimeRouteSuccess,
} from '@/bootstrap/providerRuntimeHealth'
import {
  runtimeLogOptions,
  type ProviderRuntimeRequestLogLike,
} from '@/bootstrap/providerRuntimeDiagnostics'
import { emitRuntimeEvent } from '@/services/runtimeEvents'

export interface ProviderRuntimeFallbackPlan {
  classification: ProviderFailureClassification
  decision: ProviderFailoverDecision
  candidates: ProviderFallbackCandidateBuildResult
  /** Runtime-only selected provider; diagnostics project only the decision. */
  selection?: ProviderChatSelection
}

export interface ProviderHttpRetryAfter {
  receivedAtMs: number
  delayMs: number
}

export interface ProviderRuntimeFallbackEffects {
  logDecision(req: ProviderRuntimeChatRequest, plan: ProviderRuntimeFallbackPlan): Promise<void>
  recordRouteFailure(
    route: ProviderFailoverRoute,
    status: number,
    responseText: string,
    signal: AbortSignal,
    emptyResponse?: boolean,
    req?: ProviderRuntimeChatRequest,
    retryAfter?: ProviderHttpRetryAfter,
  ): Promise<void>
  recordRouteSuccess(route: ProviderFailoverRoute, signal: AbortSignal, req?: ProviderRuntimeChatRequest, attemptStartedAtMs?: number): Promise<void>
}

export const providerRuntimeFallbackEffects: ProviderRuntimeFallbackEffects = {
  async recordRouteSuccess(route, signal, req, attemptStartedAtMs) {
    if (signal.aborted) return
    await recordProviderRuntimeRouteSuccess(route, { req, attemptStartedAtMs })
  },

  async recordRouteFailure(route, status, responseText, signal, emptyResponse, req, retryAfter) {
    // A stop does not invalidate a Retry-After already received from this route.
    if (signal.aborted && !retryAfter) return
    const classification = classifyProviderFailure({ status, errorMessage: responseText, emptyResponse })
    await recordProviderRuntimeRouteFailure(route, {
      req,
      status,
      responseText,
      trigger: classification.trigger,
      nowMs: retryAfter?.receivedAtMs,
      retryAfterMs: retryAfter?.delayMs,
    })
  },

  async logDecision(req, plan) {
    await emitProviderRuntimeFallbackDecision(req, plan)
  },
}

async function emitProviderRuntimeFallbackDecision(
  req: ProviderRuntimeRequestLogLike,
  plan: Parameters<ProviderRuntimeFallbackEffects['logDecision']>[1],
): Promise<void> {
  const projection = buildProviderFallbackDecisionEvent({
    conversationId: req.conversationId,
    providerId: req.provider.id,
    model: req.model,
    requestedModel: req.requestedModel,
  }, {
    classification: plan.classification,
    decision: plan.decision,
    candidateEvidence: plan.candidates.evidence,
    rejectedCandidates: plan.candidates.rejectedCandidates,
  })
  await emitRuntimeEvent({
    event: 'provider.fallback.decided',
    conversationId: req.conversationId,
    providerId: req.provider.id,
    model: req.model,
    data: { ...projection.data },
    legacyEvent: 'fallback.decision',
    legacyData: { ...projection.legacyData },
    options: runtimeLogOptions(req),
  })
}
