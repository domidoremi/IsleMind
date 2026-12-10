import type { MessageUsage } from '@/types/chatContracts'
import type { MessageCitation } from '@/types/contextContracts'
import type { ProviderType } from '@/types/providerContracts'
import type { ProcessTrace, ReportedProviderExecution } from '@/core'

import type {
  ProviderRuntimeChatRequest,
  ProviderRuntimeChunkCallback,
  ProviderRuntimeCitationCallback,
  ProviderRuntimeCompletionResult,
  ProviderRuntimeDoneCallback,
  ProviderRuntimeErrorCallback,
  ProviderRuntimeTraceCallback,
} from '../providerRuntimeContracts'
import { mergeOpenAIResponseReplayItems } from '../providerReplay'
import {
  finishProviderStream,
  ProviderStreamLifecycleError,
  type ProviderStreamLifecycleObservation,
  type ProviderStreamOutcome,
} from '../providerStreamLifecycle'
import {
  createProviderTextToolCallStreamFilter,
  finalizeProviderToolCalls,
  mergeProviderToolCallParts,
  type ProviderToolCall,
} from '../providerToolCalls'

export interface ResponsesWebSocketTransportInput {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  req: ProviderRuntimeChatRequest
  signal: AbortSignal
  parseEvent: (
    payload: unknown,
    providerType: ProviderType,
  ) => ProviderStreamLifecycleObservation & {
    text: string
    traces: ProcessTrace[]
    usage?: MessageUsage
    responseId?: string
    reportedExecution?: ReportedProviderExecution
    providerToolCalls?: ProviderToolCall[]
    responseItems?: Record<string, unknown>[]
  }
  wireProviderType: ProviderType
  extractCitations: (
    text: string,
    sources?: ProviderRuntimeChatRequest['retrievalSources'],
  ) => MessageCitation[]
  beforeDispatch?: () => void
  onDispatched?: () => void
  onChunk: ProviderRuntimeChunkCallback
  onDone: ProviderRuntimeDoneCallback
  onError: ProviderRuntimeErrorCallback
  onCitations?: ProviderRuntimeCitationCallback
  onTrace?: ProviderRuntimeTraceCallback
}

export interface ResponsesWebSocketTransportDependencies {
  finalizeCompletion(
    result: ProviderRuntimeCompletionResult,
    rawText?: string,
  ): ProviderRuntimeCompletionResult
}

export interface ResponsesWebSocketTransport {
  run(input: ResponsesWebSocketTransportInput): Promise<void>
}

export function createResponsesWebSocketTransport(
  dependencies: ResponsesWebSocketTransportDependencies,
): ResponsesWebSocketTransport {
  return {
    run(input) {
      return runResponsesWebSocketTransport(input, dependencies)
    },
  }
}

function runResponsesWebSocketTransport(
  input: ResponsesWebSocketTransportInput,
  dependencies: ResponsesWebSocketTransportDependencies,
): Promise<void> {
  if (input.signal.aborted) {
    return Promise.reject(providerRuntimeCancellationReason(input.signal))
  }

  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('websocket_runtime_missing'))
      return
    }
    const WebSocketCtor = WebSocket as unknown as new (
      url: string,
      protocols?: string | string[],
      options?: { headers?: Record<string, string> },
    ) => WebSocket
    const ws = new WebSocketCtor(input.url, undefined, { headers: input.headers })
    let settled = false
    let requestSent = false
    let fullText = ''
    let responseId: string | undefined
    let usage: MessageUsage | undefined
    let reportedExecution: ReportedProviderExecution | undefined
    let providerToolCalls: ProviderToolCall[] = []
    let responseItems: Record<string, unknown>[] = []
    const textToolCallFilter = createProviderTextToolCallStreamFilter()
    const traces: ProcessTrace[] = []
    let finishing = false
    let completionDelivered = false

    const isActive = () => !settled && !finishing && !input.signal.aborted

    const settle = (error?: unknown) => {
      if (settled) return
      settled = true
      input.signal.removeEventListener('abort', abort)
      try {
        ws.close()
      } catch {}
      if (error !== undefined) reject(error)
      else resolve()
    }

    const abort = () => {
      if (completionDelivered) return
      settle(providerRuntimeCancellationReason(input.signal))
    }
    input.signal.addEventListener('abort', abort, { once: true })
    if (input.signal.aborted) {
      abort()
      return
    }

    ws.onopen = () => {
      if (!isActive()) {
        if (input.signal.aborted) abort()
        // Android can finish its handshake after an earlier close while connecting.
        try {
          ws.close()
        } catch {}
        return
      }
      try {
        const { stream: _stream, background: _background, ...body } = input.body
        const frame = JSON.stringify({ type: 'response.create', ...body })
        input.beforeDispatch?.()
        ws.send(frame)
        requestSent = true
        input.onDispatched?.()
      } catch (error) {
        settle(error)
      }
    }

    ws.onerror = () => interrupt('websocket_transport_error')

    ws.onmessage = (event) => {
      if (!isActive()) return
      let payload: unknown
      try {
        payload = JSON.parse(String(event.data))
      } catch {
        interrupt('malformed_websocket_data')
        return
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        interrupt('malformed_websocket_data')
        return
      }
      try {
        const parsed = input.parseEvent(payload, input.wireProviderType)
        if (!isActive()) return
        if (parsed.text) {
          fullText += parsed.text
          const visibleText = textToolCallFilter.push(parsed.text)
          if (visibleText) {
            input.onChunk(visibleText)
            if (!isActive()) return
          }
        }
        for (const trace of parsed.traces) {
          traces.push(trace)
          input.onTrace?.(trace)
          if (!isActive()) return
        }
        usage = parsed.usage ?? usage
        responseId = parsed.responseId || responseId
        reportedExecution = parsed.reportedExecution ?? reportedExecution
        providerToolCalls = mergeProviderToolCallParts([
          ...providerToolCalls,
          ...(parsed.providerToolCalls ?? []),
        ])
        responseItems = mergeOpenAIResponseReplayItems([
          ...responseItems,
          ...(parsed.responseItems ?? []),
        ])
        if (parsed.terminal) {
          finishResponse(finishProviderStream('openai-responses', parsed.streamOutcome, true))
        }
      } catch (error) {
        settle(error instanceof Error ? error : new Error('websocket_parse_error'))
      }
    }

    ws.onclose = () => interrupt('missing_protocol_completion')

    function interrupt(reason: string): void {
      if (!isActive()) {
        if (input.signal.aborted) abort()
        return
      }
      if (!requestSent) {
        settle(new Error(reason === 'missing_protocol_completion' ? 'websocket_closed_before_response' : reason))
        return
      }
      try {
        finishResponse({ status: 'interrupted', protocol: 'openai-responses', reason })
      } catch (error) {
        settle(error instanceof Error ? error : new Error('websocket_parse_error'))
      }
    }

    function finishResponse(streamOutcome: ProviderStreamOutcome): void {
      if (!isActive()) return
      finishing = true
      const filterRemainder = textToolCallFilter.finish()
      if (filterRemainder) {
        input.onChunk(filterRemainder)
        if (settled || input.signal.aborted) return
      }
      if (streamOutcome.status !== 'completed') {
        settle(new ProviderStreamLifecycleError(streamOutcome, {
          text: fullText, traces, usage, responseId,
          ...(reportedExecution ? { reportedExecution } : {}),
        }))
        return
      }
      const citations = input.extractCitations(fullText, input.req.retrievalSources)
      if (settled || input.signal.aborted) return
      if (citations.length) {
        input.onCitations?.(citations)
        if (settled || input.signal.aborted) return
      }
      const result = dependencies.finalizeCompletion(buildChatCompletionResult({
        text: fullText,
        citations,
        traces,
        usage,
        responseId,
        reportedExecution,
        providerToolCalls,
        responseItems,
      }), fullText)
      if (settled || input.signal.aborted) return
      completionDelivered = true
      input.onDone({ ...result, streamOutcome })
      settle()
    }
  })
}

function buildChatCompletionResult(input: {
  text: string
  citations: MessageCitation[]
  traces: ProcessTrace[]
  usage?: MessageUsage
  responseId?: string
  reportedExecution?: ReportedProviderExecution
  providerToolCalls?: ProviderToolCall[]
  responseItems?: Record<string, unknown>[]
}): ProviderRuntimeCompletionResult {
  const executableToolCalls = finalizeProviderToolCalls(input.providerToolCalls)
  return {
    text: input.text,
    citations: input.citations,
    traces: input.traces,
    usage: input.usage,
    responseId: input.responseId,
    ...(input.reportedExecution ? { reportedExecution: input.reportedExecution } : {}),
    ...(executableToolCalls ? { providerToolCalls: executableToolCalls } : {}),
    ...(input.responseItems?.length ? { responseItems: input.responseItems } : {}),
  }
}

function providerRuntimeCancellationReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('AbortError')
  error.name = 'AbortError'
  return error
}
