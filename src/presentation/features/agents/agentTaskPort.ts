import type { StreamEvent } from '@/core'
import type {
  AgentDefinitionRepository, AgentTaskLaunch, AssistantRun, AssistantRuntime, AssistantRunSummary, RunBudgetSnapshot,
} from '@/modules/assistant-runtime'

/** Commands injected by bootstrap; presentation cannot construct or own execution. */
export interface AgentTaskPort {
  plans?: import('@/modules/tasks').AgentTaskPlansPort
  canSteerLiveRun(id: string): boolean
  definitions: Pick<AgentDefinitionRepository, 'list'>
  /** Reads up to 51 summaries: the extra row indicates whether there is an older page. */
  listRuns(conversationId?: string, before?: { createdAt: number; id: string }, statuses?: readonly AssistantRun['status'][]): Promise<readonly AssistantRunSummary[]>
  get(id: string): Promise<AssistantRun | undefined>
  inputDocumentTitle?(snapshotId: AssistantRun['contextSnapshotId'], conversationId: string): Promise<string | undefined>
  budget(id: string): Promise<RunBudgetSnapshot | undefined>
  sources(id: string): Promise<readonly Extract<StreamEvent, { type: 'citation' }>[]>
  activities(id: string, before?: number): Promise<import('@/modules/assistant-runtime').OperationActivityPage>
  effects: {
    list(id: string, before?: import('@/modules/tasks').TaskEffectCursor): Promise<import('@/modules/tasks').TaskEffectPage>
    subscribe(listener: (runId: string) => void): () => void
  }
  subscribe: AssistantRuntime['subscribe']
  /** A gap prompts a read of the original run; neither observation grants execution rights. */
  subscribeExecutionCheck(listener: (runId: string) => void): () => void
  hasUnconfirmedExecution(runId: string, observedStatus: AssistantRun['status']): boolean
  backgroundEnabled(id: string): boolean
  setBackground(id: string, enabled: boolean): Promise<void>
  start(input: AgentTaskLaunch): Promise<AssistantRun>
  resume(id: string, expectedJournalSequence: number): Promise<AssistantRun>
  approve(id: string, approved: boolean, identity: { continuationToken: string; continuationDigest: string }): Promise<AssistantRun>
  pause(id: string): ReturnType<AssistantRuntime['pause']>
  cancel(id: string): ReturnType<AssistantRuntime['cancel']>
  steer(id: string, text: string): ReturnType<AssistantRuntime['steer']>
  saveDocument(id: string, title: string): Promise<{ id: string; title: string }>
}
