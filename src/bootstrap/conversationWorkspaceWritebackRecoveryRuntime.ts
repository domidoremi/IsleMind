import {
  createAssistantConversationWorkspaceWritebackRecoveryRuntime,
  type AssistantConversationWorkspaceWritebackRecoveryReport,
} from '@/modules/assistant-runtime'
import type { TavernChatWorkspaceWritebackReceiptLookup } from '@/modules/workspaces'
import { assistantRunPersistence } from '@/bootstrap/applicationAssistantRuntime'
import { createConversationWorkspaceWritebackTrace } from '@/bootstrap/conversationAssistantFinalizationRuntime'
import { createTavernChatWorkspaceWritebackReceiptLookup } from '@/bootstrap/tavernWorkspace'
import { withSettledPortableImport } from '@/bootstrap/portableImportRecovery'
import { useChatStore } from '@/store/chatStore'

let receiptLookup: TavernChatWorkspaceWritebackReceiptLookup | undefined

const runtime = createAssistantConversationWorkspaceWritebackRecoveryRuntime({
  listTargets() {
    return assistantRunPersistence.listWorkspaceWritebackRecoveryTargets()
  },
  async lookupReceipt(input, options) {
    receiptLookup ??= createTavernChatWorkspaceWritebackReceiptLookup()
    if (!receiptLookup) return Object.freeze({ status: 'none' as const })
    return receiptLookup.lookup(input, options)
  },
  projectWorkspaceWritebackOutcome(projection, { signal }) {
    return useChatStore.getState().persistRecoveredWorkspaceWritebackTrace(
      projection.conversationId,
      projection.assistantMessageId,
      createConversationWorkspaceWritebackTrace(projection),
      signal,
    )
  },
  markReconciled(target) {
    return assistantRunPersistence.markWorkspaceWritebackReceiptReconciled(target.assistantRunId)
  },
})

export function recoverConversationWorkspaceWritebackReceipts(
  options: { readonly signal: AbortSignal },
): Promise<AssistantConversationWorkspaceWritebackRecoveryReport> {
  return withSettledPortableImport(() => runtime.reconcile(options))
}
