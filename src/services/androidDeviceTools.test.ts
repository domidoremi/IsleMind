import { Platform } from 'react-native'
import * as FileSystem from 'expo-file-system/legacy'
import * as IntentLauncher from 'expo-intent-launcher'
import { getServiceLanguage, setServiceLanguage } from '@/i18n/service'
import type { AndroidFileOperationReceipt } from '@/platform/native/androidFileOperations'
import { freezeTaskEffectIntent, freezeTaskEffectReceipt, type TaskEffectRecorder } from '@/modules/tasks'
import { validateToolInputSchema } from '@/modules/integrations'

const mockExecute = jest.fn()
const mockAvailable = jest.fn(() => true)
let mockRequest = 0
jest.mock('@/platform/native/androidFileOperations', () => ({
  createAndroidFileOperationsPort: () => ({ execute: async (action: string, input: unknown, signal?: AbortSignal, before?: (id: string) => Promise<void>) => {
    const requestId = `native-${++mockRequest}`
    await before?.(requestId)
    return { ...await mockExecute(action, input, signal), requestId }
  }, isAvailable: () => mockAvailable() }),
}))
jest.mock('@/platform/native/runtimeLog', () => ({ appendRuntimeLog: jest.fn(async () => undefined) }))
jest.mock('expo-file-system/legacy', () => ({
  StorageAccessFramework: { requestDirectoryPermissionsAsync: jest.fn() },
  getContentUriAsync: jest.fn(),
}))
jest.mock('expo-intent-launcher', () => ({ startActivityAsync: jest.fn() }))

import { executeAndroidDeviceTool as executeTool, listAndroidDeviceToolManifests } from './androidDeviceTools'

let effects: TaskEffectRecorder
const executeAndroidDeviceTool: typeof executeTool = (tool, args, options) => executeTool(tool, args, { effects, ...options })

const root = 'content://files/tree/root'
const copy = { id: 'copy-1', action: 'copy', sourceUri: `${root}/document/source`,
  targetParentUri: root, targetName: 'copy.txt', requiresUserConfirmation: true, createdAt: 1 }
const success = (action: string, targetUri = `${root}/document/destination`): AndroidFileOperationReceipt => ({
  requestId: 'native-1', action: action as 'copy', status: 'succeeded', effect: 'applied', bytesCopied: 10, targetUri,
  data: action === 'mkdir' ? { ok: true, status: 'created', uri: targetUri }
    : { ok: true, status: 'done', action, targetUri },
})
function manifestFor(name: string) {
  const manifest = listAndroidDeviceToolManifests().find(item => item.name === name)
  if (!manifest) throw new Error('Missing tool: ' + name)
  return manifest
}
const tool = (name = 'apply_operations') => manifestFor(`android.files.${name}`)
const launch = jest.mocked(IntentLauncher.startActivityAsync)

beforeEach(() => {
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true })
  mockExecute.mockReset()
  launch.mockReset().mockResolvedValue({ resultCode: -1 })
  mockRequest = 0
  mockAvailable.mockReturnValue(true)
  let pending: string | undefined
  effects = {
    begin: jest.fn(async input => { const intent = freezeTaskEffectIntent(input); expect(pending).toBeUndefined(); pending = intent.id }),
    settle: jest.fn(async input => { const receipt = freezeTaskEffectReceipt(input); expect(receipt.id).toBe(pending); pending = undefined }),
  }
})

describe('Android system handoff receipts', () => {
  const launch = jest.mocked(IntentLauncher.startActivityAsync)
  const manifest = (name: string) => listAndroidDeviceToolManifests().find(value => value.name === name)!
  const language = getServiceLanguage()
  beforeAll(() => setServiceLanguage('zh-CN'))
  afterAll(() => setServiceLanguage(language))
  beforeEach(() => { launch.mockReset().mockResolvedValue({ resultCode: -1 }) })

  test.each([
    ['android.calendar.open_create_event', 'calendar-event-intent'],
    ['android.reminder.open_create_todo', 'calendar-todo-intent'],
  ])('%s reports opening the editor, not saving the entry', async (name, operationKind) => {
    const { observation } = await executeAndroidDeviceTool(manifest(name), { title: '合成事项' })
    expect(launch).toHaveBeenCalledWith('android.intent.action.INSERT', expect.anything())
    expect(observation.ok).toBe(true)
    expect(observation.diagnostic.metadata).toMatchObject({
      source: 'android', opened: true, requiresExternalConfirmation: true,
      androidOperationAudit: {
        source: 'android', toolId: manifest(name).id, status: 'done', ok: true, operationKind,
        externalConfirmationRequired: true, confirmationState: 'system-confirmation-opened',
      },
    })
    expect(observation.output).toMatch(/已打开 Android 日历界面.*合成事项.*确认后创建/)
  })

  test('a failed calendar launch does not report an opened editor', async () => {
    launch.mockRejectedValue(new Error('No calendar activity'))
    const { observation } = await executeAndroidDeviceTool(manifest('android.calendar.open_create_event'), { title: '合成事项' })
    expect(launch).toHaveBeenCalledWith('android.intent.action.EDIT', expect.anything())
    expect(observation).toMatchObject({ ok: false, errorCode: 'tool_unavailable' })
    expect(observation.diagnostic.metadata).toMatchObject({
      source: 'android',
      androidOperationAudit: { ok: false, operationKind: 'calendar-event-intent', confirmationState: 'failed' },
    })
    expect(observation.output).not.toContain('已打开')
  })

  test.each([
    { direct: true, confirmationState: 'policy-mediated', prompt: '发送闹钟创建请求：08:15' },
    { direct: false, confirmationState: 'system-confirmation-opened', prompt: '请在系统时钟应用中确认后创建' },
  ])('distinguishes an alarm request from an editor fallback (direct: $direct)', async ({ direct, confirmationState, prompt }) => {
    if (!direct) launch.mockImplementation(async (_action, params) => {
      if (params?.extra?.['android.intent.extra.alarm.SKIP_UI']) throw new Error('Direct request unavailable')
      return { resultCode: -1 }
    })
    const { observation } = await executeAndroidDeviceTool(manifest('android.alarm.open_create_intent'), { hour: 8, minutes: 15 })
    expect(launch).toHaveBeenLastCalledWith('android.intent.action.SET_ALARM', expect.objectContaining({
      extra: expect.objectContaining({ 'android.intent.extra.alarm.SKIP_UI': direct }),
    }))
    expect(observation.diagnostic.metadata).toMatchObject({
      source: 'android', requestSent: true, opened: !direct, requiresExternalConfirmation: !direct,
      directSystemIntentRequest: direct, externalConfirmationMayBeRequired: direct,
      androidOperationAudit: {
        source: 'android', toolId: manifest('android.alarm.open_create_intent').id, status: 'done', ok: true,
        operationKind: 'alarm-intent', externalConfirmationRequired: !direct, confirmationState,
      },
    })
    expect(observation.output).toContain(prompt)
  })
})

test('file capabilities are not advertised without bounded native support', () => {
  mockAvailable.mockReturnValue(false)
  expect(tool().enabled).toBe(false)
  expect(tool('scan').enabled).toBe(false)
  expect(tool('request_directory_access').enabled).toBe(true)
})

test.each(['apply_operations', 'undo_operations'])('%s advertises full manifest objects, not opaque IDs', (name) => {
  const key = name === 'apply_operations' ? 'operations' : 'undoOperations'
  const schema = tool(name).inputSchema
  expect(validateToolInputSchema(schema, { [key]: [copy] }).ok).toBe(true)
  expect(validateToolInputSchema(schema, { [key]: [copy.id] }).ok).toBe(false)
  expect(validateToolInputSchema(schema, { [key]: [{ id: copy.id }] }).ok).toBe(false)
  expect(validateToolInputSchema(schema, { [key]: [{ ...copy, action: 'delete' }] }).ok).toBe(false)
})

test('scan forwards cooperative cancellation', async () => {
  mockExecute.mockResolvedValue({ ...success('scan'), effect: 'none', bytesCopied: 0, data: { directoryUri: root, entries: [], truncated: false } })
  const controller = new AbortController()
  await executeAndroidDeviceTool(tool('scan'), { directoryUri: root }, { signal: controller.signal })
  expect(mockExecute).toHaveBeenCalledWith('scan', expect.objectContaining({ directoryUri: root }), controller.signal)
})

test.each([
  { name: 'android.alarm.open_create_intent', args: { hour: 8, minutes: 30 } },
  { name: 'android.apk.open_installer', args: { apkUri: 'content://downloads/document/fixture.apk' } },
])('$name stops before a fallback if cancelled during launch', async ({ name, args }) => {
  const first = Promise.withResolvers<IntentLauncher.IntentLauncherResult>()
  launch.mockReturnValueOnce(first.promise)
  const controller = new AbortController()
  const result = executeAndroidDeviceTool(manifestFor(name), args, { signal: controller.signal })
  expect(launch).toHaveBeenCalledTimes(1)
  controller.abort()
  first.reject(new Error('No matching activity'))
  expect((await result).observation).toMatchObject({ ok: false, status: 'skipped', errorCode: 'cancelled' })
  expect(launch).toHaveBeenCalledTimes(1)
})

test('does not open the installer if cancelled while preparing a file URI', async () => {
  const uri = Promise.withResolvers<string>()
  jest.mocked(FileSystem.getContentUriAsync).mockReturnValueOnce(uri.promise)
  const controller = new AbortController()
  const apkUri = 'file:///downloads/fixture.apk'
  const result = executeAndroidDeviceTool(manifestFor('android.apk.open_installer'), { apkUri }, { signal: controller.signal })
  expect(FileSystem.getContentUriAsync).toHaveBeenCalledWith(apkUri)
  controller.abort()
  uri.resolve('content://downloads/document/fixture.apk')
  expect((await result).observation).toMatchObject({ ok: false, status: 'skipped', errorCode: 'cancelled' })
  expect(launch).not.toHaveBeenCalled()
})

describe.each(['android.calendar.open_create_event', 'android.reminder.open_create_todo'])('%s', name => {
  function startInsert() {
    const controller = new AbortController()
    const insert = Promise.withResolvers<IntentLauncher.IntentLauncherResult>()
    launch.mockReturnValueOnce(insert.promise)
    const result = executeAndroidDeviceTool(manifestFor(name), { title: 'Meeting' }, { signal: controller.signal })
    expect(launch).toHaveBeenNthCalledWith(1, 'android.intent.action.INSERT', expect.anything())
    return { controller, insert, result }
  }

  test('does not launch EDIT after cancellation while INSERT was pending', async () => {
    const { controller, insert, result } = startInsert()
    controller.abort()
    insert.reject(new Error('No INSERT handler'))
    const { observation } = await result
    expect(launch).toHaveBeenCalledTimes(1)
    expect(observation).toMatchObject({ ok: false, status: 'skipped', errorCode: 'cancelled' })
    expect(observation.metadata?.opened).toBeUndefined()
  })

  test('falls back to EDIT without claiming the system saved the entry', async () => {
    const { insert, result } = startInsert()
    insert.reject(new Error('No INSERT handler'))
    const { observation } = await result
    expect(launch).toHaveBeenCalledTimes(2)
    expect(launch).toHaveBeenNthCalledWith(2, 'android.intent.action.EDIT', expect.anything())
    expect(observation).toMatchObject({ ok: true, metadata: { opened: true, requiresExternalConfirmation: true,
      androidOperationAudit: { confirmationState: 'system-confirmation-opened' } } })
  })

  test('preserves the handoff receipt if INSERT opened despite cancellation', async () => {
    const { controller, insert, result } = startInsert()
    controller.abort()
    insert.resolve({ resultCode: -1 })
    const { observation } = await result
    expect(launch).toHaveBeenCalledTimes(1)
    expect(observation).toMatchObject({ ok: false, errorCode: 'cancelled', metadata: {
      opened: true, requiresExternalConfirmation: true } })
  })
})

test('only directory access enters the host-owned system picker scope', async () => {
  const request = jest.spyOn(FileSystem.StorageAccessFramework, 'requestDirectoryPermissionsAsync')
    .mockResolvedValue({ granted: true, directoryUri: root })
  const order: string[] = []
  const withSystemPicker = async <T,>(open: () => Promise<T>) => {
    order.push('enter'); const value = await open(); order.push('return'); return value
  }
  try {
    const result = await executeAndroidDeviceTool(tool('request_directory_access'), { initialUri: root }, { withSystemPicker })
    expect(result.observation.ok).toBe(true)
    expect(request).toHaveBeenCalledWith(root)
    expect(order).toEqual(['enter', 'return'])
    mockExecute.mockResolvedValue({ ...success('scan'), effect: 'none', bytesCopied: 0,
      data: { directoryUri: root, entries: [], truncated: false } })
    await executeAndroidDeviceTool(tool('scan'), { directoryUri: root, withSystemPicker: true }, { withSystemPicker })
    expect(order).toEqual(['enter', 'return'])
  } finally { request.mockRestore() }
})

test('first-call partial failure retains the destination and prohibits blind replay', async () => {
  mockExecute.mockResolvedValue({ ...success('copy'), status: 'failed', effect: 'partial', reason: 'byte_limit', data: undefined })
  const result = await executeAndroidDeviceTool(tool(), { operations: [copy] })
  expect(result.observation.ok).toBe(false)
  expect(result.observation.status).toBe('error')
  expect(result.observation.metadata).toMatchObject({ replaySafe: false, partialFailure: true,
    fileOperationReceipts: [expect.objectContaining({ operationId: 'copy-1', effect: 'partial', targetUri: expect.stringContaining('destination') })] })
  expect(mockExecute).toHaveBeenCalledTimes(1)
})

test('cancelled second call preserves the first result and stops the third call', async () => {
  mockExecute.mockResolvedValueOnce(success('copy'))
    .mockResolvedValueOnce({ ...success('copy'), status: 'cancelled', effect: 'partial', reason: 'cancelled' })
  const result = await executeAndroidDeviceTool(tool(), { operations: [copy, { ...copy, id: 'copy-2' }, { ...copy, id: 'copy-3' }] })
  expect(result.observation.ok).toBe(false)
  expect(result.observation.errorCode).toBe('cancelled')
  expect(result.observation.metadata).toMatchObject({ applied: 1, replaySafe: false,
    results: [expect.objectContaining({ operationId: 'copy-1', status: 'done' })],
    fileOperationReceipts: [expect.objectContaining({ effect: 'applied' }), expect.objectContaining({ effect: 'partial', status: 'cancelled' })] })
  expect(mockExecute).toHaveBeenCalledTimes(2)
})

test('implicitly created destination survives a subsequent failed copy in the receipts', async () => {
  mockExecute.mockResolvedValueOnce(success('mkdir', `${root}/document/newdir`))
    .mockResolvedValueOnce({ ...success('copy'), status: 'failed', effect: 'none', bytesCopied: 0, reason: 'permission_required' })
  const result = await executeAndroidDeviceTool(tool(), { operations: [{ ...copy, targetDirectoryName: 'newdir' }] })
  expect(result.observation.ok).toBe(false)
  expect(result.observation.metadata).toMatchObject({ partialFailure: true, replaySafe: false,
    fileOperationReceipts: [expect.objectContaining({ action: 'mkdir', effect: 'applied' }), expect.objectContaining({ action: 'copy', effect: 'none' })] })
})

test.each(['done', 'partial failure'])('an Android move undo reports progress without offering a redo as another undo: %s', async scenario => {
  const destination = root + '/document/other'
  const moved = destination + '/copy.txt'
  const move = { ...copy, id: 'move-1', action: 'move', sourceParentUri: root, targetParentUri: destination }
  mockExecute.mockResolvedValueOnce(success('move', moved))
  const applied = await executeAndroidDeviceTool(tool(), { operations: [move] })
  expect(applied.observation.metadata).toMatchObject({ mode: 'apply', undoOperationCount: 1,
    undoOperations: [expect.objectContaining({ action: 'move', sourceUri: moved, targetParentUri: root })] })
  const operations = applied.observation.metadata?.undoOperations
  if (!Array.isArray(operations)) throw new Error('Expected reverse move')
  const [reverse] = operations
  if (!reverse || typeof reverse !== 'object' || Array.isArray(reverse)) throw new Error('Invalid reverse move')
  mockExecute.mockResolvedValueOnce(success('move', copy.sourceUri))
  if (scenario === 'partial failure') {
    mockExecute.mockResolvedValueOnce({ ...success('move'), status: 'failed', effect: 'none', reason: 'permission_required', data: undefined })
  }
  const reversed = await executeAndroidDeviceTool(tool('undo_operations'), {
    undoOperations: scenario === 'done' ? [reverse] : [reverse, { ...reverse, id: 'undo-second', sourceUri: moved + '-2' }],
  })
  expect(reversed.observation.ok).toBe(scenario === 'done')
  expect(reversed.observation.metadata).toMatchObject({ mode: 'undo', applied: 1, undoOperations: [], undoOperationCount: 0,
    results: [expect.objectContaining({ operationId: 'undo-move-1', targetUri: copy.sourceUri })] })
  if (scenario === 'done') expect(JSON.parse(reversed.observation.output)).toMatchObject({ mode: 'undo', undoOperations: [] })
  else expect(reversed.observation.metadata?.partialFailure).toBe(true)
})

test.each(['copy', 'move'])('%s conflicts retain the skip reason without completing the operation', async action => {
  mockExecute.mockResolvedValue({ action, status: 'succeeded', effect: 'none', bytesCopied: 0,
    data: { ok: false, action, status: 'skipped', reason: 'target_exists' } })
  const operation = { ...copy, action, sourceParentUri: root, conflictPolicy: 'skip' }
  const result = await executeAndroidDeviceTool(tool(), { operations: [operation, { ...copy, id: 'not-dispatched' }] })
  expect(result.observation.ok).toBe(false)
  expect(result.observation.status).toBe('skipped')
  expect(result.observation.errorCode).toBe('policy_denied')
  expect(effects.settle).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', effect: 'none', reason: 'target_exists' }))
  expect(result.observation.metadata).toMatchObject({ applied: 0, skipped: 1, replaySafe: true,
    fileOperationReceipts: [expect.objectContaining({ action, effect: 'none', reason: 'target_exists' })] })
  expect(mockExecute).toHaveBeenCalledTimes(1)
})

test('cancellation after conflict detection keeps its own reason', async () => {
  mockExecute.mockResolvedValue({ action: 'copy', status: 'cancelled', effect: 'none', bytesCopied: 0, reason: 'cancelled',
    data: { ok: false, status: 'skipped', reason: 'target_exists' } })
  const result = await executeAndroidDeviceTool(tool(), { operations: [copy] })
  expect(result.observation.errorCode).toBe('cancelled')
  expect(effects.settle).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', effect: 'none', reason: 'cancelled' }))
  expect(result.observation.metadata).toMatchObject({ fileOperationReceipts: [expect.objectContaining({ reason: 'cancelled' })] })
})

test.each(['apply_operations', 'undo_operations'])('%s records an empty manifest without dispatching or claiming a change', async name => {
  const args = name === 'apply_operations' ? { operations: [] } : { undoOperations: [] }
  const result = await executeAndroidDeviceTool(tool(name), args)
  expect(result.observation.diagnostic).toMatchObject({ status: 'done', metadata: {
    replaySafe: true, fileOperationReceipts: [],
    androidOperationAudit: { ok: true, status: 'done', operationCount: 0, appliedCount: 0, skippedCount: 0 },
  } })
  expect(mockExecute).not.toHaveBeenCalled()
  expect(effects.begin).not.toHaveBeenCalled()
})

test('an existing directory satisfies mkdir without claiming a new effect', async () => {
  mockExecute.mockResolvedValue({ ...success('mkdir'), effect: 'none', bytesCopied: 0, data: { ok: true, status: 'existing', uri: root } })
  const result = await executeAndroidDeviceTool(tool(), { operations: [{ id: 'mkdir-1', action: 'mkdir', targetParentUri: root, targetName: 'existing' }] })
  expect(result.observation.ok).toBe(true)
  expect(result.observation.metadata).toMatchObject({ applied: 0, skipped: 1, replaySafe: true,
    androidOperationAudit: { ok: true, operationKind: 'file-apply', operationCount: 1, appliedCount: 0, skippedCount: 1 },
    fileOperationReceipts: [expect.objectContaining({ effect: 'none' })] })
})

test('file writes without a Tasks-owned recorder fail closed', async () => {
  const result = await executeTool(tool(), { operations: [copy] })
  expect(result.observation).toMatchObject({ ok: false, errorCode: 'evidence_insufficient' })
  expect(mockExecute).not.toHaveBeenCalled()
})

test.each(['begin', 'settle'] as const)('failed %s durability barrier stops subsequent I/O', async phase => {
  mockExecute.mockImplementation(async action => success(action))
  effects[phase] = jest.fn(async () => { throw new Error('disk full') })
  const result = await executeAndroidDeviceTool(tool(), { operations: [{ ...copy, targetDirectoryName: 'newdir' }] })
  expect(result.observation.ok).toBe(false)
  expect(mockExecute).toHaveBeenCalledTimes(phase === 'begin' ? 0 : 1)
})

test('implicit mkdir and copy each await their own two durability barriers', async () => {
  const order: string[] = []
  effects = { async begin(input) { order.push(`begin:${input.action}`) }, async settle(input) { order.push(`settle:${input.id}`) } }
  mockExecute.mockImplementation(async action => { order.push(`execute:${action}`); return success(action) })
  const result = await executeAndroidDeviceTool(tool(), { operations: [{ ...copy, targetDirectoryName: 'newdir' }] })
  expect(result.observation.ok).toBe(true)
  expect(order).toEqual(['begin:mkdir', 'execute:mkdir', 'settle:native-1', 'begin:copy', 'execute:copy', 'settle:native-2'])
})

test('maximum batch retains all 64 compact native receipts through integration normalization', async () => {
  let sequence = 0
  mockExecute.mockImplementation(async (action: string) => success(action, `${root}/document/item-${++sequence}`))
  const operations = Array.from({ length: 32 }, (_, index) => ({ ...copy, id: `copy-${index}`, targetDirectoryName: `dir-${index}` }))
  const result = await executeAndroidDeviceTool(tool(), { operations })
  expect(result.observation.ok).toBe(true)
  const receipts = result.observation.metadata?.fileOperationReceipts as unknown as AndroidFileOperationReceipt[]
  expect(receipts).toHaveLength(64)
  expect(receipts[63]).toMatchObject({ effect: 'applied', targetUri: `${root}/document/item-64` })
  expect(receipts.every(receipt => receipt.data === undefined)).toBe(true)
})

test('receipt budget stops subsequent writes without discarding the last effect', async () => {
  const target = `${root}/document/${'a'.repeat(3500)}`
  mockExecute.mockResolvedValue(success('rename', target))
  const operations = Array.from({ length: 12 }, (_, index) => ({ ...copy, id: `rename-${index}`, action: 'rename' }))
  const result = await executeAndroidDeviceTool(tool(), { operations })
  expect(result.observation.ok).toBe(false)
  expect(result.observation.errorCode).toBe('step_limit_reached')
  const receipts = result.observation.metadata?.fileOperationReceipts as unknown as AndroidFileOperationReceipt[]
  expect(receipts).toHaveLength(mockExecute.mock.calls.length)
  expect(receipts.length).toBeLessThan(12)
  expect(receipts.at(-1)).toMatchObject({ effect: 'applied', targetUri: target })
  expect(result.observation.metadata?.replaySafe).toBe(false)
})

test.each([
  [copy, { ...copy, id: 'missing-source', sourceUri: undefined, targetDirectoryName: 'must-not-create' }],
  [copy, copy],
  Array.from({ length: 33 }, (_, index) => ({ ...copy, id: `copy-${index}` })),
])('invalid batches are rejected before the first side effect', async (...operations) => {
  const result = await executeAndroidDeviceTool(tool(), { operations })
  expect(result.observation.ok).toBe(false)
  expect(mockExecute).not.toHaveBeenCalled()
})
