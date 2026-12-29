import { act, waitFor } from '@testing-library/react-native'
import type { TFunction } from 'i18next'
import * as Clipboard from 'expo-clipboard'
import { Platform } from 'react-native'
import type { Message } from '@/types/chatContracts'
import { WORK_ARTIFACT_WORKFLOW_CONTRACT } from '@/modules/integrations'
import { summarizeWorkArtifact } from '@/utils/workArtifact'
import { formatProcessTraceForCopy } from './tracePresentation'
import { confirmConversationAction, saveConversationWorkflowSkillFromMessage } from '@/presentation/features/conversations/conversationMessageActionCommand'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { loadWorkspaceEditReview } from '@/bootstrap/workspaceEditReview'
import type { AssistantRun } from '@/modules/assistant-runtime'
import { workflowDefinitionPolicy } from '@/bootstrap/workflowDefinitions'
import { createWorkflowSkillSuggestion } from '@/bootstrap/workflowSkills'
import type { ConversationWorkflowSkillSaveReview, SaveConversationWorkflowSkillFromMessageResult } from '@/presentation/features/conversations/conversationWorkflowSkillSaveController'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import {
  confirmActionForMessage, continueChatAgentWorkflow, continueChatMessageWorkArtifact, copyChatMessageProcessTrace,
  copyChatMessageText, copyChatMessageWorkArtifact, deleteChatMessageWithConfirmation, prepareAndroidUndoDraft,
  repairAgentEvidenceDraft, saveWorkflowSkillFromMessage,
} from './chatMessageBubbleActions'
import { resolveComposerInitialDraft } from './composerDraftState'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/bootstrap/workspaceEditReview', () => ({ loadWorkspaceEditReview: jest.fn() }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({ currentId: 'qa' }) } }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: jest.fn() } }))
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({ stopConversationMessage: jest.fn() }))
jest.mock('@/presentation/features/conversations/conversationMessageActionCommand', () => ({
  ...jest.requireActual('@/presentation/features/conversations/conversationMessageActionCommand'),
  confirmConversationAction: jest.fn(), saveConversationWorkflowSkillFromMessage: jest.fn(),
}))

const t = ((key: string) => key) as TFunction
const dialog = { toast: jest.fn(), confirm: jest.fn() }
const message: Message = {
  id: 'clipboard-message', role: 'assistant', timestamp: 1, status: 'done',
  content: '## Summary\n- Ready for review.\n## Action items\n- Owner: Alex; Next: Review the draft.',
  responseText: '## Summary\n- Final review copy.\n## Action items\n- Owner: Alex; Next: Review the final draft.',
  retrievalTrace: [{ id: 'source', type: 'retrieval', title: 'Sources', content: 'One saved source.', status: 'done', startedAt: 1 }],
}
const skillMessage: Message = { ...message, reasoning: [{
  id: 'suggestion', type: 'system', title: 'Agent workflow skill', status: 'done', startedAt: 2,
  metadata: { workflowSkillSuggestion: createWorkflowSkillSuggestion({
    workflow: workflowDefinitionPolicy.create({ id: 'synthetic-save', name: 'Synthetic skill', enabled: false,
      permissionCeiling: 'read-only', steps: [{ id: 'review', title: 'Review retained text' }], now: 1 }),
    manifests: [], now: 1,
  }) },
}] }
const saveReviewed = jest.fn<Promise<SaveConversationWorkflowSkillFromMessageResult>, [ConversationWorkflowSkillSaveReview]>()

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(saveConversationWorkflowSkillFromMessage).mockReturnValue({ confirm: saveReviewed })
})

it('does not open skill-save confirmation from an expired lifetime', () => {
  const controller = new AbortController(), refreshSkills = jest.fn()
  const input = { conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t, signal: controller.signal }
  dialog.confirm.mockResolvedValueOnce(false)
  controller.abort()
  saveWorkflowSkillFromMessage(input)
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(saveConversationWorkflowSkillFromMessage).not.toHaveBeenCalled()
  expect(refreshSkills).not.toHaveBeenCalled()
})

it.each((['departure', 'restore'] as const).flatMap(change =>
  (['accept', 'reject'] as const).map(outcome => ({ change, outcome })),
))('ignores a late skill-save confirmation ($outcome) after $change', async ({ change, outcome }) => {
  const controller = new AbortController(), refreshSkills = jest.fn(async () => {})
  let accept!: (confirmed: boolean) => void, reject!: (error: Error) => void
  dialog.confirm.mockReturnValueOnce(new Promise<boolean>((resolve, fail) => { accept = resolve; reject = fail }))
  saveReviewed.mockResolvedValueOnce({ ok: true, status: 'saved', skillName: 'Synthetic skill' })
  const input = { conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t, signal: controller.signal }
  saveWorkflowSkillFromMessage(input)
  if (change === 'restore') await withConversationStoreRestore(async () => undefined)
  else controller.abort()
  await act(async () => {
    if (outcome === 'accept') accept(true)
    else reject(new Error('Synthetic late confirmation failure'))
  })
  expect({ saves: jest.mocked(saveConversationWorkflowSkillFromMessage).mock.calls.length,
    refreshes: refreshSkills.mock.calls.length, feedback: dialog.toast.mock.calls.length }).toEqual({ saves: 0, refreshes: 0, feedback: 0 })
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
})

it.each((['departure', 'restore'] as const).flatMap(change =>
  (['saving', 'refreshing'] as const).flatMap(phase => (['resolve', 'reject'] as const).map(outcome => ({ change, phase, outcome }))),
))(
  'retires skill-save feedback when $phase will $outcome after $change', async ({ change, phase, outcome }) => {
    const controller = new AbortController(), refreshSkills = jest.fn(async () => {})
    let finish!: () => void, reject!: (error: Error) => void
    const pending = new Promise<void>((resolve, fail) => { finish = resolve; reject = fail })
    const result = { ok: true as const, status: 'saved' as const, skillName: 'Synthetic skill' }
    dialog.confirm.mockResolvedValueOnce(true)
    if (phase === 'saving') saveReviewed.mockImplementationOnce(async () => { await pending; return result })
    else {
      saveReviewed.mockResolvedValueOnce(result)
      refreshSkills.mockReturnValueOnce(pending)
    }
    const input = { conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t, signal: controller.signal }
    saveWorkflowSkillFromMessage(input)
    await waitFor(() => expect(phase === 'saving' ? saveConversationWorkflowSkillFromMessage : refreshSkills).toHaveBeenCalledTimes(1))
    if (change === 'restore') await withConversationStoreRestore(async () => undefined)
    else controller.abort()
    await act(async () => {
      if (outcome === 'resolve') finish()
      else reject(new Error('Synthetic late save completion failure'))
    })
    expect(saveConversationWorkflowSkillFromMessage).toHaveBeenCalledTimes(1)
    expect(saveConversationWorkflowSkillFromMessage).toHaveBeenCalledWith('qa', message.id)
    expect({ refreshes: refreshSkills.mock.calls.length, feedback: dialog.toast.mock.calls.length })
      .toEqual({ refreshes: phase === 'refreshing' ? 1 : 0, feedback: 0 })
  },
)

it.each(['saved', 'already_saved'] as const)('keeps the %s result when refreshing the skill list fails', async status => {
  const refreshSkills = jest.fn(async () => { throw new Error('Synthetic refresh failure') })
  dialog.confirm.mockResolvedValueOnce(true)
  saveReviewed.mockResolvedValueOnce({ ok: true, status, skillName: 'Synthetic skill' })
  await act(async () => saveWorkflowSkillFromMessage({ conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t }))
  expect(saveConversationWorkflowSkillFromMessage).toHaveBeenCalledTimes(1)
  expect(refreshSkills).toHaveBeenCalledTimes(1)
  expect(dialog.toast).toHaveBeenCalledTimes(1)
  expect(dialog.toast).toHaveBeenCalledWith({
    title: status === 'saved' ? 'messageBubble.saveAgentWorkflowSaved' : 'messageBubble.saveAgentWorkflowAlreadySaved',
    message: 'messageBubble.saveAgentWorkflowRefreshFailed',
    tone: 'amber',
  })
})

it.each(['cancel', 'saved', 'already_saved', 'blocked', 'save failure'] as const)(
  'keeps the current skill-save outcome visible: %s', async outcome => {
    const controller = new AbortController(), refreshSkills = jest.fn(async () => {})
    dialog.confirm.mockResolvedValueOnce(outcome !== 'cancel')
    if (outcome === 'save failure') saveReviewed.mockRejectedValueOnce(new Error('Synthetic save failure'))
    else if (outcome === 'blocked') saveReviewed.mockResolvedValueOnce({ ok: false, status: 'blocked', reason: 'Synthetic blocked reason' })
    else saveReviewed.mockResolvedValueOnce({
      ok: true, status: outcome === 'already_saved' ? 'already_saved' : 'saved', skillName: 'Synthetic skill',
    })
    await act(async () => saveWorkflowSkillFromMessage({ conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t, signal: controller.signal }))
    expect(saveConversationWorkflowSkillFromMessage).toHaveBeenCalledTimes(outcome === 'cancel' ? 0 : 1)
    expect(refreshSkills).toHaveBeenCalledTimes(outcome === 'saved' || outcome === 'already_saved' ? 1 : 0)
    expect(dialog.toast).toHaveBeenCalledTimes(outcome === 'cancel' ? 0 : 1)
    if (outcome === 'saved' || outcome === 'already_saved') {
      expect(dialog.toast).toHaveBeenCalledWith({ title: outcome === 'saved' ? 'messageBubble.saveAgentWorkflowSaved'
        : 'messageBubble.saveAgentWorkflowAlreadySaved', message: 'Synthetic skill', tone: 'mint' })
    } else if (outcome === 'blocked') {
      expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.saveAgentWorkflowUnavailable', message: 'Synthetic blocked reason', tone: 'amber' })
    } else if (outcome !== 'cancel') {
      expect(dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'messageBubble.saveAgentWorkflowFailed', tone: 'danger' }))
    }
  },
)

it.each([
  { ...skillMessage, role: 'user' as const },
  { ...skillMessage, status: 'streaming' as const },
  { ...skillMessage, status: 'cancelled' as const },
  message,
])('does not ask to save an unavailable skill suggestion ($role, $status)', unavailable => {
  const refreshSkills = jest.fn()
  saveWorkflowSkillFromMessage({ conversationId: 'qa', dialog, message: unavailable, refreshSkills, t })
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(saveReviewed).not.toHaveBeenCalled()
  expect(refreshSkills).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.saveAgentWorkflowUnavailable', tone: 'amber' })
})

it('keeps one skill review open and allows a fresh review after cancellation', async () => {
  const pending = Promise.withResolvers<boolean>()
  const refreshSkills = jest.fn(async () => {})
  const input = { conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t }
  dialog.confirm.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true)
  saveReviewed.mockResolvedValueOnce({ ok: true, status: 'saved', skillName: 'Synthetic skill' })
  saveWorkflowSkillFromMessage(input)
  saveWorkflowSkillFromMessage(input)
  expect(dialog.confirm).toHaveBeenCalledTimes(1)
  expect(saveReviewed).not.toHaveBeenCalled()
  const options = dialog.confirm.mock.calls[0][0]
  expect(options).not.toHaveProperty('reviewed')
  expect(JSON.stringify(options)).not.toContain('systemPrompt')
  await act(async () => pending.resolve(false))
  await act(async () => saveWorkflowSkillFromMessage(input))
  expect(dialog.confirm).toHaveBeenCalledTimes(2)
  expect(saveReviewed).toHaveBeenCalledTimes(1)
  expect(saveReviewed).toHaveBeenCalledWith(expect.objectContaining({
    messageId: skillMessage.id, timestamp: skillMessage.timestamp, suggestion: expect.any(String),
  }))
  expect(refreshSkills).toHaveBeenCalledTimes(1)
})

it('does not repeat an accepted skill save while its outcome is pending after leaving and returning', async () => {
  const pending = Promise.withResolvers<SaveConversationWorkflowSkillFromMessageResult>()
  const previous = new AbortController(), current = new AbortController()
  const refreshSkills = jest.fn(async () => {})
  const input = { conversationId: 'qa', dialog, message: skillMessage, refreshSkills, t }
  dialog.confirm.mockResolvedValue(true)
  saveReviewed.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ok: true, status: 'already_saved', skillName: 'Synthetic skill' })
  await act(async () => saveWorkflowSkillFromMessage({ ...input, signal: previous.signal }))
  expect(saveReviewed).toHaveBeenCalledTimes(1)
  previous.abort()
  saveWorkflowSkillFromMessage({ ...input, signal: current.signal })
  expect(dialog.confirm).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve({ ok: true, status: 'saved', skillName: 'Synthetic skill' }))
  expect(dialog.toast).not.toHaveBeenCalled()
  expect(refreshSkills).not.toHaveBeenCalled()
  await act(async () => saveWorkflowSkillFromMessage({ ...input, signal: current.signal }))
  expect(saveReviewed).toHaveBeenCalledTimes(2)
  expect(dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'messageBubble.saveAgentWorkflowAlreadySaved' }))
})

it('does not open single-message deletion from an expired lifetime', () => {
  const controller = new AbortController(), removeMessage = jest.fn()
  dialog.confirm.mockResolvedValueOnce(false)
  controller.abort()
  deleteChatMessageWithConfirmation({ conversationId: 'qa', dialog, message, removeMessage, t, signal: controller.signal })
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(removeMessage).not.toHaveBeenCalled()
})

it('does not delete a message when a departed confirmation adapter accepts late', async () => {
  const controller = new AbortController(), removeMessage = jest.fn()
  let settle!: (confirmed: boolean) => void
  const confirming = new Promise<boolean>(resolve => { settle = resolve })
  dialog.confirm.mockReturnValueOnce(confirming)
  deleteChatMessageWithConfirmation({ conversationId: 'qa', dialog, message, removeMessage, t, signal: controller.signal })
  controller.abort()
  settle(true)
  await confirming
  expect(removeMessage).not.toHaveBeenCalled()
  expect(dialog.toast).not.toHaveBeenCalled()
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
})

it('does not offer single-message deletion or skill saving during a restore', async () => {
  const removeMessage = jest.fn()
  dialog.confirm.mockResolvedValue(true)
  await withConversationStoreRestore(async () => {
    deleteChatMessageWithConfirmation({ conversationId: 'qa', dialog, message, removeMessage, t })
    saveWorkflowSkillFromMessage({ conversationId: 'qa', dialog, message, refreshSkills: jest.fn(), t })
  })
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(removeMessage).not.toHaveBeenCalled()
  expect(saveConversationWorkflowSkillFromMessage).not.toHaveBeenCalled()
})

it('requires a new confirmation to delete a restored message with the same ID', async () => {
  const pending = Promise.withResolvers<boolean>()
  const removeMessage = jest.fn()
  const input = { conversationId: 'qa', dialog, message, removeMessage, t, signal: new AbortController().signal }
  dialog.confirm.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true)
  deleteChatMessageWithConfirmation(input)
  expect(dialog.confirm).toHaveBeenCalledTimes(1)
  await withConversationStoreRestore(async () => undefined)
  pending.resolve(true)
  await pending.promise
  expect(removeMessage).not.toHaveBeenCalled()
  await act(async () => deleteChatMessageWithConfirmation({ ...input, message: { ...message, content: 'Restored text' } }))
  expect(removeMessage.mock.calls).toEqual([['qa', message.id]])
})

describe.each([
  ['final text', copyChatMessageText, () => message.responseText!],
  ['process trace', copyChatMessageProcessTrace, () => formatProcessTraceForCopy(message.retrievalTrace![0])],
  ['work artifact', copyChatMessageWorkArtifact, () => summarizeWorkArtifact(message.responseText!).handoffText],
] as const)('%s copy', (_label, copy, expectedText) => {
  it.each(['success', 'false', 'rejection'] as const)('reports only the actual clipboard outcome: %s', async (outcome) => {
    if (outcome === 'rejection') jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
    else jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(outcome === 'success')
    expect(await copy({ dialog, message, t })).toBe(outcome === 'success')
    expect(dialog.toast).not.toHaveBeenCalled()
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(expectedText())
  })

  it('does not overlap an existing Web write and permits retry after settlement', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    let finish!: (value: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue(true)
    const first = writeClipboardText('Another clipboard entry')
    try {
      expect(await copy({ dialog, message, t })).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).not.toHaveBeenCalled()
      finish(true)
      await first
      expect(await copy({ dialog, message, t })).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(expectedText())
    } finally {
      finish(true)
      await first
      platform.restore()
    }
  })

  it('holds the shared Web lock until its own clipboard write settles', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    let finish!: (value: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue(true)
    const first = copy({ dialog, message, t })
    try {
      expect(isWebClipboardWritePending()).toBe(true)
      expect(await writeClipboardText('A later clipboard entry')).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(Clipboard.setStringAsync).toHaveBeenCalledWith(expectedText())
      finish(true)
      expect(await first).toBe(true)
      expect(isWebClipboardWritePending()).toBe(false)
      expect(await writeClipboardText('A later clipboard entry')).toBe(true)
    } finally {
      finish(true)
      await first
      platform.restore()
    }
  })
})

it('copies only the visible assistant reply and preserves a user-authored code block', async () => {
  const code = '```xml\n<think>Literal user example.</think>\n```'
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  expect(await copyChatMessageText({ dialog, t, message: {
    ...message, responseText: '<tool_call>private <tool_call>nested</tool_call> still private</tool_call>Visible answer.',
  } })).toBe(true)
  expect(await copyChatMessageText({ dialog, t, message: { ...message, role: 'user', responseText: code } })).toBe(true)
  expect(Clipboard.setStringAsync).toHaveBeenNthCalledWith(1, 'Visible answer.')
  expect(Clipboard.setStringAsync).toHaveBeenNthCalledWith(2, code)
})

it('does not claim to have copied a hidden-only reply', async () => {
  expect(await copyChatMessageText({ dialog, t, message: { ...message, responseText: '<think>Private text.</think>' } })).toBe(false)
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
})

it('does not touch the clipboard for absent process traces or work artifacts', async () => {
  const empty: Message = { ...message, content: 'Plain answer', responseText: undefined, retrievalTrace: [] }
  expect(await copyChatMessageProcessTrace({ dialog, message: empty, t })).toBe(false)
  expect(await copyChatMessageWorkArtifact({ dialog, message: empty, t })).toBe(false)
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(dialog.toast).not.toHaveBeenCalled()
})

const visibleArtifact = [
  '## Summary', '- Final review copy.',
  '## Action items', '- Owner: Alex; Next: Review the final draft.',
  '## Decision log', '- Keep the pilot private.',
  '## Risks', '- The schedule could slip.',
  '## Open questions', '- Is the review date confirmed?',
].join('\n')
const visibleEvidence = '## Evidence\n- The review notes are saved.'
const legacyArtifactTrace: NonNullable<Message['toolCalls']>[number] = {
  id: 'legacy-artifact', type: 'tool', title: 'Audit work artifact', status: 'done',
  metadata: {
    source: 'work-artifact', contract: WORK_ARTIFACT_WORKFLOW_CONTRACT,
    quality: 'complete', followUpPrompt: 'Continue the work: INTERNAL ARTIFACT FIXTURE.',
  },
}

it.each([
  ['continueWorkArtifact', continueChatMessageWorkArtifact],
  ['continueAgentWorkflow', continueChatAgentWorkflow],
  ['prepareAndroidUndo', prepareAndroidUndoDraft],
  ['repairAgentEvidence', repairAgentEvidenceDraft],
] as const)('keeps %s separate from current text or files and defers its insertion receipt', (action, prepare) => {
  const onApplyStarter = jest.fn()
  prepare({ dialog, message: { ...message, responseText: visibleArtifact + '\n' + visibleEvidence }, onApplyStarter, t })
  expect(onApplyStarter).toHaveBeenCalledTimes(1)
  const [initialDraft, initialAttachments, restoreInitialDraftIfEmpty = false, insertedTitle] = onApplyStarter.mock.calls[0]
  const restore = (currentContent: string, currentAttachmentCount: number) => resolveComposerInitialDraft({
    initialDraft, initialAttachments, restoreInitialDraftIfEmpty, currentContent, currentAttachmentCount,
  })
  expect(restore('Unsent paragraph  ', 0).kind).toBe('preserve-current')
  expect(restore('', 1).kind).toBe('preserve-current')
  expect(restore('   ', 0)).toMatchObject({ kind: 'apply', content: initialDraft, attachments: [] })
  expect(insertedTitle).toBe('messageBubble.' + action + 'Inserted')
  expect(dialog.toast).not.toHaveBeenCalled()
  expect(confirmConversationAction).not.toHaveBeenCalled()
})

describe.each([
  ['work artifact', continueChatMessageWorkArtifact],
  ['workflow', continueChatAgentWorkflow],
] as const)('%s continuation', (_label, continueWork) => {
  it('drafts the public next step instead of unverified trace text', () => {
    const onApplyStarter = jest.fn()
    const assistantReply: Message = {
      ...message, responseText: `${visibleArtifact}\n${visibleEvidence}`, toolCalls: [legacyArtifactTrace],
    }

    continueWork({ dialog, message: assistantReply, onApplyStarter, t })

    expect(onApplyStarter).toHaveBeenCalledTimes(1)
    expect(onApplyStarter.mock.calls[0][0]).toContain('Review the final draft')
    expect(onApplyStarter.mock.calls[0]?.[0]).not.toContain('INTERNAL ARTIFACT FIXTURE')
  })

  it('keeps a generic draft available when the old receipt is the only result', () => {
    const onApplyStarter = jest.fn()
    const assistantReply: Message = { ...message, responseText: '', toolCalls: [legacyArtifactTrace] }

    continueWork({ dialog, message: assistantReply, onApplyStarter, t })

    expect(onApplyStarter).toHaveBeenCalledTimes(1)
    expect(onApplyStarter.mock.calls[0][0]).toBe('messageBubble.continueWorkArtifactPrompt')
  })
})

it('does not create an artifact draft from an unfinished receipt', () => {
  const onApplyStarter = jest.fn()
  const assistantReply: Message = { ...message, responseText: '', toolCalls: [{ ...legacyArtifactTrace, status: 'running' }] }

  continueChatMessageWorkArtifact({ dialog, message: assistantReply, onApplyStarter, t })

  expect(onApplyStarter).not.toHaveBeenCalled()
})

it('keeps the recorded recovery step for a failed workflow', () => {
  const onApplyStarter = jest.fn()
  const assistantReply: Message = { ...message, status: 'error', reasoning: [{
    id: 'failed-workflow', type: 'system', title: 'Agent workflow', status: 'error',
    metadata: { failureNextStep: 'Retry verifying the review notes.', failedStepNumber: 2, failedPlanStepCount: 3 },
  }] }

  continueChatAgentWorkflow({ dialog, message: assistantReply, onApplyStarter, t })

  expect(onApplyStarter.mock.calls[0][0]).toContain('Retry verifying the review notes.')
  expect(onApplyStarter.mock.calls[0]?.[0]).toContain('Step: 2/3')
})

it('copies and continues a complete artifact with only its displayed next step', async () => {
  const assistantReply: Message = { ...message, responseText: `${visibleArtifact}\n${visibleEvidence}`.replace(
    'final draft', '<islemind_tool_call><think>INTERNAL ARTIFACT FIXTURE</think></islemind_tool_call>final draft',
  ) }
  const onApplyStarter = jest.fn()
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)

  expect(await copyChatMessageWorkArtifact({ dialog, message: assistantReply, t })).toBe(true)
  continueChatMessageWorkArtifact({ dialog, message: assistantReply, onApplyStarter, t })

  const handoff = jest.mocked(Clipboard.setStringAsync).mock.calls[0]?.[0]
  expect(handoff).toContain('Review the final draft.')
  expect(handoff).toContain('The review notes are saved.')
  expect(handoff).not.toContain('INTERNAL ARTIFACT FIXTURE')
  expect(onApplyStarter.mock.calls[0][0]).toContain('Review the final draft')
  expect(onApplyStarter.mock.calls[0]?.[0]).not.toContain('INTERNAL ARTIFACT FIXTURE')
})

it('copies the visible checklist but drafts only the pending action with its full URL', async () => {
  const responseText = (visibleArtifact + '\n' + visibleEvidence).replace('- Owner: Alex; Next: Review the final draft.', [
    '- [x] Next step: Publish the note',
    '- [ ] Next step: Verify https://example.invalid/receipts/3 / Deadline: 2026/10/03',
  ].join('\n'))
  const assistantReply: Message = { ...message, responseText, toolCalls: [legacyArtifactTrace] }
  const onApplyStarter = jest.fn()
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  expect(await copyChatMessageWorkArtifact({ dialog, message: assistantReply, t })).toBe(true)
  const handoff = jest.mocked(Clipboard.setStringAsync).mock.calls[0]?.[0]
  expect(handoff).toContain('- [x] Next step: Publish the note')
  expect(handoff).toContain('- [ ] Next step: Verify https://example.invalid/receipts/3 / Deadline: 2026/10/03')
  continueChatMessageWorkArtifact({ dialog, message: assistantReply, onApplyStarter, t })
  expect(onApplyStarter).toHaveBeenCalledTimes(1)
  expect(onApplyStarter.mock.calls[0][0]).toContain('Verify https://example.invalid/receipts/3')
  expect(onApplyStarter.mock.calls[0][0]).not.toMatch(/Publish|INTERNAL ARTIFACT FIXTURE/)
})

it('keeps a fully checked artifact copyable without offering the old step again', async () => {
  const responseText = (visibleArtifact + '\n' + visibleEvidence).replace('- Owner:', '- [X] Owner:')
  const assistantReply: Message = { ...message, responseText, toolCalls: [] }
  const onApplyStarter = jest.fn()
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  expect(await copyChatMessageWorkArtifact({ dialog, message: assistantReply, t })).toBe(true)
  const handoff = jest.mocked(Clipboard.setStringAsync).mock.calls[0]?.[0]
  expect(handoff).toContain('Executable actions: 0/1')
  expect(handoff).toContain('Do not repeat')
  expect(handoff).not.toContain('execute the primary next step')
  continueChatMessageWorkArtifact({ dialog, message: assistantReply, onApplyStarter, t })
  expect(onApplyStarter).not.toHaveBeenCalled()
  continueChatAgentWorkflow({ dialog, message: { ...assistantReply, toolCalls: [legacyArtifactTrace] }, onApplyStarter, t })
  expect(onApplyStarter.mock.calls[0][0]).toBe('messageBubble.continueWorkArtifactPrompt')
})

it('does not use a hidden evidence section to qualify a work artifact for continuation', () => {
  const onApplyStarter = jest.fn()
  const assistantReply: Message = { ...message, responseText: `${visibleArtifact}\n<think>\n${visibleEvidence}\n</think>` }

  continueChatMessageWorkArtifact({ dialog, message: assistantReply, onApplyStarter, t })

  expect(onApplyStarter).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.copyWorkArtifactEmpty', tone: 'amber' })
})

it('does not copy an artifact that exists entirely inside a private block', async () => {
  const assistantReply: Message = { ...message, responseText: `<think>\n${visibleArtifact}\n${visibleEvidence}\n</think>` }

  expect(await copyChatMessageWorkArtifact({ dialog, message: assistantReply, t })).toBe(false)
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
})

it.each([true, false])('an unavailable diff can only be declined or dismissed (decline=%s)', async decline => {
  const run = { id: 'run', pendingModelOperation: { operationId: 'edit', requestedAt: Date.now(),
    continuationState: { call: { operationId: 'edit', arguments: {} } } } } as unknown as AssistantRun
  let reviewed: unknown
  jest.mocked(loadWorkspaceEditReview).mockRejectedValueOnce(new Error('Cannot read file'))
  jest.mocked(confirmConversationAction).mockImplementationOnce(async (_conversation, _message, review) => {
    reviewed = await review!(run)
    return reviewed === 'decline'
  })
  dialog.confirm.mockResolvedValueOnce(decline)
  confirmActionForMessage({ conversationId: 'qa', dialog, message: { ...message, id: 'review-' + decline }, t })
  await jest.mocked(confirmConversationAction).mock.results[0].value
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
    confirmLabel: 'agentTasks.decline', cancelLabel: 'common.cancel',
  }))
  expect(reviewed).toBe(decline ? 'decline' : false)
  if (decline) await waitFor(() => expect(dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agentTasks.code.confirmation_declined' })))
  else expect(dialog.toast).not.toHaveBeenCalled()
})

function reviewRun(): AssistantRun {
  return { id: 'run', pendingModelOperation: {
    operationId: 'edit', requestedAt: Date.now(), continuationState: { call: { operationId: 'edit', arguments: {} } },
  } } as unknown as AssistantRun
}

it('does not enter confirmation from an expired chat lifetime', () => {
  const lifetime = new AbortController()
  lifetime.abort()
  jest.mocked(confirmConversationAction).mockResolvedValueOnce(false)
  confirmActionForMessage({ conversationId: 'qa', dialog, message, t, signal: lifetime.signal })
  expect(confirmConversationAction).not.toHaveBeenCalled()
  expect(dialog.confirm).not.toHaveBeenCalled()
})

it.each((['departure', 'restore'] as const).flatMap(change =>
  (['resolved', 'rejected'] as const).map(outcome => ({ change, outcome })),
))('keeps a fresh review occupied when the old review is $outcome after $change', async ({ change, outcome }) => {
  const previous = new AbortController(), current = new AbortController()
  let finishOld!: () => void, failOld!: () => void, finishCurrent!: () => void
  const oldCommand = new Promise<boolean>((resolve, reject) => {
    finishOld = () => resolve(true)
    failOld = () => reject(new Error('Old review failed'))
  })
  const currentCommand = new Promise<boolean>(resolve => { finishCurrent = () => resolve(false) })
  jest.mocked(confirmConversationAction).mockReturnValueOnce(oldCommand).mockReturnValueOnce(currentCommand)
  const target = { ...message, id: 'returned-review-' + outcome }
  try {
    confirmActionForMessage({ conversationId: 'qa', dialog, message: target, t, signal: previous.signal })
    if (change === 'restore') await withConversationStoreRestore(async () => undefined)
    else previous.abort()
    confirmActionForMessage({ conversationId: 'qa', dialog, message: target, t, signal: current.signal })
    expect(confirmConversationAction).toHaveBeenCalledTimes(2)
    if (outcome === 'resolved') finishOld()
    else failOld()
    await oldCommand.catch(() => undefined)
    await Promise.resolve()
    await Promise.resolve()
    expect(dialog.toast).not.toHaveBeenCalled()
    confirmActionForMessage({ conversationId: 'qa', dialog, message: target, t, signal: current.signal })
    expect(confirmConversationAction).toHaveBeenCalledTimes(2)
    finishCurrent()
    await waitFor(() => expect(dialog.toast).toHaveBeenCalledTimes(1))
    expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.confirmAgentActionUnavailable', tone: 'amber' })
  } finally {
    previous.abort()
    current.abort()
    finishOld()
    finishCurrent()
    await Promise.allSettled([oldCommand, currentCommand])
    await Promise.resolve()
    await Promise.resolve()
  }
})

it.each((['departure', 'restore'] as const).flatMap(change =>
  (['success', 'rejection'] as const).map(outcome => ({ change, outcome })),
))('ignores a late workspace preview $outcome after $change', async ({ change, outcome }) => {
  const lifetime = new AbortController()
  let finish!: (diff: string) => void
  let fail!: (error: Error) => void
  let reviewed: unknown
  jest.mocked(loadWorkspaceEditReview).mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject }))
  jest.mocked(confirmConversationAction).mockImplementationOnce(async (_conversation, _message, review) => {
    reviewed = await review!(reviewRun())
    return reviewed === true
  })
  confirmActionForMessage({ conversationId: 'qa', dialog, message: { ...message, id: 'late-preview-' + outcome }, t, signal: lifetime.signal })
  const pending = jest.mocked(confirmConversationAction).mock.results[0].value
  const diffSignal = jest.mocked(loadWorkspaceEditReview).mock.calls[0][1]
  if (change === 'restore') await withConversationStoreRestore(async () => undefined)
  else lifetime.abort()
  const cancelledBeforeResult = diffSignal.aborted
  if (outcome === 'success') finish('Exact diff')
  else fail(new Error('Preview unavailable'))
  await pending
  await Promise.resolve()
  await Promise.resolve()
  expect(cancelledBeforeResult).toBe(true)
  expect(lifetime.signal.aborted).toBe(change === 'departure')
  expect(reviewed).toBe(false)
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(dialog.toast).not.toHaveBeenCalled()
})

it.each((['departure', 'restore'] as const).flatMap(change =>
  (['approval', 'unavailable decline'] as const).map(kind => ({ change, kind })),
))('ignores a late $kind dialog result after $change', async ({ change, kind }) => {
  const lifetime = new AbortController()
  let finish!: (confirmed: boolean) => void
  let reviewed: unknown
  if (kind === 'approval') jest.mocked(loadWorkspaceEditReview).mockResolvedValueOnce('Exact diff')
  else jest.mocked(loadWorkspaceEditReview).mockRejectedValueOnce(new Error('Preview unavailable'))
  dialog.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve }))
  jest.mocked(confirmConversationAction).mockImplementationOnce(async (_conversation, _message, review) => {
    reviewed = await review!(reviewRun())
    return true
  })
  confirmActionForMessage({ conversationId: 'qa', dialog, message: { ...message, id: 'late-dialog-' + kind }, t, signal: lifetime.signal })
  await Promise.resolve()
  await Promise.resolve()
  const pending = jest.mocked(confirmConversationAction).mock.results[0].value
  const signal = dialog.confirm.mock.calls[0][0].signal as AbortSignal | undefined
  if (change === 'restore') await withConversationStoreRestore(async () => undefined)
  else lifetime.abort()
  const cancelledBeforeDecision = signal?.aborted
  finish(true)
  await pending
  await Promise.resolve()
  await Promise.resolve()
  expect(cancelledBeforeDecision).toBe(true)
  expect(lifetime.signal.aborted).toBe(change === 'departure')
  expect(reviewed).toBe(false)
  expect(dialog.toast).not.toHaveBeenCalled()
})

it('keeps an explicit refusal distinct from aborting the enclosing chat lifetime', async () => {
  const lifetime = new AbortController()
  let reviewed: unknown
  jest.mocked(loadWorkspaceEditReview).mockResolvedValueOnce('Exact diff')
  dialog.confirm.mockImplementationOnce(async options => {
    options.renderBody().props.onPress()
    expect(options.signal.aborted).toBe(true)
    return false
  })
  jest.mocked(confirmConversationAction).mockImplementationOnce(async (_conversation, _message, review) => {
    reviewed = await review!(reviewRun())
    return reviewed === 'decline'
  })
  confirmActionForMessage({ conversationId: 'qa', dialog, message: { ...message, id: 'explicit-decline' }, t, signal: lifetime.signal })
  await jest.mocked(confirmConversationAction).mock.results[0].value
  expect(lifetime.signal.aborted).toBe(false)
  expect(reviewed).toBe('decline')
  await waitFor(() => expect(dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'agentTasks.code.confirmation_declined' })))
})

it.each(['completion', 'rejection'] as const)('does not emit a late resume %s toast after leaving the chat', async outcome => {
  const lifetime = new AbortController()
  let finish!: (confirmed: boolean) => void
  let fail!: (error: Error) => void
  jest.mocked(confirmConversationAction).mockReturnValueOnce(new Promise<boolean>((resolve, reject) => { finish = resolve; fail = reject }))
  confirmActionForMessage({ conversationId: 'qa', dialog, message: { ...message, id: 'late-resume-' + outcome }, t, signal: lifetime.signal })
  lifetime.abort()
  if (outcome === 'completion') finish(true)
  else fail(new Error('Late failure'))
  await jest.mocked(confirmConversationAction).mock.results[0].value.catch(() => undefined)
  await Promise.resolve()
  expect(dialog.toast).not.toHaveBeenCalled()
})
