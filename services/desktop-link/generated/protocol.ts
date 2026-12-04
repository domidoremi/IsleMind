// Generated from services/desktop-link/protocol/desktop_link.proto. Do not edit.
// schema: 3128987e13602f19f9985a2a613c9858bf45b8ca554b9eceee74a72406670efe
export type UInt64 = string
export type Int64 = string

export interface AdapterHello {
  readonly protocolMajor: number
  readonly protocolMinor: number
  readonly schemaFingerprint: readonly number[]
  readonly adapterVersion: string
  readonly runtimeVersion: string
  readonly supportsMultipleSessions: boolean
}

export interface AdapterHelloAck {
  readonly protocolMajor: number
  readonly protocolMinor: number
  readonly schemaFingerprint: readonly number[]
  readonly hostId: string
  readonly runtimeEpoch: string
}

export interface AdapterOpenSession {
  readonly sessionId: string
  readonly environmentId: string
  readonly projectId: string
  readonly agentProfileId: string
  readonly scopeRevision: UInt64
  readonly canonicalWorkingDirectory: string
  readonly commandId: string
  readonly dispatchAttemptId: string
  readonly runtimeEpoch: string
}

export interface AdapterCommand {
  readonly sessionId: string
  readonly commandId: string
  readonly dispatchAttemptId: string
  readonly runtimeEpoch: string
  readonly assignedTurnId: string | null
  readonly modelBinding: AdapterModelBinding | null
  readonly operation: { readonly sendMessage: SendMessage } | { readonly steerTurn: SteerTurn } | { readonly interruptTurn: InterruptTurn } | { readonly resolveApproval: ResolveApproval } | { readonly answerQuestion: AnswerQuestion } | { readonly setModelOption: AdapterSetModelOption } | null
}

export interface AdapterReconcile {
  readonly sessionId: string
  readonly commandId: string
  readonly dispatchAttemptId: string
  readonly runtimeEpoch: string
  readonly upstreamSessionId: string | null
  readonly upstreamOperationId: string | null
  readonly upstreamTurnId: string | null
  readonly originalRuntimeEpoch: string
  readonly operation: number
  readonly requestId: string
  readonly commandDigest: readonly number[]
  readonly targetDigest: readonly number[]
  readonly blockerId: string
}

export interface AdapterReconcileObservation {
  readonly request: AdapterReconcile | null
  readonly result: number
  readonly threadStatus: string
  readonly evidenceDigest: readonly number[]
  readonly turnResult: number
  readonly turnId: string | null
  readonly turnStatus: string
  readonly scannedTurns: number
  readonly scannedPages: number
  readonly pageLimitReached: boolean
  readonly turnEvidenceDigest: readonly number[]
}

export interface ReadUnknownObservation {
  readonly commandId: string
  readonly commandDigest: readonly number[]
  readonly targetDigest: readonly number[]
  readonly blockerId: string
  readonly requestNonce: readonly number[]
}

export interface UnknownCommandObservation {
  readonly bridgeIdentityEpoch: string
  readonly requestNonce: readonly number[]
  readonly observation: AdapterReconcileObservation | null
}

export interface AdapterRuntimeOutput {
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly event: RuntimeEvent | null
  readonly dispatchAttemptId: string | null
}

export interface AdapterSessionReady {
}

export interface AdapterControlApplied {
}

export interface AdapterPromptObserved {
  readonly bridgeTurnId: string
  readonly upstreamRequestId: string
  readonly source: number
  readonly evidenceDigest: readonly number[]
}

export interface AdapterModelValue {
  readonly kind: number
  readonly sourceSelectorId: string
  readonly sourceValueId: string
}

export interface AdapterModelBinding {
  readonly modelRevision: UInt64
  readonly selectionDigest: readonly number[]
  readonly sourceViewId: string
  readonly selections: ReadonlyArray<AdapterModelValue>
  readonly unobservableAgentDefault: boolean
}

export interface AdapterSetModelOption {
  readonly sourceViewId: string
  readonly choice: AdapterModelValue | null
}

export interface AdapterModelSelector {
  readonly current: AdapterModelValue | null
  readonly applyMode: number
  readonly totalOptions: number
  readonly displayName: string
  readonly reasonCode: string
  readonly kind: number
  readonly sourceSelectorId: string
}

export interface AdapterModelOption {
  readonly sourceValueId: string
  readonly displayName: string
  readonly providerDisplayName: string
  readonly modelDisplayId: string
  readonly allowedReasoningEfforts: ReadonlyArray<string>
}

export interface AdapterModelSelectorCatalog {
  readonly selector: AdapterModelSelector | null
  readonly options: ReadonlyArray<AdapterModelOption>
}

export interface AdapterModelCatalogContent {
  readonly selectors: ReadonlyArray<AdapterModelSelectorCatalog>
}

export interface ModelSelectionDigestEntry {
  readonly value: AdapterModelValue | null
  readonly applyMode: number
}

export interface ModelSelectionDigestInput {
  readonly agentProfileId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly selections: ReadonlyArray<ModelSelectionDigestEntry>
  readonly unobservableAgentDefault: boolean
}

export interface AdapterModelObservation {
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly sourceViewId: string
  readonly sourceCatalogDigest: readonly number[]
  readonly selectors: ReadonlyArray<AdapterModelSelector>
  readonly source: number
  readonly upstreamRequestId: string
  readonly evidenceDigest: readonly number[]
  readonly sourceStateComplete: boolean
  readonly policyFingerprint: readonly number[]
}

export interface AdapterReadModelOptions {
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly sourceViewId: string
  readonly kind: number
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestId: string
}

export interface AdapterModelOptionsPage {
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly sourceViewId: string
  readonly kind: number
  readonly options: ReadonlyArray<AdapterModelOption>
  readonly nextPageCursor: string
  readonly requestId: string
}

export interface AdapterReply {
  readonly sessionId: string
  readonly commandId: string
  readonly dispatchAttemptId: string
  readonly outcome: number
  readonly upstreamOperationId: string
  readonly boundedErrorCode: string
  readonly upstreamSessionId: string
  readonly interruptOutcome: number
  readonly runtimeEpoch: string
  readonly upstreamTurnId: string | null
  readonly evidence: { readonly sessionReady: AdapterSessionReady } | { readonly turnState: TurnStateEvent } | { readonly controlApplied: AdapterControlApplied } | { readonly promptObserved: AdapterPromptObserved } | { readonly modelObserved: AdapterModelObservation } | null
}

export interface AdapterEnvelope {
  readonly body: { readonly hello: AdapterHello } | { readonly helloAck: AdapterHelloAck } | { readonly openSession: AdapterOpenSession } | { readonly command: AdapterCommand } | { readonly reconcile: AdapterReconcile } | { readonly runtimeOutput: AdapterRuntimeOutput } | { readonly reply: AdapterReply } | { readonly modelObserved: AdapterModelObservation } | { readonly readModelOptions: AdapterReadModelOptions } | { readonly modelOptionsPage: AdapterModelOptionsPage } | { readonly reconcileObservation: AdapterReconcileObservation } | null
}

export interface CreateSessionTarget {
  readonly deviceId: string
  readonly environmentId: string
  readonly projectId: string
  readonly agentProfileId: string
  readonly scopeRevision: UInt64
  readonly capabilityRevision: string
}

export interface ExistingSessionTarget {
  readonly deviceId: string
  readonly environmentId: string
  readonly agentInstanceId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly expectedSessionRevision: UInt64
  readonly projectId: string
  readonly scopeRevision: UInt64
  readonly capabilityRevision: string
}

export interface CreateSession {
}

export interface InitialTurn {
}

export interface PreviousTurn {
  readonly turnId: string
}

export interface SendMessage {
  readonly text: string
  readonly expectedModelRevision: UInt64
  readonly position: { readonly firstTurn: InitialTurn } | { readonly afterTurn: PreviousTurn } | null
}

export interface ModelOption {
  readonly optionId: string
  readonly displayName: string
  readonly providerDisplayName: string
  readonly modelDisplayId: string
}

export interface ModelSelectorState {
  readonly kind: number
  readonly current: ModelOption | null
  readonly applyMode: number
  readonly reasonCode: string
}

export interface ModelConfiguration {
  readonly modelRevision: UInt64
  readonly modelCatalogRevision: string
  readonly status: number
  readonly selectors: ReadonlyArray<ModelSelectorState>
  readonly pendingCommandId: string | null
  readonly selectionDigest: readonly number[]
}

export interface ReadModelOptions {
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly expectedModelRevision: UInt64
  readonly expectedModelCatalogRevision: string
  readonly kind: number
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
}

export interface ModelOptionsPage {
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly modelRevision: UInt64
  readonly modelCatalogRevision: string
  readonly kind: number
  readonly options: ReadonlyArray<ModelOption>
  readonly nextPageCursor: string
  readonly requestNonce: readonly number[]
}

export interface SetModelOption {
  readonly expectedModelRevision: UInt64
  readonly expectedModelCatalogRevision: string
  readonly kind: number
  readonly optionId: string
}

export interface TurnModelBinding {
  readonly modelRevision: UInt64
  readonly selectionDigest: readonly number[]
  readonly requested: ReadonlyArray<ModelSelectorState>
}

export interface TurnModelReport {
  readonly kind: number
  readonly providerDisplayName: string
  readonly modelDisplayId: string
  readonly fallbackReported: boolean
}

export interface TurnModelReportedEvent {
  readonly turnId: string
  readonly report: TurnModelReport | null
  readonly sourceEvidenceDigest: readonly number[]
}

export interface SteerTurn {
  readonly text: string
  readonly expectedTurnId: string
}

export interface InterruptTurn {
  readonly turnId: string
}

export interface ResolveApproval {
  readonly approvalId: string
  readonly upstreamRequestId: string
  readonly requestRevision: UInt64
  readonly contentDigest: readonly number[]
  readonly decision: number
}

export interface StringList {
  readonly values: ReadonlyArray<string>
}

export interface AnswerValue {
  readonly value: { readonly text: string } | { readonly boolean: boolean } | { readonly integer: Int64 } | { readonly decimal: number } | { readonly optionId: string } | { readonly optionIds: StringList } | null
}

export interface FieldAnswer {
  readonly fieldId: string
  readonly value: AnswerValue | null
}

export interface AnswerQuestion {
  readonly questionId: string
  readonly schemaRevision: UInt64
  readonly answers: ReadonlyArray<FieldAnswer>
}

export interface CreateSessionCommand {
  readonly target: CreateSessionTarget | null
  readonly payload: CreateSession | null
}

export interface SendMessageCommand {
  readonly target: ExistingSessionTarget | null
  readonly payload: SendMessage | null
}

export interface SteerTurnCommand {
  readonly target: ExistingSessionTarget | null
  readonly payload: SteerTurn | null
}

export interface InterruptTurnCommand {
  readonly target: ExistingSessionTarget | null
  readonly payload: InterruptTurn | null
}

export interface ResolveApprovalCommand {
  readonly target: ExistingSessionTarget | null
  readonly payload: ResolveApproval | null
}

export interface AnswerQuestionCommand {
  readonly target: ExistingSessionTarget | null
  readonly payload: AnswerQuestion | null
}

export interface SetModelOptionCommand {
  readonly target: ExistingSessionTarget | null
  readonly payload: SetModelOption | null
}

export interface RemoteCommand {
  readonly commandId: string
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly commandDigest: readonly number[]
  readonly body: { readonly createSession: CreateSessionCommand } | { readonly sendMessage: SendMessageCommand } | { readonly steerTurn: SteerTurnCommand } | { readonly interruptTurn: InterruptTurnCommand } | { readonly resolveApproval: ResolveApprovalCommand } | { readonly answerQuestion: AnswerQuestionCommand } | { readonly setModelOption: SetModelOptionCommand } | null
}

export interface ControlLeaseProof {
  readonly leaseId: readonly number[]
  readonly leaseGeneration: UInt64
}

export interface SessionLeaseTarget {
  readonly target: ExistingSessionTarget | null
}

export interface ControlLeaseTarget {
  readonly resource: { readonly createScope: CreateSessionTarget } | { readonly session: SessionLeaseTarget } | null
}

export interface AcquireControlLease {
  readonly requestId: string
  readonly target: ControlLeaseTarget | null
  readonly requestNonce: readonly number[]
}

export interface RenewControlLease {
  readonly requestId: string
  readonly leaseProof: ControlLeaseProof | null
  readonly target: ControlLeaseTarget | null
  readonly requestNonce: readonly number[]
  readonly expectedRenewSequence: UInt64
}

export interface ReleaseControlLease {
  readonly requestId: string
  readonly leaseProof: ControlLeaseProof | null
  readonly target: ControlLeaseTarget | null
  readonly requestNonce: readonly number[]
  readonly expectedRenewSequence: UInt64
}

export interface ControlLeaseGrant {
  readonly leaseId: readonly number[]
  readonly leaseGeneration: UInt64
  readonly remainingTtlMs: number
  readonly resourceDigest: readonly number[]
  readonly bridgeIdentityEpoch: string
  readonly renewSequence: UInt64
}

export interface ControlLeaseDenied {
  readonly resourceDigest: readonly number[]
  readonly reason: number
}

export interface ControlLeaseReleased {
  readonly resourceDigest: readonly number[]
  readonly controlRevision: UInt64
}

export interface ControlLeaseResponse {
  readonly requestNonce: readonly number[]
  readonly result: { readonly granted: ControlLeaseGrant } | { readonly denied: ControlLeaseDenied } | { readonly released: ControlLeaseReleased } | null
}

export interface SubmitRemoteCommand {
  readonly command: RemoteCommand | null
  readonly leaseProof: ControlLeaseProof | null
  readonly requestNonce: readonly number[]
}

export interface CommandAdmissionDenied {
  readonly commandId: string
  readonly commandDigest: readonly number[]
  readonly reason: number
}

export interface SubmitRemoteCommandResponse {
  readonly requestNonce: readonly number[]
  readonly result: { readonly durableReceipt: CommandReceipt } | { readonly notAdmitted: CommandAdmissionDenied } | { readonly digestConflict: CommandDigestConflict } | null
}

export interface ResolveUnknownRequest {
  readonly resolutionId: string
  readonly commandId: string
  readonly commandDigest: readonly number[]
  readonly targetDigest: readonly number[]
  readonly resolution: number
  readonly requestNonce: readonly number[]
  readonly blockerId: string
}

export interface UnknownResolutionReceipt {
  readonly resolutionId: string
  readonly commandId: string
  readonly commandDigest: readonly number[]
  readonly targetDigest: readonly number[]
  readonly resolution: number
  readonly auditRevision: UInt64
  readonly blockerId: string
}

export interface UnknownResolutionConflict {
  readonly resolutionId: string
}

export interface ResolveUnknownResponse {
  readonly bridgeIdentityEpoch: string
  readonly requestNonce: readonly number[]
  readonly result: { readonly recorded: UnknownResolutionReceipt } | { readonly conflict: UnknownResolutionConflict } | null
}

export interface ListUnknownCommands {
  readonly sessionId: string | null
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
  readonly expectedControlRevision: UInt64
}

export interface UnknownCommandSummary {
  readonly blockerId: string
  readonly commandId: string
  readonly operation: number
  readonly commandDigest: readonly number[]
  readonly targetDigest: readonly number[]
  readonly sessionId: string
  readonly environmentId: string
  readonly projectId: string
  readonly agentProfileId: string
}

export interface UnknownCommandsPage {
  readonly blockers: ReadonlyArray<UnknownCommandSummary>
  readonly nextPageCursor: string
  readonly requestNonce: readonly number[]
  readonly controlRevision: UInt64
}

export interface CommandStatusRequest {
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly commandId: string
  readonly commandDigest: readonly number[]
  readonly requestNonce: readonly number[]
}

export interface CommandReceipt {
  readonly bridgeIdentityEpoch: string
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly commandId: string
  readonly operation: number
  readonly commandDigest: readonly number[]
  readonly ledgerRevision: UInt64
  readonly status: number
  readonly rejectionCode: number
  readonly sessionId: string | null
  readonly interruptOutcome: number
  readonly targetDigest: readonly number[]
  readonly blockerId: string | null
}

export interface CommandNotFound {
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly commandId: string
  readonly commandDigest: readonly number[]
}

export interface CommandDigestConflict {
  readonly commandId: string
}

export interface CommandStatusResponse {
  readonly bridgeIdentityEpoch: string
  readonly requestNonce: readonly number[]
  readonly result: { readonly found: CommandReceipt } | { readonly notFound: CommandNotFound } | { readonly digestConflict: CommandDigestConflict } | null
}

export interface PairingGrantSnapshot {
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly grantRevision: UInt64
}

export interface BridgeSessionBootstrap {
  readonly bridgeIdentityEpoch: string
  readonly deviceId: string
  readonly controlRevision: UInt64
  readonly grantSnapshot: PairingGrantSnapshot | null
  readonly capabilityCatalogRevision: string
  readonly agentCatalog: AgentCatalogPage | null
}

export interface PairingGrantChanged {
  readonly controlRevision: UInt64
  readonly grantSnapshot: PairingGrantSnapshot | null
  readonly capabilityCatalogRevision: string
}

export interface ProjectSummary {
  readonly environmentId: string
  readonly projectId: string
  readonly displayName: string
  readonly scopeRevision: UInt64
}

export interface CapabilityEntry {
  readonly operation: number
  readonly state: number
  readonly mode: number
  readonly reasonCode: string
}

export interface AgentProfileSummary {
  readonly agentProfileId: string
  readonly displayName: string
  readonly runtimeName: string
  readonly runtimeVersion: string
  readonly adapterVersion: string
  readonly capabilityRevision: string
  readonly capabilities: ReadonlyArray<CapabilityEntry>
}

export interface AgentCatalogEntry {
  readonly project: ProjectSummary | null
  readonly agentProfile: AgentProfileSummary | null
  readonly permissions: ReadonlyArray<number>
}

export interface ReadAgentCatalog {
  readonly expectedGrantRevision: UInt64
  readonly expectedCapabilityCatalogRevision: string
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
}

export interface AgentCatalogPage {
  readonly grantRevision: UInt64
  readonly capabilityCatalogRevision: string
  readonly entries: ReadonlyArray<AgentCatalogEntry>
  readonly nextPageCursor: string
  readonly requestNonce: readonly number[]
}

export interface FinalizePairing {
  readonly offerId: string
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly clientStaticPublicKey: readonly number[]
  readonly handshakeHash: readonly number[]
  readonly requestNonce: readonly number[]
}

export interface PairingFinalized {
  readonly requestNonce: readonly number[]
  readonly deviceId: string
  readonly clientDeviceId: string
  readonly pairingEpoch: string
  readonly controlRevision: UInt64
}

export interface RevokePairingRequest {
  readonly requestId: string
  readonly requestNonce: readonly number[]
}

export interface RevokePairingResponse {
  readonly requestNonce: readonly number[]
  readonly pairingEpoch: string
  readonly controlRevision: UInt64
  readonly revoked: boolean
}

export interface FetchSessionSnapshot {
  readonly sessionId: string
  readonly requestNonce: readonly number[]
}

export interface ReadPendingControls {
  readonly sessionId: string
  readonly expectedControlRevision: UInt64
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
}

export interface ReadSessionHistory {
  readonly sessionId: string
  readonly beforePageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
  readonly replacesHistoryViewId: string
}

export interface ListSessions {
  readonly environmentId: string | null
  readonly projectId: string | null
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
}

export interface SessionSummary {
  readonly sessionId: string
  readonly environmentId: string
  readonly projectId: string
  readonly agentProfileId: string
  readonly agentInstanceId: string | null
  readonly runtimeEpoch: string | null
  readonly capabilityRevision: string | null
  readonly scopeRevision: UInt64
  readonly sessionRevision: UInt64
  readonly controlRevision: UInt64
  readonly state: number
  readonly activeTurnId: string | null
  readonly displayTitle: string
  readonly lastActivityUnixMs: UInt64
  readonly pendingApprovals: number
  readonly pendingQuestions: number
  readonly modelRevision: UInt64
  readonly modelStatus: number
}

export interface SessionsPage {
  readonly sessions: ReadonlyArray<SessionSummary>
  readonly nextPageCursor: string
  readonly requestNonce: readonly number[]
}

export interface SessionHistoryPage {
  readonly sessionId: string
  readonly nextBeforePageCursor: string
  readonly requestNonce: readonly number[]
  readonly historyComplete: boolean
  readonly items: ReadonlyArray<MaterializedItem>
  readonly historyViewId: string
}

export interface ReadItemContent {
  readonly sessionId: string
  readonly contentCursor: string
  readonly maxBytes: number
  readonly requestNonce: readonly number[]
}

export interface ItemContentPage {
  readonly sessionId: string
  readonly itemId: string
  readonly runtimeEpoch: string
  readonly itemRevision: UInt64
  readonly byteOffset: UInt64
  readonly utf8Content: readonly number[]
  readonly totalUtf8Bytes: UInt64
  readonly contentDigest: readonly number[]
  readonly nextContentCursor: string
  readonly requestNonce: readonly number[]
}

export interface SubscribeRuntimeResponse {
  readonly requestNonce: readonly number[]
  readonly subscriptionId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly nextRuntimeSeq: UInt64
}

export interface SubscribeRuntime {
  readonly subscriptionId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly afterRuntimeSeq: UInt64
  readonly requestNonce: readonly number[]
}

export interface AckRuntime {
  readonly subscriptionId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly committedRuntimeSeq: UInt64
}

export interface StringOption {
  readonly optionId: string
  readonly label: string
}

export interface TextInputSpec {
  readonly maxTextBytes: number
}

export interface BooleanInputSpec {
}

export interface IntegerInputSpec {
  readonly minimum: Int64 | null
  readonly maximum: Int64 | null
}

export interface DecimalInputSpec {
  readonly minimum: number | null
  readonly maximum: number | null
}

export interface SingleSelectInputSpec {
  readonly options: ReadonlyArray<StringOption>
}

export interface MultiSelectInputSpec {
  readonly options: ReadonlyArray<StringOption>
  readonly maxSelections: number
}

export interface QuestionField {
  readonly fieldId: string
  readonly label: string
  readonly required: boolean
  readonly input: { readonly textInput: TextInputSpec } | { readonly booleanInput: BooleanInputSpec } | { readonly integerInput: IntegerInputSpec } | { readonly decimalInput: DecimalInputSpec } | { readonly singleSelect: SingleSelectInputSpec } | { readonly multiSelect: MultiSelectInputSpec } | null
}

export interface PlanTodo {
  readonly id: string
  readonly content: string
  readonly state: number
}

export interface PlanPhase {
  readonly name: string
  readonly todoIds: ReadonlyArray<string>
}

export interface PlanApprovalContent {
  readonly name: string
  readonly overview: string
  readonly markdown: string
  readonly todos: ReadonlyArray<PlanTodo>
  readonly isProject: boolean
  readonly phases: ReadonlyArray<PlanPhase>
}

export interface ApprovalRequestedEvent {
  readonly approvalId: string
  readonly upstreamRequestId: string
  readonly requestRevision: UInt64
  readonly contentDigest: readonly number[]
  readonly toolName: string
  readonly actionSummary: string
  readonly relativePaths: ReadonlyArray<string>
  readonly requestedEffects: ReadonlyArray<string>
  readonly actionDetails: ReadonlyArray<ApprovalRequestedEvent_ActionDetail>
  readonly reason: string
  readonly displayExpiresAtUnixMs: UInt64
  readonly presentationComplete: boolean
  readonly containsRedactedSecret: boolean
  readonly kind: number
  readonly plan: PlanApprovalContent | null
  readonly upstreamToolCallId: string
}

export interface ApprovalRequestedEvent_ActionDetail {
  readonly label: string
  readonly value: string
}

export interface ApprovalResolvedEvent {
  readonly approvalId: string
  readonly contentDigest: readonly number[]
  readonly decision: number
  readonly state: number
}

export interface QuestionRequestedEvent {
  readonly questionId: string
  readonly schemaRevision: UInt64
  readonly prompt: string
  readonly fields: ReadonlyArray<QuestionField>
}

export interface PendingControl {
  readonly control: { readonly approval: ApprovalRequestedEvent } | { readonly question: QuestionRequestedEvent } | null
}

export interface MessageDeltaEvent {
  readonly itemId: string
  readonly byteOffset: UInt64
  readonly utf8Delta: readonly number[]
}

export interface MessageItemCreatedEvent {
  readonly itemId: string
  readonly commandId: string
  readonly role: number
  readonly utf8Content: readonly number[]
  readonly turnId: string
}

export interface ItemCompletedEvent {
  readonly itemId: string
  readonly finalContentDigest: readonly number[]
  readonly totalUtf8Bytes: UInt64
}

export interface TurnStateEvent {
  readonly turnId: string
  readonly state: number
  readonly summary: string
  readonly requestedModel: TurnModelBinding | null
  readonly reportedModel: TurnModelReport | null
}

export interface ActivityEvent {
  readonly activityId: string
  readonly kind: number
  readonly displayLabel: string
  readonly state: number
  readonly turnId: string
}

export interface RuntimeEvent {
  readonly runtimeSeq: UInt64
  readonly controlRevision: UInt64
  readonly firstRuntimeSeq: UInt64
  readonly event: { readonly messageItemCreated: MessageItemCreatedEvent } | { readonly messageDelta: MessageDeltaEvent } | { readonly itemCompleted: ItemCompletedEvent } | { readonly approvalRequested: ApprovalRequestedEvent } | { readonly approvalResolved: ApprovalResolvedEvent } | { readonly questionRequested: QuestionRequestedEvent } | { readonly turnState: TurnStateEvent } | { readonly activity: ActivityEvent } | { readonly commandStatus: CommandReceipt } | { readonly modelConfigurationChanged: ModelConfiguration } | { readonly turnModelReported: TurnModelReportedEvent } | null
}

export interface MessageContentSnapshot {
  readonly role: number
  readonly commandId: string | null
  readonly utf8Prefix: readonly number[]
  readonly totalUtf8Bytes: UInt64
  readonly contentDigest: readonly number[]
  readonly contentAvailable: boolean
  readonly terminal: boolean
  readonly nextContentCursor: string
}

export interface MaterializedItem {
  readonly itemId: string
  readonly runtimeEpoch: string
  readonly itemRevision: UInt64
  readonly historyOrdinal: UInt64
  readonly turnId: string
  readonly content: { readonly message: MessageContentSnapshot } | { readonly activity: ActivityEvent } | null
}

export interface SessionSnapshot {
  readonly sessionId: string
  readonly environmentId: string
  readonly projectId: string
  readonly agentProfileId: string
  readonly agentInstanceId: string | null
  readonly runtimeEpoch: string | null
  readonly capabilityRevision: string | null
  readonly scopeRevision: UInt64
  readonly sessionRevision: UInt64
  readonly controlRevision: UInt64
  readonly runtimeWatermark: UInt64
  readonly state: number
  readonly activeTurnId: string | null
  readonly runtimeHistoryComplete: boolean
  readonly requestNonce: readonly number[]
  readonly pendingApprovalCount: number
  readonly pendingQuestionCount: number
  readonly pendingControlsComplete: boolean
  readonly nextPendingControlsCursor: string
  readonly materializedItemsComplete: boolean
  readonly nextBeforePageCursor: string
  readonly pendingControls: ReadonlyArray<PendingControl>
  readonly materializedItems: ReadonlyArray<MaterializedItem>
  readonly historyViewId: string
  readonly unresolvedUnknownCount: number
  readonly modelConfiguration: ModelConfiguration | null
  readonly activeTurnModelBinding: TurnModelBinding | null
  readonly activeTurnModelReport: TurnModelReport | null
}

export interface PendingControlsPage {
  readonly sessionId: string
  readonly controlRevision: UInt64
  readonly controls: ReadonlyArray<PendingControl>
  readonly nextPageCursor: string
  readonly complete: boolean
  readonly requestNonce: readonly number[]
}

export interface RuntimeEventBatch {
  readonly subscriptionId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly firstRuntimeSeq: UInt64
  readonly lastRuntimeSeq: UInt64
  readonly events: ReadonlyArray<RuntimeEvent>
  readonly requestNonce: readonly number[]
}

export interface RuntimeStreamGap {
  readonly subscriptionId: string
  readonly sessionId: string
  readonly currentRuntimeEpoch: string
  readonly oldestAvailableRuntimeSeq: UInt64
  readonly currentRuntimeWatermark: UInt64
  readonly reason: number
  readonly requestNonce: readonly number[]
}

export interface ListChangedFiles {
  readonly sessionId: string
  readonly pageCursor: string
  readonly pageSize: number
  readonly requestNonce: readonly number[]
}

export interface AgentObjectOrigin {
  readonly runtimeEpoch: string
  readonly turnId: string
  readonly sourceEventDigest: readonly number[]
  readonly object: { readonly itemId: string } | { readonly toolCallId: string } | null
}

export interface ChangedFile {
  readonly fileHandleId: string
  readonly displayPathRelativeToProject: string
  readonly additions: Int64
  readonly deletions: Int64
  readonly contentDigest: readonly number[]
  readonly origin: AgentObjectOrigin | null
  readonly baseContentDigest: readonly number[]
  readonly kind: number
}

export interface ChangedFilesPage {
  readonly sessionId: string
  readonly files: ReadonlyArray<ChangedFile>
  readonly nextPageCursor: string
  readonly requestNonce: readonly number[]
}

export interface ReadDiff {
  readonly sessionId: string
  readonly fileHandleId: string
  readonly pageCursor: string
  readonly maxBytes: number
  readonly requestNonce: readonly number[]
}

export interface DiffPage {
  readonly sessionId: string
  readonly fileHandleId: string
  readonly scopeRevision: UInt64
  readonly diffDigest: readonly number[]
  readonly utf8UnifiedDiff: readonly number[]
  readonly nextPageCursor: string
  readonly requestNonce: readonly number[]
  readonly pageDigest: readonly number[]
}

export interface OpenFileTransfer {
  readonly sessionId: string
  readonly fileHandleId: string
  readonly scopeRevision: UInt64
  readonly expectedContentDigest: readonly number[]
  readonly requestNonce: readonly number[]
}

export interface FileTransferGrant {
  readonly transferId: string
  readonly totalBytes: UInt64
  readonly contentDigest: readonly number[]
  readonly chunkBytes: number
  readonly requestNonce: readonly number[]
}

export interface FileChunk {
  readonly transferId: string
  readonly byteOffset: UInt64
  readonly content: readonly number[]
  readonly finalChunk: boolean
}

export interface CancelFileTransfer {
  readonly transferId: string
  readonly requestNonce: readonly number[]
}

export interface CancelFileTransferResponse {
  readonly transferId: string
  readonly requestNonce: readonly number[]
  readonly cancelled: boolean
}

export interface BridgeError {
  readonly requestNonce: readonly number[]
  readonly code: number
}

export interface ClientRequest {
  readonly request: { readonly acquireLease: AcquireControlLease } | { readonly renewLease: RenewControlLease } | { readonly releaseLease: ReleaseControlLease } | { readonly submitCommand: SubmitRemoteCommand } | { readonly commandStatus: CommandStatusRequest } | { readonly resolveUnknown: ResolveUnknownRequest } | { readonly revokePairing: RevokePairingRequest } | { readonly fetchSessionSnapshot: FetchSessionSnapshot } | { readonly subscribeRuntime: SubscribeRuntime } | { readonly ackRuntime: AckRuntime } | { readonly listChangedFiles: ListChangedFiles } | { readonly readDiff: ReadDiff } | { readonly openFileTransfer: OpenFileTransfer } | { readonly cancelFileTransfer: CancelFileTransfer } | { readonly listSessions: ListSessions } | { readonly readSessionHistory: ReadSessionHistory } | { readonly readPendingControls: ReadPendingControls } | { readonly finalizePairing: FinalizePairing } | { readonly readItemContent: ReadItemContent } | { readonly listUnknownCommands: ListUnknownCommands } | { readonly readAgentCatalog: ReadAgentCatalog } | { readonly readModelOptions: ReadModelOptions } | { readonly readUnknownObservation: ReadUnknownObservation } | null
}

export interface BridgeMessage {
  readonly message: { readonly bootstrap: BridgeSessionBootstrap } | { readonly leaseResponse: ControlLeaseResponse } | { readonly submitResponse: SubmitRemoteCommandResponse } | { readonly commandStatus: CommandStatusResponse } | { readonly resolveUnknown: ResolveUnknownResponse } | { readonly revokePairing: RevokePairingResponse } | { readonly grantChanged: PairingGrantChanged } | { readonly sessionSnapshot: SessionSnapshot } | { readonly runtimeEvents: RuntimeEventBatch } | { readonly runtimeGap: RuntimeStreamGap } | { readonly changedFiles: ChangedFilesPage } | { readonly diffPage: DiffPage } | { readonly fileTransferGrant: FileTransferGrant } | { readonly error: BridgeError } | { readonly sessionsPage: SessionsPage } | { readonly sessionHistory: SessionHistoryPage } | { readonly subscriptionReady: SubscribeRuntimeResponse } | { readonly cancelFileTransfer: CancelFileTransferResponse } | { readonly pendingControlsPage: PendingControlsPage } | { readonly pairingFinalized: PairingFinalized } | { readonly itemContentPage: ItemContentPage } | { readonly unknownCommandsPage: UnknownCommandsPage } | { readonly agentCatalogPage: AgentCatalogPage } | { readonly modelOptionsPage: ModelOptionsPage } | { readonly unknownCommandObservation: UnknownCommandObservation } | null
}

export interface SupportedProtocolVersion {
  readonly major: number
  readonly minor: number
  readonly schemaFingerprint: readonly number[]
}

export interface ClientHello {
  readonly clientBuild: string
  readonly supportedVersions: ReadonlyArray<SupportedProtocolVersion>
}

export interface ServerHello {
  readonly selectedVersion: SupportedProtocolVersion | null
  readonly bridgeBuild: string
}

export interface ProtocolHelloFrame {
  readonly hello: { readonly clientHello: ClientHello } | { readonly serverHello: ServerHello } | null
}

export interface ProtocolEnvelope {
  readonly protocolMajor: number
  readonly protocolMinor: number
  readonly envelopeSequence: UInt64
  readonly body: { readonly clientRequest: ClientRequest } | { readonly bridgeMessage: BridgeMessage } | null
}

export interface BulkEnvelope {
  readonly protocolMajor: number
  readonly protocolMinor: number
  readonly envelopeSequence: UInt64
  readonly body: { readonly serverFileChunk: FileChunk } | null
}

export interface TransportFrame {
  readonly frame: { readonly hello: ProtocolHelloFrame } | { readonly control: ProtocolEnvelope } | { readonly bulk: BulkEnvelope } | null
}
