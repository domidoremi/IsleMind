import { act, renderHook, waitFor } from '@testing-library/react-native'
import { AppState, Platform } from 'react-native'
import { ApplicationDataRecordPersistenceError } from '@/bootstrap/applicationDataRecordRuntime'
import { recoverInterruptedPortableImport, type InterruptedPortableImportRecoveryResult } from '@/bootstrap/portableImportRecovery'
import { SettingsPersistenceValidationError } from '@/modules/settings'
import { ProviderMetadataPersistenceValidationError } from '@/modules/providers'
import { LanguagePreferenceReadError } from '@/i18n/languagePreference'
import { claimWebStorageOwnership } from '@/platform/storage/webStorageOwnership'
import { clearStagedApkDownloads } from '@/services/apkInstallCache'
// Reuse the repository's CommonJS test transform for dynamic imports. Jest 29's
// Expo preset leaves import() untransformed, and VM modules conflict with its
// Reanimated setup. The hook source itself is executed unchanged.
const { transformTypeScriptModule } = require('../../scripts/node-ts-support')
function loadHook<T>(file: string): T {
  const filename = require('node:path').join(__dirname, file)
  const hookModule = { exports: {} as T }
  new Function('require', 'module', 'exports', transformTypeScriptModule(
    require('node:fs').readFileSync(filename, 'utf8'), filename,
  ))(require, hookModule, hookModule.exports)
  return hookModule.exports
}
const { useBootstrap } = loadHook<typeof import('./useBootstrap')>('useBootstrap.ts')
const { useAgentTaskScheduling } = loadHook<typeof import('./useAgentTaskScheduling')>('useAgentTaskScheduling.ts')

const mockLoadChats = jest.fn().mockResolvedValue(undefined)
const mockLoadSettings = jest.fn().mockResolvedValue(undefined)
const mockSetError = jest.fn()
const mockRunRecovery = jest.fn()
const mockCheckpointRecovery = jest.fn()
const mockWorkspaceReceiptRecovery = jest.fn()
const mockTaskRecovery = jest.fn()
const mockStartScheduling = jest.fn().mockResolvedValue(undefined)
const mockStopScheduling = jest.fn()
const mockAutomaticCheck = jest.fn()
const mockSettings = { language: 'en', autoUpdateCheckEnabled: false }

jest.mock('@/store/chatStore', () => ({
  useChatStore: Object.assign((select: (state: unknown) => unknown) => select({ load: mockLoadChats }), {
    getState: () => ({ setError: mockSetError }),
  }),
}))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: Object.assign((select: (state: unknown) => unknown) => select({ load: mockLoadSettings }), {
    getState: () => ({ settings: mockSettings }),
  }),
}))
jest.mock('./useAppTheme', () => ({ useAppTheme: () => ({ colors: { surface: '#000' } }) }))
jest.mock('expo-system-ui', () => ({ setBackgroundColorAsync: jest.fn() }))
jest.mock('@/i18n', () => ({ initI18n: jest.fn() }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('@/platform/storage/webStorageOwnership', () => ({ claimWebStorageOwnership: jest.fn() }))
jest.mock('@/bootstrap/portableImportRecovery', () => ({ recoverInterruptedPortableImport: jest.fn().mockResolvedValue({ status: 'none' }) }))
jest.mock('@/bootstrap/portableDataApplication', () => ({ initializePortableDataApplication: jest.fn() }))
jest.mock('@/bootstrap/conversationReplyStart', () => ({ initializeConversationReplyStart: jest.fn() }))
jest.mock('@/bootstrap/conversationSkills', () => ({ initializeConversationSkills: jest.fn() }))
jest.mock('@/bootstrap/conversationStorePersistence', () => ({ initializeConversationStorePersistence: jest.fn() }))
jest.mock('@/bootstrap/conversationComposerDrafts', () => ({ initializeConversationComposerDraftPersistence: jest.fn() }))
jest.mock('@/bootstrap/settingsStorePersistence', () => ({ initializeSettingsStorePersistence: jest.fn() }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({ cancelAllConversationAssistantDetachedWork: jest.fn() }))
jest.mock('@/presentation/features/conversations/plainChatCommand', () => ({ recoverChatRuns: (...args: unknown[]) => mockRunRecovery(...args) }))
jest.mock('@/bootstrap/conversationRuntime', () => ({ createConversationRuntime: jest.fn() }))
jest.mock('@/bootstrap/taskRuntime', () => ({ recoverInterruptedTasks: (...args: unknown[]) => mockTaskRecovery(...args) }))
jest.mock('@/bootstrap/agentTaskScheduleFeedback', () => ({ reportAgentTaskScheduleFailure: jest.fn() }))
jest.mock('@/bootstrap/agentTaskScheduling', () => ({ agentTaskScheduling: {
  hasFailedReset: () => false, start: mockStartScheduling, stop: mockStopScheduling,
} }))
jest.mock('@/bootstrap/workflowCheckpointRecovery', () => ({ recoverWorkflowCheckpoints: (...args: unknown[]) => mockCheckpointRecovery(...args) }))
jest.mock('@/bootstrap/conversationWorkspaceWritebackRecoveryRuntime', () => ({ recoverConversationWorkspaceWritebackReceipts: (...args: unknown[]) => mockWorkspaceReceiptRecovery(...args) }))
jest.mock('@/services/apkInstallCache', () => ({ clearStagedApkDownloads: jest.fn() }))
jest.mock('@/platform/native/androidApkUpdates', () => ({
  checkLatestApkReleaseSilently: () => mockAutomaticCheck(),
  shouldAutoCheckApkUpdate: () => true,
  shouldRecordApkUpdateCheck: () => false,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(claimWebStorageOwnership).mockReset().mockResolvedValue('owned')
  jest.mocked(recoverInterruptedPortableImport).mockReset().mockResolvedValue({ status: 'none' })
  mockLoadChats.mockReset().mockResolvedValue(undefined)
  mockLoadSettings.mockReset().mockResolvedValue(undefined)
  mockRunRecovery.mockResolvedValue([])
  mockCheckpointRecovery.mockReset().mockResolvedValue({ completion: 'completed', failedCount: 0 })
  mockWorkspaceReceiptRecovery.mockReset().mockResolvedValue({ status: 'completed', ambiguousReceiptCount: 0, failedReceiptCount: 0 })
  mockTaskRecovery.mockResolvedValue({ ok: true, value: [] })
  mockAutomaticCheck.mockReset().mockResolvedValue({ status: 'unavailable', message: 'current' })
  jest.mocked(clearStagedApkDownloads).mockReset().mockResolvedValue(0)
  mockSettings.autoUpdateCheckEnabled = false
})

it.each(['Chat', 'settings'] as const)('does not publish an old %s hydration failure after a new bootstrap mounts', async source => {
  const hydration = deferred<void>()
  const load = source === 'Chat' ? mockLoadChats : mockLoadSettings
  load.mockReturnValueOnce(hydration.promise)
  const retired = await renderHook(() => useBootstrap())
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
  await retired.unmount()

  const current = await renderHook(() => useBootstrap())
  await waitFor(() => expect(current.result.current.ready).toBe(true))
  mockSetError.mockClear()
  await act(async () => { hydration.reject(new Error('retired hydration failed')) })

  expect(mockSetError).not.toHaveBeenCalled()
  expect(current.result.current.errorCount).toBe(0)
  await current.unmount()
})

it.each(['unmount', 'retry'] as const)('ignores a staged cleanup failure after bootstrap %s', async retirement => {
  const cleanup = deferred<number>()
  jest.mocked(clearStagedApkDownloads).mockReturnValueOnce(cleanup.promise)
  const hook = await renderHook(() => useBootstrap())
  await waitFor(() => expect(clearStagedApkDownloads).toHaveBeenCalledTimes(1))
  expect(hook.result.current.ready).toBe(true)
  if (retirement === 'unmount') await hook.unmount()
  else {
    await act(async () => hook.result.current.retry())
    await waitFor(() => expect(clearStagedApkDownloads).toHaveBeenCalledTimes(2))
    expect(hook.result.current.ready).toBe(true)
  }
  mockSetError.mockClear()
  await act(async () => { cleanup.reject(new Error('retired cleanup failed')) })

  expect(mockSetError).not.toHaveBeenCalled()
  expect(hook.result.current.errorCount).toBe(0)
  if (retirement !== 'unmount') await hook.unmount()
})

it('reports an active staged cleanup failure without closing startup admission', async () => {
  jest.mocked(clearStagedApkDownloads).mockRejectedValueOnce(new Error('active cleanup failed'))
  const hook = await renderHook(() => useBootstrap())
  await waitFor(() => expect(hook.result.current.errorCount).toBe(1))
  expect(hook.result.current.ready).toBe(true)
  expect(hook.result.current.updateChecksReady).toBe(false)
  expect(clearStagedApkDownloads).toHaveBeenCalledWith({ preserveActive: true })
  expect(mockSetError).toHaveBeenCalledWith('bootstrap.failed')
  await hook.unmount()
})

it('does not run automatic update effects from defaults after a tolerated optional settings hydration failure', async () => {
  mockLoadSettings.mockRejectedValueOnce(new Error('optional language preference is unreadable'))
  mockSettings.autoUpdateCheckEnabled = true
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(claimWebStorageOwnership).not.toHaveBeenCalled()
  expect(mockAutomaticCheck).not.toHaveBeenCalled()
  expect(result.current.availableApkUpdate).toBeNull()
})

describe.each([
  { stage: 'workflow', recover: mockCheckpointRecovery, next: mockWorkspaceReceiptRecovery,
    completed: { completion: 'completed', failedCount: 0 }, cancelled: { completion: 'cancelled' } },
  { stage: 'workspace', recover: mockWorkspaceReceiptRecovery, next: mockTaskRecovery,
    completed: { status: 'completed', ambiguousReceiptCount: 0, failedReceiptCount: 0 }, cancelled: { status: 'cancelled' } },
])('$stage recovery', ({ recover, next, completed, cancelled }) => {
  it.each(['unmount', 'retry'] as const)('does not start the next recovery after bootstrap %s', async retirement => {
    const pending = deferred<typeof completed>()
    recover.mockReturnValueOnce(pending.promise)
    const hook = await renderHook(() => useBootstrap())
    await waitFor(() => expect(recover).toHaveBeenCalledTimes(1))
    const { signal } = mockCheckpointRecovery.mock.calls[0][1]
    expect(next).not.toHaveBeenCalled()
    if (retirement === 'unmount') await hook.unmount()
    else {
      await act(async () => hook.result.current.retry())
      await waitFor(() => expect(hook.result.current.ready).toBe(true))
    }
    expect(signal.aborted).toBe(true)
    await act(async () => pending.resolve(completed))
    expect(next).toHaveBeenCalledTimes(retirement === 'retry' ? 1 : 0)
    if (retirement === 'retry') await hook.unmount()
  })

  it('blocks startup when the current recovery reports cancellation', async () => {
    recover.mockResolvedValueOnce(cancelled)
    const hook = await renderHook(() => useBootstrap())
    await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
    expect(next).not.toHaveBeenCalled()
    await hook.unmount()
  })
})

it('checks workspace receipts before admitting Chat work even when no run changed', async () => {
  const runs = deferred<unknown[]>()
  const receipts = deferred<unknown>()
  const tasks = deferred<unknown>()
  mockRunRecovery.mockReturnValue(runs.promise)
  mockWorkspaceReceiptRecovery.mockReturnValue(receipts.promise)
  mockTaskRecovery.mockReturnValue(tasks.promise)
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(mockRunRecovery).toHaveBeenCalledTimes(1))
  expect(result.current.ready).toBe(false)
  await act(async () => runs.resolve([]))
  await waitFor(() => expect(mockWorkspaceReceiptRecovery).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) }))
  expect(mockTaskRecovery).not.toHaveBeenCalled()
  expect(result.current.ready).toBe(false)
  await act(async () => receipts.resolve({ status: 'completed', ambiguousReceiptCount: 0, failedReceiptCount: 0 }))
  await waitFor(() => expect(mockTaskRecovery).toHaveBeenCalledTimes(1))
  expect(result.current.ready).toBe(false)
  await act(async () => tasks.resolve({ ok: true, value: [] }))
  await waitFor(() => expect(result.current.ready).toBe(true))
})

it('keeps scheduling closed after Harness recovery fails and starts once after the complete retry', async () => {
  const runs = deferred<{ id: string }[]>()
  const tasks = deferred<unknown>()
  mockRunRecovery.mockRejectedValueOnce(new Error('Interrupted runs unavailable')).mockReturnValueOnce(runs.promise)
  mockTaskRecovery.mockReturnValueOnce(tasks.promise)
  const initialState = AppState.currentState
  AppState.currentState = 'active'
  try {
    const hook = await renderHook(() => {
      const boot = useBootstrap()
      useAgentTaskScheduling(boot.ready)
      return boot
    })
    await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
    expect(hook.result.current.ready).toBe(false)
    expect(mockCheckpointRecovery).not.toHaveBeenCalled()
    expect(mockWorkspaceReceiptRecovery).not.toHaveBeenCalled()
    expect(mockTaskRecovery).not.toHaveBeenCalled()
    expect(mockStartScheduling).not.toHaveBeenCalled()

    await act(async () => { hook.result.current.retry(); hook.result.current.retry() })
    await waitFor(() => expect(mockRunRecovery).toHaveBeenCalledTimes(2))
    expect(mockStartScheduling).not.toHaveBeenCalled()
    await act(async () => runs.resolve([{ id: 'recovered-run' }]))
    await waitFor(() => expect(mockTaskRecovery).toHaveBeenCalledTimes(1))
    expect(mockCheckpointRecovery).toHaveBeenCalledWith(['recovered-run'], { signal: expect.any(AbortSignal) })
    expect(mockWorkspaceReceiptRecovery).toHaveBeenCalledTimes(1)
    expect(mockStartScheduling).not.toHaveBeenCalled()

    await act(async () => tasks.resolve({ ok: true, value: [] }))
    await waitFor(() => expect(mockStartScheduling).toHaveBeenCalledWith(true, expect.any(Function)))
    expect(hook.result.current.ready).toBe(true)
    expect(hook.result.current.failure).toBeNull()
    expect(mockStartScheduling).toHaveBeenCalledTimes(1)
    await hook.unmount()
    expect(mockStopScheduling).toHaveBeenCalledTimes(1)
  } finally { AppState.currentState = initialState }
})

it('keeps admission closed on recovery failure and allows an explicit startup retry', async () => {
  mockTaskRecovery.mockResolvedValueOnce({ ok: false, error: { message: 'durable store unavailable' } })
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(result.current.status).toBe('blocked'))
  expect(result.current.ready).toBe(false)
  await act(async () => result.current.retry())
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(mockTaskRecovery).toHaveBeenCalledTimes(2)
})

it('does not treat failed Chat hydration as an empty store even if later runtime recovery could succeed', async () => {
  mockLoadChats.mockRejectedValueOnce(new Error('NoModificationAllowedError: storage is held by another tab'))
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(result.current.status).toBe('blocked'))
  expect(result.current.ready).toBe(false)
  expect(result.current.failure?.reference).toBe('BOOT-STARTUP')
  expect(mockRunRecovery).not.toHaveBeenCalled()
  expect(mockTaskRecovery).not.toHaveBeenCalled()
  expect(mockLoadChats).toHaveBeenCalledTimes(1)
})

describe('Web storage admission', () => {
  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'web') })
  afterEach(() => { jest.restoreAllMocks() })

  it('waits before reading or recovering shared data and opens only after a successful retry', async () => {
    const firstClaim = deferred<'busy'>()
    const claim = jest.mocked(claimWebStorageOwnership)
    claim.mockReturnValueOnce(firstClaim.promise)
    const { result } = await renderHook(() => useBootstrap())
    expect(result.current.status).toBe('loading')
    expect(recoverInterruptedPortableImport).not.toHaveBeenCalled()
    await act(async () => firstClaim.resolve('busy'))
    await waitFor(() => expect(result.current.failure).toEqual({ reference: 'BOOT-STARTUP', message: 'bootstrap.webStorageBusy' }))
    expect(mockLoadChats).not.toHaveBeenCalled()
    expect(mockLoadSettings).not.toHaveBeenCalled()
    expect(mockRunRecovery).not.toHaveBeenCalled()

    await act(async () => result.current.retry())
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(claim).toHaveBeenCalledTimes(2)
    expect(claim).toHaveBeenNthCalledWith(1, { waitForRelease: false })
    expect(claim).toHaveBeenNthCalledWith(2, { waitForRelease: true })
    expect(recoverInterruptedPortableImport).toHaveBeenCalledTimes(1)
    expect(mockLoadChats).toHaveBeenCalledTimes(1)
    expect(mockLoadSettings).toHaveBeenCalledTimes(1)
    expect(mockRunRecovery).toHaveBeenCalledTimes(1)
  })

  it('keeps Web startup closed when safe cross-tab ownership is unavailable', async () => {
    jest.mocked(claimWebStorageOwnership).mockResolvedValueOnce('unavailable')
    const { result } = await renderHook(() => useBootstrap())
    await waitFor(() => expect(result.current.failure).toEqual({ reference: 'BOOT-STARTUP', message: 'bootstrap.webStorageUnavailable' }))
    expect(recoverInterruptedPortableImport).not.toHaveBeenCalled()
    expect(mockLoadChats).not.toHaveBeenCalled()
    expect(mockLoadSettings).not.toHaveBeenCalled()
  })
})

describe('Web SQLite file contention during startup', () => {
  const accessHandleFailure = "Failed to execute 'createSyncAccessHandle' on 'FileSystemFileHandle': the file is locked."
  let originalDocument: PropertyDescriptor | undefined
  beforeEach(() => {
    originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {} })
  })
  afterEach(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else delete (globalThis as { document?: unknown }).document
  })

  it.each([
    ['worker wrapper', new Error(`NoModificationAllowedError: ${accessHandleFailure}`)],
    ['named error', Object.assign(new Error(accessHandleFailure), { name: 'NoModificationAllowedError' })],
  ] as const)('offers targeted guidance and enters Chat only after an explicit successful retry (%s)', async (_case, error) => {
    mockLoadChats.mockRejectedValueOnce(error)
    const { result } = await renderHook(() => useBootstrap())
    await waitFor(() => expect(result.current.status).toBe('blocked'))
    expect(result.current.failure).toEqual({ reference: 'BOOT-STARTUP', message: 'bootstrap.webStorageBusy' })
    expect(result.current.ready).toBe(false)
    expect(mockLoadChats).toHaveBeenCalledTimes(1)
    expect(mockRunRecovery).not.toHaveBeenCalled()

    await act(async () => result.current.retry())
    await waitFor(() => expect(result.current.ready).toBe(true))
    expect(result.current.failure).toBeNull()
    expect(mockLoadChats).toHaveBeenCalledTimes(2)
  })

  it.each([
    'NoModificationAllowedError: cannot change this file',
    `NotAllowedError: ${accessHandleFailure}`,
  ])('keeps unrelated startup failures on the generic path (%s)', async message => {
    mockLoadChats.mockRejectedValueOnce(new Error(message))
    const { result } = await renderHook(() => useBootstrap())
    await waitFor(() => expect(result.current.status).toBe('blocked'))
    expect(result.current.failure).toEqual({ reference: 'BOOT-STARTUP', message: 'bootstrap.failed' })
  })

  it('retains the recovery prompt if the journal cannot settle', async () => {
    jest.mocked(recoverInterruptedPortableImport).mockRejectedValueOnce(new Error(`NoModificationAllowedError: ${accessHandleFailure}`))
    const { result } = await renderHook(() => useBootstrap())
    await waitFor(() => expect(result.current.status).toBe('blocked'))
    expect(result.current.failure).toEqual({ reference: 'BOOT-PORTABLE-RECOVERY', message: 'bootstrap.portableRecoveryRequired' })
    expect(mockLoadChats).not.toHaveBeenCalled()
  })
})

it('retries failed hydration once on an explicit request and keeps admission closed until hydration and recovery finish', async () => {
  const retryLoad = deferred<void>()
  const retryTasks = deferred<unknown>()
  mockLoadChats.mockRejectedValueOnce(new Error('storage unavailable')).mockReturnValueOnce(retryLoad.promise)
  mockTaskRecovery.mockReturnValueOnce(retryTasks.promise)
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(result.current.status).toBe('blocked'))
  await act(async () => {
    result.current.retry()
    result.current.retry()
  })
  await waitFor(() => expect(mockLoadChats).toHaveBeenCalledTimes(2))
  expect(result.current.status).toBe('loading')
  expect(result.current.ready).toBe(false)
  expect(mockRunRecovery).not.toHaveBeenCalled()
  await act(async () => retryLoad.resolve())
  await waitFor(() => expect(mockTaskRecovery).toHaveBeenCalledTimes(1))
  expect(result.current.ready).toBe(false)
  await act(async () => retryTasks.resolve({ ok: true, value: [] }))
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(result.current.failure).toBeNull()
  expect(mockLoadSettings).toHaveBeenCalledTimes(2)
  expect(mockRunRecovery).toHaveBeenCalledTimes(1)
  expect(mockSetError.mock.calls.filter(([value]) => value === null)).toHaveLength(1)
})

it('preserves the existing nonblocking settings-failure policy when Chat hydration and recovery succeed', async () => {
  mockLoadSettings.mockRejectedValueOnce(new Error('optional settings unavailable'))
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(result.current.errorCount).toBe(1)
  expect(mockRunRecovery).toHaveBeenCalledTimes(1)
  expect(mockTaskRecovery).toHaveBeenCalledTimes(1)
})

it.each<[InterruptedPortableImportRecoveryResult, InterruptedPortableImportRecoveryResult]>([
  [{ status: 'recovery_required' }, { status: 'restored' }],
  [{ status: 'committed', settingsRefreshPending: true }, { status: 'none' }],
])('keeps startup closed after %j until Retry finishes the pending work', async (pending, retried) => {
  const recovery = deferred<InterruptedPortableImportRecoveryResult>()
  const recover = jest.mocked(recoverInterruptedPortableImport)
  recover.mockResolvedValueOnce(pending).mockReturnValueOnce(recovery.promise)
  const { result } = await renderHook(() => useBootstrap())
  await waitFor(() => expect(result.current.status).toBe('blocked'))
  expect(result.current.failure).toEqual({
    reference: 'BOOT-PORTABLE-RECOVERY',
    message: 'bootstrap.portableRecoveryRequired',
  })
  expect(mockLoadChats).not.toHaveBeenCalled()
  expect(mockLoadSettings).not.toHaveBeenCalled()

  await act(async () => result.current.retry())
  await waitFor(() => expect(recover).toHaveBeenCalledTimes(2))
  expect(result.current.ready).toBe(false)
  expect(mockLoadChats).not.toHaveBeenCalled()
  await act(async () => recovery.resolve(retried))
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(result.current.failure).toBeNull()
  expect(mockLoadChats).toHaveBeenCalledTimes(1)
  expect(mockLoadSettings).toHaveBeenCalledTimes(1)
})

it.each([
  ['settings read', new ApplicationDataRecordPersistenceError('load', 'SETTINGS')],
  ['provider read', new ApplicationDataRecordPersistenceError('load', 'PROVIDERS')],
  ['provider migration write', new ApplicationDataRecordPersistenceError('save', 'PROVIDERS')],
  ['settings validation', new SettingsPersistenceValidationError()],
  ['provider validation', new ProviderMetadataPersistenceValidationError()],
  ['language preference read', new LanguagePreferenceReadError()],
])('keeps startup closed after required %s failure instead of admitting defaults', async (_case, error) => {
  mockLoadSettings.mockRejectedValueOnce(error)
  const hook = await renderHook(() => useBootstrap())
  await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
  expect(hook.result.current.ready).toBe(false)
  expect(hook.result.current.failure?.reference).toBe('BOOT-STARTUP')
  expect(mockRunRecovery).not.toHaveBeenCalled()
  expect(mockTaskRecovery).not.toHaveBeenCalled()
  expect(mockLoadSettings).toHaveBeenCalledTimes(1)
  await hook.unmount()
})

it('retries required settings hydration once and never opens recovery or admission before the saved configuration returns', async () => {
  const settings = deferred<void>()
  mockLoadSettings.mockRejectedValueOnce(new ApplicationDataRecordPersistenceError('load', 'SETTINGS'))
    .mockReturnValueOnce(settings.promise)
  const hook = await renderHook(() => useBootstrap())
  await waitFor(() => expect(hook.result.current.status).toBe('blocked'))
  await act(async () => { hook.result.current.retry(); hook.result.current.retry() })
  await waitFor(() => expect(mockLoadSettings).toHaveBeenCalledTimes(2))
  expect(hook.result.current.ready).toBe(false)
  expect(mockRunRecovery).not.toHaveBeenCalled()
  await act(async () => settings.resolve())
  await waitFor(() => expect(hook.result.current.ready).toBe(true))
  expect(mockRunRecovery).toHaveBeenCalledTimes(1)
  expect(mockTaskRecovery).toHaveBeenCalledTimes(1)
  expect(hook.result.current.failure).toBeNull()
  await hook.unmount()
})

it('does not reclassify an unrelated search-record failure as a required execution-settings failure', async () => {
  mockLoadSettings.mockRejectedValueOnce(new ApplicationDataRecordPersistenceError('load', 'SETTINGS_SEARCH'))
  const hook = await renderHook(() => useBootstrap())
  await waitFor(() => expect(hook.result.current.ready).toBe(true))
  expect(hook.result.current.errorCount).toBe(1)
  expect(mockRunRecovery).toHaveBeenCalledTimes(1)
  await hook.unmount()
})
