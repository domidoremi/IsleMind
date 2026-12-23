import { attributeConversationUsageRequest } from './conversationUsageRuntime'
import {
  createAssistantRunId,
  freezeChatRequest,
  snapshotPlainData,
  systemClock,
  type AssistantRunId,
  type IdGenerator,
  type JsonRecord,
  type ChatReasoningReplayPart,
  type ChatToolCallProviderMetadata,
  type ChatRequest,
  type GenerationParameterSources,
  type ProcessTrace,
  type Result,
  type StreamEvent,
} from '@/core'
import {
  createAssistantConversationDurableExecutionRuntime,
  AssistantToolRemoteCompactRequiredError,
  type AssistantContextPlanReceipt,
  type AssistantConversationWorkspaceWritebackHandoff,
  type AssistantRun,
  type AssistantActivityExecutionResult,
  type AssistantRuntimeErrorCode,
  type AssistantModelOperationSession,
  getAssistantRunMessageAttribution,
  projectOperationActivity,
} from '@/modules/assistant-runtime'
import { mergeIdenticalProviderCitations, snapshotProviderRuntimeRequest,
  type ProviderExecutionTarget, type ProviderRuntimeCompletionResult } from '@/modules/providers'
import {
  createProviderRuntimeAdapter,
  streamProviderChat,
  toRuntimeChatRequest,
} from '@/bootstrap/providerRuntime'
import {
  createContextSnapshotAssembler,
  createSqliteContextSnapshotRepository,
  type ContextCitation,
  type ContextSourceReference,
} from '@/modules/knowledge'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'
import { projectConversationAssistantFailure } from '@/bootstrap/conversationAssistantMessageProjection'
import { conversationAssistantProviderDispatchRuntime } from '@/bootstrap/conversationAssistantProviderDispatchRuntime'
import { applicationAssistantRuntime as assistantRuntime, assistantRunPersistence as runPersistence } from './applicationAssistantRuntime'
import { assistantRunBudgetStore } from './assistantRunGovernance'
import { prepareConversationContextSummary } from './conversationContextSummaryRuntime'
import { st } from '@/i18n/service'
import type { Attachment, Message } from '@/types/chatContracts'
import type { RetrievalSource } from '@/types/contextContracts'
import { preserveMessageIdentity } from '@/bootstrap/plainChatMessageIdentity'
import { clearActiveStream, getActiveStream } from '@/services/chatStreamLifecycle'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import { projectPendingModelOperation, recoverChatProjection } from '@/presentation/features/conversations/plainChatProjection'
import { getConversationStoreRestoreRevision, isConversationStoreRevisionCurrent } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { captureProviderRichContinuationBinding, type ProviderRichContinuationBinding } from './providerRichContinuationBinding'

const databaseProvider = createExpoSqliteDatabaseProvider()
const contextSnapshots = createSqliteContextSnapshotRepository(databaseProvider)
let idSequence = 0

const ids: IdGenerator = {
  next(prefix) {
    idSequence += 1
    return `${prefix}-${Date.now().toString(36)}-${idSequence.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  },
}

const assistantConversationDurableExecutionRuntime =
  createAssistantConversationDurableExecutionRuntime({
  ids,
  activityRuntime: assistantRuntime,
})

type ProviderDispatchInput = Parameters<
  typeof conversationAssistantProviderDispatchRuntime.dispatch
>[0]
type ProviderDispatchShape = Omit<ProviderDispatchInput, 'buildStreamLifecycle'>
type ProviderDispatchOutcome = Awaited<ReturnType<
  typeof conversationAssistantProviderDispatchRuntime.dispatch
>>
type ProviderPreparedDispatch = ReturnType<
  typeof conversationAssistantProviderDispatchRuntime.prepare
>
type ProviderStreamLifecycle = ReturnType<
  ProviderDispatchInput['buildStreamLifecycle']
>
type ConversationAssistantFinalizationReceipt =
  | { readonly kind: 'completed'; readonly output: string }
  | { readonly kind: 'skipped' }
type ConversationAssistantDurableStreamLifecycle = Omit<
  ProviderStreamLifecycle,
  'complete'
> & {
  readonly complete: (
    ...args: Parameters<ProviderStreamLifecycle['complete']>
  ) => Promise<ConversationAssistantFinalizationReceipt>
}

export type ConversationAssistantDurableDispatchInput = ProviderDispatchShape & {
  readonly buildStreamLifecycle: (
    input: Parameters<ProviderDispatchInput['buildStreamLifecycle']>[0],
  ) => ConversationAssistantDurableStreamLifecycle
  readonly runId?: AssistantRunId
  readonly workspaceWritebackHandoff?: AssistantConversationWorkspaceWritebackHandoff
  readonly sourceMessages: readonly Message[]
  readonly requestMessageId?: string
  readonly requestText: string
  readonly approvedToolContextIds: readonly string[]
  readonly contextReceipt?: AssistantContextPlanReceipt
  readonly modelOperationSession?: AssistantModelOperationSession
  readonly applicationSummaryBaseContext?: string
}

export type ConversationAssistantDurableDispatchOutcome =
  | {
      readonly kind: 'terminal'
      readonly outcome:
        | { readonly kind: 'paused' }
        | { readonly kind: 'cancelled' }
        | { readonly kind: 'failed'; readonly error: unknown }
    }
  | {
      readonly kind: 'dispatched'
      readonly runId: AssistantRunId
      readonly completion: Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
      readonly providerDispatchOutcome: ProviderDispatchOutcome
    }

export interface ConversationAssistantDurableExecutionRuntimeDependencies {
  readonly durableExecutionRuntime: ReturnType<
    typeof createAssistantConversationDurableExecutionRuntime
  >
  readonly providerDispatchRuntime: Pick<
    typeof conversationAssistantProviderDispatchRuntime,
    'prepare' | 'dispatchPrepared'
  >
  readonly createContextSnapshot: typeof createDurableContextSnapshot
  projectStartFailure(input: ConversationAssistantDurableDispatchInput): void
}

export function createConversationAssistantDurableExecutionRuntime(
  dependencies: ConversationAssistantDurableExecutionRuntimeDependencies,
) {
  return {
  async dispatch(
    input: ConversationAssistantDurableDispatchInput,
  ): Promise<ConversationAssistantDurableDispatchOutcome> {
    const revision = getConversationStoreRestoreRevision()
    let preparedDispatch: ProviderPreparedDispatch
    let canonicalRequest: ChatRequest
    let applicationSummary: Awaited<ReturnType<typeof prepareConversationContextSummary>>
    try {
      if (input.requestController.signal.aborted) return { kind: 'terminal', outcome: { kind: 'cancelled' } }
      input = snapshotRichDispatchInput(input)
      preparedDispatch = dependencies.providerDispatchRuntime.prepare(
        input as unknown as ProviderDispatchInput,
      )
      canonicalRequest = createCanonicalRichRequest(input, preparedDispatch.request)
      canonicalRequest = freezeChatRequest(
        input.modelOperationSession
          ? input.modelOperationSession.prepareRequest(canonicalRequest)
          : canonicalRequest,
      )
      const toolDeclarations = input.modelOperationSession?.describeDeclarations?.(canonicalRequest)
      if (toolDeclarations && input.contextReceipt) {
        input = { ...input, contextReceipt: { ...input.contextReceipt, toolDeclarations } }
      }
      preparedDispatch = bindCanonicalRichToolDeclarations(
        input,
        preparedDispatch,
        canonicalRequest,
      )
      if (!input.modelOperationSession && !input.workspaceWritebackHandoff && !input.approvedToolContextIds.length) {
        applicationSummary = await prepareConversationContextSummary({
          request: preparedDispatch.request, receipt: input.contextReceipt,
          baseContextPrompt: input.applicationSummaryBaseContext, sourceMessages: input.sourceMessages,
        })
      }
    } catch (error) {
      if (input.requestController.signal.aborted) return { kind: 'terminal', outcome: { kind: 'cancelled' } }
      dependencies.projectStartFailure(input)
      return { kind: 'terminal', outcome: { kind: 'failed', error } }
    }

    let contextOutcome: Awaited<ReturnType<typeof dependencies.createContextSnapshot>>
    try {
      // In a deferred run this snapshot describes source context only. The exact
      // main message/prompt selection is captured with its receipt below.
      contextOutcome = await dependencies.createContextSnapshot(applicationSummary
        ? { ...input, contextPrompt: input.applicationSummaryBaseContext ?? '' } : input)
    } catch (error) {
      if (input.requestController.signal.aborted) return { kind: 'terminal', outcome: { kind: 'cancelled' } }
      dependencies.projectStartFailure(input)
      return { kind: 'terminal', outcome: { kind: 'failed', error } }
    }
    if (input.requestController.signal.aborted) return { kind: 'terminal', outcome: { kind: 'cancelled' } }
    if (!contextOutcome.ok) {
      if (contextOutcome.error.code === 'cancelled') {
        return { kind: 'terminal', outcome: { kind: 'cancelled' } }
      }
      dependencies.projectStartFailure(input)
      return {
        kind: 'terminal',
        outcome: { kind: 'failed', error: contextOutcome.error },
      }
    }

    let terminalLifecycleStarted = false
    const durableOutcome = await dependencies.durableExecutionRuntime.start<ProviderDispatchOutcome>({
      runId: input.runId,
      conversationId: input.conversationId,
      responseMessageId: input.assistantMessageId,
      providerId: input.provider.id,
      // Keep original request identity until the wire observer records its actual producer.
      model: canonicalRequest.model,
      ...(applicationSummary ? { deferFirstRequestCapture: true } : {
        request: canonicalRequest,
        contextReceipt: input.contextReceipt,
      }),
      context: contextOutcome.value.snapshot,
      allowTaggedToolCalls: !!input.modelOperationSession,
      workspaceWritebackHandoff: input.workspaceWritebackHandoff,
      cancellationSignal: input.requestController.signal,
      onPersisted({ run }) {
        const attribution = getAssistantRunMessageAttribution(run)
        if (!attribution) return
        const message = useChatStore.getState().conversations.find((item) => item.id === input.conversationId)?.messages.find((item) => item.id === input.assistantMessageId)
        if (message && (message.providerId !== attribution.providerId || message.model !== attribution.model || message.generationProtocol?.adapterId !== attribution.generationProtocol?.adapterId)) {
          useChatStore.getState().updateMessage(input.conversationId, input.assistantMessageId, attribution)
        }
      },
      async execute({ run, signal, started, checkpointFirstProviderDispatch, checkpointStreamEvent, continueProviderTurns, recordProviderExecutionTarget }) {
        // A Harness pause aborts transport work, not the external user's cancel
        // authority. Feeding this signal back to input.requestController would
        // turn every pause (including budget/background pauses) into cancellation.
        const workController = new AbortController()
        let summaryHoldId: string | undefined
        let executionTarget: ProviderExecutionTarget | undefined
        let continuationBinding: ProviderRichContinuationBinding | undefined
        let continuationsOpen = true
        let activitySettled = false
        let checkpointFailure: unknown
        let checkpointTail = Promise.resolve()
        const toolCallPrefix = '<islemind_tool_call'
        let firstTextTail = ''
        let firstTaggedToolTurn = false
        const firstCalls: Array<{
          callId: string
          name: string
          arguments: JsonRecord
          providerMetadata?: ChatToolCallProviderMetadata
        }> = []
        let firstReasoningReplay: readonly ChatReasoningReplayPart[] = Object.freeze([])
        let settleActivity!: (result: AssistantActivityExecutionResult) => void
        const activityCompletion = new Promise<AssistantActivityExecutionResult>((resolve) => {
          settleActivity = (result) => {
            if (activitySettled) return
            activitySettled = true
            resolve(result)
          }
        })
        const awaitActivityCompletion = async (): Promise<AssistantActivityExecutionResult> => {
          const result = await activityCompletion
          if (checkpointFailure) throw checkpointFailure
          return result
        }
        const observeUserStop = (): boolean => {
          const message = useChatStore.getState().conversations.find((item) => item.id === input.conversationId)
            ?.messages.find((item) => item.id === input.assistantMessageId)
          // UI Stop aborts the registered provider handle, not the caller's
          // controller. Preserve that explicit cancellation without turning a
          // Harness pause or a checkpoint failure into a user cancellation.
          if (checkpointFailure || message?.status !== 'cancelled') return false
          input.requestController.abort()
          return true
        }
        const failActivity = (error: unknown) => {
          observeUserStop()
          settleActivity({
            outcome: 'failed',
            failureMessage: error instanceof Error
              ? error.message
            : 'The provider stream did not complete successfully.',
          })
        }
        // Runtime owns the bounded/coalescing checkpoint buffer. Keep only its
        // latest ordered receipt, not a second promise chain retaining every event.
        const queueStreamEvent = (event: StreamEvent): void => {
          if (activitySettled || checkpointFailure || signal.aborted || input.requestController.signal.aborted) return
          if (event.type === 'tool-call') {
            firstCalls.push({
              callId: event.toolCallId,
              name: event.toolName,
              arguments: snapshotPlainData(event.arguments ?? {}),
              ...(event.providerMetadata ? { providerMetadata: snapshotPlainData(event.providerMetadata) } : {}),
            })
          } else if (event.type === 'provider-continuation-state') {
            if (executionTarget && (event.binding.providerId !== executionTarget.providerId || event.binding.model !== executionTarget.model)) {
              checkpointFailure = new Error('The continuation replay does not match its actual producing route.')
              workController.abort(checkpointFailure)
              return
            }
            firstReasoningReplay = snapshotPlainData(event.reasoningReplay ?? [])
          }
          if (typeof checkpointStreamEvent !== 'function' || checkpointFailure) return
          const next = checkpointStreamEvent(event)
          if (next === checkpointTail) return
          checkpointTail = next
          void next.catch((error) => {
            checkpointFailure = error
            workController.abort(error)
          })
        }
        const settleFailureAfterCheckpoint = (
          error: unknown,
          callback: () => void | Promise<void>,
          isCurrent?: () => boolean,
        ) => {
          terminalLifecycleStarted = true
          const projectFailure = async () => {
            if (signal.aborted || input.requestController.signal.aborted || observeUserStop()) {
              settleActivity({ outcome: 'cancelled' })
              return
            }
            if (!isConversationStoreRevisionCurrent(revision) || (isCurrent && !isCurrent())) {
              failActivity(error)
              return
            }
            try {
              await callback()
            } catch (callbackError) {
              failActivity(callbackError)
              return
            }
            failActivity(error)
          }
          return checkpointTail.then(projectFailure, projectFailure)
        }
        const abortRequest = () => workController.abort(signal.reason)
        signal.addEventListener('abort', abortRequest, { once: true })
        if (signal.aborted) abortRequest()
        let ownsReply: (() => boolean) | undefined
        const canProjectOperation = () => isConversationStoreRevisionCurrent(revision)
          && !signal.aborted && !input.requestController.signal.aborted && !workController.signal.aborted
          && (ownsReply?.() ?? true)
        const upsertReplyTrace = (trace: ProcessTrace) => {
          const streaming = useChatStreamingStore.getState()
          if (streaming.activeStreams.get(`${input.conversationId}:${input.assistantMessageId}`) === true) {
            streaming.upsertTrace(input.conversationId, input.assistantMessageId, trace)
          } else {
            useChatStore.getState().upsertMessageTrace(input.conversationId, input.assistantMessageId, trace)
          }
        }
        const unsubscribeOperations = input.modelOperationSession ? assistantRuntime.subscribe((event) => {
          if (event.run.id !== run.id || !event.journalEntry || !canProjectOperation()) return
          const trace = projectOperationActivity(event.journalEntry)
          if (!trace) return
          upsertReplyTrace(trace)
          useChatStore.getState().transitionMessageLifecycle(input.conversationId, input.assistantMessageId,
            trace.status === 'running' || trace.status === 'pending' ? 'tool_calling' : 'tool_result',
            { at: event.journalEntry.occurredAt, traceId: trace.id })
        }) : undefined

        try {
          let savedSummary: {
            compression: AssistantContextPlanReceipt['compression']
            isSelectionPolicyCurrent: () => boolean
          } | undefined
          if (applicationSummary) {
            if (!checkpointFirstProviderDispatch || !recordProviderExecutionTarget) {
              throw new Error('The summary run cannot checkpoint and admit its main provider request.')
            }
            const selected = await applicationSummary(run, workController.signal, id => { summaryHoldId = id })
            if (workController.signal.aborted) throw workController.signal.reason ?? new DOMException('Stopped', 'AbortError')
            if (selected.payload) {
              const request = Object.freeze({ ...preparedDispatch.request, ...selected.payload })
              preparedDispatch = Object.freeze({ request })
              canonicalRequest = freezeChatRequest(createCanonicalRichRequest(input, request))
            }
            await checkpointFirstProviderDispatch({ request: canonicalRequest, contextReceipt: selected.receipt,
              ...(selected.summaryRecovery ? { summaryRecovery: selected.summaryRecovery } : {}) })
            if (selected.payload) savedSummary = {
              compression: selected.receipt.compression,
              isSelectionPolicyCurrent: selected.payload.isSelectionPolicyCurrent,
            }
          }
          const previousTargetObserver = preparedDispatch.request.onExecutionTarget
          const attributedDispatch = { ...preparedDispatch, request: {
            ...preparedDispatch.request,
            ...(applicationSummary ? { usageContext: { source: 'chat' as const, runId: run.id } } : {}),
            signal: workController.signal,
            onExecutionTarget: async (target: Parameters<NonNullable<typeof recordProviderExecutionTarget>>[0]) => {
              const captured = snapshotPlainData(target)
              await previousTargetObserver?.(captured)
              try {
                await recordProviderExecutionTarget?.(captured, summaryHoldId)
                summaryHoldId = undefined
                executionTarget = captured
              }
              catch (error) { checkpointFailure = error; throw error }
              if (preparedDispatch.request.executionConstraint) {
                continuationBinding = await captureProviderRichContinuationBinding(
                  { ...snapshotProviderRuntimeRequest(preparedDispatch.request), signal: workController.signal },
                  captured,
                  {
                    signal: input.requestController.signal,
                    isCurrent: () => continuationsOpen && !activitySettled && !checkpointFailure && !signal.aborted,
                  },
                )
              }
            },
          } }
          const providerDispatchOutcome =
            await dependencies.providerDispatchRuntime.dispatchPrepared({
              ...input,
              requestController: workController,
              onStreamEvent: queueStreamEvent,
              buildStreamLifecycle(lifecycleInput) {
                const lifecycle = input.buildStreamLifecycle(lifecycleInput)
                const currentStreamingReply = () => canProjectOperation()
                  ? useChatStore.getState().conversations.find(item => item.id === input.conversationId)?.messages
                    .find(item => item.id === input.assistantMessageId && item.status === 'streaming')
                  : undefined
                const canProjectReplyText = () => !!currentStreamingReply()
                const resetReplyText = () => useChatStreamingStore.getState().resetContent(
                  input.conversationId, input.assistantMessageId,
                )
                const durableLifecycle = {
                  ...lifecycle,
                  shouldProjectText(chunk: string, flush: () => void, isCurrent: () => boolean) {
                    if (!input.modelOperationSession) return true
                    if (firstTaggedToolTurn) return false
                    const text = firstTextTail + chunk
                    firstTextTail = text.slice(1 - toolCallPrefix.length)
                    if (!text.includes(toolCallPrefix)) return true
                    firstTaggedToolTurn = true
                    // Stop can commit the visible buffer before provider completion.
                    flush()
                    if (isCurrent() && canProjectReplyText()) resetReplyText()
                    return false
                  },
                  async complete(...args: Parameters<typeof lifecycle.complete>) {
                    terminalLifecycleStarted = true
                    try {
                      await checkpointTail
                      if (checkpointFailure) throw checkpointFailure
                      if (signal.aborted || input.requestController.signal.aborted || observeUserStop()) {
                        settleActivity({ outcome: 'cancelled' })
                        return
                      }
                      let [result, completionContext] = args
                      // A checkpoint can still be paused or revoked before dispatch. Project only
                      // once the reply arrives, before finalization flushes the streaming traces.
                      if (savedSummary && completionContext.isCurrent() && currentStreamingReply()?.role === 'assistant'
                        && savedSummary.isSelectionPolicyCurrent()) {
                        upsertReplyTrace(applicationSummaryTrace(run.id, savedSummary.compression))
                      }
                      if (
                        input.modelOperationSession
                        && continueProviderTurns
                        && (firstCalls.length || result.text.includes(toolCallPrefix))
                      ) {
                        ownsReply = completionContext.isCurrent
                        if (!firstTaggedToolTurn && canProjectReplyText()) {
                          // Drain the first turn before clearing it, so a late flush cannot restore its narration.
                          completionContext.flush()
                          if (canProjectReplyText()) resetReplyText()
                        }
                        // Canonical tool turns cannot reconstruct native compaction state yet.
                        // Stop before tool execution or confirmation instead of sending a weaker request.
                        if (preparedDispatch.request.settings.remoteCompactMode === 'required') {
                          throw new AssistantToolRemoteCompactRequiredError(st('chatRunner.error.remoteCompactToolContinuationUnsupported'))
                        }
                        if (preparedDispatch.request.executionConstraint && !continuationBinding) {
                          throw new Error('The admitted Rich turn has no actual producing-route binding.')
                        }
                        const continuationResults: ProviderRuntimeCompletionResult[] = []
                        const attachmentMessageId = input.attachments.length
                          ? [...canonicalRequest.messages].reverse().find((message) => message.role === 'user')?.id
                          : undefined
                        if (input.attachments.length && !attachmentMessageId) {
                          throw new Error('The original attachment message is unavailable.')
                        }
                        const continuationProvider = continuationBinding?.provider
                          ?? (!executionTarget || executionTarget.providerId === input.provider.id
                            ? input.provider : input.fallbackProviders.find((provider) => provider.id === executionTarget?.providerId))
                        if (!continuationProvider) throw new Error('The actual continuation provider is no longer available.')
                        const adapter = createProviderRuntimeAdapter({
                          provider: continuationProvider,
                          settings: input.settings,
                          attachmentMessageId,
                          streamChat: createRichContinuationStream({ ...input, requestController: workController },
                            continuationResults, continuationBinding),
                        })
                        let projectedText = false
                        const continuationResult = await continueProviderTurns({
                          request: canonicalRequest,
                          session: input.modelOperationSession,
                          calls: firstCalls,
                          reasoningReplay: firstReasoningReplay,
                          outputText: result.text,
                          onStreamEvent(event, isToolTurn) {
                            if (!canProjectReplyText()) return
                            if (isToolTurn) {
                              if (projectedText) resetReplyText()
                              projectedText = false
                            } else if (event.type === 'text-delta') {
                              projectedText = true
                              useChatStreamingStore.getState().appendContent(input.conversationId, input.assistantMessageId, event.text)
                            }
                          },
                          stream(request, options) {
                            if (continuationBinding && (!request.providerStateBinding
                              || request.providerStateBinding.providerId !== continuationBinding.constraint.identity.providerId
                              || request.providerStateBinding.model !== continuationBinding.constraint.identity.model
                              || request.providerId !== request.providerStateBinding.providerId
                              || request.model !== request.providerStateBinding.model)) {
                              throw new Error('The canonical continuation does not match its actual producing route.')
                            }
                            if (projectedText && canProjectReplyText()) resetReplyText()
                            projectedText = false
                            return adapter.stream(request, options)
                          },
                        })
                        if (continuationResult.pendingConfirmation) {
                          if (canProjectOperation() && !observeUserStop()) {
                            completionContext.flush()
                            // The guarded flush clears only the snapshot it persisted.
                            await projectPendingModelOperation({
                              conversationId: input.conversationId,
                              messageId: input.assistantMessageId,
                              isCurrent: canProjectOperation,
                            }, continuationResult.pendingConfirmation)
                          }
                          // The Harness owns the durable awaiting-confirmation
                          // state. Do not run normal reply finalization/writeback.
                          settleActivity({})
                          return
                        }
                        result = {
                          ...mergeProviderCompletionResults(result, continuationResults),
                          text: continuationResult.outputText,
                          providerToolCalls: undefined,
                        }
                      }
                      const finalization = await lifecycle.complete(result, {
                        ...completionContext,
                        onStreamEvent: queueStreamEvent,
                        onExecutionTarget: attributedDispatch.request.onExecutionTarget,
                        ...(continuationBinding ? { providerContinuation: Object.freeze({
                          provider: continuationBinding.provider,
                          model: continuationBinding.constraint.identity.model,
                          admit: continuationBinding.bind,
                        }) } : {}),
                      })
                      // Finalization may execute provider/MCP revisions that
                      // emit additional normalized events. Fence terminal run
                      // success on those writes as well.
                      await checkpointTail
                      if (checkpointFailure) throw checkpointFailure
                      settleActivity(finalization.kind === 'completed'
                        ? { outcome: 'succeeded', outputText: finalization.output }
                        : { outcome: 'cancelled' })
                    } catch (error) {
                      failActivity(error)
                      throw error
                    }
                  },
                  completionFailed(error: unknown, isCurrent?: () => boolean) {
                    return settleFailureAfterCheckpoint(error, () => lifecycle.completionFailed(error), isCurrent)
                  },
                  providerFailed(error: Parameters<typeof lifecycle.providerFailed>[0], isCurrent?: () => boolean) {
                    return settleFailureAfterCheckpoint(error, () => lifecycle.providerFailed(error), isCurrent)
                  },
                  startFailed(error: unknown, isCurrent?: () => boolean) {
                    return settleFailureAfterCheckpoint(error, () => lifecycle.startFailed(error), isCurrent)
                  },
                }
                return durableLifecycle
              },
            }, attributedDispatch)
          const streamingOutcome = providerDispatchOutcome.streamingOutcome
          if (streamingOutcome.kind !== 'started') {
            failActivity(
              streamingOutcome.kind === 'failed'
                ? streamingOutcome.error
                : new Error('The provider stream was cancelled before it started.'),
            )
            return await awaitActivityCompletion()
          }

          const publication = started(providerDispatchOutcome)
          if (publication.kind !== 'published') {
            workController.abort()
            failActivity(new Error(`Durable Chat start publication was rejected: ${publication.reason}`))
            return await activityCompletion
          }

          // The stream owner projects failures. If cancellation or replacement
          // suppressed its callbacks, settle only this run without touching chat.
          const settleUnreported = (error?: unknown) => {
            if (!terminalLifecycleStarted) failActivity(error ?? new Error('The provider stream was cancelled.'))
          }
          void streamingOutcome.handle.done.then(settleUnreported, settleUnreported)

          return await awaitActivityCompletion()
        } finally {
          continuationsOpen = false
          unsubscribeOperations?.()
          signal.removeEventListener('abort', abortRequest)
          if (summaryHoldId !== undefined) await assistantRunBudgetStore.releaseMainHold(run.id, summaryHoldId)
        }
      },
    })

    const recoverPause = async (run: AssistantRun) => {
      const isCurrent = () => isConversationStoreRevisionCurrent(revision)
        && !input.requestController.signal.aborted && !getActiveStream(input.conversationId)
      if (!isCurrent()) return
      try {
        await recoverChatProjection(run, isCurrent)
      } catch {
        // The run is durably paused even if the message flush failed.
        const chat = useChatStore.getState()
        if (isCurrent() && chat.currentId === input.conversationId) chat.setError(st('messageBubble.pausedResponse'))
      }
    }
    if (durableOutcome.kind === 'terminal') {
      if (durableOutcome.result.ok && durableOutcome.result.value.status === 'paused') {
        // A pause before transport publication can leave the reply session's
        // placeholder registered. Recovery requires an idle conversation.
        const active = getActiveStream(input.conversationId)
        if (active?.controller === input.requestController && active.messageId === input.assistantMessageId) {
          clearActiveStream(input.conversationId)
        }
        await recoverPause(durableOutcome.result.value)
        return { kind: 'terminal', outcome: { kind: 'paused' } }
      }
      if (!durableOutcome.result.ok && durableOutcome.result.error.code === 'cancelled') {
        return { kind: 'terminal', outcome: { kind: 'cancelled' } }
      }
      if (!terminalLifecycleStarted) dependencies.projectStartFailure(input)
      return {
        kind: 'terminal',
        outcome: {
          kind: 'failed',
          error: durableOutcome.result.ok
            ? new Error('Durable Chat execution completed before provider start publication.')
            : durableOutcome.result.error,
        },
      }
    }

    return {
      kind: 'dispatched',
      runId: durableOutcome.runId,
      completion: durableOutcome.completion.then(async result => {
        if (result.ok && result.value.status === 'paused') await recoverPause(result.value)
        return result
      }),
      providerDispatchOutcome: durableOutcome.value,
    }
  },
  }
}

function applicationSummaryTrace(runId: AssistantRunId, compression: AssistantContextPlanReceipt['compression']): ProcessTrace {
  return {
    id: `context-summary:${runId}`, type: 'system', status: 'done', completedAt: systemClock.now(),
    title: st('chatRunner.trace.contextPackTitle'), content: st('chatRunner.trace.compactApplicationSummaryApplied'),
    metadata: {
      compressionTriggered: compression.triggered, compressionStrategy: compression.strategy,
      summarySourceMessageCount: compression.sourceMessageCount, summaryKeptMessageCount: compression.keptMessageCount,
      compressionSourceTokens: compression.sourceTokens, compressionCompressedTokens: compression.compressedTokens,
      compressionEstimatedSavedTokens: compression.estimatedSavedTokens, compressionRatio: compression.compressionRatio,
    },
  }
}

export const conversationAssistantDurableExecutionRuntime =
  createConversationAssistantDurableExecutionRuntime({
    durableExecutionRuntime: assistantConversationDurableExecutionRuntime,
    providerDispatchRuntime: conversationAssistantProviderDispatchRuntime,
    createContextSnapshot: createDurableContextSnapshot,
    projectStartFailure: projectDurableStartFailure,
  })

export function allocateConversationAssistantRunId(): AssistantRunId {
  return createAssistantRunId(ids)
}

async function createDurableContextSnapshot(
  input: ConversationAssistantDurableDispatchInput,
) {
  const sources = buildContextSources(
    input.retrievalSources,
    input.attachments,
    input.approvedToolContextIds,
  )
  const citations = buildContextCitations(input.retrievalSources)
  const assembler = createContextSnapshotAssembler({
    clock: systemClock,
    ids,
    repository: contextSnapshots,
    retriever: {
      async retrieve() {
        return {
          providerContext: input.contextPrompt,
          sources,
          citations,
        }
      },
    },
  })
  return assembler.assemble({
    conversationId: input.conversationId,
    conversationMessageIds: input.sourceMessages.map((message) => message.id),
    ...(input.requestMessageId ? { requestMessageId: input.requestMessageId } : {}),
    requestText: input.requestText,
    cancellationSignal: input.requestController.signal,
  })
}

function buildContextSources(
  retrievalSources: readonly RetrievalSource[],
  attachments: readonly Attachment[],
  approvedToolContextIds: readonly string[],
): ContextSourceReference[] {
  return [
    ...retrievalSources.map((source) => ({
      id: source.id,
      kind: source.type,
      title: source.title,
      ...(source.url ?? source.sourceUri
        ? { sourceUri: source.url ?? source.sourceUri }
        : {}),
      ...(typeof (source.rerankScore ?? source.score) === 'number'
        ? { score: source.rerankScore ?? source.score }
        : {}),
    })),
    ...attachments.map((attachment) => ({
      id: attachment.id,
      kind: 'attachment' as const,
      title: attachment.name,
      sourceUri: attachment.uri,
    })),
    ...approvedToolContextIds.map((id) => ({
      id,
      kind: 'tool' as const,
      title: id,
    })),
  ]
}

function buildContextCitations(
  retrievalSources: readonly RetrievalSource[],
): ContextCitation[] {
  return retrievalSources.map((source) => ({
    id: source.id,
    type: source.type,
    title: source.title,
    ...(source.excerpt ?? source.content
      ? { excerpt: source.excerpt ?? source.content }
      : {}),
    ...(source.url ? { url: source.url } : {}),
    ...(source.documentId ? { documentId: source.documentId } : {}),
    ...(source.chunkId ? { chunkId: source.chunkId } : {}),
    ...(typeof (source.rerankScore ?? source.score) === 'number'
      ? { score: source.rerankScore ?? source.score }
      : {}),
  }))
}

function createCanonicalRichRequest(
  input: ConversationAssistantDurableDispatchInput,
  request: ProviderPreparedDispatch['request'],
): ChatRequest {
  const messages = preserveMessageIdentity(
    request.messages
      .flatMap((message) => (
        message.role === 'user' || message.role === 'assistant'
          ? [{
              role: message.role,
              content: typeof message.content === 'string' ? message.content : '',
            }]
          : []
      )),
    input.sourceMessages.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.content,
    })),
  )
  const requestedCapabilities = [
    ...(request.attachments.length ? ['attachments'] : []),
    ...(request.providerToolDeclarations?.length ? ['tools'] : []),
    // External search is already packed into context. Only provider-native
    // search needs a wire capability and must survive confirmation recovery.
    ...(request.webSearchMode === 'native' ? ['native-search'] : []),
    ...(request.remoteCompactEligible ? ['remote-compact'] : []),
  ]
  return {
    schema: 'islemind.chat-request.v1',
    conversationId: request.conversationId,
    providerId: request.provider.id,
    model: request.model,
    messages,
    ...(request.systemPrompt || request.contextPrompt
      ? { systemPrompt: [request.systemPrompt, request.contextPrompt].filter(Boolean).join('\n\n') }
      : {}),
    temperature: request.temperature,
    topP: request.topP,
    topK: request.topK,
    reasoningEffort: request.reasoningEffort,
    maxTokens: request.maxTokens,
    generationParameterSources: { ...request.generationParameterSources,
      maxTokens: request.generationParameterSources?.maxTokens === 'explicit' ? 'explicit' : 'internal-policy' },
    ...(request.modelParameterBaseline ? { modelParameterBaseline: request.modelParameterBaseline } : {}),
    requestedCapabilities: requestedCapabilities.length
      ? Object.freeze(requestedCapabilities)
      : undefined,
  }
}

function bindCanonicalRichToolDeclarations(
  input: ConversationAssistantDurableDispatchInput,
  prepared: ProviderPreparedDispatch,
  canonicalRequest: ChatRequest,
): ProviderPreparedDispatch {
  const declarations = input.modelOperationSession
    ? toRuntimeChatRequest(
        { provider: input.provider, settings: input.settings },
        canonicalRequest,
      ).providerToolDeclarations
    : prepared.request.providerToolDeclarations
  return Object.freeze({
    request: Object.freeze({
      ...prepared.request,
      // The canonical prompt includes both packed context and the tagged tool
      // protocol. Forward it to the first transport, not only to the journal.
      ...(input.modelOperationSession ? {
        systemPrompt: canonicalRequest.systemPrompt,
        contextPrompt: undefined,
      } : {}),
      maxTokens: canonicalRequest.maxTokens ?? prepared.request.maxTokens,
      generationParameterSources: canonicalRequest.generationParameterSources,
      providerToolDeclarations: declarations?.length
        ? freezePreparedValue(declarations)
        : undefined,
    }),
  })
}

function freezePreparedValue<Value>(value: Value): Value {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    freezePreparedValue(child)
  }
  return Object.freeze(value)
}

function snapshotRichDispatchInput(
  input: ConversationAssistantDurableDispatchInput,
): ConversationAssistantDurableDispatchInput {
  const snapshots = new WeakMap<object, unknown>()
  return {
    ...input,
    provider: snapshotPlainData(input.provider, snapshots),
    settings: snapshotPlainData(input.settings, snapshots),
    runtimeConversation: snapshotPlainData(input.runtimeConversation, snapshots),
    attachments: snapshotPlainData(input.attachments, snapshots),
    messages: snapshotPlainData(input.messages, snapshots),
    retrievalSources: snapshotPlainData(input.retrievalSources, snapshots),
    fallbackProviders: snapshotPlainData(input.fallbackProviders, snapshots),
    remoteCompactFallback: snapshotPlainData(input.remoteCompactFallback, snapshots),
    providerToolDeclarations: snapshotPlainData(input.providerToolDeclarations, snapshots),
    executionConstraint: snapshotPlainData(input.executionConstraint, snapshots),
    sourceMessages: snapshotPlainData(input.sourceMessages, snapshots),
    approvedToolContextIds: snapshotPlainData(input.approvedToolContextIds, snapshots),
    contextReceipt: snapshotPlainData(input.contextReceipt, snapshots),
    workspaceWritebackHandoff: snapshotPlainData(input.workspaceWritebackHandoff, snapshots),
  }
}

function createRichContinuationStream(
  input: ConversationAssistantDurableDispatchInput,
  results: ProviderRuntimeCompletionResult[],
  binding?: ProviderRichContinuationBinding,
) {
  return async (
    request: Parameters<NonNullable<Parameters<typeof createProviderRuntimeAdapter>[0]['streamChat']>>[0],
    onChunk: Parameters<NonNullable<Parameters<typeof createProviderRuntimeAdapter>[0]['streamChat']>>[1],
    onDone: Parameters<NonNullable<Parameters<typeof createProviderRuntimeAdapter>[0]['streamChat']>>[2],
    onError: Parameters<NonNullable<Parameters<typeof createProviderRuntimeAdapter>[0]['streamChat']>>[3],
    onCitations?: Parameters<NonNullable<Parameters<typeof createProviderRuntimeAdapter>[0]['streamChat']>>[4],
    onTrace?: Parameters<NonNullable<Parameters<typeof createProviderRuntimeAdapter>[0]['streamChat']>>[5],
  ) => {
    const continuationRequest = {
      ...request,
      attachments: input.attachments,
      // Continuations already carry packed context in the canonical system prompt.
      contextPrompt: undefined,
      retrievalSources: input.retrievalSources,
      webSearchMode: input.webSearchMode,
      fallbackProviders: input.fallbackProviders,
      remoteCompactEligible: false,
      remoteCompactFallback: undefined,
      previousResponseId: undefined,
    }
    const attributedRequest = attributeConversationUsageRequest(
      binding ? await binding.bind(continuationRequest) : continuationRequest,
      input.conversationId, input.assistantMessageId, 'tool-continuation',
    )
    return streamProviderChat(attributedRequest, onChunk, (result) => {
      results.push(result)
      onDone(result)
    }, onError, onCitations, onTrace).then((handle) => {
      void handle.done.catch(() => undefined)
      return handle
    })
  }
}

function mergeProviderCompletionResults(
  initial: ProviderRuntimeCompletionResult,
  continuations: readonly ProviderRuntimeCompletionResult[],
): ProviderRuntimeCompletionResult {
  let merged = initial
  for (const continuation of continuations) {
    merged = {
      ...merged,
      ...continuation,
      text: continuation.text || merged.text,
      usage: mergeProviderUsage(merged.usage, continuation.usage),
      citations: mergeProviderCitations(merged.citations, continuation.citations),
      traces: [...(merged.traces ?? []), ...(continuation.traces ?? [])],
      providerToolCalls: continuation.providerToolCalls,
    }
  }
  return merged
}

function mergeProviderUsage(
  base: ProviderRuntimeCompletionResult['usage'],
  extra: ProviderRuntimeCompletionResult['usage'],
): ProviderRuntimeCompletionResult['usage'] {
  if (!base) return extra
  if (!extra) return base
  const add = (left?: number, right?: number): number | undefined => {
    if (typeof left !== 'number') return right
    if (typeof right !== 'number') return left
    return left + right
  }
  return {
    source: base.source === 'provider' && extra.source === 'provider' ? 'provider' : 'estimated',
    inputTokens: add(base.inputTokens, extra.inputTokens),
    outputTokens: add(base.outputTokens, extra.outputTokens),
    totalTokens: add(base.totalTokens, extra.totalTokens),
    ...(add(base.cacheCreationInputTokens, extra.cacheCreationInputTokens) === undefined
      ? {}
      : { cacheCreationInputTokens: add(base.cacheCreationInputTokens, extra.cacheCreationInputTokens) }),
    ...(add(base.cacheReadInputTokens, extra.cacheReadInputTokens) === undefined
      ? {}
      : { cacheReadInputTokens: add(base.cacheReadInputTokens, extra.cacheReadInputTokens) }),
    ...(add(base.cachedInputTokens, extra.cachedInputTokens) === undefined
      ? {}
      : { cachedInputTokens: add(base.cachedInputTokens, extra.cachedInputTokens) }),
    ...(add(base.reasoningTokens, extra.reasoningTokens) === undefined
      ? {}
      : { reasoningTokens: add(base.reasoningTokens, extra.reasoningTokens) }),
  }
}

function mergeProviderCitations(
  base: ProviderRuntimeCompletionResult['citations'],
  extra: ProviderRuntimeCompletionResult['citations'],
): ProviderRuntimeCompletionResult['citations'] {
  if (!base?.length) return extra
  if (!extra?.length) return base
  return mergeIdenticalProviderCitations([...base, ...extra])
}

function projectDurableStartFailure(
  input: ConversationAssistantDurableDispatchInput,
): void {
  projectConversationAssistantFailure({
    conversationId: input.conversationId,
    assistantMessageId: input.assistantMessageId,
    content: st('chatRunner.error.sendFailed'),
    errorCode: 'unknown',
    providerId: input.provider.id,
  })
}
