import { snapshotPlainData, type AssistantRunId } from '@/core'
import type { ProviderChatExecutionConstraint } from '@/modules/providers'
import type { AssistantContextPlanReceipt, AssistantModelOperationSession } from '../contracts'
import { buildAssistantContextPlanReceipt } from './contextPlanReceipt'

import type {
  AssistantConversationWorkspaceWritebackBindOutcome,
  AssistantConversationWorkspaceWritebackAdmissionInput,
  AssistantConversationWorkspaceWritebackAdmissionOutcome,
  AssistantConversationWorkspaceWritebackHandoffRuntime,
} from './assistantConversationWorkspaceWritebackHandoffRuntime'
import type { AssistantConversationWorkspaceWritebackHandoff } from '../workspaceWritebackContracts'

export interface AssistantConversationReplyStartMessageLike<
  TAttachmentInput,
> {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly content?: string | null
  readonly attachments?: TAttachmentInput
}

export interface AssistantConversationReplyStartConversationLike<TMessage> {
  readonly messages: readonly TMessage[]
}

export interface AssistantConversationReplyStartRuntimeConversationLike {
  readonly model: string
  readonly enabledTools?: readonly string[]
}

export interface AssistantConversationReplyStartProviderLike {
  readonly id: string
}

export interface AssistantConversationReplyStartMcpContextLike<TMcpTools> {
  readonly prompt: string
  readonly tools: TMcpTools
}

export interface AssistantConversationReplyStartProviderToolContextLike<
  TProviderToolDeclarations,
> {
  readonly adapter: {
    readonly tools: TProviderToolDeclarations
  }
}

export type AssistantConversationReplyStartLifecycleStage =
  | 'sending'
  | 'waiting'
  | 'working'
  | 'tool_calling'
  | 'tool_result'
  | 'generating'

export interface AssistantConversationReplyStartActivePromptLike<
  TPackedMessages,
> {
  readonly messages: TPackedMessages
  readonly contextPrompt: string
}

export interface AssistantConversationReplyStartContextPlanLike<
  TRemoteCompactFallback,
  TContextWindowState,
  TContextFragments,
> {
  readonly remoteCompactFallback?: TRemoteCompactFallback
  readonly windowState: TContextWindowState
  readonly fragments: TContextFragments
}

export interface AssistantConversationReplyStartSessionMissing {
  readonly kind: 'missing'
}

export interface AssistantConversationReplyStartSessionReady<
  TConversation,
> {
  readonly kind: 'ready'
  readonly conversation: TConversation
  readonly message: {
    readonly id: string
  }
  readonly requestController: AbortController
}

export type AssistantConversationReplyStartSessionOutcome<
  TConversation,
> =
  | AssistantConversationReplyStartSessionMissing
  | AssistantConversationReplyStartSessionReady<TConversation>

export type AssistantConversationReplyStartProviderAdmissionTerminal =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'projected_failure' }

export interface AssistantConversationReplyStartProviderAdmissionReady<
  TRuntimeConversation,
  TProvider extends AssistantConversationReplyStartProviderLike,
  TModelConfig,
> {
  readonly kind: 'ready'
  readonly conversation: TRuntimeConversation
  readonly provider: TProvider
  readonly upstreamModel: string
  readonly modelConfig: TModelConfig
  readonly executionModel?: string
  readonly executionConstraint?: ProviderChatExecutionConstraint
}

export type AssistantConversationReplyStartProviderAdmissionOutcome<
  TRuntimeConversation,
  TProvider extends AssistantConversationReplyStartProviderLike,
  TModelConfig,
> =
  | AssistantConversationReplyStartProviderAdmissionTerminal
  | AssistantConversationReplyStartProviderAdmissionReady<
      TRuntimeConversation,
      TProvider,
      TModelConfig
    >

export type AssistantConversationReplyStartPlainChatHandoffOutcome =
  | { readonly kind: 'continue' }
  | { readonly kind: 'started' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed' }

export type AssistantConversationReplyStartContextAcquisitionTerminal =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed' }

export interface AssistantConversationReplyStartContextAcquisitionReady<
  TFallbackProviders,
  TContext,
  TWorkspaceContext,
  TSearchMode,
  TWebSources,
  TMcpContext,
> {
  readonly kind: 'ready'
  readonly fallbackProviders: TFallbackProviders
  readonly context: TContext
  readonly workspaceContext?: TWorkspaceContext
  readonly searchMode: TSearchMode
  readonly webSources: TWebSources
  readonly mcpContext: TMcpContext
}

export type AssistantConversationReplyStartContextAcquisitionOutcome<
  TFallbackProviders,
  TContext,
  TWorkspaceContext,
  TSearchMode,
  TWebSources,
  TMcpContext,
> =
  | AssistantConversationReplyStartContextAcquisitionTerminal
  | AssistantConversationReplyStartContextAcquisitionReady<
      TFallbackProviders,
      TContext,
      TWorkspaceContext,
      TSearchMode,
      TWebSources,
      TMcpContext
    >

export interface AssistantConversationReplyStartProviderToolAdmissionOutcome<
  TProviderToolContext,
> {
  readonly kind: 'ready'
  readonly providerToolContext?: TProviderToolContext
}

export interface AssistantConversationReplyStartRequestPlanningFailed {
  readonly kind: 'failed'
}

export interface AssistantConversationReplyStartRequestPlanned<
  TRetrievalSources,
  TProviderWebSearchMode,
  TPackedMessages,
  TRemoteCompactFallback,
  TCompactMode,
  TRemoteCompactStrategy,
  TRemoteCompactCapabilityKind,
  TRemoteCompactClassification,
  TRemoteCompactProbe,
  TContextWindowState,
  TContextFragments,
> {
  readonly kind: 'planned'
  readonly retrievalSources: TRetrievalSources
  readonly providerWebSearchMode: TProviderWebSearchMode
  readonly nativeSearchTraceId: string
  readonly systemPrompt: string
  readonly activePrompt: AssistantConversationReplyStartActivePromptLike<
    TPackedMessages
  >
  readonly contextPlan: AssistantConversationReplyStartContextPlanLike<
    TRemoteCompactFallback,
    TContextWindowState,
    TContextFragments
  >
  readonly compactDecision: {
    readonly enabled: boolean
    readonly mode: TCompactMode
    /** True only for native vendor server-side compaction paths. */
    readonly nativeServerCompact?: boolean
    readonly reason?: string
    readonly strategy: TRemoteCompactStrategy
    readonly capabilityKind: TRemoteCompactCapabilityKind
    readonly remoteClassification: TRemoteCompactClassification
  }
  readonly remoteCompactProbe: TRemoteCompactProbe
  readonly previousResponseId?: string
  readonly compactionGuardState?: {
    readonly compressionEpoch: number
  }
  readonly capabilityPlan?: unknown
}

export type AssistantConversationReplyStartRequestPlanningOutcome<
  TRetrievalSources,
  TProviderWebSearchMode,
  TPackedMessages,
  TRemoteCompactFallback,
  TCompactMode,
  TRemoteCompactStrategy,
  TRemoteCompactCapabilityKind,
  TRemoteCompactClassification,
  TRemoteCompactProbe,
  TContextWindowState,
  TContextFragments,
> =
  | AssistantConversationReplyStartRequestPlanningFailed
  | AssistantConversationReplyStartRequestPlanned<
      TRetrievalSources,
      TProviderWebSearchMode,
      TPackedMessages,
      TRemoteCompactFallback,
      TCompactMode,
      TRemoteCompactStrategy,
      TRemoteCompactCapabilityKind,
      TRemoteCompactClassification,
      TRemoteCompactProbe,
      TContextWindowState,
      TContextFragments
    >

export type AssistantConversationReplyStartStreamingOutcome =
  | { readonly kind: 'started' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed' }

export type AssistantConversationReplyStartWorkspaceWritebackHandoffTerminal =
  | {
      readonly kind: 'cancelled'
      readonly phase: 'resolve' | 'admission' | 'bind'
      readonly code?: string
    }
  | {
      readonly kind: 'failed'
      readonly phase: 'dependencies'
      readonly reason: 'missing_dependencies'
    }
  | {
      readonly kind: 'failed'
      readonly phase: 'admission' | 'bind'
      readonly reason: 'failed' | 'invalid_outcome'
      readonly outcome: unknown
    }
  | {
      readonly kind: 'failed'
      readonly phase: 'resolve' | 'admission' | 'run_allocation' | 'bind'
      readonly reason: 'threw'
      readonly error: unknown
    }

export interface AssistantConversationReplyStartProviderDispatchOutcome<
  TStreamingOutcome extends AssistantConversationReplyStartStreamingOutcome,
> {
  readonly kind: 'dispatched'
  readonly streamingOutcome: TStreamingOutcome
}

export type AssistantConversationReplyStartDurableDispatchOutcome<
  TStreamingOutcome extends AssistantConversationReplyStartStreamingOutcome,
> =
  | {
      readonly kind: 'terminal'
      readonly outcome:
        | { readonly kind: 'paused' }
        | { readonly kind: 'cancelled' }
        | { readonly kind: 'failed'; readonly error: unknown }
    }
  | {
      readonly kind: 'dispatched'
      readonly providerDispatchOutcome:
        AssistantConversationReplyStartProviderDispatchOutcome<TStreamingOutcome>
    }

export interface AssistantConversationReplyStartInput {
  readonly conversationId: string
  readonly answerVersionOf?: string
}

export type AssistantConversationReplyStartTerminalStage =
  | 'reply_session'
  | 'provider_admission'
  | 'provider_tool_admission'
  | 'plain_chat_handoff'
  | 'context_acquisition'
  | 'workspace_writeback_handoff'
  | 'request_planning'
  | 'durable_execution'
  | 'provider_streaming'

export type AssistantConversationReplyStartTerminalOutcome =
  | AssistantConversationReplyStartSessionMissing
  | AssistantConversationReplyStartProviderAdmissionTerminal
  | Exclude<
      AssistantConversationReplyStartPlainChatHandoffOutcome,
      { readonly kind: 'continue' }
    >
  | AssistantConversationReplyStartContextAcquisitionTerminal
  | AssistantConversationReplyStartWorkspaceWritebackHandoffTerminal
  | AssistantConversationReplyStartRequestPlanningFailed
  | Exclude<
      AssistantConversationReplyStartDurableDispatchOutcome<
        AssistantConversationReplyStartStreamingOutcome
      >,
      { readonly kind: 'dispatched' }
    >['outcome']
  | Exclude<
      AssistantConversationReplyStartStreamingOutcome,
      { readonly kind: 'started' }
    >

export type AssistantConversationReplyStartOutcome =
  | {
      readonly kind: 'terminal'
      readonly stage: AssistantConversationReplyStartTerminalStage
      readonly outcome: AssistantConversationReplyStartTerminalOutcome
    }
  | {
      readonly kind: 'completed'
      readonly outcome: { readonly kind: 'started' }
      readonly providerDispatchOutcome:
        AssistantConversationReplyStartProviderDispatchOutcome<
          AssistantConversationReplyStartStreamingOutcome
        >
    }

export interface AssistantConversationReplyStartRuntimeDependencies<
  TAttachmentInput,
  TSendableAttachments extends readonly unknown[],
  TMessage extends AssistantConversationReplyStartMessageLike<
    TAttachmentInput
  >,
  TConversation extends AssistantConversationReplyStartConversationLike<TMessage>,
  TRuntimeConversation extends AssistantConversationReplyStartRuntimeConversationLike,
  TProvider extends AssistantConversationReplyStartProviderLike,
  TProviders,
  TSettings,
  TModelConfig,
  TFallbackProviders,
  TContext,
  TWorkspaceContext,
  TSearchMode,
  TWebSources,
  TMcpTools extends readonly unknown[],
  TMcpContext extends AssistantConversationReplyStartMcpContextLike<TMcpTools>,
  TProviderToolDeclarations extends readonly unknown[],
  TProviderToolContext extends AssistantConversationReplyStartProviderToolContextLike<
    TProviderToolDeclarations
  >,
  TRetrievalSources extends readonly unknown[],
  TProviderWebSearchMode,
  TPackedMessages extends readonly unknown[],
  TRemoteCompactFallback,
  TCompactMode,
  TRemoteCompactStrategy,
  TRemoteCompactCapabilityKind,
  TRemoteCompactClassification,
  TRemoteCompactProbe extends { readonly estimatedInputTokens: number; readonly contextPrompt?: string },
  TContextWindowState,
  TContextFragments extends readonly unknown[],
  TStreamLifecycle,
> {
  /**
   * Optional UI projection for real request milestones. The runtime never
   * schedules synthetic work states; composition may render these events.
   */
  readonly projectLifecycleStage?: (input: {
    readonly conversationId: string
    readonly assistantMessageId: string
    readonly stage: AssistantConversationReplyStartLifecycleStage
  }) => void
  readonly allocateAssistantRunId?: () => AssistantRunId
  readonly workspaceSourceRuntime: {
    resolve(
      input: AssistantConversationWorkspaceWritebackAdmissionInput,
      options: { readonly signal: AbortSignal },
    ): Promise<unknown>
  }
  readonly workspaceWritebackHandoffRuntime:
    AssistantConversationWorkspaceWritebackHandoffRuntime<TWorkspaceContext>
  readonly projectWorkspaceWritebackHandoffTerminal: (input: {
    readonly conversationId: string
    readonly assistantMessageId: string
    readonly providerId: string
    readonly outcome: AssistantConversationReplyStartWorkspaceWritebackHandoffTerminal
  }) => void
  readonly replySessionRuntime: {
    start(
      input: AssistantConversationReplyStartInput,
    ): Promise<AssistantConversationReplyStartSessionOutcome<TConversation>>
  }
  /** Abort only the superseded session, never its replacement. */
  readonly cancelSupersededSession?: (session: AssistantConversationReplyStartSessionReady<TConversation>) => void
  readonly providerAdmissionRuntime: {
    admit(input: {
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly conversation: TConversation
      readonly providers: TProviders
      readonly settings: TSettings
      readonly signal: AbortSignal
    }): Promise<AssistantConversationReplyStartProviderAdmissionOutcome<
      TRuntimeConversation,
      TProvider,
      TModelConfig
    >>
  }
  /**
   * Conversations-owned barrier for the admitted turn. It persists the
   * placeholder and provider-normalized conversation in one existing owner
   * transaction before any provider/context work is admitted. A retired
   * placeholder returns false without writing a stale snapshot.
   */
  readonly persistAdmissionConversation: (input: {
    readonly conversationId: string
    readonly assistantMessageId: string
    readonly conversation: NoInfer<TRuntimeConversation> | TConversation
    /** Present only when admission returned a normalized preference to merge. */
    readonly admissionInput?: NoInfer<TConversation>
  }) => Promise<void | false>
  /**
   * Terminalizes the local placeholder when the Conversations-owned admission
   * snapshot cannot be persisted. The caller still receives the original
   * persistence error so retry/queue recovery remains observable.
   */
  readonly projectAdmissionPersistenceFailure?: (input: {
    readonly conversationId: string
    readonly assistantMessageId: string
    readonly providerId?: string
    readonly error: unknown
  }) => void
  readonly plainChatHandoffRuntime: {
    handoff(input: {
      readonly executionConstraint?: ProviderChatExecutionConstraint
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly runtimeConversation: NoInfer<TRuntimeConversation>
      readonly provider: TProvider
      readonly settings: TSettings
      readonly hasAttachments: boolean
      readonly requestController: AbortController
    }): Promise<AssistantConversationReplyStartPlainChatHandoffOutcome>
  }
  readonly contextAcquisitionRuntime: {
    acquire(input: {
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly provider: TProvider
      readonly providers?: TProviders
      readonly runtimeConversation: NoInfer<TRuntimeConversation>
      readonly lastUserMessage?: TConversation['messages'][number]
      readonly workspaceContext?: TWorkspaceContext
      readonly settings: TSettings
      readonly signal: AbortSignal
    }): Promise<AssistantConversationReplyStartContextAcquisitionOutcome<
      TFallbackProviders,
      TContext,
      TWorkspaceContext,
      TSearchMode,
      TWebSources,
      TMcpContext
    >>
  }
  readonly providerToolAdmissionRuntime: {
    admit(input: {
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly provider: TProvider
      readonly modelConfig: TModelConfig
      readonly upstreamModel: string
      readonly requestedModel: string
      readonly settings: TSettings
      readonly mcpContext: TMcpContext
      readonly signal?: AbortSignal
    }): Promise<AssistantConversationReplyStartProviderToolAdmissionOutcome<
      TProviderToolContext
    > | { readonly kind: 'cancelled' }>
  }
  readonly requestPlanningRuntime: {
    plan(input: {
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly retrievedContext: TContext
      readonly webSources: TWebSources
      readonly mcpPrompt: string
      readonly mcpToolCount: number
      readonly workspaceContext?: TWorkspaceContext
      readonly provider: TProvider
      readonly modelConfig: TModelConfig
      readonly requestedSearchMode: TSearchMode
      readonly sendableAttachments: TSendableAttachments
      readonly runtimeConversation: NoInfer<TRuntimeConversation>
      readonly settings: TSettings
      readonly sourceMessages: readonly TMessage[]
      readonly lastUserMessage?: TMessage
      readonly providerToolCount: number
      readonly upstreamModel: string
      readonly signal: AbortSignal
    }): Promise<AssistantConversationReplyStartRequestPlanningOutcome<
      TRetrievalSources,
      TProviderWebSearchMode,
      TPackedMessages,
      TRemoteCompactFallback,
      TCompactMode,
      TRemoteCompactStrategy,
      TRemoteCompactCapabilityKind,
      TRemoteCompactClassification,
      TRemoteCompactProbe,
      TContextWindowState,
      TContextFragments
    >>
  }
  readonly streamLifecycleRuntime: {
    build(input: {
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly context: TContext
      readonly runtimeConversation: NoInfer<TRuntimeConversation>
      readonly provider: TProvider
      readonly settings: TSettings
      readonly modelTraceId: string
      readonly nativeSearchTraceId: string
      readonly providerWebSearchMode: TProviderWebSearchMode
      readonly systemPrompt: string
      readonly packedMessages: TPackedMessages
      readonly baseContextPrompt: string
      readonly mcpTools: TMcpTools
      readonly providerTools?: TProviderToolContext
      readonly workspaceWritebackHandoff?: AssistantConversationWorkspaceWritebackHandoff
      readonly upstreamModel: string
      readonly remoteCompactEligible: boolean
      readonly remoteCompactMode: TCompactMode
      readonly remoteCompactStrategy: TRemoteCompactStrategy
      readonly remoteCompactCapabilityKind: TRemoteCompactCapabilityKind
      readonly remoteCompactClassification: TRemoteCompactClassification
      readonly remoteCompactInputTokens?: number
      readonly previousResponseId?: string
      readonly contextWindowState: TContextWindowState
      readonly contextFragments: TContextFragments
    }): TStreamLifecycle
  }
  readonly durableDispatchRuntime: {
    dispatch(input: {
      readonly executionConstraint?: ProviderChatExecutionConstraint
      readonly runId?: AssistantRunId
      readonly conversationId: string
      readonly assistantMessageId: string
      readonly requestController: AbortController
      readonly runtimeConversation: NoInfer<TRuntimeConversation>
      readonly provider: TProvider
      readonly upstreamModel: string
      readonly systemPrompt: string
      readonly settings: TSettings
      readonly attachments: TSendableAttachments
      readonly messages: TPackedMessages
      readonly contextPrompt: string
      readonly retrievalSources: TRetrievalSources
      readonly webSearchMode: TProviderWebSearchMode
      readonly fallbackProviders: TFallbackProviders
      readonly remoteCompactEligible: boolean
      readonly remoteCompactFallback: TRemoteCompactFallback | undefined
      readonly previousResponseId?: string
      readonly providerToolDeclarations?: TProviderToolDeclarations
      readonly modelOperationSession?: AssistantModelOperationSession
      readonly applicationSummaryBaseContext?: string
      readonly sourceMessages: readonly TMessage[]
      readonly requestMessageId?: string
      readonly requestText: string
      readonly approvedToolContextIds: readonly string[]
      readonly contextReceipt?: AssistantContextPlanReceipt
      readonly workspaceWritebackHandoff?: AssistantConversationWorkspaceWritebackHandoff
      readonly buildStreamLifecycle: (input: {
        readonly modelTraceId: string
        readonly request: { readonly messages: TPackedMessages; readonly contextPrompt: string }
      }) => TStreamLifecycle
    }): Promise<AssistantConversationReplyStartDurableDispatchOutcome<
      AssistantConversationReplyStartStreamingOutcome
    >>
  }
  getProviderSettingsState(conversationId?: string): {
    readonly providers: TProviders
    readonly settings: TSettings
  }
  getLatestConversation(conversationId: string): TConversation | undefined
  getSettings(): TSettings
  createModelOperationSession?(input: {
    readonly conversation: NoInfer<TRuntimeConversation>
    readonly provider: TProvider
    readonly settings: TSettings
    readonly allowConfirmation: boolean
    readonly signal?: AbortSignal
  }): Promise<AssistantModelOperationSession | undefined>
  filterSendableAttachments(
    attachments: TAttachmentInput | undefined,
  ): TSendableAttachments
}

/**
 * Sequences one ordinary conversation reply after presentation has already
 * projected the selected history. All stores, adapters, runtime instances,
 * attachment policy, and terminal effects remain composition-root concerns.
 */
export function createAssistantConversationReplyStartRuntime<
  TAttachmentInput,
  TSendableAttachments extends readonly unknown[],
  TMessage extends AssistantConversationReplyStartMessageLike<
    TAttachmentInput
  >,
  TConversation extends AssistantConversationReplyStartConversationLike<TMessage>,
  TRuntimeConversation extends AssistantConversationReplyStartRuntimeConversationLike,
  TProvider extends AssistantConversationReplyStartProviderLike,
  TProviders,
  TSettings,
  TModelConfig,
  TFallbackProviders,
  TContext,
  TWorkspaceContext,
  TSearchMode,
  TWebSources,
  TMcpTools extends readonly unknown[],
  TMcpContext extends AssistantConversationReplyStartMcpContextLike<TMcpTools>,
  TProviderToolDeclarations extends readonly unknown[],
  TProviderToolContext extends AssistantConversationReplyStartProviderToolContextLike<
    TProviderToolDeclarations
  >,
  TRetrievalSources extends readonly unknown[],
  TProviderWebSearchMode,
  TPackedMessages extends readonly unknown[],
  TRemoteCompactFallback,
  TCompactMode,
  TRemoteCompactStrategy,
  TRemoteCompactCapabilityKind,
  TRemoteCompactClassification,
  TRemoteCompactProbe extends { readonly estimatedInputTokens: number; readonly contextPrompt?: string },
  TContextWindowState,
  TContextFragments extends readonly unknown[],
  TStreamLifecycle,
>(
  dependencies: AssistantConversationReplyStartRuntimeDependencies<
    TAttachmentInput,
    TSendableAttachments,
    TMessage,
    TConversation,
    TRuntimeConversation,
    TProvider,
    TProviders,
    TSettings,
    TModelConfig,
    TFallbackProviders,
    TContext,
    TWorkspaceContext,
    TSearchMode,
    TWebSources,
    TMcpTools,
    TMcpContext,
    TProviderToolDeclarations,
    TProviderToolContext,
    TRetrievalSources,
    TProviderWebSearchMode,
    TPackedMessages,
    TRemoteCompactFallback,
    TCompactMode,
    TRemoteCompactStrategy,
    TRemoteCompactCapabilityKind,
    TRemoteCompactClassification,
    TRemoteCompactProbe,
    TContextWindowState,
    TContextFragments,
    TStreamLifecycle
  >,
) {
  async function start(
    input: AssistantConversationReplyStartInput,
  ): Promise<AssistantConversationReplyStartOutcome> {
    input = { ...input }
    const session = await dependencies.replySessionRuntime.start(input)
    if (session.kind === 'missing') {
      return { kind: 'terminal', stage: 'reply_session', outcome: session }
    }

    const {
      conversation: sessionConversation,
      message: sessionMessage,
      requestController,
    } = session
    const conversation = snapshotPlainData(sessionConversation)
    const assistantMessage = snapshotPlainData(sessionMessage)
    // Admission is still local preparation, not a sent request or a response.
    // Keep the session's preparing stage until actual work/dispatch begins.
    const settingsState = snapshotPlainData(dependencies.getProviderSettingsState(input.conversationId))
    const settings = settingsState.settings
    const admission = await dependencies.providerAdmissionRuntime.admit({
      conversationId: input.conversationId,
      assistantMessageId: assistantMessage.id,
      conversation,
      providers: settingsState.providers,
      settings: settingsState.settings,
      signal: requestController.signal,
    })
    if (admission.kind !== 'ready') {
      if (admission.kind === 'cancelled') {
        try {
          // Cancellation has no normalized provider result. Persist the
          // placeholder once so recovery can observe the terminal turn.
          await dependencies.persistAdmissionConversation({
            conversationId: input.conversationId,
            assistantMessageId: assistantMessage.id,
            conversation,
          })
        } catch (error) {
          requestController.abort(error)
          dependencies.projectAdmissionPersistenceFailure?.({
            conversationId: input.conversationId,
            assistantMessageId: assistantMessage.id,
            error,
          })
          throw error
        }
      }
      return { kind: 'terminal', stage: 'provider_admission', outcome: admission }
    }

    const cancelledAdmission = { kind: 'terminal', stage: 'provider_admission', outcome: { kind: 'cancelled' } } as const
    // An explicit Stop still needs the normalized save below. A stale live
    // turn must not advance another handle's lifecycle or adopt a new question.
    if (!requestController.signal.aborted) {
      dependencies.cancelSupersededSession?.(session)
      if (requestController.signal.aborted) return cancelledAdmission
    }
    const admitted = snapshotPlainData(admission)
    const {
      conversation: preferenceConversation,
      provider,
      upstreamModel,
      modelConfig,
    } = admitted
    // Execution is an ephemeral view. The full-save barrier below must retain
    // the user's authoritative preference even when admission chose a fallback.
    const runtimeConversation = admitted.executionModel
      ? snapshotPlainData({ ...preferenceConversation, providerId: provider.id, model: admitted.executionModel })
      : preferenceConversation
    dependencies.projectLifecycleStage?.({
      conversationId: input.conversationId,
      assistantMessageId: assistantMessage.id,
      stage: 'working',
    })
    let persisted: void | false
    try {
      persisted = await dependencies.persistAdmissionConversation({
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        conversation: preferenceConversation,
        admissionInput: conversation,
      })
    } catch (error) {
      requestController.abort(error)
      dependencies.projectAdmissionPersistenceFailure?.({
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        providerId: provider.id,
        error,
      })
      throw error
    }
    // The mutation queue can yield to edits or deletion before context is read.
    if (!requestController.signal.aborted) dependencies.cancelSupersededSession?.(session)
    if (persisted === false) requestController.abort()
    if (requestController.signal.aborted) return cancelledAdmission
    const latestConversation = snapshotPlainData(dependencies.getLatestConversation(
      input.conversationId,
    ))
    const lastUserMessage = findLastUserMessage(latestConversation?.messages)
    const sendableAttachments = snapshotPlainData(dependencies.filterSendableAttachments(
      lastUserMessage?.attachments,
    ))
    const terminateWorkspaceWritebackHandoff = (
      outcome: AssistantConversationReplyStartWorkspaceWritebackHandoffTerminal,
    ): AssistantConversationReplyStartOutcome => {
      if (outcome.kind === 'failed') {
        dependencies.projectWorkspaceWritebackHandoffTerminal({
          conversationId: input.conversationId,
          assistantMessageId: assistantMessage.id,
          providerId: provider.id,
          outcome,
        })
      }
      return {
        kind: 'terminal',
        stage: 'workspace_writeback_handoff',
        outcome,
      }
    }

    const workspaceSourceInput: AssistantConversationWorkspaceWritebackAdmissionInput = {
      conversationId: input.conversationId,
      assistantMessageId: assistantMessage.id,
      latestUserInput: lastUserMessage?.content ?? '',
    }
    let resolvedWorkspaceSource: unknown
    try {
      resolvedWorkspaceSource = await dependencies.workspaceSourceRuntime.resolve(
        workspaceSourceInput,
        { signal: requestController.signal },
      )
    } catch (error) {
      return terminateWorkspaceWritebackHandoff({
        kind: 'failed',
        phase: 'resolve',
        reason: 'threw',
        error,
      })
    }

    let workspaceSourceAdmission: unknown
    try {
      workspaceSourceAdmission =
        dependencies.workspaceWritebackHandoffRuntime.admitResolvedSource(
          workspaceSourceInput,
          resolvedWorkspaceSource,
        )
    } catch (error) {
      return terminateWorkspaceWritebackHandoff({
        kind: 'failed',
        phase: 'admission',
        reason: 'threw',
        error,
      })
    }
    if (getWorkspaceWritebackHandoffStatus(workspaceSourceAdmission) === 'cancelled') {
      return terminateWorkspaceWritebackHandoff({
        kind: 'cancelled',
        phase: 'admission',
      })
    }
    if (!isWorkspaceWritebackAdmissionReadyOrNone(workspaceSourceAdmission)) {
      return terminateWorkspaceWritebackHandoff(
        toWorkspaceWritebackHandoffTerminal('admission', workspaceSourceAdmission),
      )
    }

    if (workspaceSourceAdmission.status === 'none') {
      const plainChatHandoff = await dependencies.plainChatHandoffRuntime.handoff({
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        runtimeConversation,
        provider,
        settings,
        hasAttachments: sendableAttachments.length > 0,
        requestController,
        ...(admitted.executionConstraint ? { executionConstraint: admitted.executionConstraint } : {}),
      })
      if (plainChatHandoff.kind !== 'continue') {
        return {
          kind: 'terminal',
          stage: 'plain_chat_handoff',
          outcome: plainChatHandoff,
        }
      }
    }

    const contextAcquisitionOutcome =
      await dependencies.contextAcquisitionRuntime.acquire({
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        provider,
        providers: settingsState.providers,
        runtimeConversation,
        lastUserMessage,
        workspaceContext: workspaceSourceAdmission.status === 'ready'
          ? workspaceSourceAdmission.workspaceContext
          : undefined,
        settings,
        signal: requestController.signal,
      })
    if (contextAcquisitionOutcome.kind !== 'ready') {
      return {
        kind: 'terminal',
        stage: 'context_acquisition',
        outcome: contextAcquisitionOutcome,
      }
    }

    const {
      fallbackProviders,
      context,
      searchMode: searchProvider,
      webSources,
      mcpContext,
    } = contextAcquisitionOutcome
    const workspaceContext = workspaceSourceAdmission.status === 'ready'
      ? workspaceSourceAdmission.workspaceContext
      : undefined
    let runId: AssistantRunId | undefined
    let workspaceWritebackHandoff:
      | AssistantConversationWorkspaceWritebackHandoff
      | undefined
    if (workspaceSourceAdmission.status === 'ready') {
      const allocateAssistantRunId = dependencies.allocateAssistantRunId
      if (!allocateAssistantRunId) {
        return terminateWorkspaceWritebackHandoff({
          kind: 'failed',
          phase: 'dependencies',
          reason: 'missing_dependencies',
        })
      }

      let allocatedRunId: AssistantRunId
      try {
        allocatedRunId = allocateAssistantRunId()
      } catch (error) {
        return terminateWorkspaceWritebackHandoff({
          kind: 'failed',
          phase: 'run_allocation',
          reason: 'threw',
          error,
        })
      }

      let bindOutcome: unknown
      try {
        bindOutcome = await dependencies.workspaceWritebackHandoffRuntime.bindRun(
          {
            assistantRunId: allocatedRunId,
            capture: workspaceSourceAdmission.capture,
          },
          { signal: requestController.signal },
        )
      } catch (error) {
        return terminateWorkspaceWritebackHandoff({
          kind: 'failed',
          phase: 'bind',
          reason: 'threw',
          error,
        })
      }
      if (!isWorkspaceWritebackBindReady(bindOutcome)) {
        return terminateWorkspaceWritebackHandoff(
          toWorkspaceWritebackHandoffTerminal('bind', bindOutcome),
        )
      }

      runId = allocatedRunId
      workspaceWritebackHandoff = bindOutcome.handoff
    }
    const providerToolAdmissionOutcome =
      await dependencies.providerToolAdmissionRuntime.admit({
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        provider,
        modelConfig,
        upstreamModel,
        requestedModel: runtimeConversation.model,
        settings,
        mcpContext,
        signal: requestController.signal,
      })
    if (providerToolAdmissionOutcome.kind === 'cancelled' || requestController.signal.aborted) {
      return { kind: 'terminal', stage: 'provider_tool_admission', outcome: { kind: 'cancelled' } }
    }
    const { providerToolContext } = providerToolAdmissionOutcome
    const modelOperationSession = dependencies.createModelOperationSession
      ? await dependencies.createModelOperationSession({
          conversation: runtimeConversation,
          provider,
          settings,
          // Current confirmation recovery persists text context, not rich
          // attachment payloads or a special workspace writeback continuation.
          allowConfirmation: sendableAttachments.length === 0 && workspaceSourceAdmission.status === 'none',
          signal: requestController.signal,
        })
      : undefined
    if (requestController.signal.aborted) {
      return { kind: 'terminal', stage: 'provider_tool_admission', outcome: { kind: 'cancelled' } }
    }
    const sourceMessages =
      latestConversation?.messages.filter(
        (message) => message.id !== assistantMessage.id,
      ) ?? []

    const requestPlanningOutcome =
      await dependencies.requestPlanningRuntime.plan({
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        retrievedContext: context,
        webSources,
        mcpPrompt: mcpContext.prompt,
        mcpToolCount: mcpContext.tools.length,
        workspaceContext,
        provider,
        modelConfig,
        requestedSearchMode: searchProvider,
        sendableAttachments,
        runtimeConversation,
        settings,
        sourceMessages,
        lastUserMessage,
        providerToolCount: providerToolContext?.adapter.tools.length ?? 0,
        upstreamModel,
        signal: requestController.signal,
      })
    if (requestPlanningOutcome.kind === 'failed') {
      return {
        kind: 'terminal',
        stage: 'request_planning',
        outcome: requestPlanningOutcome,
      }
    }

    const {
      retrievalSources,
      providerWebSearchMode,
      nativeSearchTraceId,
      systemPrompt,
      activePrompt,
      contextPlan,
      compactDecision,
      remoteCompactProbe,
      previousResponseId,
    } = requestPlanningOutcome
    const contextReceipt = buildAssistantContextPlanReceipt({
      providerId: provider.id,
      model: upstreamModel,
      conversationId: input.conversationId,
      sourceMessageIds: sourceMessages
        .map((message) => (message as { id?: unknown }).id)
        .filter((id): id is string => typeof id === 'string'),
      artifactPointers: collectContextArtifactPointers(sourceMessages),
      compressionEpoch: requestPlanningOutcome.compactionGuardState?.compressionEpoch,
      continuationId: requestPlanningOutcome.previousResponseId,
      capabilityPlan: requestPlanningOutcome.capabilityPlan,
      plan: contextPlan,
      activePrompt,
      settings,
      conversation,
    })
    const durableDispatchOutcome =
      await dependencies.durableDispatchRuntime.dispatch({
        runId,
        conversationId: input.conversationId,
        assistantMessageId: assistantMessage.id,
        requestController,
        runtimeConversation,
        ...(admitted.executionConstraint ? { executionConstraint: admitted.executionConstraint } : {}),
        provider,
        upstreamModel,
        systemPrompt,
        settings,
        attachments: sendableAttachments,
        messages: activePrompt.messages,
        contextPrompt: activePrompt.contextPrompt,
        retrievalSources,
        webSearchMode: providerWebSearchMode,
        fallbackProviders,
        // Only native vendor compact must mark eligible (server-side fields/headers).
        remoteCompactEligible: Boolean(compactDecision.enabled && compactDecision.nativeServerCompact),
        remoteCompactFallback: contextPlan.remoteCompactFallback,
        previousResponseId: compactDecision.nativeServerCompact
          ? previousResponseId
          : undefined,
        providerToolDeclarations: providerToolContext?.adapter.tools,
        modelOperationSession,
        ...(compactDecision.enabled && compactDecision.reason === 'harness_admission_required'
          ? { applicationSummaryBaseContext: remoteCompactProbe.contextPrompt } : {}),
        sourceMessages,
        requestMessageId: lastUserMessage?.id,
        requestText: lastUserMessage?.content ?? '',
        approvedToolContextIds: runtimeConversation.enabledTools ?? [],
        contextReceipt,
        workspaceWritebackHandoff,
        buildStreamLifecycle({ modelTraceId, request }) {
          return dependencies.streamLifecycleRuntime.build({
            conversationId: input.conversationId,
            assistantMessageId: assistantMessage.id,
            context,
            runtimeConversation,
            provider,
            settings,
            modelTraceId,
            nativeSearchTraceId,
            providerWebSearchMode,
            systemPrompt,
            packedMessages: request.messages,
            baseContextPrompt: request.contextPrompt,
            mcpTools: mcpContext.tools,
            providerTools: providerToolContext,
            workspaceWritebackHandoff,
            upstreamModel,
            remoteCompactEligible: Boolean(compactDecision.enabled && compactDecision.nativeServerCompact),
            remoteCompactMode: compactDecision.mode,
            remoteCompactStrategy: compactDecision.strategy,
            remoteCompactCapabilityKind: compactDecision.capabilityKind,
            remoteCompactClassification: compactDecision.remoteClassification,
            remoteCompactInputTokens: compactDecision.enabled
              ? remoteCompactProbe.estimatedInputTokens
              : undefined,
            previousResponseId,
            contextWindowState: contextPlan.windowState,
            contextFragments: contextPlan.fragments,
          })
        },
      })
    if (durableDispatchOutcome.kind === 'terminal') {
      return {
        kind: 'terminal',
        stage: 'durable_execution',
        outcome: durableDispatchOutcome.outcome,
      }
    }
    const providerDispatchOutcome =
      durableDispatchOutcome.providerDispatchOutcome
    const providerStreamingOutcome = providerDispatchOutcome.streamingOutcome
    if (
      providerStreamingOutcome.kind === 'cancelled' ||
      providerStreamingOutcome.kind === 'failed'
    ) {
      return {
        kind: 'terminal',
        stage: 'provider_streaming',
        outcome: providerStreamingOutcome,
      }
    }

    return {
      kind: 'completed',
      outcome: providerStreamingOutcome,
      providerDispatchOutcome,
    }
  }

  function findLastUserMessage(
    messages: readonly TMessage[] | undefined,
  ): TMessage | undefined {
    if (!messages) return undefined
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role === 'user') return message
    }
    return undefined
  }

  function collectContextArtifactPointers(messages: readonly unknown[]): readonly unknown[] {
    const pointers: unknown[] = []
    const seen = new Set<string>()
    for (const candidate of messages.slice(-256)) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
      const message = candidate as Readonly<Record<string, unknown>>
      for (const key of ['reasoning', 'toolCalls', 'retrievalTrace'] as const) {
        const traces = message[key]
        if (!Array.isArray(traces)) continue
        for (const trace of traces.slice(-64)) {
          if (!trace || typeof trace !== 'object' || Array.isArray(trace)) continue
          const metadata = (trace as Readonly<Record<string, unknown>>).metadata
          if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue
          const candidates = (metadata as Readonly<Record<string, unknown>>).artifactPointers
          if (!Array.isArray(candidates)) continue
          for (const pointer of candidates.slice(0, 8)) {
            if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) continue
            const record = pointer as Readonly<Record<string, unknown>>
            const identity = typeof record.artifactId === 'string'
              ? record.artifactId.trim()
              : ''
            if (!identity || seen.has(identity)) continue
            seen.add(identity)
            pointers.push(pointer)
            if (pointers.length >= 32) return pointers
          }
        }
      }
    }
    return pointers
  }

  function getWorkspaceWritebackHandoffStatus(
    outcome: unknown,
  ): unknown {
    return typeof outcome === 'object' && outcome !== null
      ? (outcome as Readonly<Record<string, unknown>>).status
      : undefined
  }

  function isWorkspaceWritebackAdmissionReadyOrNone(
    outcome: unknown,
  ): outcome is Extract<
    AssistantConversationWorkspaceWritebackAdmissionOutcome<TWorkspaceContext>,
    { readonly status: 'ready' | 'none' }
  > {
    const status = getWorkspaceWritebackHandoffStatus(outcome)
    return status === 'ready' || status === 'none'
  }

  function isWorkspaceWritebackBindReady(
    outcome: unknown,
  ): outcome is Extract<
    AssistantConversationWorkspaceWritebackBindOutcome,
    { readonly status: 'ready' }
  > {
    return getWorkspaceWritebackHandoffStatus(outcome) === 'ready'
  }

  function toWorkspaceWritebackHandoffTerminal(
    phase: 'admission' | 'bind',
    outcome: unknown,
  ): AssistantConversationReplyStartWorkspaceWritebackHandoffTerminal {
    const status = getWorkspaceWritebackHandoffStatus(outcome)
    if (status === 'cancelled') {
      const code = typeof outcome === 'object' && outcome !== null
        ? (outcome as Readonly<Record<string, unknown>>).code
        : undefined
      return {
        kind: 'cancelled',
        phase,
        ...(typeof code === 'string' ? { code } : {}),
      }
    }
    return {
      kind: 'failed',
      phase,
      reason: status === 'failed'
        ? 'failed'
        : 'invalid_outcome',
      outcome,
    }
  }

  return { start }
}
