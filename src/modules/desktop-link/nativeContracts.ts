import type { BridgeMessage, BridgeSessionBootstrap, CommandReceipt, CreateSessionTarget, ExistingSessionTarget, FieldAnswer, SessionSnapshot, SessionSummary } from './generated/protocol'

export type DesktopAction =
  | { type: 'state' | 'disconnect' | 'recoverPairing' | 'diagnostics' }
  | { type: 'connect'; deviceId: string; routeId?: string }
  | { type: 'confirmPairing'; sas: string }
  | { type: 'catalog' | 'sessions'; cursor: string }
  | { type: 'session' | 'syncEvents'; sessionId: string }
  | { type: 'history'; sessionId: string; cursor: string; viewId?: string }
  | { type: 'content'; sessionId: string; cursor: string }
  | { type: 'pending'; sessionId: string; controlRevision: string; cursor: string }
  | { type: 'saveDraft'; sessionId: string; sessionRevision: string; text: string; previousRevision: string | null }
  | { type: 'createDraft'; catalogIndex: number; text: string }
  | { type: 'sendDraft'; draftId: string; draftRevision: string; sessionId: string; sessionRevision: string; modelRevision: string }
  | { type: 'renewSession'; sessionId: string; sessionRevision: string }
  | { type: 'acquireCreate' | 'create'; catalogIndex: number }
  | { type: 'acquireSession'; sessionId: string; sessionRevision: string }
  | { type: 'send'; sessionId: string; sessionRevision: string; modelRevision: string; text: string }
  | { type: 'steer'; sessionId: string; sessionRevision: string; turnId: string; text: string }
  | { type: 'stop'; sessionId: string; sessionRevision: string; turnId: string }
  | { type: 'approve'; sessionId: string; sessionRevision: string; approvalId: string; decision: 1 | 2 }
  | { type: 'answer'; sessionId: string; sessionRevision: string; questionId: string; answers: ReadonlyArray<FieldAnswer> }
  | { type: 'models'; sessionId: string; kind: number; cursor: string }
  | { type: 'setModel'; sessionId: string; sessionRevision: string; modelRevision: string; catalogRevision: string; kind: number; optionId: string }
  | { type: 'retry' | 'status'; commandId: string }
  | { type: 'unknowns'; cursor: string; controlRevision: string }
  | { type: 'resolveBlocker'; blockerId: string; resolution: 1 | 2 | 3 }
  | { type: 'observeBlocker'; blockerId: string }
  | { type: 'resolveUnknown'; resolutionId: string; commandId: string; commandDigest: ReadonlyArray<number>; targetDigest: ReadonlyArray<number>; blockerId: string; resolution: 1 | 2 | 3 }

export interface DesktopNativeView {
  readonly connected: boolean
  readonly devices: ReadonlyArray<{ readonly deviceId: string; readonly endpoint: string }>
  readonly relayRoutes: ReadonlyArray<{ readonly routeId: string; readonly deviceId: string }>
  readonly bootstrap: BridgeSessionBootstrap | null
  readonly sessions: ReadonlyArray<SessionSnapshot>
  readonly receipts: ReadonlyArray<CommandReceipt>
  readonly pendingCommands: ReadonlyArray<string>
  readonly stopTargets?: ReadonlyArray<DesktopStopTarget>
  readonly updates: ReadonlyArray<BridgeMessage>
  readonly sas: string | null
  readonly pairingRecovery: boolean
  readonly eventGaps: ReadonlyArray<string>
  readonly leasedSessions: ReadonlyArray<string>
  readonly sessionSummaries: ReadonlyArray<SessionSummary>
  readonly drafts: ReadonlyArray<DesktopDraft>
}
export interface DesktopStopTarget {
  readonly commandId: string
  readonly sessionId: string
  readonly runtimeEpoch: string
  readonly turnId: string
  readonly notFound?: boolean
}
export interface DesktopDraft {
  readonly id: string
  readonly revision: string
  readonly text: string
  readonly sessionId: string | null
  readonly createCommandId: string | null
  readonly binding: { readonly destination: { readonly type: 'new'; readonly target: CreateSessionTarget } | { readonly type: 'existing'; readonly target: ExistingSessionTarget } }
}
export interface DesktopLinkPort {
  available(): Promise<boolean>
  scanPairing(): Promise<string>
  state(): Promise<DesktopNativeView>
  execute(action: DesktopAction): Promise<unknown>
}
