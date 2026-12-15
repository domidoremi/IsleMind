import type { StreamEvent } from '@/core'
import type { ProviderExecutionTargetObserver } from '@/modules/providers'

export interface AssistantConversationProviderStreamHandle {
  readonly controller: AbortController
  readonly done: Promise<void>
}

export interface AssistantConversationActiveProviderStream {
  readonly controller: AbortController
  readonly messageId: string
  readonly flush?: () => void
  readonly done?: Promise<void>
}

export interface AssistantConversationProviderStreamProjection<TTrace> {
  pushText(chunk: string): void
  pushTrace(trace: TTrace): void
  flush(): void
}

export interface AssistantConversationProviderStreamingRuntimeDependencies<
  TRequest,
  TCompletion,
  TProviderError,
  TCitations,
  TTrace,
> {
  createProjection(input: {
    readonly conversationId: string
    readonly responseMessageId: string
    readonly isCurrent: () => boolean
  }): AssistantConversationProviderStreamProjection<TTrace>
  dispatch(
    request: TRequest,
    onChunk: (chunk: string) => void,
    onDone: (result: TCompletion) => void,
    onError: (error: TProviderError) => void,
    onCitations: (citations: TCitations) => void,
    onTrace: (trace: TTrace) => void,
  ): Promise<AssistantConversationProviderStreamHandle>
  getActiveStream(conversationId: string): AssistantConversationActiveProviderStream | undefined
  setActiveStream(
    conversationId: string,
    handle: AssistantConversationActiveProviderStream,
  ): void
  clearActiveStream(conversationId: string): void
  isMessageCancelled(input: {
    readonly conversationId: string
    readonly assistantMessageId: string
  }): boolean
}

export interface AssistantConversationProviderStreamingRuntimeInput<
  TRequest,
  TCompletion,
  TProviderError,
  TCitations,
  TTrace = unknown,
> {
  readonly conversationId: string
  readonly assistantMessageId: string
  readonly request: TRequest
  readonly requestController: AbortController
  /** A tool turn still needs every raw delta for evaluation and checkpointing. */
  readonly shouldProjectText?: (chunk: string, flush: () => void, isCurrent: () => boolean) => boolean
  readonly onTextDelta?: (chunk: string) => void
  readonly onTrace?: (trace: TTrace) => void
  readonly onStreamEvent?: (event: StreamEvent) => void
  readonly complete: (
    result: TCompletion,
    lifecycle: {
      readonly requestController: AbortController
      readonly flush: () => void
      readonly isCurrent: () => boolean
      readonly onStreamEvent?: (event: StreamEvent) => void
      readonly onExecutionTarget?: ProviderExecutionTargetObserver
    },
  ) => Promise<void>
  readonly completionFailed: (error: unknown, isCurrent?: () => boolean) => void | Promise<void>
  readonly providerFailed: (error: TProviderError, isCurrent?: () => boolean) => void | Promise<void>
  readonly citations: (citations: TCitations) => void
  readonly startFailed: (error: unknown, isCurrent?: () => boolean) => void | Promise<void>
}

export interface AssistantConversationProviderStreamingStarted {
  readonly kind: 'started'
  readonly handle: AssistantConversationProviderStreamHandle
}

export interface AssistantConversationProviderStreamingCancelled {
  readonly kind: 'cancelled'
}

export interface AssistantConversationProviderStreamingFailed {
  readonly kind: 'failed'
  readonly error: unknown
}

export type AssistantConversationProviderStreamingOutcome =
  | AssistantConversationProviderStreamingStarted
  | AssistantConversationProviderStreamingCancelled
  | AssistantConversationProviderStreamingFailed

/**
 * Owns the provider stream projection, callback bridge, active-handle
 * replacement, and settlement lifecycle. Concrete provider dispatch, message
 * state, and terminal projections remain injected by bootstrap.
 */
export function createAssistantConversationProviderStreamingRuntime<
  TRequest,
  TCompletion,
  TProviderError,
  TCitations,
  TTrace,
>(
  dependencies: AssistantConversationProviderStreamingRuntimeDependencies<
    TRequest,
    TCompletion,
    TProviderError,
    TCitations,
    TTrace
  >,
) {
  // Transport registration can disappear before asynchronous finalization ends.
  // Keep ownership through both phases, even when a newer stream finishes first.
  const owners = new Map<string, symbol>()

  async function start(
    input: AssistantConversationProviderStreamingRuntimeInput<
      TRequest,
      TCompletion,
      TProviderError,
      TCitations,
      TTrace
    >,
  ): Promise<AssistantConversationProviderStreamingOutcome> {
    if (isCancelled(input)) return { kind: 'cancelled' }

    const owner = Symbol()
    let completion: Promise<void> | undefined
    function retire() {
      if (owners.get(input.conversationId) === owner) owners.delete(input.conversationId)
    }

    let providerController: AbortController | undefined
    // Dispatch initially registers the request controller. Only the returned
    // transport may take over that registration, even for the same message.
    function owns(active: AssistantConversationActiveProviderStream): boolean {
      return active.messageId === input.assistantMessageId
        && (active.controller === input.requestController || active.controller === providerController)
    }

    function isCurrent(): boolean {
      if (owners.get(input.conversationId) !== owner) return false
      const active = dependencies.getActiveStream(input.conversationId)
      return !active || owns(active)
    }

    const projection = dependencies.createProjection({
      conversationId: input.conversationId,
      responseMessageId: input.assistantMessageId,
      isCurrent,
    })
    const flush = projection.flush

    function release(): boolean {
      flush()
      if (owners.get(input.conversationId) !== owner) return false
      const active = dependencies.getActiveStream(input.conversationId)
      if (!active) return true
      if (!owns(active)) return false
      dependencies.clearActiveStream(input.conversationId)
      return true
    }

    owners.set(input.conversationId, owner)
    dependencies.setActiveStream(input.conversationId, {
      controller: input.requestController,
      messageId: input.assistantMessageId,
      flush,
    })

    let terminalCallbackStarted = false
    let handle: AssistantConversationProviderStreamHandle
    try {
      handle = await dependencies.dispatch(
        input.request,
        (chunk) => {
          if (terminalCallbackStarted || !isCurrent() || isCancelled(input, providerController)) return
          if (input.shouldProjectText?.(chunk, flush, isCurrent) !== false) projection.pushText(chunk)
          input.onTextDelta?.(chunk)
        },
        (result) => {
          if (terminalCallbackStarted) return
          terminalCallbackStarted = true
          if (!isCurrent() || isCancelled(input, providerController)) {
            release()
            return
          }
          completion = input.complete(result, {
            requestController: input.requestController,
            flush,
            isCurrent,
            ...(input.onStreamEvent ? { onStreamEvent: input.onStreamEvent } : {}),
          }).catch((error) => {
            if (!release()) return
            if (!isCancelled(input, providerController)) return input.completionFailed(error, isCurrent)
          })
        },
        (error) => {
          if (terminalCallbackStarted) return
          terminalCallbackStarted = true
          if (!release()) return
          if (!isCancelled(input, providerController)) {
            completion = Promise.resolve(input.providerFailed(error, isCurrent))
          }
        },
        (citations) => {
          if (terminalCallbackStarted || !isCurrent() || isCancelled(input, providerController)) return
          input.citations(citations)
        },
        (trace) => {
          if (terminalCallbackStarted || !isCurrent() || isCancelled(input, providerController)) return
          projection.pushTrace(trace)
          input.onTrace?.(trace)
        },
      )
    } catch (error) {
      if (!completion) {
        const released = release()
        const cancelled = terminalCallbackStarted || !released || isCancelled(input, providerController)
          || (error instanceof Error && error.name === 'AbortError')
        terminalCallbackStarted = true
        try {
          if (cancelled) return { kind: 'cancelled' }
          await input.startFailed(error, isCurrent)
          return { kind: 'failed', error }
        } finally {
          retire()
        }
      }
      // A terminal callback already accepted the reply. A later dispatch
      // rejection only ends transport, just like a handle settling immediately.
      handle = { controller: input.requestController, done: Promise.resolve() }
    }
    providerController = handle.controller

    if (!isCurrent() || isCancelled(input, providerController)) {
      terminalCallbackStarted = true
      handle.controller.abort()
      release()
      retire()
      void handle.done.catch(() => undefined)
      return { kind: 'cancelled' }
    }

    // Completion may precede the handle. Do not republish a finished
    // stream, but still release its initial registration on settlement.
    if (!terminalCallbackStarted) {
      dependencies.setActiveStream(input.conversationId, {
        controller: handle.controller,
        messageId: input.assistantMessageId,
        flush,
        done: handle.done,
      })
    }
    const settle = (error?: unknown) => {
      // A settled transport cannot produce more projection events, even if
      // an adapter retained its callbacks after completion or cancellation.
      const missingTerminal = !terminalCallbackStarted
      terminalCallbackStarted = true
      const released = release()
      if (missingTerminal && released && !isCancelled(input, providerController)) {
        // Only the stream owner can distinguish an interrupted reply from
        // a superseded one after the replacement has already finished.
        const failure = error ?? new Error('The provider stream ended without a terminal lifecycle callback.')
        completion = Promise.resolve(input.startFailed(failure, isCurrent))
      }
      if (completion) void completion.then(retire, retire)
      else retire()
    }
    void handle.done.then(settle, settle)
    return { kind: 'started', handle }
  }

  function isCancelled(
    input: Pick<
      AssistantConversationProviderStreamingRuntimeInput<
        TRequest,
        TCompletion,
        TProviderError,
        TCitations,
        TTrace
      >,
      'conversationId' | 'assistantMessageId' | 'requestController'
    >,
    providerController?: AbortController,
  ): boolean {
    return input.requestController.signal.aborted || providerController?.signal.aborted === true || dependencies.isMessageCancelled({
      conversationId: input.conversationId,
      assistantMessageId: input.assistantMessageId,
    })
  }

  return { start }
}
