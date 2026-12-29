import { setExecutionTimeout, clearExecutionTimeout } from '@/core/executionTimers'
import type { AIProvider, ChatErrorCode, ProviderOperationCode, ProviderType } from '@/types/providerContracts'
import { st } from '@/i18n/service'
import { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } from './providerModelDeploymentFeedback'
import type { MessageUsage } from '@/types/chatContracts'
import type { MessageCitation } from '@/types/contextContracts'
import { sha256Hex, snapshotPlainData, type ProcessTrace } from '@/core'
import { captureProviderEndpointRetryGeneration, classifyProviderHealthCheckError, fallbackProvidersForRequest, hasProviderCircuitState, parseProviderRetryAfterMs, ProviderCircuitOpenError, providerForRuntimeFallback, providerRetryAfterRemainingMs, requiredFallbackCapabilities, routeForRuntimeFallback, snapshotProviderRuntimeRequest, trackProviderRetryAfter, updateCredentialGroupHealth, type ProviderFallbackCandidateBuilder } from '@/modules/providers'
import type { ProviderFailureClassification } from '@/modules/providers'
import type {
  ProviderRuntimeChatRequest,
  ProviderRuntimeChunkCallback,
  ProviderRuntimeCitationCallback,
  ProviderRuntimeDoneCallback,
  ProviderRuntimeErrorCallback,
  ProviderRuntimeTraceCallback,
} from '@/modules/providers'
import { providerFailoverRouteIdentityKey, resolveLocalProviderRoute } from '@/modules/providers'
import { createProviderReportedModelFilter, reportedModelDeploymentLimits } from '@/modules/providers'
import {
  createProviderTextToolCallStreamFilter,
  createProviderCitationCollector,
  dedupeCitations,
  finalizeProviderToolCalls,
  extractCitationsFromText,
  filterProviderStructuredOutputToolCalls,
  indexProviderHealthRecords,
  readProviderResponseTextWithAbort,
  mergeProviderToolCallParts,
  mergeAnthropicReplayContentBlocks,
  mergeOpenAIResponseReplayItems,
  providerStructuredOutputToolCallText,
  sanitizeAnthropicReplayContentBlocks,
  type ProviderCitationSource,
  type ProviderRouteAssembly,
  type ProviderRouteAssemblyInput,
  type ProviderToolCall,
} from '@/modules/providers'
import { loadProviderHealthSnapshot } from '@/bootstrap/providerHealthRepository'
import { getProviderRequestHeaders as getHeaders } from '@/modules/providers'
import { usesOpenAIResponses } from '@/bootstrap/providerRequestPolicies'
import { rectifyAnthropicRequestBody } from '@/modules/providers'
import { optimizeRequestBody as optimizeProviderRequestBody } from '@/bootstrap/providerRequestPolicies'
import { providerRuntimeError, withCredentialGroup, type ProviderRuntimeError } from '@/modules/providers'
import { runStreamTask } from '@/bootstrap/providerRuntimeResults'
import {
  dedupeTraces,
  parseProviderBufferedStreamResponse,
  parseProviderNonStreamingResponse,
  parseProviderStreamChunk,
  parseProviderStreamEvent,
  providerReasoningResponseCanBeParsed,
  splitSseBuffer,
  withProviderTextToolCallFallback,
} from '@/bootstrap/providerResponsePolicies'
import { createProviderTrace } from '@/bootstrap/providerTracePolicy'
import { bindProviderRuntimeHealthEndpoint, recordProviderRuntimeFailure, recordProviderRuntimeRetryAfter, recordProviderRuntimeSuccess,
  snapshotProviderRuntimeRequestWithHealthEndpoint } from '@/bootstrap/providerRuntimeHealth'
import { createRuntimeFallbackTrace, createStreamModeTrace, describeRequestRectification, logProviderCompatibility, logProviderConformance, logProviderRouteDecision, runtimeLogOptions } from '@/bootstrap/providerRuntimeDiagnostics'
import type { ProviderHttpRetryAfter, ProviderRuntimeFallbackEffects, ProviderRuntimeFallbackPlan } from '@/bootstrap/providerRuntimeFallbackEffects'
import { assertProviderCircuitClosed, createProviderRetryAbortError, delayProviderRetry, isProviderRetryCancellation, logProviderRetryAttempt, providerCircuitKey, providerRetryDelayMs, recordProviderCircuitFailure, recordProviderCircuitSuccess, resolveProviderMaxRetries, resolveProviderRequestTimeoutMs, throwIfProviderRetryAborted } from '@/bootstrap/providerRetryRuntime'
import { isPerplexityProvider } from '@/modules/providers'
import { getWireProviderType, isAnthropicWireRequest } from '@/modules/providers'
import { providerTokenCalibration } from './providerTokenCalibration'
import { executionResources } from './executionResources'

// These permits follow real transport settlement, never the caller's abort race.
// Three input representations plus an output reservation share the application
// text ceiling (therefore also bounding every root's concurrent attempts).
const attemptTextReservations = new WeakMap<ProviderExecutionTarget, () => void>()
const attemptDispatchChecks = new WeakMap<ProviderExecutionTarget, () => void>()
function releaseAttemptText(target: ProviderExecutionTarget | undefined) {
  if (!target) return
  attemptTextReservations.get(target)?.()
  attemptTextReservations.delete(target)
  attemptDispatchChecks.delete(target)
}
function assertAttemptDispatchCurrent(target: ProviderExecutionTarget, signal: AbortSignal): void {
  throwIfProviderRetryAborted(signal)
  try {
    attemptDispatchChecks.get(target)?.()
    const retryAfterMs = providerRetryAfterRemainingMs(providerRetryAfterRoute(target))
    if (retryAfterMs > 0) throw new ProviderCircuitOpenError(retryAfterMs)
  }
  catch (error) {
    if (signal.aborted) throwProviderRuntimeCancellation(signal, error)
    throw new ProviderExecutionTargetObserverError(error)
  }
}
function providerRetryAfterRoute(target: ProviderExecutionTarget) {
  return { provider: { id: target.providerId, apiKeySource: target.credentialSource }, model: target.model }
}
import { clampMaxTokens } from '@/bootstrap/providerRequestPolicies'
import { providerCompatibilityCapabilityCanBeSentForProvider } from '@/modules/providers'
import { resolveProviderContextManagement } from '@/modules/providers'
import { classifyHttpStatus } from '@/modules/providers'
import { formatProviderHttpError } from '@/bootstrap/providerResponsePolicies'
import { prepareHttpJsonRequest, prepareProviderRuntimePipeline, prepareStatelessProviderChatHttpSample, type ProviderRuntimePipelineReady, type ProviderRuntimeRouteResolver } from '@/bootstrap/providerRuntimePipeline'
import { deriveProviderSessionIdentityKey, deriveSessionAffinityKey, invalidateSessionAffinityBinding, readSessionAffinityBinding, rotateSessionAffinityBinding, sessionAffinityFailureShouldInvalidate, type SessionAffinityBinding } from '@/modules/providers'
import { acquireProviderSessionLease } from '@/bootstrap/providerSessionLeasePool'
import type { ResponsesWebSocketTransport } from '@/modules/providers'
import { emitRuntimeEvent } from '@/services/runtimeEvents'
import { appendRuntimeLog } from '@/platform/native/runtimeLog'
import { recordProviderUsageAttempt, type ProviderUsageAttemptInput } from '@/bootstrap/usageStatisticsRuntime'
import { ProviderExecutionTargetObserverError, providerExecutionIdentityKey, reportProviderExecutionTarget, resolveProviderEndpointVariant } from '@/modules/providers'
import { providerRequestSerializer, resolveProviderProtocolAdapter } from '@/bootstrap/providerRequestBinding'
import { providerTransport } from './providerTransport'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import { resolveProviderModelAliasAccess } from './providerModelAccess'
import { checkFinalProviderRequestCapacity } from './providerRuntimePipeline'
import { isProviderContextOverflow, prepareFinalProviderRequestCapacity, providerCapacityCompressionAllowed } from './providerContextCapacity'
import { FINAL_CONTEXT_WINDOW_RATIO, ProviderContextCapacityError } from '@/modules/providers'
import { assistantRunBudgetStore } from './assistantRunGovernance'
import type { ProviderExecutionTarget } from '@/modules/providers'
import { providerRequestHasRouteBoundContinuation, type ProviderFailoverRoute } from '@/modules/providers'
import { finishProviderStream, mergeProviderStreamOutcome, ProviderStreamLifecycleError, type ProviderStreamOutcome, type ProviderStreamProtocol } from '@/modules/providers'

export type { ProviderRuntimeFallbackEffects } from '@/bootstrap/providerRuntimeFallbackEffects'

const CHAT_REQUEST_TIMEOUT_MS = 60000
const TERMINAL_READER_CLOSE_GRACE_MS = 50
const CHAT_USAGE_TRAILER_GRACE_MS = 250
const BUDGET_SETTLEMENT_FAILED = 'budget_settlement_failed'
// Upper endpoint accepted by the final capacity gate and produced by calibration.
const MAX_INPUT_CALIBRATION_FACTOR = 8

type ProviderUsageAttemptReason = 'initial' | 'retry' | 'rectification' | 'fallback'

interface SuccessfulProviderUsageAttempt {
  target: ProviderExecutionTarget
  usageSequence: number
  startedAt: number
  attempt: number
  reason: ProviderUsageAttemptReason
  retryCount: number
  firstTokenAt?: number
  reportedExecution?: Parameters<ProviderRuntimeDoneCallback>[0]['reportedExecution']
}

const successfulProviderUsageAttempts = new WeakMap<Response, SuccessfulProviderUsageAttempt>()
const terminalProviderRetryAfter = new WeakMap<Response, ProviderHttpRetryAfter>()

function notifyProviderRequestDispatched(req: ProviderRuntimeChatRequest): void {
  // Feedback cannot change the outcome of an already-submitted attempt.
  try { req.onRequestDispatched?.() } catch {}
}

export interface ProviderRuntimeTransport {
  assembleRoute(input: ProviderRouteAssemblyInput): ProviderRouteAssembly
  resolveEndpoint(input: ProviderRouteAssemblyInput): string
  endpointHost(url: string): string | undefined
  toWebSocketUrl(url: string): string
  request(input: RequestInfo | URL, init: RequestInit | undefined, timeoutMs: number): Promise<Response>
  requestStream(input: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response>
  readResponseText(response: Response): Promise<string>
}

export interface ProviderRuntimeChatExecutionInput {
  pipeline: ProviderRuntimePipelineReady
  controller: AbortController
  resolveRoute: ProviderRuntimeRouteResolver
  onChunk: ProviderRuntimeChunkCallback
  onDone: ProviderRuntimeDoneCallback
  onError: ProviderRuntimeErrorCallback
  onCitations?: ProviderRuntimeCitationCallback
  onTrace?: ProviderRuntimeTraceCallback
  transport: ProviderRuntimeTransport
  responsesWebSocketTransport: ResponsesWebSocketTransport
  buildFallbackCandidates: ProviderFallbackCandidateBuilder
  fallbackEffects: ProviderRuntimeFallbackEffects
}

export interface HttpSseExecutionInput {
  req: ProviderRuntimeChatRequest
  url: string
  headers: Record<string, string>
  body: string
  stream: boolean
  controller: AbortController
  credentialGroupId?: string
  resolveRoute: ProviderRuntimeRouteResolver
  onChunk: ProviderRuntimeChunkCallback
  onDone: ProviderRuntimeDoneCallback
  onError: ProviderRuntimeErrorCallback
  onCitations?: ProviderRuntimeCitationCallback
  onTrace?: ProviderRuntimeTraceCallback
  transport: ProviderRuntimeTransport
  buildFallbackCandidates: ProviderFallbackCandidateBuilder
  fallbackEffects: ProviderRuntimeFallbackEffects
  initialAttemptReason?: ProviderUsageAttemptReason
}

export interface FetchChatStreamWithRetryInput {
  req: ProviderRuntimeChatRequest
  url: string
  headers: Record<string, string>
  body: string
  stream: boolean
  controller: AbortController
  credentialGroupId?: string
  onTrace?: ProviderRuntimeTraceCallback
  transport: ProviderRuntimeTransport
  initialAttemptReason?: ProviderUsageAttemptReason
}

export interface RuntimeFallbackPlanInput {
  req: ProviderRuntimeChatRequest
  status?: number
  retryAfterMs?: number
  error?: unknown
  responseText?: string
  emptyResponse?: boolean
  credentialGroupId?: string
  streamStarted?: boolean
  buildFallbackCandidates: ProviderFallbackCandidateBuilder
  classification?: ProviderFailureClassification
  confirmedRoute?: ProviderFailoverRoute
}

export type RuntimeFallbackPlan = ProviderRuntimeFallbackPlan

interface RuntimeFallbackExecutionInput {
  req: ProviderRuntimeChatRequest
  status: number
  classification?: ProviderFailureClassification
  responseText: string
  emptyResponse?: boolean
  credentialGroupId?: string
  resolveRoute: ProviderRuntimeRouteResolver
  onChunk: ProviderRuntimeChunkCallback
  onDone: ProviderRuntimeDoneCallback
  onError: ProviderRuntimeErrorCallback
  onCitations?: ProviderRuntimeCitationCallback
  onTrace?: ProviderRuntimeTraceCallback
  transport: ProviderRuntimeTransport
  buildFallbackCandidates: ProviderFallbackCandidateBuilder
  controller: AbortController
  fallbackEffects: ProviderRuntimeFallbackEffects
}

interface OpenAICompatibleRequestRectificationInput {
  req: ProviderRuntimeChatRequest
  body: string
  status: number
  errorText: string
  rectified: boolean
}

export interface OpenAICompatibleRequestRectificationResult {
  kind: 'openai_compatible_minimal_chat'
  body: Record<string, unknown>
  failedFields: string[]
  removedFields: string[]
  retainedFields: string[]
}

interface RuntimeSessionAffinityFailureInput {
  req: ProviderRuntimeChatRequest
  credentialGroupId?: string
  status?: number
  responseText?: string
  classification: ProviderFailureClassification
}

/** Sample the final first-wire body only. No admission, recovery, or dispatch occurs. */
export function sampleProviderFirstDispatchBounds(input: Parameters<typeof checkFinalProviderRequestCapacity>[0]) {
  const capacity = checkFinalProviderRequestCapacity(input)
  const inputEstimate = capacity.rawInputTokens * MAX_INPUT_CALIBRATION_FACTOR
  const outputReservation = capacity.reservedOutputTokens
  return {
    current: { inputEstimate: capacity.estimatedInputTokens, outputReservation },
    // A request that would require capacity recovery at maximum calibration is not a proven fallback.
    maximum: inputEstimate + outputReservation <= capacity.limit ? { inputEstimate, outputReservation } : undefined,
  }
}

function prepareProviderChatFirstDispatchSample(request: ProviderRuntimeChatRequest) {
  try {
    const prepared = prepareStatelessProviderChatHttpSample(request, {
      resolveRoute: providerRequestSerializer.serialize,
      assembleProviderRoute: providerTransport.assembleRoute,
    })
    const identity = request.executionConstraint?.identity
    if (!prepared || !identity || resolveProviderEndpointVariant(prepared.provider) !== identity.endpointVariant
      || resolveProviderProtocolAdapter({ ...request, provider: prepared.provider, model: prepared.model }).id !== identity.protocolAdapterId) return
    return prepared
  } catch {
    // An optional preflight cannot repair the request or replace actual admission.
    return undefined
  }
}

export function sampleProviderChatFirstDispatchBounds(request: ProviderRuntimeChatRequest) {
  try {
    const prepared = prepareProviderChatFirstDispatchSample(request)
    if (prepared) return { ...sampleProviderFirstDispatchBounds(prepared), bodyDigest: sha256Hex(prepared.body) }
  } catch {
    return undefined
  }
}

function assertExpectedChatDispatchBody(req: ProviderRuntimeChatRequest, body?: string) {
  const expected = req.expectedFirstDispatchBodyDigest
  if (expected === undefined) return
  if (body === undefined || !prepareProviderChatFirstDispatchSample(req)) {
    throw new ProviderExecutionTargetObserverError(new Error('provider_first_dispatch_body_unavailable'))
  }
  if (sha256Hex(body) !== expected) {
    throw new ProviderExecutionTargetObserverError(new Error('provider_first_dispatch_body_changed'))
  }
}

export function executeProviderRuntimeChat(input: ProviderRuntimeChatExecutionInput): Promise<void> {
  const snapshots = new WeakMap<object, unknown>()
  input = { ...input, pipeline: { ...input.pipeline,
    runtimeReq: snapshotProviderRuntimeRequest(input.pipeline.runtimeReq, snapshots),
    effectiveReq: snapshotProviderRuntimeRequest(input.pipeline.effectiveReq, snapshots),
    preparedHttpRequest: snapshotPlainData(input.pipeline.preparedHttpRequest, snapshots),
    rawBody: snapshotPlainData(input.pipeline.rawBody, snapshots),
    headers: snapshotPlainData(input.pipeline.headers, snapshots),
    proxyPolicy: snapshotPlainData(input.pipeline.proxyPolicy, snapshots),
    transportSelection: snapshotPlainData(input.pipeline.transportSelection, snapshots),
  } }
  const { pipeline } = input
  if (pipeline.transportSelection.transport === 'responses_websocket') {
    return executeResponsesWebSocketChat(input)
  }
  return runStreamTask(() => executeHttpSseChat({
    req: pipeline.runtimeReq,
    url: pipeline.preparedHttpRequest.url,
    headers: pipeline.preparedHttpRequest.headers,
    body: pipeline.preparedHttpRequest.body,
    stream: pipeline.stream,
    controller: input.controller,
    credentialGroupId: pipeline.credentialGroupId,
    resolveRoute: input.resolveRoute,
    onChunk: input.onChunk,
    onDone: input.onDone,
    onError: input.onError,
    onCitations: input.onCitations,
    onTrace: input.onTrace,
    transport: input.transport,
    buildFallbackCandidates: input.buildFallbackCandidates,
    fallbackEffects: input.fallbackEffects,
  }), input.onError, pipeline.credentialGroupId, input.controller.signal)
}

function executeResponsesWebSocketChat(input: ProviderRuntimeChatExecutionInput, capacityRecovery = false): Promise<void> {
  const {
    effectiveReq,
    runtimeReq,
    stream,
    headers,
    rawBody,
    proxyPolicy,
    preparedHttpRequest,
    credentialGroupId,
  } = input.pipeline
  return runStreamTask(async () => {
    if (runtimeReq.expectedFirstDispatchBodyDigest !== undefined) {
      throwIfProviderRuntimeAborted(input.controller.signal)
      assertExpectedChatDispatchBody(runtimeReq)
    }
    const lease = await acquireWebSocketLease(input)
    if (!lease) return
    let leaseReleased = false
    const releaseLease = () => { if (!leaseReleased) { leaseReleased = true; lease.release() } }
    const signal = input.controller.signal
    const streamParseOptions = { protocol: 'openai-responses' as const,
      allowReportedModel: createProviderReportedModelFilter(runtimeReq.provider) }
    let emittedText = false
    const usageStartedAt = Date.now()
    let firstTokenAt: number | undefined
    let usageRecorded = false
    let targetReported = false
    let wireStarted = false
    let requestSent = false
    let preSendCheckFailed = false
    let executionTarget: ProviderExecutionTarget | undefined
    let usageWrite: Promise<void> | undefined
    let observedUsage: MessageUsage | undefined
    let reportedExecution: Parameters<ProviderRuntimeDoneCallback>[0]['reportedExecution']
    let completedResult: Parameters<ProviderRuntimeDoneCallback>[0] | undefined
    let reportedError: Error | undefined
    let wireBody = rawBody
    const settleWebSocketReceipt = () => {
      if (!executionTarget || usageWrite) return
      usageWrite = settleHarnessProviderUsage(runtimeReq, executionTarget, observedUsage, 0, true, false)
      void usageWrite.catch(() => undefined)
    }
    const recordWebSocketUsage = (
      status: 'success' | 'partial' | 'failed' | 'cancelled',
      errorCode?: string,
    ) => {
      if (usageRecorded) return
      usageRecorded = true
      settleWebSocketReceipt()
      void recordProviderUsageAttempt({
        provider: runtimeReq.provider,
        credentialGroupId,
        requestedModel: runtimeReq.requestedModel,
        upstreamModel: runtimeReq.model,
        operationSource: providerUsageOperationSource(runtimeReq),
        status,
        ...(errorCode ? { errorCode } : {}),
        isStreaming: stream,
        startedAt: usageStartedAt,
        ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
        attempt: capacityRecovery ? 1 : 0,
        attemptReason: capacityRecovery ? 'rectification' : 'initial',
        ...(executionTarget ? { attemptIdentity: executionTarget.attemptId } : {}),
        ...(reportedExecution ? { reportedExecution } : {}),
        ...(runtimeReq.usageContext?.execution ? { execution: runtimeReq.usageContext.execution } : {}),
        ...(runtimeReq.usageContext?.correlationId ? { correlationId: runtimeReq.usageContext.correlationId } : {}),
        ...(runtimeReq.conversationId ? { conversationId: runtimeReq.conversationId } : {}),
        ...(runtimeReq.usageContext?.runId ? { runId: runtimeReq.usageContext.runId } : {}),
        ...(observedUsage ? { usage: observedUsage } : {}),
      })
    }
    try {
      const { stream: _stream, background: _background, ...socketBody } = rawBody
      wireBody = prepareFinalProviderRequestCapacity({ req: runtimeReq, body: { type: 'response.create', ...socketBody }, signal, onTrace: input.onTrace }).body
      const target = await reportRuntimeExecutionTarget(runtimeReq, signal, credentialGroupId, wireBody)
      executionTarget = target
      targetReported = true
      assertAttemptDispatchCurrent(target, signal)
      bindProviderRuntimeHealthEndpoint(runtimeReq, captureProviderEndpointRetryGeneration(runtimeReq.provider.id))
      wireStarted = true
      await input.responsesWebSocketTransport.run({
        req: runtimeReq,
        url: input.transport.toWebSocketUrl(proxyPolicy.effectiveUrl),
        headers,
        body: wireBody,
        signal,
        parseEvent: (value, type) => {
          const parsed = parseProviderStreamEvent(value, type, streamParseOptions)
          observedUsage = parsed.usage ?? observedUsage
          reportedExecution = parsed.reportedExecution ?? reportedExecution
          return parsed
        },
        wireProviderType: getWireProviderType(runtimeReq.provider),
        extractCitations: extractCitationsFromText,
        beforeDispatch: () => {
          try { assertAttemptDispatchCurrent(target, signal) }
          catch (error) { preSendCheckFailed = true; throw error }
        },
        onDispatched: () => {
          if (requestSent) return
          requestSent = true
          notifyProviderRequestDispatched(runtimeReq)
        },
        onChunk: (chunk) => {
          if (signal.aborted) return
          emittedText = emittedText || !!chunk
          if (chunk && firstTokenAt === undefined) firstTokenAt = Date.now()
          input.onChunk(chunk)
        },
        onDone: (result) => {
          if (signal.aborted) return
          observedUsage = result.usage ?? observedUsage
          reportedExecution = result.reportedExecution ?? reportedExecution
          if (!hasDeliverableProviderOutput(result)) {
            recordWebSocketUsage('failed', 'empty_response')
            throw emptyProviderResponseError(credentialGroupId)
          }
          void appendRuntimeLog('upstream.response', {
            conversationId: runtimeReq.conversationId,
            providerId: runtimeReq.provider.id,
            model: runtimeReq.model,
            requestedModel: runtimeReq.requestedModel,
            upstreamModel: runtimeReq.model,
            transport: 'responses_websocket',
            usage: result.usage,
            textLength: result.text.length,
            responseId: result.responseId,
          }, runtimeLogOptions(runtimeReq))
          completedResult = withCredentialGroup(result, credentialGroupId)
        },
        onError: (error) => {
          if (!signal.aborted) {
            recordWebSocketUsage('failed', error.name || 'websocket_error')
            reportedError = error
          }
        },
        onCitations: (citations) => {
          if (!signal.aborted) input.onCitations?.(citations)
        },
        onTrace: (trace) => {
          if (!signal.aborted) input.onTrace?.(trace)
        },
      })
      if (completedResult) settleWebSocketReceipt()
      try {
        await usageWrite
      } catch (error) {
        if (requestSent && completedResult) recordWebSocketUsage('failed', BUDGET_SETTLEMENT_FAILED)
        throw error
      }
      throwIfProviderRuntimeAborted(signal)
      if (reportedError && isProviderContextOverflow(undefined, reportedError.message)) throw reportedError
      if (reportedError) input.onError(reportedError)
      else if (completedResult) {
        await recordProviderRuntimeSuccess({ req: runtimeReq, credentialGroupId, attemptStartedAtMs: usageStartedAt })
        throwIfProviderRuntimeAborted(signal)
        recordWebSocketUsage('success')
        input.onDone(completedResult)
      }
    } catch (error) {
      if (executionTarget && (!wireStarted || preSendCheckFailed)) {
        await settleHarnessProviderUsage(runtimeReq, executionTarget, undefined, 0, true, false)
        throw error
      }
      if (error instanceof ProviderExecutionTargetObserverError) throw error
      const lifecycleError = error instanceof ProviderStreamLifecycleError ? error : undefined
      observedUsage = lifecycleError?.partialResult?.usage ?? observedUsage
      reportedExecution = lifecycleError?.partialResult?.reportedExecution ?? reportedExecution
      if (signal.aborted) {
        recordWebSocketUsage('cancelled', 'cancelled')
        await usageWrite
        throwProviderRuntimeCancellation(signal, error)
      }
      if (!targetReported) throw error
      const incomplete = lifecycleError?.streamOutcome.status === 'incomplete'
      recordWebSocketUsage(incomplete ? 'partial' : 'failed',
        lifecycleError?.streamOutcome.reason ?? (error instanceof Error ? error.name : 'websocket_error'))
      await usageWrite
      if (incomplete) throw error
      if (error instanceof ProviderContextCapacityError ? error.code === 'context_capacity'
        : isProviderContextOverflow(undefined, error instanceof Error ? error.message : '')) {
        // Never restart a turn after visible output or completed tool delivery.
        if (emittedText || completedResult) throw new ProviderContextCapacityError('context_capacity')
        const recovered = prepareFinalProviderRequestCapacity({ req: runtimeReq, body: wireBody,
          signal, onTrace: input.onTrace, trigger: 'server_overflow' })
        const { type: _type, ...httpBody } = recovered.body
        const prepared = prepareHttpJsonRequest({ provider: runtimeReq.provider, model: runtimeReq.model,
          url: preparedHttpRequest.url, headers: preparedHttpRequest.headers, body: httpBody })
        releaseAttemptText(executionTarget)
        releaseLease()
        await executeResponsesWebSocketChat({ ...input, pipeline: { ...input.pipeline,
          rawBody: httpBody, preparedHttpRequest: prepared } }, true)
        return
      }
      if (error instanceof ProviderContextCapacityError) throw error
      // A semantic terminal or interruption after sending response.create is
      // not a handshake failure. Replaying it could repeat upstream tool work.
      if (requestSent || lifecycleError || (effectiveReq.settings?.transportMode ?? 'auto') === 'websocket' || emittedText) {
        void recordProviderRuntimeFailure({
          req: runtimeReq,
          credentialGroupId,
          error,
          ...(lifecycleError ? { status: lifecycleError.status, errorCode: lifecycleError.code,
            networkError: lifecycleError.streamOutcome.status === 'interrupted' } : {}),
          streamStarted: emittedText,
          emptyResponse: isEmptyProviderResponseError(error),
        })
        throw error
      }
      input.onTrace?.(createStreamModeTrace('fallback', 'Responses WebSocket handshake failed; HTTP/SSE fallback is running.'))
      throwIfProviderRuntimeAborted(signal)
      void appendRuntimeLog('transport.fallback', {
        conversationId: effectiveReq.conversationId,
        providerId: runtimeReq.provider.id,
        model: runtimeReq.model,
        requestedModel: runtimeReq.requestedModel,
        upstreamModel: runtimeReq.model,
        from: 'responses_websocket',
        to: 'http_sse',
        reason: error instanceof Error ? error.message : 'websocket_transport_error',
      }, runtimeLogOptions(effectiveReq))
      const { type: _type, ...fallbackBody } = wireBody
      const fallbackPrepared = prepareHttpJsonRequest({ provider: runtimeReq.provider, model: runtimeReq.model,
        url: preparedHttpRequest.url, headers: preparedHttpRequest.headers, body: fallbackBody })
      await executeHttpSseChat({
        req: runtimeReq,
        url: fallbackPrepared.url,
        headers: fallbackPrepared.headers,
        body: fallbackPrepared.body,
        stream,
        controller: input.controller,
        credentialGroupId,
        resolveRoute: input.resolveRoute,
        onChunk: input.onChunk,
        onDone: input.onDone,
        onError: input.onError,
        onCitations: input.onCitations,
        onTrace: input.onTrace,
        transport: input.transport,
        buildFallbackCandidates: input.buildFallbackCandidates,
        fallbackEffects: input.fallbackEffects,
        initialAttemptReason: 'fallback',
      })
    } finally {
      releaseAttemptText(executionTarget)
      releaseLease()
    }
  }, input.onError, credentialGroupId, input.controller.signal)
}

async function acquireWebSocketLease(input: ProviderRuntimeChatExecutionInput): Promise<Awaited<ReturnType<typeof acquireProviderSessionLease>> | null> {
  const { effectiveReq, runtimeReq, credentialGroupId } = input.pipeline
  try {
    const lease = await acquireProviderSessionLease({
      key: deriveProviderSessionIdentityKey({
        providerId: runtimeReq.provider.id,
        model: runtimeReq.model,
        conversationId: effectiveReq.conversationId,
        sessionId: effectiveReq.sessionId,
      }),
      limit: effectiveReq.settings?.sessionConcurrencyLimit,
      timeoutMs: effectiveReq.settings?.sessionQueueTimeoutMs,
      signal: input.controller.signal,
    })
    if (input.controller.signal.aborted) {
      lease.release()
      throwProviderRuntimeCancellation(input.controller.signal)
    }
    void emitRuntimeEvent({
      event: 'session.lease.acquired',
      conversationId: effectiveReq.conversationId,
      providerId: runtimeReq.provider.id,
      model: runtimeReq.model,
      credentialGroupId,
      data: {
        requestedModel: runtimeReq.requestedModel,
        upstreamModel: runtimeReq.model,
        status: 'acquired',
      },
      legacyEvent: 'session.lease',
      legacyData: {
        conversationId: effectiveReq.conversationId,
        providerId: runtimeReq.provider.id,
        model: runtimeReq.model,
        requestedModel: runtimeReq.requestedModel,
        upstreamModel: runtimeReq.model,
        status: 'acquired',
      },
      options: runtimeLogOptions(effectiveReq),
    })
    return lease
  } catch (error) {
    if (input.controller.signal.aborted) throwProviderRuntimeCancellation(input.controller.signal, error)
    if (error instanceof Error && error.name === 'AbortError') throw error
    input.onError(providerRuntimeError('session_queue_timeout', credentialGroupId))
    void emitRuntimeEvent({
      event: 'session.lease.rejected',
      conversationId: effectiveReq.conversationId,
      providerId: runtimeReq.provider.id,
      model: runtimeReq.model,
      credentialGroupId,
      data: {
        requestedModel: runtimeReq.requestedModel,
        upstreamModel: runtimeReq.model,
        status: 'timeout',
      },
      legacyEvent: 'session.lease',
      legacyData: {
        conversationId: effectiveReq.conversationId,
        providerId: runtimeReq.provider.id,
        model: runtimeReq.model,
        requestedModel: runtimeReq.requestedModel,
        upstreamModel: runtimeReq.model,
        status: 'timeout',
      },
      options: runtimeLogOptions(effectiveReq),
    })
    return null
  }
}

export async function executeHttpSseChat(input: HttpSseExecutionInput): Promise<void> {
  input = { ...input, req: snapshotProviderRuntimeRequest(input.req), headers: snapshotPlainData(input.headers) }
  const startedAt = Date.now()
  let streamStarted = false
  let response: Response
  let observedUsage: MessageUsage | undefined
  try {
    response = await fetchChatStreamWithRetry(input)
  } catch (error) {
    if (error instanceof ProviderExecutionTargetObserverError) throw error
    if (input.controller.signal.aborted) {
      throwProviderRuntimeCancellation(input.controller.signal, error)
    }
    if (error instanceof ProviderExecutionTargetObserverError || error instanceof ProviderContextCapacityError) throw error
    void recordProviderRuntimeFailure({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      error,
      streamStarted,
      latencyMs: Date.now() - startedAt,
    })
    throw error
  }
  try {
  if (!response.ok) {
    const { responseText: errorText, recorded: classification } = await readPrimaryProviderHttpFailure(response, input)
    throwIfProviderRuntimeAborted(input.controller.signal)
    const compactFallbackAttempted = await tryRemoteCompactLocalFallback({
      ...input,
      status: response.status,
      responseText: errorText,
      startedAt,
    })
    throwIfProviderRuntimeAborted(input.controller.signal)
    if (compactFallbackAttempted) return
    const fallbackHandled = await tryRuntimeFallback({
      req: input.req,
      status: response.status,
      classification,
      responseText: errorText,
      credentialGroupId: input.credentialGroupId,
      resolveRoute: input.resolveRoute,
      onChunk: input.onChunk,
      onDone: input.onDone,
      onError: input.onError,
      onCitations: input.onCitations,
      onTrace: input.onTrace,
      transport: input.transport,
      buildFallbackCandidates: input.buildFallbackCandidates,
      controller: input.controller,
      fallbackEffects: input.fallbackEffects,
    })
    throwIfProviderRuntimeAborted(input.controller.signal)
    if (fallbackHandled) return
    input.req.provider = updateCredentialGroupHealth(input.req.provider, input.credentialGroupId, false)
    void appendRuntimeLog('upstream.error', {
      conversationId: input.req.conversationId,
      providerId: input.req.provider.id,
      model: input.req.model,
      requestedModel: input.req.requestedModel,
      upstreamModel: input.req.model,
      status: response.status,
      endpointHost: input.transport.endpointHost(input.url),
    }, runtimeLogOptions(input.req))
    const errorCode = classifyHttpStatus(response.status, errorText, input.req.model, input.req.provider)
    input.onError(providerRuntimeError(
      formatProviderHttpError(response.status, errorText, input.req.provider, input.req.model),
      input.credentialGroupId,
      providerOperationCodeToChatErrorCode(errorCode)
    ))
    return
  }

  if (input.controller.signal.aborted) {
    await recordSuccessfulProviderUsageAttempt(response, input, undefined, 'cancelled', 'cancelled')
  }
  throwIfProviderRuntimeAborted(input.controller.signal)

  if (!input.stream) {
    const result = await parseProviderNonStreamingResponse(response, input.req, input.controller.signal).catch(async (error) => {
      const lifecycleError = error instanceof ProviderStreamLifecycleError ? error : undefined
      const partial = lifecycleError?.partialResult
      observedUsage = partial?.usage
      markProviderReportedExecution(response, partial?.reportedExecution)
      await recordSuccessfulProviderUsageAttempt(response, input, observedUsage,
        lifecycleError?.streamOutcome.status === 'incomplete' ? 'partial' : 'failed',
        lifecycleError?.streamOutcome.reason ?? (error instanceof Error ? error.name : 'parse_failed'))
      throw error
    })
    observedUsage = result.usage
    markProviderReportedExecution(response, result.reportedExecution)
    throwIfProviderRuntimeAborted(input.controller.signal)
    if (!hasDeliverableProviderOutput(result)) {
      await recordSuccessfulProviderUsageAttempt(response, input, result.usage, 'failed', 'empty_response')
      throwIfProviderRuntimeAborted(input.controller.signal)
      const fallbackHandled = await tryRuntimeFallback({
        req: input.req,
        status: response.status,
        responseText: '',
        emptyResponse: true,
        credentialGroupId: input.credentialGroupId,
        resolveRoute: input.resolveRoute,
        onChunk: input.onChunk,
        onDone: input.onDone,
        onError: input.onError,
        onCitations: input.onCitations,
        onTrace: input.onTrace,
        transport: input.transport,
        buildFallbackCandidates: input.buildFallbackCandidates,
        controller: input.controller,
        fallbackEffects: input.fallbackEffects,
      })
      if (!fallbackHandled) input.onError(emptyProviderResponseError(input.credentialGroupId))
      return
    }
    if (result.text) {
      markProviderUsageFirstToken(response)
      input.onChunk(result.text)
      throwIfProviderRuntimeAborted(input.controller.signal)
    }
    if (result.citations?.length) {
      input.onCitations?.(result.citations)
      throwIfProviderRuntimeAborted(input.controller.signal)
    }
    for (const trace of result.traces ?? []) {
      input.onTrace?.(trace)
      throwIfProviderRuntimeAborted(input.controller.signal)
    }
    await recordProviderRuntimeSuccess({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      latencyMs: Date.now() - startedAt,
      attemptStartedAtMs: successfulProviderUsageAttempts.get(response)?.startedAt,
    })
    await recordSuccessfulProviderUsageAttempt(response, input, result.usage)
    throwIfProviderRuntimeAborted(input.controller.signal)
    void appendRuntimeLog('upstream.response', {
      conversationId: input.req.conversationId,
      providerId: input.req.provider.id,
      model: input.req.model,
      requestedModel: input.req.requestedModel,
      upstreamModel: input.req.model,
      transport: 'http_sse',
      usage: result.usage,
      textLength: result.text.length,
    }, runtimeLogOptions(input.req))
    input.onDone(withCredentialGroup(result, input.credentialGroupId))
    return
  }

  const reader = response.body?.getReader()
  if (!reader) {
    input.onTrace?.(createStreamModeTrace('fallback', st('providerTrace.streamFallbackNoReader')))
    throwIfProviderRuntimeAborted(input.controller.signal)
    const raw = await readRuntimeProviderResponseText(response, input)
    throwIfProviderRuntimeAborted(input.controller.signal)
    let result: ReturnType<typeof parseProviderBufferedStreamResponse>
    try {
      result = parseProviderBufferedStreamResponse(raw, input.req, getWireProviderType(input.req.provider))
      observedUsage = result.usage
      markProviderReportedExecution(response, result.reportedExecution)
    } catch (error) {
      const lifecycleError = error instanceof ProviderStreamLifecycleError ? error : undefined
      const partial = lifecycleError?.partialResult
      observedUsage = partial?.usage
      markProviderReportedExecution(response, partial?.reportedExecution)
      await recordSuccessfulProviderUsageAttempt(response, input, observedUsage,
        lifecycleError?.streamOutcome.status === 'incomplete' ? 'partial' : 'failed',
        lifecycleError?.streamOutcome.reason ?? (error instanceof Error ? error.name : 'parse_failed'))
      if (partial?.text) {
        input.onChunk(partial.text)
        throwIfProviderRuntimeAborted(input.controller.signal)
      }
      throw error
    }
    if (result.text || result.providerToolCalls?.length) {
      if (result.text) markProviderUsageFirstToken(response)
      input.onChunk(result.text)
      throwIfProviderRuntimeAborted(input.controller.signal)
      if (result.citations?.length) {
        input.onCitations?.(result.citations)
        throwIfProviderRuntimeAborted(input.controller.signal)
      }
      for (const trace of result.traces ?? []) {
        input.onTrace?.(trace)
        throwIfProviderRuntimeAborted(input.controller.signal)
      }
      await recordProviderRuntimeSuccess({
        req: input.req,
        credentialGroupId: input.credentialGroupId,
        latencyMs: Date.now() - startedAt,
        attemptStartedAtMs: successfulProviderUsageAttempts.get(response)?.startedAt,
      })
      await recordSuccessfulProviderUsageAttempt(response, input, result.usage)
      throwIfProviderRuntimeAborted(input.controller.signal)
      input.onDone(withCredentialGroup(result, input.credentialGroupId))
    } else {
      await recordSuccessfulProviderUsageAttempt(response, input, result.usage, 'partial')
      throwIfProviderRuntimeAborted(input.controller.signal)
      input.onTrace?.(createStreamModeTrace('buffered', st('providerTrace.streamBufferedFallback')))
      await retryWithoutStreaming(
        input.req,
        input.resolveRoute,
        input.onChunk,
        input.onDone,
        input.onError,
        input.transport,
        input.buildFallbackCandidates,
        input.fallbackEffects,
        input.controller,
        input.onCitations,
        input.onTrace,
        input.credentialGroupId,
      )
    }
    return
  }

  const decoder = new TextDecoder()
  let fullText = ''
  let buffer = ''
  let providerTraces: ProcessTrace[] = []
  let providerToolCalls: ProviderToolCall[] = []
  let providerReasoningContent = ''
  let providerResponseItems: Record<string, unknown>[] = []
  let providerContentBlocks: Record<string, unknown>[] = []
  const googleContentParts: Record<string, unknown>[] = []
  let providerResponseId: string | undefined
  let providerStreamOutcome: ProviderStreamOutcome | undefined
  let protocolTerminal = false
  const textToolCallFilter = createProviderTextToolCallStreamFilter()
  const wireProviderType = getWireProviderType(input.req.provider)
  const adapterProtocol = resolveProviderProtocolAdapter(input.req).protocol
  const streamProtocol: ProviderStreamProtocol = adapterProtocol === 'anthropic-compatible' ? 'anthropic' : adapterProtocol
  const streamParseOptions = { includeReasoning: providerReasoningResponseCanBeParsed(input.req), preserveReplayIndexes: true,
    protocol: streamProtocol, allowReportedModel: createProviderReportedModelFilter(input.req.provider) }
  const providerCitationSource = resolveStreamProviderCitationSource(input.req.provider, wireProviderType)
  const citationCollector = providerCitationSource ? createProviderCitationCollector(providerCitationSource) : undefined
  let completionDelivered = false
  let completionStarted = false
  let readerCancelRequested = false
  let readerReleased = false
  let chatTrailerDeadline: number | undefined
  let chatTrailerExpired = false

  function releaseReader(): void {
    if (readerReleased) return
    try {
      reader!.releaseLock?.()
      readerReleased = true
    } catch {}
  }

  function cancelReader(): void {
    if (readerCancelRequested) return
    readerCancelRequested = true
    try {
      void Promise.resolve(reader!.cancel()).catch(() => undefined).finally(releaseReader)
    } catch {}
    releaseReader()
  }

  function observeStreamReceipt(parsed: ReturnType<typeof parseProviderStreamChunk>): void {
    markProviderReportedExecution(response, parsed.reportedExecution)
    if (parsed.usage) {
      observedUsage = { ...observedUsage, ...Object.fromEntries(Object.entries(parsed.usage).filter(([, value]) => value !== undefined)) } as MessageUsage
      if (wireProviderType === 'anthropic' && observedUsage.inputTokens !== undefined && observedUsage.outputTokens !== undefined) {
        // Anthropic reports cumulative output separately from the initial input/cache counts.
        observedUsage.totalTokens = observedUsage.inputTokens + observedUsage.outputTokens
      }
    }
  }

  async function completeStream(): Promise<void> {
    if (completionStarted) return
    completionStarted = true

    const finalParsed = parseProviderStreamChunk(buffer, wireProviderType, streamParseOptions)
    observeStreamReceipt(finalParsed)
    citationCollector?.addSse(buffer)
    buffer = ''
    if (finalParsed.text) {
      fullText += finalParsed.text
      const visibleText = textToolCallFilter.push(finalParsed.text)
      if (visibleText) {
        markProviderUsageFirstToken(response)
        input.onChunk(visibleText)
        throwIfProviderRuntimeAborted(input.controller.signal)
      }
    }
    const filterRemainder = textToolCallFilter.finish()
    if (filterRemainder) {
      markProviderUsageFirstToken(response)
      input.onChunk(filterRemainder)
      throwIfProviderRuntimeAborted(input.controller.signal)
    }
    providerTraces = dedupeTraces([...providerTraces, ...finalParsed.traces])
    providerToolCalls = mergeProviderToolCallParts([...providerToolCalls, ...(finalParsed.providerToolCalls ?? [])])
    providerReasoningContent += finalParsed.reasoningContent ?? ''
    providerResponseItems = mergeOpenAIResponseReplayItems([...providerResponseItems, ...(finalParsed.responseItems ?? [])])
    providerContentBlocks = mergeAnthropicReplayContentBlocks([...providerContentBlocks, ...(finalParsed.providerContentBlocks ?? [])])
    googleContentParts.push(...(finalParsed.googleContentParts ?? []))
    providerResponseId = finalParsed.responseId ?? providerResponseId
    providerStreamOutcome = mergeProviderStreamOutcome(providerStreamOutcome, finalParsed.streamOutcome)
    protocolTerminal = protocolTerminal || finalParsed.terminal === true
    for (const trace of finalParsed.traces) {
      input.onTrace?.(trace)
      throwIfProviderRuntimeAborted(input.controller.signal)
    }
    const structuredOutputText = providerStructuredOutputToolCallText(providerToolCalls, input.req.structuredOutput)
    const finalText = structuredOutputText ?? fullText
    const finalResult = withProviderTextToolCallFallback({
      text: finalText,
      traces: providerTraces,
      usage: observedUsage,
      responseId: providerResponseId,
      reportedExecution: successfulProviderUsageAttempts.get(response)?.reportedExecution,
      providerToolCalls: finalizeProviderToolCalls(filterProviderStructuredOutputToolCalls(providerToolCalls, input.req.structuredOutput)),
      ...(providerReasoningContent ? { reasoningContent: providerReasoningContent } : {}),
      ...(providerResponseItems.length ? { responseItems: providerResponseItems } : {}),
      ...(providerContentBlocks.length ? { providerContentBlocks: sanitizeAnthropicReplayContentBlocks(providerContentBlocks) } : {}),
      ...(googleContentParts.length ? { googleContentParts } : {}),
    }, finalText)
    const streamOutcome = finalParsed.malformedData
      ? { status: 'interrupted' as const, protocol: streamProtocol, reason: 'malformed_sse_data' }
      : finishProviderStream(streamProtocol, providerStreamOutcome, protocolTerminal)
    if (streamOutcome.status !== 'completed') throw new ProviderStreamLifecycleError(streamOutcome, finalResult)
    finalResult.streamOutcome = streamOutcome
    finalResult.citations = dedupeCitations([
      ...extractCitationsFromText(finalResult.text, input.req.retrievalSources),
      ...(citationCollector?.finish(finalResult.text) ?? []),
    ])
    const citations = finalResult.citations ?? []
    if (!hasDeliverableProviderOutput(finalResult)) {
      await recordSuccessfulProviderUsageAttempt(response, input, observedUsage, 'failed', 'empty_response')
      throwIfProviderRuntimeAborted(input.controller.signal)
      const fallbackHandled = await tryRuntimeFallback({
        req: input.req,
        status: response.status,
        responseText: '',
        emptyResponse: true,
        credentialGroupId: input.credentialGroupId,
        resolveRoute: input.resolveRoute,
        onChunk: input.onChunk,
        onDone: input.onDone,
        onError: input.onError,
        onCitations: input.onCitations,
        onTrace: input.onTrace,
        transport: input.transport,
        buildFallbackCandidates: input.buildFallbackCandidates,
        controller: input.controller,
        fallbackEffects: input.fallbackEffects,
      })
      completionDelivered = true
      if (!fallbackHandled) input.onError(emptyProviderResponseError(input.credentialGroupId))
      return
    }
    if (citations.length) {
      input.onCitations?.(citations)
      throwIfProviderRuntimeAborted(input.controller.signal)
    }
    await recordProviderRuntimeSuccess({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      latencyMs: Date.now() - startedAt,
      attemptStartedAtMs: successfulProviderUsageAttempts.get(response)?.startedAt,
    })
    await recordSuccessfulProviderUsageAttempt(response, input, observedUsage)
    throwIfProviderRuntimeAborted(input.controller.signal)
    void appendRuntimeLog('upstream.response', {
      conversationId: input.req.conversationId,
      providerId: input.req.provider.id,
      model: input.req.model,
      requestedModel: input.req.requestedModel,
      upstreamModel: input.req.model,
      transport: 'http_sse',
      usage: observedUsage,
      textLength: fullText.length,
    }, runtimeLogOptions(input.req))
    completionDelivered = true
    input.onDone(withCredentialGroup(finalResult, input.credentialGroupId))
  }

  function cancelReaderAfterTerminal(): void {
    const terminalReader = reader!
    const cancel = cancelReader

    const closed = terminalReader.closed
    if (!closed || typeof closed.then !== 'function') {
      cancel()
      return
    }

    let settled = false
    const cancelTimer = setExecutionTimeout(() => {
      if (settled) return
      settled = true
      cancel()
    }, TERMINAL_READER_CLOSE_GRACE_MS)
    void closed.then(
      () => {
        if (settled) return
        settled = true
        clearExecutionTimeout(cancelTimer)
        releaseReader()
      },
      () => {
        if (settled) return
        settled = true
        clearExecutionTimeout(cancelTimer)
        releaseReader()
      },
    )
  }

  async function readNextStreamPacket() {
    const awaitingChatUsage = streamProtocol === 'openai-chat'
      && providerStreamOutcome?.protocol === 'openai-chat'
      && (providerStreamOutcome.status === 'completed' || providerStreamOutcome.status === 'incomplete')
    if (awaitingChatUsage) {
      chatTrailerDeadline ??= Date.now() + CHAT_USAGE_TRAILER_GRACE_MS
      if (chatTrailerDeadline <= Date.now()) {
        chatTrailerExpired = true
        return { done: true as const, value: undefined }
      }
    }
    const read = reader!.read().catch((error: unknown) => {
      if (input.controller.signal.aborted) throw error
      throw new ProviderStreamLifecycleError({
        status: 'interrupted', protocol: streamProtocol, reason: 'transport_read_failed',
        message: error instanceof Error ? error.message : 'The response transport closed unexpectedly.',
      }, withProviderTextToolCallFallback({ text: fullText, traces: providerTraces, usage: observedUsage }, fullText))
    })
    if (!awaitingChatUsage) return read
    // A finish_reason permits completion, but allow a bounded window for usage.
    let timer: ReturnType<typeof setExecutionTimeout> | undefined
    try {
      return await Promise.race([read, new Promise<{ done: true; value: undefined }>((resolve) => {
        timer = setExecutionTimeout(() => {
          chatTrailerExpired = true
          resolve({ done: true, value: undefined })
        }, Math.max(0, chatTrailerDeadline! - Date.now()))
      })])
    } finally {
      if (timer !== undefined) clearExecutionTimeout(timer)
    }
  }

  async function readStream() {
    while (true) {
      const { done, value } = await readNextStreamPacket()
      throwIfProviderRuntimeAborted(input.controller.signal)
      if (value) {
        buffer += decoder.decode(value, { stream: !done })
        const { events, remainder } = splitSseBuffer(buffer)
        buffer = remainder
        for (const event of events) {
          throwIfProviderRuntimeAborted(input.controller.signal)
          const parsed = parseProviderStreamChunk(event, wireProviderType, streamParseOptions)
          observeStreamReceipt(parsed)
          if (parsed.text) {
            streamStarted = true
            fullText += parsed.text
            const visibleText = textToolCallFilter.push(parsed.text)
            if (visibleText) {
              markProviderUsageFirstToken(response)
              input.onChunk(visibleText)
              throwIfProviderRuntimeAborted(input.controller.signal)
            }
          }
          providerTraces = dedupeTraces([...providerTraces, ...parsed.traces])
          providerToolCalls = mergeProviderToolCallParts([...providerToolCalls, ...(parsed.providerToolCalls ?? [])])
          providerReasoningContent += parsed.reasoningContent ?? ''
          providerResponseItems = mergeOpenAIResponseReplayItems([...providerResponseItems, ...(parsed.responseItems ?? [])])
          providerContentBlocks = mergeAnthropicReplayContentBlocks([...providerContentBlocks, ...(parsed.providerContentBlocks ?? [])])
          googleContentParts.push(...(parsed.googleContentParts ?? []))
          providerResponseId = parsed.responseId ?? providerResponseId
          providerStreamOutcome = mergeProviderStreamOutcome(providerStreamOutcome, parsed.streamOutcome)
          protocolTerminal = protocolTerminal || parsed.terminal === true
          for (const trace of parsed.traces) {
            input.onTrace?.(trace)
            throwIfProviderRuntimeAborted(input.controller.signal)
          }
          if (parsed.usage) {
            const attempt = successfulProviderUsageAttempts.get(response)
            if (attempt) await settleHarnessProviderUsage(input.req, attempt.target, observedUsage, ++attempt.usageSequence, false)
            throwIfProviderRuntimeAborted(input.controller.signal)
          }
          citationCollector?.addSse(event)
          if (parsed.malformedData) {
            throw new ProviderStreamLifecycleError({
              status: 'interrupted', protocol: streamProtocol, reason: 'malformed_sse_data',
            }, { text: fullText, usage: observedUsage, traces: providerTraces, responseId: providerResponseId })
          }
          if (parsed.terminal) {
            // Bytes after the protocol terminal cannot extend this response.
            buffer = ''
            try {
              await completeStream()
            } finally {
              cancelReaderAfterTerminal()
            }
            return
          }
        }
      }
      if (done) {
        buffer += decoder.decode()
        try {
          await completeStream()
        } finally {
          if (chatTrailerExpired) cancelReader()
        }
        return
      }
    }
  }

  // The transport preserves caller abort after headers. Also explicitly
  // cancel the acquired reader on caller abort, including a pending read that
  // may never receive another token. Keep normal terminal EOF's native close
  // grace period; cancellation/error cleanup must not depend on terminal data.
  input.controller.signal.addEventListener('abort', cancelReader, { once: true })
  try {
    if (input.controller.signal.aborted) cancelReader()
    input.onTrace?.(createStreamModeTrace('reader', st('providerTrace.streamReader')))
    throwIfProviderRuntimeAborted(input.controller.signal)
    await readStream()
  } catch (error) {
    if (error instanceof ProviderExecutionTargetObserverError) throw error
    if (input.controller.signal.aborted) {
      await recordSuccessfulProviderUsageAttempt(response, input, observedUsage, 'cancelled', 'cancelled')
      throwProviderRuntimeCancellation(input.controller.signal, error)
    }
    await recordSuccessfulProviderUsageAttempt(
      response,
      input,
      observedUsage,
      error instanceof ProviderStreamLifecycleError && error.streamOutcome.status === 'incomplete' ? 'partial' : 'failed',
      error instanceof ProviderStreamLifecycleError ? error.streamOutcome.reason : error instanceof Error ? error.name : 'stream_failed',
    )
    // An in-band error may follow partial output/protocol state. Persist the
    // capacity pause instead of treating it as empty output and replaying a turn.
    if (error instanceof ProviderContextCapacityError) throw error
    // Token caps and safety stops are recoverable partial outcomes, not an
    // unhealthy supplier or permission to replay a possibly executed tool.
    if (error instanceof ProviderStreamLifecycleError && error.streamOutcome.status === 'incomplete') throw error
    void recordProviderRuntimeFailure({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      error,
      ...(error instanceof ProviderStreamLifecycleError ? {
        status: error.status, errorCode: error.code,
        networkError: error.streamOutcome.status === 'interrupted',
      } : {}),
      streamStarted,
      latencyMs: Date.now() - startedAt,
    })
    throw error
  } finally {
    input.controller.signal.removeEventListener('abort', cancelReader)
    if (!completionDelivered) cancelReader()
    else if (!protocolTerminal) releaseReader()
  }
  } finally {
    // Covers body-read/parse failures, callback throws, and abort after parse.
    // Normal settlement removes the entry; this cannot bill the same event twice.
    await recordSuccessfulProviderUsageAttempt(response, input, observedUsage,
      input.controller.signal.aborted ? 'cancelled' : 'failed', 'consumer_stopped')
  }
}

async function tryRemoteCompactLocalFallback(input: HttpSseExecutionInput & {
  status: number
  responseText: string
  startedAt: number
}): Promise<boolean> {
  throwIfProviderRuntimeAborted(input.controller.signal)
  if (!shouldUseRemoteCompactLocalFallback(input.req, input.status, input.responseText)) return false
  const fallback = input.req.remoteCompactFallback!
  const fallbackReason = `remote_compact_http_${input.status}`
  const classification = await recordProviderRuntimeFailure({
    req: input.req,
    credentialGroupId: input.credentialGroupId,
    status: input.status,
    responseText: input.responseText,
    latencyMs: Date.now() - input.startedAt,
  })
  throwIfProviderRuntimeAborted(input.controller.signal)
  recordRuntimeSessionAffinityInvalidation({
    req: input.req,
    credentialGroupId: input.credentialGroupId,
    status: input.status,
    responseText: input.responseText,
    classification,
  })
  const fallbackReq: ProviderRuntimeChatRequest = {
    ...input.req,
    messages: fallback.messages,
    contextPrompt: fallback.contextPrompt,
    remoteCompactEligible: false,
    remoteCompactFallback: undefined,
    previousResponseId: undefined,
  }
  input.onTrace?.(createStreamModeTrace('fallback', 'Remote compact failed; local structured compression fallback is running.'))
  const compactUsageLogData = {
    conversationId: input.req.conversationId,
    providerId: input.req.provider.id,
    model: input.req.model,
    requestedModel: input.req.requestedModel,
    upstreamModel: input.req.model,
    status: 'fallback_local',
    upstreamStatus: input.status,
    failureCode: fallbackReason,
    fallbackLocal: true,
    fallbackTrace: fallback.trace,
  }
  void emitRuntimeEvent({
    event: 'context.compact.completed',
    conversationId: input.req.conversationId,
    providerId: input.req.provider.id,
    credentialGroupId: input.credentialGroupId,
    model: input.req.model,
    data: compactUsageLogData,
    legacyEvent: 'compact.usage',
    legacyData: compactUsageLogData,
    options: runtimeLogOptions(input.req),
  })
  const fallbackPreparedRequest = prepareHttpJsonRequest({
    provider: fallbackReq.provider,
    model: fallbackReq.model,
    url: input.url,
    headers: input.headers,
    body: prepareFinalProviderRequestCapacity({ req: fallbackReq,
      body: optimizeRouteBody(input.resolveRoute(fallbackReq).body, fallbackReq),
      signal: input.controller.signal, onTrace: input.onTrace }).body,
  })
  await executeHttpSseChat({
    ...input,
    req: fallbackReq,
    url: fallbackPreparedRequest.url,
    headers: fallbackPreparedRequest.headers,
    body: fallbackPreparedRequest.body,
    initialAttemptReason: 'fallback',
    onDone: (result) => input.onDone({
      ...result,
      remoteCompactFallbackUsed: true,
      remoteCompactFallbackReason: fallbackReason,
    }),
  })
  return true
}

function shouldUseRemoteCompactLocalFallback(req: ProviderRuntimeChatRequest, status: number, responseText: string): boolean {
  if (!req.remoteCompactEligible || !req.remoteCompactFallback) return false
  if (!providerCapacityCompressionAllowed(req)) return false
  if (![400, 404, 409, 413, 422].includes(status)) return false
  const text = responseText.toLowerCase()
  if (!text.trim()) return status === 400 || status === 413 || status === 422
  return /compact|compaction|context_management|previous_response_id|context[_ -]?length|context window|maximum context|unsupported.*context|unknown parameter/.test(text)
}

/**
 * A retry may select a different model or provider than the original request.
 * Native compaction is route- and identity-bound, so the original eligibility
 * bit must not leak into that request. Only optional native compaction can
 * fall back to the prepared bounded local transcript on a new route.
 */
function normalizeRemoteCompactRoute(
  req: ProviderRuntimeChatRequest,
  localFallback: ProviderRuntimeChatRequest['remoteCompactFallback'] | undefined,
  routeChanged = false,
): ProviderRuntimeChatRequest {
  if (req.remoteCompactEligible !== true) return req
  const nativeEligible = resolveProviderContextManagement({
    provider: req.provider,
    settings: req.settings,
    usesOpenAIResponses: usesOpenAIResponses(req),
  }).nativeSupported
  if (nativeEligible && !routeChanged) return req
  if (req.settings?.remoteCompactMode === 'required') throw new ProviderContextCapacityError('context_capacity')
  const admittedFallback = providerCapacityCompressionAllowed(req) ? localFallback : undefined
  // Route changes may use the prepared local transcript, but disabling that
  // transcript is not permission to detach its opaque continuation identity.
  if (localFallback && !admittedFallback) throw new ProviderContextCapacityError('context_capacity')
  return {
    ...req,
    ...(admittedFallback
      ? {
          messages: admittedFallback.messages,
          contextPrompt: admittedFallback.contextPrompt,
        }
      : {}),
    remoteCompactEligible: false,
    remoteCompactFallback: undefined,
    previousResponseId: undefined,
  }
}

function resolveStreamProviderCitationSource(provider: AIProvider, providerType: ProviderType): ProviderCitationSource | undefined {
  if (!providerCompatibilityCapabilityCanBeSentForProvider(provider, 'citations')) return undefined
  if (providerType === 'openai-compatible' && isPerplexityProvider(provider)) return 'perplexity'
  if (providerType === 'anthropic' || providerType === 'google' || providerType === 'xiaomi-mimo') return providerType
  return undefined
}

export async function fetchChatStreamWithRetry(input: FetchChatStreamWithRetryInput): Promise<Response> {
  const callerRequest = input.req
  input = { ...input, req: snapshotProviderRuntimeRequest(input.req), headers: snapshotPlainData(input.headers) }
  const checkDeploymentFeedbackScope = captureProviderModelDeploymentFeedbackScope()
  throwIfProviderRetryAborted(input.controller.signal)
  const timeoutMs = resolveProviderRequestTimeoutMs(input.req, CHAT_REQUEST_TIMEOUT_MS)
  const maxRetries = resolveProviderMaxRetries(input.req)
  const connectionCircuitKey = providerCircuitKey(input.req)
  const rateLimitCircuitKey = providerCircuitKey(input.req, 'rate_limit')
  assertProviderCircuitClosed(input.req, connectionCircuitKey)
  assertProviderCircuitClosed(input.req, rateLimitCircuitKey)
  let body = input.body
  let url = input.url
  let headers = input.headers
  let rectifiedRequest = false
  let mimoThinkingRectified = false
  let mimoWebSearchRectified = false
  let openAICompatibleMinimalRectification: Pick<OpenAICompatibleRequestRectificationResult, 'kind' | 'failedFields' | 'removedFields' | 'retainedFields'> | undefined
  let retryCount = 0
  let wireAttempt = 0
  let nextAttemptReason: ProviderUsageAttemptReason = input.initialAttemptReason ?? 'initial'
  let retryAfterObservation: ReturnType<typeof trackProviderRetryAfter> | undefined

  while (true) {
    const attempt = wireAttempt
    wireAttempt += 1
    const attemptReason = nextAttemptReason
    nextAttemptReason = 'retry'
    const attemptStartedAt = Date.now()
    // Keep the usage ordinal cumulative across wire attempts. Rectification is
    // a retry-like wire attempt even though it does not consume maxRetries.
    const retryCountAtAttempt = attemptReason === 'rectification'
      ? Math.max(1, attempt)
      : attemptReason === 'retry'
        ? retryCount
        : 0
    let attemptObserved = false
    let receivedStatusCode: number | undefined
    let observedRetryAfter: (ProviderHttpRetryAfter & { status: 429 | 503 }) | undefined
    let inlineRetryAfterWrite: Promise<unknown> | undefined
    const prepared = prepareCapacityRecoveryHttpRequest({ ...input, url, headers, body })
    body = prepared.body
    url = prepared.url
    headers = prepared.headers
    // An attribution/durability failure is not a provider failure and cannot be retried.
    // The same fence also rejects altered retry bodies and non-initial fallback paths.
    const target = await reportRuntimeExecutionTarget(input.req, input.controller.signal, input.credentialGroupId, body,
      input.initialAttemptReason === undefined || input.initialAttemptReason === 'initial')
    let wireStarted = false
    try {
      assertAttemptDispatchCurrent(target, input.controller.signal)
      throwIfProviderRetryAborted(input.controller.signal)
      retryAfterObservation = trackProviderRetryAfter(providerRetryAfterRoute(target))
      bindProviderRuntimeHealthEndpoint(input.req, retryAfterObservation.endpointIsCurrent)
      // The caller records terminal response health after this function returns the headers.
      bindProviderRuntimeHealthEndpoint(callerRequest, retryAfterObservation.endpointIsCurrent)
      wireStarted = true
      const pendingResponse = input.transport.requestStream(url, {
        method: 'POST',
        headers,
        body,
        signal: input.controller.signal,
      }, timeoutMs)
      notifyProviderRequestDispatched(input.req)
      const response = await pendingResponse
      receivedStatusCode = response.status
      const receivedAtMs = Date.now()
      const retryAfterMs = response.ok ? undefined : parseProviderRetryAfterMs(response.headers.get('retry-after'), receivedAtMs)
      observedRetryAfter = publishProviderRetryAfter(response.status, receivedAtMs, retryAfterMs, retryAfterObservation)
      throwIfProviderRetryAborted(input.controller.signal)

      if (response.ok) {
        successfulProviderUsageAttempts.set(response, {
          target,
          usageSequence: 0,
          startedAt: attemptStartedAt,
          attempt,
          reason: attemptReason,
          retryCount: retryCountAtAttempt,
        })
        if (retryAfterObservation.endpointIsCurrent()) recordProviderCircuitSuccess(connectionCircuitKey, input.controller.signal)
        if (hasProviderCircuitState(rateLimitCircuitKey)) {
          await writeCurrentCredentialRateLimit(() => {
            if (retryAfterObservation?.endpointIsCurrent()) recordProviderCircuitSuccess(rateLimitCircuitKey, input.controller.signal, attemptStartedAt)
          })
        }
        if (openAICompatibleMinimalRectification) {
          void appendRuntimeLog('request.rectification', {
            conversationId: input.req.conversationId,
            providerId: input.req.provider.id,
            model: input.req.model,
            kind: openAICompatibleMinimalRectification.kind,
            failedFields: openAICompatibleMinimalRectification.failedFields,
            removedFields: openAICompatibleMinimalRectification.removedFields,
            retainedFields: openAICompatibleMinimalRectification.retainedFields,
            result: 'success',
            attempt: retryCount,
          }, runtimeLogOptions(input.req))
        }
        return response
      }

      const retryClassification = classifyProviderHealthCheckError({ status: response.status })
      // A long rate-limit or maintenance delay belongs to the cooldown/fallback path.
      const shouldRetryResponse = retryClassification.retryable && retryCount < maxRetries
        && (observedRetryAfter === undefined || observedRetryAfter.delayMs <= MAX_INLINE_RETRY_AFTER_MS)
      if (observedRetryAfter && observedRetryAfter.delayMs > 0) {
        if (shouldRetryResponse) {
          // Inline retry discards the body, which makes this the only failure write.
          inlineRetryAfterWrite = recordRetryAfter(observedRetryAfter)
        } else {
          await recordProviderRuntimeRetryAfter({ ...observedRetryAfter, req: input.req, credentialGroupId: input.credentialGroupId })
        }
      }
      await observeFailedProviderUsageAttempt(input, {
        target,
        startedAt: attemptStartedAt,
        attempt,
        reason: attemptReason,
        retryCount: retryCountAtAttempt,
        statusCode: response.status,
      })
      attemptObserved = true

      const capacityErrorText = [400, 409, 413, 422].includes(response.status)
        ? await readRuntimeProviderResponseText(response, input) : undefined
      throwIfProviderRetryAborted(input.controller.signal)
      if (capacityErrorText !== undefined) {
        await observeProviderModelDeploymentFailure(input.req, response.status, capacityErrorText, checkDeploymentFeedbackScope)
        throwIfProviderRetryAborted(input.controller.signal)
        // A numeric cap rejection does not establish that the parameter is unsupported or safe to remove.
        if (reportedModelDeploymentLimits(response.status, capacityErrorText)?.maxOutputTokens !== undefined) {
          input.req.onExecutionFailure?.('max_tokens_exceeded')
          throw new ProviderContextCapacityError('max_tokens_exceeded')
        }
      }
      if (capacityErrorText !== undefined && isProviderContextOverflow(response.status, capacityErrorText)) {
        const recovered = prepareCapacityRecoveryHttpRequest({ ...input, url, headers, body }, 'server_overflow')
        body = recovered.body
        url = recovered.url
        headers = recovered.headers
        // A separate one-shot body rectification, never the generic retry loop.
        nextAttemptReason = 'rectification'
        continue
      }
      input.req.onExecutionFailure?.(classifyHttpStatus(response.status, '', input.req.model, input.req.provider))

      const failureCircuitKey = retryClassification.kind === 'rate_limit' ? rateLimitCircuitKey : connectionCircuitKey
      if (observedRetryAfter) {
        // A rate-limit or maintenance response is not a request to rectify the payload.
        // Hand a terminal response to the same body/health path for every HTTP protocol.
        if (!shouldRetryResponse) {
          await recordCircuitFailure(failureCircuitKey)
          terminalProviderRetryAfter.set(response, observedRetryAfter)
          return response
        }
        void response.body?.cancel?.().catch(() => undefined)
        await inlineRetryAfterWrite
        throwIfProviderRetryAborted(input.controller.signal)
        logProviderRetryAttempt(input.req, retryCount + 1, maxRetries, { status: response.status })
        retryCount += 1
        await delayProviderRetry(providerRetryDelayWithHint(retryCount - 1, observedRetryAfter.receivedAtMs + observedRetryAfter.delayMs - Date.now()), input.controller.signal)
        continue
      }
      if (isAnthropicWireRequest(input.req)) {
        const errorText = capacityErrorText ?? await readRuntimeProviderResponseText(response, input)
        throwIfProviderRetryAborted(input.controller.signal)
        const rectified = rectifyAnthropicRequestBody({ req: input.req, body, errorText, rectified: rectifiedRequest })
        if (rectified) {
          body = JSON.stringify(rectified.body)
          rectifiedRequest = true
          input.onTrace?.(createProviderTrace('system', getWireProviderType(input.req.provider), st('providerTrace.requestRectified'), describeRequestRectification(rectified.kind), 'done', `rectify-${rectified.kind}`, { rectificationKind: rectified.kind }))
          void appendRuntimeLog('request.rectification', {
            conversationId: input.req.conversationId,
            providerId: input.req.provider.id,
            model: input.req.model,
            kind: rectified.kind,
            attempt: retryCount,
          }, runtimeLogOptions(input.req))
          nextAttemptReason = 'rectification'
          continue
        }
        if (shouldRetryResponse) {
          logProviderRetryAttempt(input.req, retryCount + 1, maxRetries, { status: response.status })
          retryCount += 1
          await delayProviderRetry(providerRetryDelayWithHint(retryCount - 1, retryAfterMs ?? 0), input.controller.signal)
          continue
        }
        if (retryClassification.retryable) await recordCircuitFailure(failureCircuitKey)
        return new Response(errorText, { status: response.status, statusText: response.statusText, headers: response.headers })
      }

      if (input.req.provider.type === 'xiaomi-mimo' && input.req.provider.wireProtocol !== 'anthropic-compatible' && response.status === 400) {
        const errorText = capacityErrorText ?? await readRuntimeProviderResponseText(response, input)
        throwIfProviderRetryAborted(input.controller.signal)
        const rectified = rectifyXiaomiMimoThinkingRequestBody({
          req: input.req,
          body,
          status: response.status,
          errorText,
          rectified: mimoThinkingRectified,
        }) ?? rectifyXiaomiMimoWebSearchRequestBody({
          req: input.req,
          body,
          status: response.status,
          errorText,
          rectified: mimoWebSearchRectified,
        })
        if (rectified) {
          body = JSON.stringify(rectified.body)
          if (rectified.kind === 'xiaomi_mimo_thinking_disabled') mimoThinkingRectified = true
          if (rectified.kind === 'xiaomi_mimo_web_search_removed') mimoWebSearchRectified = true
          input.onTrace?.(createProviderTrace('system', getWireProviderType(input.req.provider), st('providerTrace.requestRectified'), describeRequestRectification(rectified.kind), 'done', `rectify-${rectified.kind}`, { rectificationKind: rectified.kind }))
          void appendRuntimeLog('request.rectification', {
            conversationId: input.req.conversationId,
            providerId: input.req.provider.id,
            model: input.req.model,
            kind: rectified.kind,
            attempt: retryCount,
          }, runtimeLogOptions(input.req))
          nextAttemptReason = 'rectification'
          continue
        }
        if (!shouldRetryResponse) {
          if (retryClassification.retryable) await recordCircuitFailure(failureCircuitKey)
          return new Response(errorText, { status: response.status, statusText: response.statusText, headers: response.headers })
        }
      }

      if (input.req.provider.type === 'openai-compatible' && input.req.provider.wireProtocol !== 'anthropic-compatible' && (response.status === 400 || response.status === 422)) {
        const errorText = capacityErrorText ?? await readRuntimeProviderResponseText(response, input)
        throwIfProviderRetryAborted(input.controller.signal)
        const rectified = rectifyOpenAICompatibleRequestBody({
          req: input.req,
          body,
          status: response.status,
          errorText,
          rectified: openAICompatibleMinimalRectification !== undefined,
        })
        if (rectified) {
          body = JSON.stringify(rectified.body)
          openAICompatibleMinimalRectification = {
            kind: rectified.kind,
            failedFields: rectified.failedFields,
            removedFields: rectified.removedFields,
            retainedFields: rectified.retainedFields,
          }
          input.onTrace?.(createProviderTrace('system', getWireProviderType(input.req.provider), st('providerTrace.requestRectified'), describeRequestRectification(rectified.kind), 'done', `rectify-${rectified.kind}`, {
            rectificationKind: rectified.kind,
            failedFields: rectified.failedFields,
            removedFields: rectified.removedFields,
            retainedFields: rectified.retainedFields,
          }))
          void appendRuntimeLog('request.rectification', {
            conversationId: input.req.conversationId,
            providerId: input.req.provider.id,
            model: input.req.model,
            kind: rectified.kind,
            failedFields: rectified.failedFields,
            removedFields: rectified.removedFields,
            retainedFields: rectified.retainedFields,
            result: 'retrying',
            attempt: retryCount,
          }, runtimeLogOptions(input.req))
          nextAttemptReason = 'rectification'
          continue
        }
        if (openAICompatibleMinimalRectification) {
          void appendRuntimeLog('request.rectification', {
            conversationId: input.req.conversationId,
            providerId: input.req.provider.id,
            model: input.req.model,
            kind: openAICompatibleMinimalRectification.kind,
            failedFields: openAICompatibleMinimalRectification.failedFields,
            removedFields: openAICompatibleMinimalRectification.removedFields,
            retainedFields: openAICompatibleMinimalRectification.retainedFields,
            result: 'failed',
            status: response.status,
            attempt: retryCount,
          }, runtimeLogOptions(input.req))
          if (retryClassification.retryable) await recordCircuitFailure(failureCircuitKey)
          return new Response(errorText, { status: response.status, statusText: response.statusText, headers: response.headers })
        }
        if (!shouldRetryResponse) {
          if (retryClassification.retryable) await recordCircuitFailure(failureCircuitKey)
          return new Response(errorText, { status: response.status, statusText: response.statusText, headers: response.headers })
        }
      }

      if (!shouldRetryResponse) {
        if (retryClassification.retryable) await recordCircuitFailure(failureCircuitKey)
        return capacityErrorText === undefined ? response
          : new Response(capacityErrorText, { status: response.status, statusText: response.statusText, headers: response.headers })
      }
      logProviderRetryAttempt(input.req, retryCount + 1, maxRetries, { status: response.status })
      retryCount += 1
      await delayProviderRetry(providerRetryDelayWithHint(retryCount - 1, retryAfterMs ?? 0), input.controller.signal)
    } catch (error) {
      if (!wireStarted) {
        await settleHarnessProviderUsage(input.req, target, undefined, 0, true)
        throw error
      }
      if (error instanceof ProviderExecutionTargetObserverError || error instanceof ProviderContextCapacityError) throw error
      if (isProviderRetryCancellation(input.controller.signal)) {
        // Honor received deadlines even if the separate budget receipt cannot be written.
        const retryAfterWrite = observedRetryAfter && (inlineRetryAfterWrite ?? recordRetryAfter(observedRetryAfter))
        try {
          if (!attemptObserved) {
            await observeFailedProviderUsageAttempt(input, {
              target,
              startedAt: attemptStartedAt,
              attempt,
              reason: attemptReason,
              retryCount: retryCountAtAttempt,
              statusCode: receivedStatusCode,
              cancellationSignal: input.controller.signal,
            })
          }
        } finally {
          await retryAfterWrite
        }
        throwProviderRuntimeCancellation(input.controller.signal, error)
      }
      if (!attemptObserved) {
        await observeFailedProviderUsageAttempt(input, {
          target,
          startedAt: attemptStartedAt,
          attempt,
          reason: attemptReason,
          retryCount: retryCountAtAttempt,
          errorCode: error instanceof Error ? error.name : 'request_failed',
        })
      }
      const retryClassification = classifyProviderHealthCheckError(providerHealthCheckErrorInput(error))
      if (!retryClassification.retryable || retryCount >= maxRetries) {
        if (retryClassification.retryable) {
          const failureCircuitKey = retryClassification.kind === 'rate_limit' ? rateLimitCircuitKey : connectionCircuitKey
          await recordCircuitFailure(failureCircuitKey)
        }
        throw error
      }
      logProviderRetryAttempt(input.req, retryCount + 1, maxRetries, { error: error instanceof Error ? error.message : 'request_failed' })
      retryCount += 1
      await delayProviderRetry(providerRetryDelayMs(retryCount - 1), input.controller.signal)
    } finally {
      retryAfterObservation?.release()
      retryAfterObservation = undefined
    }
  }

  function recordRetryAfter(hint: ProviderHttpRetryAfter & { status: 429 | 503 }) {
    return recordProviderRuntimeFailure({ req: input.req, credentialGroupId: input.credentialGroupId,
      status: hint.status, nowMs: hint.receivedAtMs, retryAfterMs: hint.delayMs }).catch(() => undefined)
  }

  async function recordCircuitFailure(key: string) {
    const write = () => {
      if (retryAfterObservation?.endpointIsCurrent()) recordProviderCircuitFailure(input.req, key, input.controller.signal)
    }
    if (key === rateLimitCircuitKey) await writeCurrentCredentialRateLimit(write)
    else write()
  }

  async function writeCurrentCredentialRateLimit(write: () => void) {
    if (!input.req.provider.apiKeySource || input.controller.signal.aborted) { write(); return }
    try {
      const { runIfProviderCredentialCurrent } = await import('./secureCredentialStorage')
      await runIfProviderCredentialCurrent(input.req.provider, write)
    } catch {
      // Credential-state reads are best effort after a wire result is available.
    }
  }
}

function prepareCapacityRecoveryHttpRequest(
  input: Pick<FetchChatStreamWithRetryInput, 'req' | 'url' | 'headers' | 'body' | 'controller' | 'onTrace'>,
  trigger?: 'server_overflow',
) {
  const admitted = prepareFinalProviderRequestCapacity({ req: input.req, body: input.body,
    signal: input.controller.signal, onTrace: input.onTrace, trigger })
  // Signed transports must sign the changed body, not reuse its old signature.
  return admitted.compressed ? prepareHttpJsonRequest({ provider: input.req.provider, model: input.req.model,
    url: input.url, headers: input.headers, body: admitted.body })
    : { url: input.url, headers: input.headers, body: input.body }
}

function providerHealthCheckErrorInput(error: unknown): {
  errorName?: string
  errorCode?: string
  errorMessage?: string
} {
  if (!error || typeof error !== 'object') {
    return { errorMessage: typeof error === 'string' ? error : undefined }
  }
  const record = error as { name?: unknown; code?: unknown; message?: unknown }
  return {
    errorName: typeof record.name === 'string' ? record.name : undefined,
    errorCode: typeof record.code === 'string' ? record.code : undefined,
    errorMessage: typeof record.message === 'string' ? record.message : undefined,
  }
}

const MAX_INLINE_RETRY_AFTER_MS = 30_000

function providerRetryDelayWithHint(attempt: number, retryAfterMs: number): number {
  return Math.max(
    providerRetryDelayMs(attempt),
    Math.min(MAX_INLINE_RETRY_AFTER_MS, retryAfterMs),
  )
}

function publishProviderRetryAfter(
  status: number, receivedAtMs: number, delayMs: number | undefined,
  tracker: ReturnType<typeof trackProviderRetryAfter>,
): (ProviderHttpRetryAfter & { status: 429 | 503 }) | undefined {
  if ((status !== 429 && status !== 503) || delayMs === undefined) return undefined
  if (delayMs > 0) tracker.observe(status, receivedAtMs, delayMs)
  return { status, receivedAtMs, delayMs }
}

function readPrimaryProviderHttpFailure(
  response: Response,
  input: Pick<HttpSseExecutionInput, 'req' | 'controller' | 'credentialGroupId' | 'transport'>,
) {
  return readProviderHttpFailure(response, input, terminalProviderRetryAfter.get(response), (retryAfter, responseText) =>
    recordProviderRuntimeFailure({
      req: input.req, credentialGroupId: input.credentialGroupId, status: response.status, responseText,
      nowMs: retryAfter.receivedAtMs, retryAfterMs: retryAfter.delayMs,
    }))
}

function readRuntimeProviderResponseText(
  response: Response,
  input: Pick<HttpSseExecutionInput, 'controller' | 'transport'>,
): Promise<string> {
  return readProviderResponseTextWithAbort(() => input.transport.readResponseText(response), input.controller.signal)
}

async function readProviderHttpFailure<Value>(
  response: Response,
  input: Pick<HttpSseExecutionInput, 'controller' | 'transport'>,
  retryAfter: ProviderHttpRetryAfter | undefined,
  persist: (retryAfter: ProviderHttpRetryAfter, responseText: string) => Promise<Value>,
): Promise<{ responseText: string; recorded?: Value }> {
  const { signal } = input.controller
  if (!retryAfter) return { responseText: await readRuntimeProviderResponseText(response, input) }
  let write: Promise<Value> | undefined
  const record = (responseText = '') => write ??= Promise.resolve().then(() => persist(retryAfter, responseText))
  try {
    const responseText = await readRuntimeProviderResponseText(response, input)
    throwIfProviderRetryAborted(signal)
    return { responseText, recorded: await record(responseText) }
  } catch (error) {
    // The headers are still valid evidence if we never receive the body.
    await record().catch(() => undefined)
    throwIfProviderRetryAborted(signal)
    throw error
  }
}

async function observeFailedProviderUsageAttempt(
  input: Pick<FetchChatStreamWithRetryInput, 'req' | 'credentialGroupId' | 'stream'>,
  attempt: {
    target: ProviderExecutionTarget
    startedAt: number
    attempt: number
    reason: ProviderUsageAttemptReason
    retryCount?: number
    statusCode?: number
    errorCode?: string
    status?: 'partial' | 'failed'
    usage?: MessageUsage
    reportedExecution?: Parameters<ProviderRuntimeDoneCallback>[0]['reportedExecution']
    cancellationSignal?: AbortSignal
  },
  attribution?: Pick<ProviderUsageAttemptInput, 'originalProviderId' | 'originalModel' | 'failoverCount'>,
): Promise<void> {
  let budgetSettled = false
  try {
    await settleHarnessProviderUsage(input.req, attempt.target, attempt.usage, 0, true)
    budgetSettled = true
  } finally {
    // A failed budget write does not erase the attempt or its HTTP status.
    const cancelled = budgetSettled && attempt.cancellationSignal?.aborted
    void recordProviderUsageAttempt({
      provider: input.req.provider,
      ...attribution,
      credentialGroupId: input.credentialGroupId,
      requestedModel: input.req.requestedModel,
      upstreamModel: input.req.model,
      operationSource: providerUsageOperationSource(input.req),
      status: !budgetSettled ? 'failed' : cancelled ? 'cancelled' : attempt.status ?? (attempt.statusCode === 429 ? 'limited' : 'failed'),
      ...(attempt.statusCode === undefined ? {} : { statusCode: attempt.statusCode }),
      errorCode: !budgetSettled ? BUDGET_SETTLEMENT_FAILED : cancelled ? 'cancelled'
        : attempt.errorCode ?? (attempt.statusCode === undefined ? 'network_error' : `http_${attempt.statusCode}`),
      isStreaming: input.stream,
      startedAt: attempt.startedAt,
      attempt: attempt.attempt,
      attemptReason: attempt.reason,
      retryCount: attempt.retryCount,
      attemptIdentity: attempt.target.attemptId,
      ...(attempt.usage ? { usage: attempt.usage } : {}),
      ...(attempt.reportedExecution ? { reportedExecution: attempt.reportedExecution } : {}),
      ...(input.req.usageContext?.execution ? { execution: input.req.usageContext.execution } : {}),
      ...(input.req.usageContext?.correlationId ? { correlationId: input.req.usageContext.correlationId } : {}),
      ...(input.req.conversationId ? { conversationId: input.req.conversationId } : {}),
      ...(input.req.usageContext?.runId ? { runId: input.req.usageContext.runId } : {}),
    })
  }
}

async function recordSuccessfulProviderUsageAttempt(
  response: Response,
  input: Pick<HttpSseExecutionInput, 'req' | 'credentialGroupId' | 'stream' | 'controller'>,
  usage: MessageUsage | undefined,
  status: 'success' | 'partial' | 'failed' | 'cancelled' = 'success',
  errorCode?: string,
): Promise<void> {
  const attempt = successfulProviderUsageAttempts.get(response)
  if (!attempt) return
  successfulProviderUsageAttempts.delete(response)
  let budgetSettled = false
  try {
    await settleHarnessProviderUsage(input.req, attempt.target, usage, ++attempt.usageSequence, true)
    budgetSettled = true
  } finally {
    // The wire measurement is still valid when the separate budget write fails.
    if (!budgetSettled) {
      status = 'failed'
      errorCode = BUDGET_SETTLEMENT_FAILED
    } else if (input.controller.signal.aborted) {
      status = 'cancelled'
      errorCode = 'cancelled'
    }
    void recordProviderUsageAttempt({
      provider: input.req.provider,
      credentialGroupId: input.credentialGroupId,
      requestedModel: input.req.requestedModel,
      upstreamModel: input.req.model,
      operationSource: providerUsageOperationSource(input.req),
      status,
      statusCode: response.status,
      ...(errorCode ? { errorCode } : {}),
      isStreaming: input.stream,
      startedAt: attempt.startedAt,
      completedAt: Date.now(),
      ...(attempt.firstTokenAt === undefined ? {} : { firstTokenAt: attempt.firstTokenAt }),
      attempt: attempt.attempt,
      attemptReason: attempt.reason,
      retryCount: attempt.retryCount,
      attemptIdentity: attempt.target.attemptId,
      ...(attempt.reportedExecution ? { reportedExecution: attempt.reportedExecution } : {}),
      ...(input.req.usageContext?.execution ? { execution: input.req.usageContext.execution } : {}),
      ...(input.req.usageContext?.correlationId ? { correlationId: input.req.usageContext.correlationId } : {}),
      ...(input.req.conversationId ? { conversationId: input.req.conversationId } : {}),
      ...(input.req.usageContext?.runId ? { runId: input.req.usageContext.runId } : {}),
      ...(usage ? { usage } : {}),
    })
  }
}

async function settleHarnessProviderUsage(req: ProviderRuntimeChatRequest, target: ProviderExecutionTarget,
  usage: MessageUsage | undefined, sequence: number, settled: boolean, releaseText = true): Promise<void> {
  try {
    if (!req.onExecutionTarget) return
    await assistantRunBudgetStore.settle({ attemptId: target.attemptId, sequence, settled, usage,
      complete: settled && usage?.source === 'provider' && usage.inputTokens !== undefined && usage.outputTokens !== undefined })
    if (settled && usage?.source === 'provider' && usage.inputTokens !== undefined && usage.outputTokens !== undefined
      && target.tokenEstimate?.calibrationKey && target.tokenEstimate.rawInputTokens !== undefined) {
      providerTokenCalibration.observe({ key: target.tokenEstimate.calibrationKey, attemptId: target.attemptId,
        rawInputTokens: target.tokenEstimate.rawInputTokens, actualInputTokens: usage.inputTokens })
    }
  } catch (error) {
    // A failed receipt cannot be repaired by dispatching another paid request.
    throw new ProviderExecutionTargetObserverError(error)
  } finally {
    if (settled && releaseText) releaseAttemptText(target)
  }
}

function markProviderUsageFirstToken(response: Response): void {
  const attempt = successfulProviderUsageAttempts.get(response)
  if (attempt && attempt.firstTokenAt === undefined) attempt.firstTokenAt = Date.now()
}

function markProviderReportedExecution(
  response: Response,
  report: Parameters<ProviderRuntimeDoneCallback>[0]['reportedExecution'],
): void {
  const attempt = successfulProviderUsageAttempts.get(response)
  if (attempt && report) attempt.reportedExecution = report
}

function providerUsageOperationSource(req: ProviderRuntimeChatRequest) {
  return req.usageContext?.source ?? (req.conversationId ? 'chat' : 'other')
}

const OPENAI_COMPATIBLE_MINIMAL_CHAT_KEYS = new Set(['model', 'messages', 'stream'])
const OPENAI_COMPATIBLE_PARAMETER_ERROR_FIELDS = [
  'tools',
  'tool_choice',
  'response_format',
  'reasoning',
  'reasoning_effort',
  'thinking',
  'enable_thinking',
  'thinking_budget',
  'reasoning_split',
  'stream_options',
  'parallel_tool_calls',
  'max_tokens',
  'max_completion_tokens',
  'temperature',
  'top_p',
  'top_k',
  'topK',
  'messages',
  'content',
]

export function rectifyOpenAICompatibleRequestBody(input: OpenAICompatibleRequestRectificationInput): OpenAICompatibleRequestRectificationResult | undefined {
  if (input.req.provider.type !== 'openai-compatible' || input.req.provider.wireProtocol === 'anthropic-compatible') return undefined
  if (input.req.settings?.requestRectificationEnabled === false) return undefined
  if (input.status !== 400 && input.status !== 422) return undefined
  if (!isOpenAICompatibleParameterError(input.errorText)) return undefined

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(input.body)
  } catch {
    return undefined
  }

  const parsedKeys = Object.keys(parsed)
  if (!input.rectified) {
    const failedFields = inferOpenAICompatibleFailedFields(input.errorText, parsedKeys, [])
    const selective = selectivelyRemoveOpenAICompatibleFields(parsed, failedFields)
    if (selective.removedFields.length) {
      return {
        kind: 'openai_compatible_minimal_chat',
        body: selective.body,
        failedFields,
        removedFields: selective.removedFields,
        retainedFields: Object.keys(selective.body),
      }
    }
  }

  const model = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model : input.req.model
  const messages = minimalOpenAICompatibleMessages(parsed.messages)
  if (!messages.length) return undefined

  const next: Record<string, unknown> = { model, messages }
  if (typeof parsed.stream === 'boolean') next.stream = parsed.stream

  const messagesChanged = JSON.stringify(parsed.messages) !== JSON.stringify(messages)
  const removedFields = parsedKeys.filter((key) => !OPENAI_COMPATIBLE_MINIMAL_CHAT_KEYS.has(key) || (key === 'messages' && messagesChanged))
  const retainedFields = Object.keys(next)
  const failedFields = inferOpenAICompatibleFailedFields(input.errorText, parsedKeys, removedFields)
  if (!removedFields.length && !messagesChanged) return undefined

  return {
    kind: 'openai_compatible_minimal_chat',
    body: next,
    failedFields,
    removedFields,
    retainedFields,
  }
}

function selectivelyRemoveOpenAICompatibleFields(
  body: Record<string, unknown>,
  failedFields: string[],
): { body: Record<string, unknown>; removedFields: string[] } {
  const next = { ...body }
  const removedFields: string[] = []
  for (const failedField of failedFields) {
    for (const key of openAICompatibleRemovalKeys(failedField)) {
      if (!(key in next)) continue
      delete next[key]
      if (!removedFields.includes(key)) removedFields.push(key)
    }
  }
  return { body: next, removedFields }
}

function openAICompatibleRemovalKeys(field: string): string[] {
  switch (field.toLowerCase()) {
    case 'tools':
      return ['tools', 'tool_choice', 'parallel_tool_calls']
    case 'tool_choice':
      return ['tool_choice']
    case 'parallel_tool_calls':
      return ['parallel_tool_calls']
    case 'reasoning':
      return ['reasoning', 'reasoning_effort']
    case 'reasoning_effort':
      return ['reasoning_effort']
    case 'thinking':
      return ['thinking', 'enable_thinking', 'thinking_budget', 'reasoning_split']
    case 'enable_thinking':
    case 'thinking_budget':
    case 'reasoning_split':
      return [field]
    case 'top_k':
    case 'topk':
      return ['top_k', 'topK']
    case 'messages':
    case 'content':
      return []
    default:
      return [field]
  }
}

function isOpenAICompatibleParameterError(errorText: string): boolean {
  const text = openAICompatibleParameterErrorText(errorText)
  if (/api[_ -]?key|authentication|authorization|permission|quota|billing|rate[_ -]?limit|model\s+(?:not\s+found|not\s+available|does\s+not\s+exist|invalid)/.test(text)) return false
  return /unsupported|not\s+support(?:ed)?|unknown\s+(?:parameter|param|field)|unrecognized\s+(?:parameter|param|field)|invalid\s+(?:parameter|param|field|schema)|bad\s+schema|schema|parameter|param|field|tool|response[_ -]?format|reasoning|thinking/.test(text)
}

function openAICompatibleParameterErrorText(errorText: string): string {
  let text = errorText.trim()
  if (text.startsWith('<')) return ''
  try {
    const payload: unknown = JSON.parse(text)
    if (!isOpenAICompatibleRecord(payload)) return ''
    const error = isOpenAICompatibleRecord(payload.error) ? payload.error : payload
    // Echoed request fields are not evidence that the upstream rejected them.
    text = [error.message, error.code, error.type, error.param, typeof payload.error === 'string' ? payload.error : '']
      .filter((value): value is string => typeof value === 'string').join(' ')
  } catch {}
  // A generic HTTP error category cannot justify dropping accepted controls.
  return text.toLowerCase().replace(/\binvalid[_ -]?request(?:[_ -]?error)?\b/g, '')
}

function inferOpenAICompatibleFailedFields(errorText: string, bodyKeys: string[], removedFields: string[]): string[] {
  const text = openAICompatibleParameterErrorText(errorText)
  const candidates = [...bodyKeys, ...OPENAI_COMPATIBLE_PARAMETER_ERROR_FIELDS]
  const matched: string[] = []
  for (const field of candidates) {
    if (openAICompatibleErrorMentionsField(text, field) && !matched.includes(field)) matched.push(field)
  }
  if (matched.length) return matched
  return removedFields
}

function openAICompatibleErrorMentionsField(text: string, field: string): boolean {
  const normalized = field.toLowerCase()
  return text.includes(normalized) ||
    text.includes(normalized.replace(/_/g, ' ')) ||
    text.includes(normalized.replace(/_/g, '-'))
}

function minimalOpenAICompatibleMessages(value: unknown): { role: 'system' | 'user' | 'assistant'; content: string }[] {
  if (!Array.isArray(value)) return []
  const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = []
  for (const item of value) {
    if (!isOpenAICompatibleRecord(item)) continue
    const role = item.role === 'system' || item.role === 'user' || item.role === 'assistant' ? item.role : undefined
    if (!role) continue
    const content = minimalOpenAICompatibleTextContent(item.content)
    if (!content.trim()) continue
    messages.push({ role, content })
  }
  return messages
}

function minimalOpenAICompatibleTextContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (!isOpenAICompatibleRecord(part)) return ''
        if (typeof part.text === 'string') return part.text
        if (part.type === 'text' && typeof part.content === 'string') return part.content
        return ''
      })
      .map((part) => part.trim())
      .filter(Boolean)
      .join('\n')
  }
  if (isOpenAICompatibleRecord(value) && typeof value.text === 'string') return value.text
  return ''
}

function isOpenAICompatibleRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function rectifyXiaomiMimoThinkingRequestBody(input: {
  req: ProviderRuntimeChatRequest
  body: string
  status: number
  errorText: string
  rectified: boolean
}): { kind: 'xiaomi_mimo_thinking_disabled'; body: Record<string, unknown> } | undefined {
  if (input.rectified) return undefined
  if (input.req.provider.type !== 'xiaomi-mimo' || input.req.provider.wireProtocol === 'anthropic-compatible') return undefined
  if (input.status !== 400) return undefined
  if (!/\bparam\s+incorrect\b|invalid\s+(?:request\s+)?format|invalid_request/i.test(input.errorText)) return undefined
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(input.body)
  } catch {
    return undefined
  }
  const thinking = parsed.thinking
  if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking)) return undefined
  if ((thinking as Record<string, unknown>).type !== 'enabled') return undefined
  return {
    kind: 'xiaomi_mimo_thinking_disabled',
    body: {
      ...parsed,
      thinking: { type: 'disabled' },
    },
  }
}

export function rectifyXiaomiMimoWebSearchRequestBody(input: {
  req: ProviderRuntimeChatRequest
  body: string
  status: number
  errorText: string
  rectified: boolean
}): { kind: 'xiaomi_mimo_web_search_removed'; body: Record<string, unknown> } | undefined {
  if (input.rectified) return undefined
  if (input.req.provider.type !== 'xiaomi-mimo' || input.req.provider.wireProtocol === 'anthropic-compatible') return undefined
  if (input.status !== 400) return undefined
  if (!/\bparam\s+incorrect\b|invalid\s+(?:request\s+)?format|unsupported\s+web[_ -]?search|web[_ -]?search/i.test(input.errorText)) return undefined
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(input.body)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed.tools)) return undefined
  const tools = parsed.tools.filter((tool) => !(tool && typeof tool === 'object' && !Array.isArray(tool) && (tool as Record<string, unknown>).type === 'web_search'))
  if (tools.length === parsed.tools.length) return undefined
  const next: Record<string, unknown> = { ...parsed }
  if (tools.length) next.tools = tools
  else delete next.tools
  if (!tools.length && next.tool_choice === 'auto') delete next.tool_choice
  return {
    kind: 'xiaomi_mimo_web_search_removed',
    body: next,
  }
}

export async function resolveRuntimeFallbackPlan(input: RuntimeFallbackPlanInput): Promise<RuntimeFallbackPlan> {
  input = { ...input, req: snapshotProviderRuntimeRequestWithHealthEndpoint(input.req),
    classification: snapshotPlainData(input.classification), confirmedRoute: snapshotPlainData(input.confirmedRoute) }
  const signal = input.req.signal ?? new AbortController().signal
  throwIfProviderRetryAborted(signal)
  const nowMs = Date.now()
  const original = routeForRuntimeFallback(input.req, input.credentialGroupId)
  let classification: ProviderFailureClassification
  try {
    classification = input.classification ?? snapshotPlainData(await recordProviderRuntimeFailure({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      status: input.status,
      error: input.error,
      responseText: input.responseText,
      emptyResponse: input.emptyResponse,
      streamStarted: input.streamStarted,
      retryAfterMs: input.retryAfterMs,
      nowMs,
    }))
  } catch (error) {
    throwIfProviderRetryAborted(signal)
    throw error
  }
  throwIfProviderRetryAborted(signal)
  if (input.req.executionConstraint) {
    const { providerChatResolutionRuntime, chatFallbackConfirmation } = await import('./providerChatResolutionRuntime')
    throwIfProviderRetryAborted(signal)
    const result = await providerChatResolutionRuntime.resolveFallback({
      preferred: { providerId: input.req.provider.id, model: input.req.requestedModel ?? input.req.model },
      original: { ...original, ...input.req.executionConstraint.identity }, trigger: classification.trigger,
      requiredCapabilities: requiredFallbackCapabilities(input.req), signal,
      settings: input.req.settings, policy: input.req.failoverPolicy, allowFallback: input.req.allowFallback,
      routingPlan: input.req.executionConstraint.routingPlan,
      providers: input.req.executionConstraint.providerCatalog,
      readCurrentAccessSettings: input.req.readCurrentAccessSettings,
      isSelectionPolicyCurrent: input.req.isSelectionPolicyCurrent,
      targetCredentialGroupId: input.req.targetCredentialGroupId, streamStarted: input.streamStarted,
      fallbackUsed: input.req.executionConstraint.fallbackUsed,
      continuationBound: providerRequestHasRouteBoundContinuation(input.req),
      requiredProtocolAdapterId: input.req.providerToolDeclarations?.length ? resolveProviderProtocolAdapter(input.req).id : undefined,
      confirmFallback: input.req.confirmFallback ?? chatFallbackConfirmation(input.req),
    })
    throwIfProviderRetryAborted(signal)
    return { classification, candidates: result.candidates,
      decision: result.selection ? result.decision : { ...result.decision, eligible: false, selected: undefined },
      ...(result.selection ? { selection: result.selection } : {}),
    }
  }
  const snapshot = snapshotPlainData(await loadProviderHealthSnapshot({ nowMs }))
  throwIfProviderRetryAborted(signal)
  const healthRecords = indexProviderHealthRecords(snapshot.records)
  const requiredCapabilities = requiredFallbackCapabilities(input.req)
  const candidates = input.buildFallbackCandidates({
    providers: fallbackProvidersForRequest(input.req),
    original,
    requiredCapabilities,
    healthRecords,
    nowMs,
  })
  const routingInput = {
    trigger: classification.trigger,
    original,
    candidates: candidates.candidates.filter((candidate) => {
      if (input.req.targetCredentialGroupId !== undefined && (candidate.providerId !== input.req.provider.id
        || candidate.credentialSource?.kind !== 'group' || candidate.credentialSource.groupId !== input.req.targetCredentialGroupId)) return false
      if (!input.req.providerToolDeclarations?.length) return true
      const provider = fallbackProvidersForRequest(input.req).find((item) => item.id === candidate.providerId)
      return !!provider && resolveProviderProtocolAdapter({ ...input.req, provider, model: candidate.model }).id === resolveProviderProtocolAdapter(input.req).id
    }),
    requiredCapabilities,
    streamStarted: input.streamStarted,
  }
  const policy = {
      ...(input.req.conversationId || input.req.usageContext?.source === 'chat' ? { mode: 'ask-before-cross-provider' as const } : {}),
      ...input.req.failoverPolicy,
      ...(input.req.allowFallback === false || providerRequestHasRouteBoundContinuation(input.req)
        || !runtimeSelectionPolicyCurrent(input.req) ? { mode: 'off' as const } : {}),
      allowAfterStreamStart: false,
      maxCandidates: 8,
      maxFailovers: 1,
  }
  // Preserve the original same-provider-first pass while intersecting every
  // supplied restriction. A policy that admits no providers cannot be widened.
  const canNarrow = policy.mode !== 'off' && !((policy.mode === 'approved-providers' || policy.mode === 'auto-safe')
    && !policy.approvedProviderIds?.length)
  const sameProviderRoute = canNarrow ? resolveLocalProviderRoute({ ...routingInput,
    policy: { ...policy, mode: 'same-provider' }, confirmedRoute: input.confirmedRoute,
  }) : undefined
  const routed = sameProviderRoute?.decision.eligible ? sameProviderRoute
    : resolveLocalProviderRoute({ ...routingInput, policy, confirmedRoute: input.confirmedRoute })
  throwIfProviderRetryAborted(signal)
  if (input.confirmedRoute && routed.decision.selected
    && providerFailoverRouteIdentityKey(routed.decision.selected) !== providerFailoverRouteIdentityKey(input.confirmedRoute)) {
    return { classification, candidates, decision: { ...routed.decision, eligible: false, selected: undefined, reason: 'blocked' } }
  }
  return { classification, decision: routed.decision, candidates }
}

async function tryRuntimeFallback(input: RuntimeFallbackExecutionInput): Promise<boolean> {
  input = { ...input, req: snapshotProviderRuntimeRequestWithHealthEndpoint(input.req) }
  throwIfProviderRetryAborted(input.controller.signal)
  if (input.status && input.status >= 400) {
    input.req.onExecutionFailure?.(classifyHttpStatus(input.status, input.responseText, input.req.model, input.req.provider))
  } else if (input.emptyResponse) {
    input.req.onExecutionFailure?.('unknown')
  }
  let plan = await resolveRuntimeFallbackPlan({
    req: input.req,
    status: input.status,
    classification: input.classification,
    responseText: input.responseText,
    emptyResponse: input.emptyResponse,
    credentialGroupId: input.credentialGroupId,
    buildFallbackCandidates: input.buildFallbackCandidates,
  })
  if (!input.req.executionConstraint && plan.decision.requiresUserConfirmation && input.req.confirmFallback
    && plan.decision.blockedReasons.every((reason) => reason === 'cross_provider_confirmation_required')) {
    const candidate = plan.decision.acceptedCandidates[0]
    if (candidate && await input.req.confirmFallback(candidate, input.controller.signal)) {
      throwIfProviderRetryAborted(input.controller.signal)
      plan = await resolveRuntimeFallbackPlan({ req: input.req, classification: plan.classification, confirmedRoute: candidate,
        credentialGroupId: input.credentialGroupId, buildFallbackCandidates: input.buildFallbackCandidates })
    }
  }
  throwIfProviderRetryAborted(input.controller.signal)
  await input.fallbackEffects.logDecision(input.req, plan)
  throwIfProviderRetryAborted(input.controller.signal)
  if (!plan.decision.eligible || !plan.decision.selected) {
    recordRuntimeSessionAffinityInvalidation({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      status: input.status,
      responseText: input.responseText,
      classification: plan.classification,
    })
    input.onTrace?.(createRuntimeFallbackTrace(input.req, plan, 'skipped'))
    return false
  }

  const selectedRoute = plan.decision.selected
  const selectedProvider = plan.selection?.provider ?? providerForRuntimeFallback(input.req, selectedRoute)
  const selectedReqBase: ProviderRuntimeChatRequest = {
    ...input.req,
    provider: selectedProvider,
    model: resolveProviderModelAlias(selectedProvider, selectedRoute.model),
    requestedModel: plan.selection?.model ?? selectedRoute.model,
    stream: false,
    signal: input.controller.signal,
    ...(plan.selection ? { executionConstraint: plan.selection.constraint } : {}),
  }
  let selectedReq = normalizeRemoteCompactRoute(selectedReqBase, input.req.remoteCompactFallback, true)
  const fallbackUsageAttribution = {
    originalProviderId: input.req.provider.id,
    originalModel: input.req.requestedModel ?? input.req.model,
    failoverCount: 1,
  }
  // Reuse the complete admission pipeline (access, credentials, conformance,
  // payload, proxy), not a shortcut serializer. This remains the same single
  // non-streaming fallback dispatch, before any stream commitment.
  const selectedPipeline = await prepareProviderRuntimePipeline({ req: selectedReq, controller: input.controller,
    fallbackCredentialSource: selectedProvider.apiKeySource,
    resolveRoute: input.resolveRoute, onTrace: input.onTrace, hasWebSocketRuntime: false,
    assembleProviderRoute: input.transport.assembleRoute,
  })
  throwIfProviderRetryAborted(input.controller.signal)
  if (selectedPipeline.status === 'blocked' || selectedPipeline.routeResult.decision.blocked) {
    recordRuntimeSessionAffinityInvalidation({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      status: input.status,
      responseText: input.responseText,
      classification: plan.classification,
    })
    input.onTrace?.(createRuntimeFallbackTrace(input.req, plan, 'error', 'route_blocked'))
    return false
  }
  selectedReq = selectedPipeline.runtimeReq
  const admittedRoute = { ...selectedRoute, credentialSource: selectedReq.provider.apiKeySource,
    credentialGroupId: selectedPipeline.credentialGroupId }
  let selectedPreparedRequest = selectedPipeline.preparedHttpRequest
  throwIfProviderRetryAborted(input.controller.signal)
  let selectedAttemptStartedAt: number
  let selectedResponse: Response
  let selectedTarget: ProviderExecutionTarget
  let selectedAttempt = 0
  const checkDeploymentFeedbackScope = captureProviderModelDeploymentFeedbackScope()
  while (true) {
  selectedAttemptStartedAt = Date.now()
  selectedTarget = await reportRuntimeExecutionTarget(selectedReq, input.controller.signal, admittedRoute.credentialGroupId, selectedPreparedRequest.body)
  let selectedWireStarted = false
  let retryAfterObservation: ReturnType<typeof trackProviderRetryAfter> | undefined
  let selectedRetryAfter: ProviderHttpRetryAfter | undefined
  try {
    assertAttemptDispatchCurrent(selectedTarget, input.controller.signal)
    retryAfterObservation = trackProviderRetryAfter(providerRetryAfterRoute(selectedTarget))
    bindProviderRuntimeHealthEndpoint(selectedReq, retryAfterObservation.endpointIsCurrent)
    selectedWireStarted = true
    const pendingResponse = input.transport.request(
      selectedPreparedRequest.url,
      {
        method: 'POST',
        headers: selectedPreparedRequest.headers,
        body: selectedPreparedRequest.body,
        signal: input.controller.signal,
      },
      CHAT_REQUEST_TIMEOUT_MS,
    )
    notifyProviderRequestDispatched(selectedReq)
    selectedResponse = await pendingResponse
    const receivedAtMs = Date.now()
    if (selectedResponse.status === 429 || selectedResponse.status === 503) {
      const hint = publishProviderRetryAfter(selectedResponse.status, receivedAtMs,
        parseProviderRetryAfterMs(selectedResponse.headers.get('retry-after'), receivedAtMs), retryAfterObservation)
      selectedRetryAfter = hint
      if (hint && hint.delayMs > 0) {
        await recordProviderRuntimeRetryAfter({ ...hint, req: selectedReq, credentialGroupId: admittedRoute.credentialGroupId })
      }
    }
  } catch (error) {
    if (!selectedWireStarted) {
      await settleHarnessProviderUsage(selectedReq, selectedTarget, undefined, 0, true)
      throw error
    }
    await observeFailedProviderUsageAttempt({ req: selectedReq, credentialGroupId: admittedRoute.credentialGroupId, stream: false }, {
      target: selectedTarget,
      startedAt: selectedAttemptStartedAt,
      attempt: selectedAttempt,
      reason: selectedAttempt === 0 ? 'fallback' : 'rectification',
      errorCode: error instanceof Error ? error.name : 'request_failed',
      cancellationSignal: input.controller.signal,
    }, fallbackUsageAttribution)
    if (input.controller.signal.aborted) {
      throwProviderRuntimeCancellation(input.controller.signal, error)
    }
    throw error
  } finally {
    retryAfterObservation?.release()
  }
  const persistSelectedRetryAfter = (hint: ProviderHttpRetryAfter, responseText: string) => input.fallbackEffects.recordRouteFailure(
    admittedRoute, selectedResponse.status, responseText, input.controller.signal, false, selectedReq, hint,
  )
  const cancelledAfterHeaders = input.controller.signal.aborted
  if (cancelledAfterHeaders || !selectedResponse.ok) {
    if (cancelledAfterHeaders && selectedRetryAfter) await persistSelectedRetryAfter(selectedRetryAfter, '')
    await observeFailedProviderUsageAttempt({ req: selectedReq, credentialGroupId: admittedRoute.credentialGroupId, stream: false }, {
      target: selectedTarget,
      startedAt: selectedAttemptStartedAt,
      attempt: selectedAttempt,
      reason: selectedAttempt === 0 ? 'fallback' : 'rectification',
      statusCode: selectedResponse.status,
      cancellationSignal: cancelledAfterHeaders ? input.controller.signal : undefined,
    }, fallbackUsageAttribution)
    if (cancelledAfterHeaders) throwIfProviderRetryAborted(input.controller.signal)
    const { responseText: selectedResponseText } = await readProviderHttpFailure(
      selectedResponse, input, selectedRetryAfter, persistSelectedRetryAfter,
    )
    throwIfProviderRetryAborted(input.controller.signal)
    await observeProviderModelDeploymentFailure(selectedReq, selectedResponse.status, selectedResponseText, checkDeploymentFeedbackScope)
    throwIfProviderRetryAborted(input.controller.signal)
    const hasOutputLimit = reportedModelDeploymentLimits(selectedResponse.status, selectedResponseText)?.maxOutputTokens !== undefined
    if (!hasOutputLimit && isProviderContextOverflow(selectedResponse.status, selectedResponseText)) {
      selectedPreparedRequest = prepareCapacityRecoveryHttpRequest({ req: selectedReq, ...selectedPreparedRequest,
        controller: input.controller, onTrace: input.onTrace }, 'server_overflow')
      selectedAttempt += 1
      continue
    }
    selectedReq.onExecutionFailure?.(hasOutputLimit ? 'max_tokens_exceeded'
      : classifyHttpStatus(selectedResponse.status, selectedResponseText, selectedReq.model, selectedReq.provider))
    if (!selectedRetryAfter) await input.fallbackEffects.recordRouteFailure(
      admittedRoute, selectedResponse.status, selectedResponseText, input.controller.signal, false, selectedReq,
    )
    throwIfProviderRetryAborted(input.controller.signal)
    recordRuntimeSessionAffinityInvalidation({
      req: input.req,
      credentialGroupId: input.credentialGroupId,
      status: input.status,
      responseText: input.responseText,
      classification: plan.classification,
    })
    input.onTrace?.(createRuntimeFallbackTrace(input.req, plan, 'error', `upstream_${selectedResponse.status}`))
    if (hasOutputLimit) {
      // Finish with the backup's actionable error without attaching the original credential.
      throwIfProviderRetryAborted(input.controller.signal)
      input.onError(Object.assign(new ProviderContextCapacityError('max_tokens_exceeded'), {
        credentialGroupId: admittedRoute.credentialGroupId,
      }))
      return true
    }
    return false
  }
  break
  }

  const selectedResult = await parseProviderNonStreamingResponse(selectedResponse, selectedReq, input.controller.signal).catch(async (error) => {
    const lifecycleError = error instanceof ProviderStreamLifecycleError ? error : undefined
    const partial = lifecycleError?.partialResult
    await observeFailedProviderUsageAttempt({ req: selectedReq, credentialGroupId: admittedRoute.credentialGroupId, stream: false }, {
      target: selectedTarget,
      startedAt: selectedAttemptStartedAt,
      attempt: selectedAttempt,
      reason: selectedAttempt === 0 ? 'fallback' : 'rectification',
      statusCode: selectedResponse.status,
      status: lifecycleError?.streamOutcome.status === 'incomplete' ? 'partial' : 'failed',
      errorCode: lifecycleError?.streamOutcome.reason ?? (error instanceof Error ? error.name : 'parse_failed'),
      usage: partial?.usage,
      reportedExecution: partial?.reportedExecution,
      cancellationSignal: input.controller.signal,
    }, fallbackUsageAttribution)
    if (input.controller.signal.aborted) {
      throwProviderRuntimeCancellation(input.controller.signal, error)
    }
    throw error
  })
  const deliverable = hasDeliverableProviderOutput(selectedResult)
  let budgetSettled = false
  let firstTokenAt: number | undefined
  try {
    await settleHarnessProviderUsage(selectedReq, selectedTarget, selectedResult.usage, 0, true)
    budgetSettled = true
    throwIfProviderRuntimeAborted(input.controller.signal)
    if (!deliverable) {
      selectedReq.onExecutionFailure?.('unknown')
      await input.fallbackEffects.recordRouteFailure(
        admittedRoute,
        selectedResponse.status,
        '',
        input.controller.signal,
        true,
        selectedReq,
      )
      input.onTrace?.(createRuntimeFallbackTrace(input.req, plan, 'error', 'empty_response'))
      return false
    }
    input.onTrace?.(createRuntimeFallbackTrace(input.req, plan, 'done'))
    throwIfProviderRetryAborted(input.controller.signal)
    input.onTrace?.(createStreamModeTrace('fallback', st('providerTrace.streamFallbackCompleted')))
    throwIfProviderRetryAborted(input.controller.signal)
    if (selectedResult.text) {
      firstTokenAt = Date.now()
      input.onChunk(selectedResult.text)
    }
    throwIfProviderRetryAborted(input.controller.signal)
    if (selectedResult.citations?.length) input.onCitations?.(selectedResult.citations)
    throwIfProviderRetryAborted(input.controller.signal)
    for (const trace of selectedResult.traces ?? []) {
      input.onTrace?.(trace)
      throwIfProviderRetryAborted(input.controller.signal)
    }
    await input.fallbackEffects.recordRouteSuccess(admittedRoute, input.controller.signal, selectedReq, selectedAttemptStartedAt)
    throwIfProviderRetryAborted(input.controller.signal)
    recordRuntimeSessionAffinityRotation({
      req: input.req,
      originalCredentialGroupId: input.credentialGroupId,
      selectedCredentialGroupId: admittedRoute.credentialGroupId,
      selectedProviderId: admittedRoute.providerId,
      status: input.status,
      responseText: input.responseText,
      classification: plan.classification,
    })
    throwIfProviderRetryAborted(input.controller.signal)
    void appendRuntimeLog('upstream.response', {
      conversationId: input.req.conversationId,
      providerId: selectedReq.provider.id,
      model: selectedReq.model,
      requestedModel: selectedReq.requestedModel,
      upstreamModel: selectedReq.model,
      transport: 'http_sse',
      fallback: true,
      usage: selectedResult.usage,
      textLength: selectedResult.text.length,
    }, runtimeLogOptions(input.req))
    throwIfProviderRetryAborted(input.controller.signal)
  } finally {
    // Stops and local write errors still keep the measured upstream usage and model.
    const cancelled = budgetSettled && input.controller.signal.aborted
    const errorCode = !budgetSettled ? BUDGET_SETTLEMENT_FAILED : cancelled ? 'cancelled' : deliverable ? undefined : 'empty_response'
    void recordProviderUsageAttempt({
      provider: selectedReq.provider,
      ...fallbackUsageAttribution,
      attemptIdentity: selectedTarget.attemptId,
      credentialGroupId: admittedRoute.credentialGroupId,
      requestedModel: selectedReq.requestedModel,
      upstreamModel: selectedReq.model,
      operationSource: providerUsageOperationSource(selectedReq),
      status: cancelled ? 'cancelled' : errorCode ? 'failed' : 'success',
      statusCode: selectedResponse.status,
      ...(errorCode ? { errorCode } : {}),
      isStreaming: false,
      startedAt: selectedAttemptStartedAt,
      ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      attempt: selectedAttempt,
      attemptReason: selectedAttempt === 0 ? 'fallback' : 'rectification',
      ...(selectedReq.usageContext?.execution ? { execution: selectedReq.usageContext.execution } : {}),
      ...(selectedReq.usageContext?.correlationId ? { correlationId: selectedReq.usageContext.correlationId } : {}),
      ...(selectedReq.conversationId ? { conversationId: selectedReq.conversationId } : {}),
      ...(selectedReq.usageContext?.runId ? { runId: selectedReq.usageContext.runId } : {}),
      ...(selectedResult.usage ? { usage: selectedResult.usage } : {}),
      ...(selectedResult.reportedExecution ? { reportedExecution: selectedResult.reportedExecution } : {}),
    })
  }
  input.onDone(withCredentialGroup(selectedResult, admittedRoute.credentialGroupId))
  return true
}

async function reportRuntimeExecutionTarget(req: ProviderRuntimeChatRequest, signal: AbortSignal, credentialGroupId: string | undefined,
  body: Record<string, unknown> | string, directChatHttp = false): Promise<ProviderExecutionTarget> {
  assertExpectedChatDispatchBody(req, directChatHttp && typeof body === 'string' ? body : undefined)
  req = snapshotProviderRuntimeRequest(req)
  const capacity = checkFinalProviderRequestCapacity({ provider: req.provider, model: req.model, body })
  const releaseText = executionResources.reserveText(capacity.managedTextBytes * 3 + capacity.reservedOutputTokens * 8)
  const group = req.provider.credentialGroups?.find((item) => item.id === credentialGroupId)
  const credentialSource = req.provider.apiKeySource ?? (group?.apiKey?.trim()
    ? group.source ?? { kind: 'group' as const, groupId: group.id }
    : req.provider.apiKey?.trim() ? { kind: 'primary' as const } : { kind: 'none' as const })
  let checkConfiguration: (() => void) | undefined
  let checkAdmission: (() => void) | undefined
  let checkObservedAdmission: (() => void) | undefined
  let readDeploymentLimits = req.readCurrentDeploymentLimits
  let observedTarget: ProviderExecutionTarget | undefined
  try {
  const target = await reportProviderExecutionTarget({
    providerId: req.provider.id,
    model: req.model,
    credentialSource,
    protocolAdapterId: resolveProviderProtocolAdapter(req).id,
    endpointVariant: resolveProviderEndpointVariant(req.provider),
  }, signal, async (target) => {
    assertRuntimeSelectionCurrent(req)
    throwIfProviderRetryAborted(signal)
    target.tokenEstimate = { inputTokens: capacity.estimatedInputTokens, outputTokens: capacity.reservedOutputTokens,
      rawInputTokens: capacity.rawInputTokens, calibrationKey: capacity.calibrationKey, managedTextBytes: capacity.managedTextBytes }
    let revalidateAdmission: (() => Promise<void>) | undefined
    if (req.executionConstraint) {
      const [{ providerModelAvailabilityRuntime }, { providerChatResolutionRuntime, readCurrentProviderDeploymentLimits }] = await Promise.all([
        import('./providerModelAvailabilityRuntime'), import('./providerChatResolutionRuntime'),
      ])
      throwIfProviderRetryAborted(signal)
      checkConfiguration = providerModelAvailabilityRuntime.captureConfiguration()
      checkConfiguration()
      throwIfProviderRetryAborted(signal)
      const current = snapshotPlainData(await providerModelAvailabilityRuntime.getAvailability(target))
      throwIfProviderRetryAborted(signal)
      const expected = req.executionConstraint.scope
      if (current.scope.scopeId !== expected.scopeId || current.scope.epoch !== expected.epoch
        || current.availability === 'unavailable' || current.availability === 'retired') throw new Error('Provider scope changed before dispatch')
      const constraint = req.executionConstraint
      revalidateAdmission = async () => {
        const admitted = await providerChatResolutionRuntime.revalidate(constraint, {
          preferred: { providerId: req.provider.id, model: req.requestedModel ?? req.model }, signal,
          settings: req.settings, requiredCapabilities: requiredFallbackCapabilities(req), targetCredentialGroupId: req.targetCredentialGroupId,
          providers: constraint.providerCatalog,
          readCurrentAccessSettings: req.readCurrentAccessSettings,
          isSelectionPolicyCurrent: req.isSelectionPolicyCurrent,
        })
        throwIfProviderRetryAborted(signal)
        if (!admitted || providerExecutionIdentityKey(target) !== providerExecutionIdentityKey(admitted.constraint.identity)
          || admitted.constraint.scope.scopeId !== expected.scopeId || admitted.constraint.scope.epoch !== expected.epoch
          || req.provider.apiKey !== admitted.provider.apiKey) {
          throw new Error('Provider admission changed before dispatch')
        }
        checkAdmission = admitted.checkCurrentAdmission
        checkAdmission?.()
      }
      await revalidateAdmission()
      target.scope = current.scope
      readDeploymentLimits = readCurrentProviderDeploymentLimits
    }
    checkAdmission?.()
    checkConfiguration?.()
    assertRuntimeSelectionCurrent(req)
    throwIfProviderRetryAborted(signal)
    // The observer may own a durable reservation, but cannot transfer its attempt identity.
    Object.freeze(target.credentialSource)
    if (target.scope) Object.freeze(target.scope)
    Object.freeze(target.tokenEstimate)
    Object.freeze(target)
    checkObservedAdmission = checkAdmission
    if (req.onExecutionTarget) {
      observedTarget = target
      await req.onExecutionTarget(target)
    }
    await revalidateAdmission?.()
    checkObservedAdmission?.()
    checkAdmission?.()
    checkConfiguration?.()
    assertRuntimeSelectionCurrent(req)
    throwIfProviderRetryAborted(signal)
  })
  const checkBeforeWire = () => {
    checkObservedAdmission?.()
    checkAdmission?.()
    checkConfiguration?.()
    assertRuntimeSelectionCurrent(req)
    throwIfProviderRetryAborted(signal)
  }
  checkBeforeWire()
  const upstreamProviderId = req.provider.modelConfigs?.find(model => model.id === target.model)?.upstreamProvider?.id
  const groupId = target.credentialSource.kind === 'group' ? target.credentialSource.groupId : undefined
  attemptTextReservations.set(target, releaseText)
  attemptDispatchChecks.set(target, () => {
    checkBeforeWire()
    const observed = readDeploymentLimits?.(target.providerId, target.model, groupId, upstreamProviderId)
    // A parameter limit applies to the cap on the wire, not to extra thinking or transport tolerance.
    if (observed?.maxOutputTokens !== undefined && capacity.wireOutputTokens !== undefined
      && capacity.wireOutputTokens > observed.maxOutputTokens) {
      throw new ProviderContextCapacityError('max_tokens_exceeded')
    }
    // Keep the assembled body and its existing reservation. A newly learned bound can only stop it.
    const window = observed?.contextWindow
    if (window !== undefined && capacity.estimatedInputTokens + capacity.reservedOutputTokens > Math.floor(window * FINAL_CONTEXT_WINDOW_RATIO)) {
      throw new ProviderContextCapacityError('context_capacity')
    }
  })
  return target
  } catch (error) {
    try {
      // Await the same owner's non-free terminal receipt even after cancellation.
      // Unknown/non-Harness ownership is a no-op in the budget store.
      if (observedTarget) await settleHarnessProviderUsage(req, observedTarget, undefined, 0, true, false)
    } finally { releaseText() }
    throw error
  }
}

function runtimeSelectionPolicyCurrent(req: ProviderRuntimeChatRequest): boolean {
  try { return req.isSelectionPolicyCurrent?.() ?? true } catch { return false }
}

function assertRuntimeSelectionCurrent(req: ProviderRuntimeChatRequest): void {
  if (!runtimeSelectionPolicyCurrent(req)) throw new Error('Provider selection policy changed before dispatch')
  const model = req.requestedModel ?? req.model
  const currentSettings = req.readCurrentAccessSettings?.()
  if (!resolveProviderModelAliasAccess({ provider: req.provider, model, settings: req.settings }).allowed
    || !resolveProviderModelAliasAccess({ provider: req.provider, model, settings: currentSettings }).allowed) {
    throw new Error('Provider access changed before dispatch')
  }
}

function throwIfProviderRuntimeAborted(signal: AbortSignal): void {
  if (signal.aborted) throwProviderRuntimeCancellation(signal)
}

function throwProviderRuntimeCancellation(signal: AbortSignal, error?: unknown): never {
  if (signal.aborted && signal.reason !== undefined) throw signal.reason
  throw createProviderRetryAbortError(error)
}

function recordRuntimeSessionAffinityInvalidation(input: RuntimeSessionAffinityFailureInput): SessionAffinityBinding | undefined {
  if (!sessionAffinityFailureShouldInvalidate({
    status: input.status,
    trigger: input.classification.trigger,
    responseText: input.responseText,
  })) {
    return undefined
  }
  const model = runtimeSessionAffinityModel(input.req)
  const binding = invalidateSessionAffinityBinding({
    enabled: input.req.settings?.sessionAffinityEnabled === true,
    providerId: input.req.provider.id,
    model,
    conversationId: input.req.conversationId,
    sessionId: input.req.sessionId,
    credentialGroupId: input.credentialGroupId,
  })
  if (!binding) return undefined
  void emitRuntimeEvent({
    event: 'session.affinity.invalidated',
    conversationId: input.req.conversationId,
    providerId: input.req.provider.id,
    credentialGroupId: binding.credentialGroupId,
    model: input.req.model,
    data: {
      status: input.status,
      trigger: input.classification.trigger,
      fromGroupId: binding.credentialGroupId,
      sessionKeyAvailable: true,
      bindingExpiresAt: binding.expiresAt,
      failoverCount: binding.failoverCount,
    },
    legacyData: {
      conversationId: input.req.conversationId,
      providerId: input.req.provider.id,
      model: input.req.model,
      requestedModel: input.req.requestedModel,
      credentialGroupId: binding.credentialGroupId,
      status: 'invalidated',
      upstreamStatus: input.status,
      trigger: input.classification.trigger,
      fromGroupId: binding.credentialGroupId,
      expiresAt: binding.expiresAt,
      failoverCount: binding.failoverCount,
    },
    options: runtimeLogOptions(input.req),
  })
  return binding
}

function recordRuntimeSessionAffinityRotation(input: RuntimeSessionAffinityFailureInput & {
  originalCredentialGroupId?: string
  selectedCredentialGroupId?: string
  selectedProviderId?: string
}): SessionAffinityBinding | undefined {
  if (!input.selectedCredentialGroupId) return undefined
  if (input.selectedProviderId && input.selectedProviderId !== input.req.provider.id) return undefined
  if (input.selectedCredentialGroupId === input.originalCredentialGroupId) return undefined
  if (!sessionAffinityFailureShouldInvalidate({
    status: input.status,
    trigger: input.classification.trigger,
    responseText: input.responseText,
  })) {
    return undefined
  }
  const model = runtimeSessionAffinityModel(input.req)
  const previousBinding = readRuntimeSessionAffinityBinding(input.req)
  const binding = rotateSessionAffinityBinding({
    enabled: input.req.settings?.sessionAffinityEnabled === true,
    providerId: input.req.provider.id,
    model,
    conversationId: input.req.conversationId,
    sessionId: input.req.sessionId,
    credentialGroupId: input.selectedCredentialGroupId,
    ttlMs: input.req.settings?.sessionAffinityTtlMs,
    reason: 'failover',
    previousBinding,
  })
  if (!binding) return undefined
  void emitRuntimeEvent({
    event: 'session.affinity.rotated',
    conversationId: input.req.conversationId,
    providerId: input.req.provider.id,
    credentialGroupId: binding.credentialGroupId,
    model: input.req.model,
    data: {
      status: input.status,
      trigger: input.classification.trigger,
      fromGroupId: previousBinding?.credentialGroupId ?? input.originalCredentialGroupId,
      toGroupId: binding.credentialGroupId,
      sessionKeyAvailable: true,
      bindingExpiresAt: binding.expiresAt,
      failoverCount: binding.failoverCount,
    },
    legacyData: {
      conversationId: input.req.conversationId,
      providerId: input.req.provider.id,
      model: input.req.model,
      requestedModel: input.req.requestedModel,
      credentialGroupId: binding.credentialGroupId,
      status: 'rotated',
      upstreamStatus: input.status,
      trigger: input.classification.trigger,
      fromGroupId: previousBinding?.credentialGroupId ?? input.originalCredentialGroupId,
      toGroupId: binding.credentialGroupId,
      expiresAt: binding.expiresAt,
      failoverCount: binding.failoverCount,
    },
    options: runtimeLogOptions(input.req),
  })
  return binding
}

function readRuntimeSessionAffinityBinding(req: ProviderRuntimeChatRequest): SessionAffinityBinding | undefined {
  const sessionKey = deriveSessionAffinityKey({
    conversationId: req.conversationId,
    sessionId: req.sessionId,
    providerId: req.provider.id,
    model: runtimeSessionAffinityModel(req),
  })
  return readSessionAffinityBinding(sessionKey)
}

function runtimeSessionAffinityModel(req: ProviderRuntimeChatRequest): string {
  return req.requestedModel ?? req.model
}

async function retryWithoutStreaming(
  req: ProviderRuntimeChatRequest,
  resolveRoute: ProviderRuntimeRouteResolver,
  onChunk: ProviderRuntimeChunkCallback,
  onDone: ProviderRuntimeDoneCallback,
  onError: ProviderRuntimeErrorCallback,
  transport: ProviderRuntimeTransport,
  buildFallbackCandidates: ProviderFallbackCandidateBuilder,
  fallbackEffects: ProviderRuntimeFallbackEffects,
  controller: AbortController,
  onCitations?: ProviderRuntimeCitationCallback,
  onTrace?: ProviderRuntimeTraceCallback,
  credentialGroupId?: string,
): Promise<void> {
  const startedAt = Date.now()
  let response: Response | undefined
  let observedUsage: MessageUsage | undefined
  let responseRequest = req
  try {
    throwIfProviderRetryAborted(controller.signal)
    const fallbackReq = normalizeRemoteCompactRoute(
      { ...req, stream: false, signal: controller.signal },
      req.remoteCompactFallback,
    )
    responseRequest = fallbackReq
    const url = transport.resolveEndpoint({
      provider: fallbackReq.provider,
      model: fallbackReq.model,
      stream: false,
      usesResponsesApi: usesOpenAIResponses(fallbackReq),
    })
    const fallbackPreparedRequest = prepareHttpJsonRequest({
      provider: fallbackReq.provider,
      model: fallbackReq.model,
      url,
      headers: getHeaders(fallbackReq.provider, {
        remoteCompactEligible: fallbackReq.remoteCompactEligible === true,
        model: fallbackReq.model,
      }),
      body: prepareFinalProviderRequestCapacity({ req: fallbackReq, body: resolveRoute(fallbackReq).body,
        signal: controller.signal, onTrace }).body,
    })
    response = await fetchChatStreamWithRetry({
      req: fallbackReq,
      url: fallbackPreparedRequest.url,
      headers: fallbackPreparedRequest.headers,
      body: fallbackPreparedRequest.body,
      stream: false,
      controller,
      credentialGroupId,
      onTrace,
      transport,
      initialAttemptReason: 'fallback',
    })
    if (!response.ok) {
      const { responseText: errorText, recorded: classification } = await readPrimaryProviderHttpFailure(
        response, { req: fallbackReq, transport, controller, credentialGroupId },
      )
      throwIfProviderRetryAborted(controller.signal)
      const fallbackHandled = await tryRuntimeFallback({
        req: fallbackReq,
        status: response.status,
        classification,
        responseText: errorText,
        credentialGroupId,
        resolveRoute,
        onChunk,
        onDone,
        onError,
        onCitations,
        onTrace,
        transport,
        buildFallbackCandidates,
        controller,
        fallbackEffects,
      })
      if (fallbackHandled) return
      throwIfProviderRetryAborted(controller.signal)
      const errorCode = classifyHttpStatus(response.status, errorText, fallbackReq.model, fallbackReq.provider)
      onError(providerRuntimeError(
        formatProviderHttpError(response.status, errorText, fallbackReq.provider, fallbackReq.model),
        credentialGroupId,
        providerOperationCodeToChatErrorCode(errorCode)
      ))
      return
    }
    throwIfProviderRetryAborted(controller.signal)
    const receivedResponse = response
    const result = await parseProviderNonStreamingResponse(receivedResponse, fallbackReq, controller.signal).catch(async (error) => {
      const lifecycleError = error instanceof ProviderStreamLifecycleError ? error : undefined
      const partial = lifecycleError?.partialResult
      observedUsage = partial?.usage
      markProviderReportedExecution(receivedResponse, partial?.reportedExecution)
      await recordSuccessfulProviderUsageAttempt(receivedResponse, {
        req: fallbackReq,
        credentialGroupId,
        stream: false,
        controller,
      }, observedUsage, lifecycleError?.streamOutcome.status === 'incomplete' ? 'partial' : 'failed',
      lifecycleError?.streamOutcome.reason ?? (error instanceof Error ? error.name : 'parse_failed'))
      throw error
    })
    observedUsage = result.usage
    markProviderReportedExecution(response, result.reportedExecution)
    throwIfProviderRetryAborted(controller.signal)
    if (!hasDeliverableProviderOutput(result)) {
      await recordSuccessfulProviderUsageAttempt(response, {
        req: fallbackReq,
        credentialGroupId,
        stream: false,
        controller,
      }, result.usage, 'failed', 'empty_response')
      const fallbackHandled = await tryRuntimeFallback({
        req: fallbackReq,
        status: response.status,
        responseText: '',
        emptyResponse: true,
        credentialGroupId,
        resolveRoute,
        onChunk,
        onDone,
        onError,
        onCitations,
        onTrace,
        transport,
        buildFallbackCandidates,
        controller,
        fallbackEffects,
      })
      if (!fallbackHandled) onError(emptyProviderResponseError(credentialGroupId))
      return
    }
    onTrace?.(createStreamModeTrace('fallback', st('providerTrace.streamFallbackCompleted')))
    throwIfProviderRetryAborted(controller.signal)
    if (result.text) {
      markProviderUsageFirstToken(response)
      onChunk(result.text)
    }
    throwIfProviderRetryAborted(controller.signal)
    if (result.citations?.length) onCitations?.(result.citations)
    throwIfProviderRetryAborted(controller.signal)
    for (const trace of result.traces ?? []) {
      throwIfProviderRetryAborted(controller.signal)
      onTrace?.(trace)
    }
    throwIfProviderRetryAborted(controller.signal)
    await recordProviderRuntimeSuccess({
      req,
      credentialGroupId,
      latencyMs: Date.now() - startedAt,
      attemptStartedAtMs: successfulProviderUsageAttempts.get(response)?.startedAt,
    })
    await recordSuccessfulProviderUsageAttempt(response, {
      req: fallbackReq,
      credentialGroupId,
      stream: false,
      controller,
    }, result.usage)
    void appendRuntimeLog('upstream.response', {
      conversationId: req.conversationId,
      providerId: req.provider.id,
      model: req.model,
      requestedModel: req.requestedModel,
      upstreamModel: req.model,
      transport: 'http_sse',
      fallback: true,
      usage: result.usage,
      textLength: result.text.length,
    }, runtimeLogOptions(req))
    throwIfProviderRetryAborted(controller.signal)
    onDone(withCredentialGroup(result, credentialGroupId))
  } catch (error) {
    if (error instanceof ProviderExecutionTargetObserverError) throw error
    if (isProviderRetryCancellation(controller.signal)) {
      throwProviderRuntimeCancellation(controller.signal, error)
    }
    if (!response || !terminalProviderRetryAfter.has(response)) void recordProviderRuntimeFailure({
      req,
      credentialGroupId,
      error,
      latencyMs: Date.now() - startedAt,
    })
    const runtimeError = error instanceof Error ? error as ProviderRuntimeError : providerRuntimeError(st('providerOperation.requestFailed'))
    runtimeError.credentialGroupId = runtimeError.credentialGroupId ?? credentialGroupId
    onError(runtimeError)
  } finally {
    if (response) await recordSuccessfulProviderUsageAttempt(response, { req: responseRequest, credentialGroupId, stream: false, controller }, observedUsage,
      controller.signal.aborted ? 'cancelled' : 'failed', 'consumer_stopped')
  }
}

const EMPTY_PROVIDER_RESPONSE_ERROR_NAME = 'EmptyProviderResponseError'

function hasDeliverableProviderOutput(result: {
  text?: string
  providerToolCalls?: readonly unknown[]
}): boolean {
  return Boolean(result.text?.trim()) || Boolean(result.providerToolCalls?.length)
}

function emptyProviderResponseError(credentialGroupId?: string): ProviderRuntimeError {
  const error = providerRuntimeError(
    st('chatRunner.userError.emptyResponse'),
    credentialGroupId,
    'unknown',
  )
  error.name = EMPTY_PROVIDER_RESPONSE_ERROR_NAME
  return error
}

function isEmptyProviderResponseError(error: unknown): boolean {
  return error instanceof Error && error.name === EMPTY_PROVIDER_RESPONSE_ERROR_NAME
}

function optimizeRouteBody(body: Record<string, unknown>, req: ProviderRuntimeChatRequest): Record<string, unknown> {
  return optimizeProviderRequestBody(body, {
    provider: req.provider,
    model: req.model,
    reasoningEffort: req.reasoningEffort,
    settings: req.settings,
    fallbackMaxTokens: clampMaxTokens(req),
  })
}

function providerOperationCodeToChatErrorCode(code: ProviderOperationCode): ChatErrorCode {
  switch (code) {
    case 'missing_key':
    case 'credential_mismatch':
    case 'bad_auth':
    case 'access_denied':
    case 'client_restricted':
    case 'invalid_request':
    case 'endpoint_unavailable':
    case 'upstream_error':
    case 'bad_base_url':
    case 'model_unavailable':
    case 'network_error':
    case 'timeout':
    case 'rate_limited':
    case 'max_tokens_exceeded':
      return code
    case 'models_endpoint_unavailable':
      return 'endpoint_unavailable'
    case 'ok':
    case 'empty_models':
    case 'unknown':
      return 'unknown'
  }
}
