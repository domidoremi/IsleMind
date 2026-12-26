import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { publishPortableJsonFileToDownloads } from '@/platform/native/androidDownloadsPublisher'
import { createExpoPortableDataTransferPort } from '@/platform/native/expoPortableDataTransfer'
import { createAgentDefinition, encodeAgentDefinition } from '../agentDefinition'
import { AgentDefinitionConflictError } from '../agentDefinitionRepository'
import { createAgentDefinitionManagement } from './agentDefinitionManagement'

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }))
jest.mock('expo-crypto', () => ({ getRandomBytes: () => new Uint8Array(16) }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///documents/', EncodingType: { UTF8: 'utf8' },
  writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(),
}))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(async () => true), shareAsync: jest.fn(async () => undefined) }))
jest.mock('@/platform/native/androidDownloadsPublisher', () => ({ publishPortableJsonFileToDownloads: jest.fn(async () => null) }))

const definition = createAgentDefinition({ id: 'original', name: 'Research', providerId: 'provider', modelId: 'model' })
function fixture(json = encodeAgentDefinition(definition)) {
  const repository = { list: jest.fn(), get: jest.fn().mockResolvedValue(definition), save: jest.fn(), remove: jest.fn(), clear: jest.fn() }
  const files = { selectJsonFile: jest.fn().mockResolvedValue({ ok: true, json }), exportJsonFile: jest.fn().mockResolvedValue({ uri: 'local-file' }) }
  return { repository, files, management: createAgentDefinitionManagement({ repository, files, newId: () => 'local-copy' }) }
}

test('import is an unsaved preview with a fresh identity and never overwrites or grants anything', async () => {
  const { repository, management } = fixture()
  const imported = await management.importDraft()
  expect(imported).toEqual({ ...definition, id: 'local-copy' })
  expect(repository.save).not.toHaveBeenCalled()
  expect(repository.remove).not.toHaveBeenCalled()
})

test('imports a BOM-prefixed file as an unsaved preview with a fresh identity', async () => {
  const original = { ...definition, revision: 4, instructions: '\uFEFFKeep this text\uFEFF' }
  const { repository, management } = fixture(`\uFEFF${encodeAgentDefinition(original)}`)
  await expect(management.importDraft()).resolves.toEqual({ ...original, id: 'local-copy', revision: 1 })
  expect(repository.save).not.toHaveBeenCalled()
  expect(repository.remove).not.toHaveBeenCalled()
})

test('rejects unknown authority fields before any save and handles cancellation without mutation', async () => {
  const { repository, files, management } = fixture(JSON.stringify({ ...definition, credentials: { secret: 'untrusted' } }))
  await expect(management.importDraft()).rejects.toThrow()
  expect(repository.save).not.toHaveBeenCalled()
  files.selectJsonFile.mockResolvedValue({ ok: false, reason: 'selection_cancelled' })
  expect(await management.importDraft()).toBeUndefined()
  files.selectJsonFile.mockResolvedValue({ ok: true, json: encodeAgentDefinition(definition) })
  const controller = new AbortController(); controller.abort()
  expect(await management.importDraft(controller.signal)).toBeUndefined()
})

test('export rereads the saved definition and emits only the validated document', async () => {
  const { repository, files, management } = fixture()
  await expect(management.exportSaved({ ...definition })).resolves.toBe('prepared')
  expect(repository.get).toHaveBeenCalledWith('original')
  expect(JSON.parse(files.exportJsonFile.mock.calls[0][0])).toEqual(definition)
  expect(repository.save).not.toHaveBeenCalled()
})

test.each([
  ['deleted', undefined],
  ['edited', { ...definition, revision: 2 }],
  ['replaced at the same revision', { ...definition, instructions: 'Different private instructions' }],
] as const)('does not write an export if the confirmed definition was %s', async (_change, current) => {
  const { repository, files, management } = fixture()
  repository.get.mockResolvedValueOnce(current)
  await expect(management.exportSaved(definition)).rejects.toBeInstanceOf(AgentDefinitionConflictError)
  expect(files.exportJsonFile).not.toHaveBeenCalled()
  expect(repository.save).not.toHaveBeenCalled()
})

test('cancellation during the saved-definition read prevents a later local file export', async () => {
  const { repository, files, management } = fixture()
  let resolve!: (value: typeof definition) => void
  repository.get.mockImplementationOnce(() => new Promise<typeof definition>(settle => { resolve = settle }))
  const controller = new AbortController()
  const pending = management.exportSaved(definition, controller.signal)
  controller.abort()
  resolve(definition)
  await pending
  expect(files.exportJsonFile).not.toHaveBeenCalled()
})

test('an already-cancelled export does not read storage or open a file operation', async () => {
  const { repository, files, management } = fixture()
  const controller = new AbortController()
  controller.abort()
  await management.exportSaved(definition, controller.signal)
  expect(repository.get).not.toHaveBeenCalled()
  expect(files.exportJsonFile).not.toHaveBeenCalled()
})

test('passes cancellation through the real native export so an interrupted write cannot publish or share later', async () => {
  const { repository } = fixture()
  let startWrite!: () => void
  const writing = new Promise<void>(resolve => { startWrite = resolve })
  let finishWrite!: () => void
  const written = new Promise<void>(resolve => { finishWrite = resolve })
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementationOnce(() => { startWrite(); return written })
  const port = createExpoPortableDataTransferPort({ maxImportBytes: 64, exportDialogTitle: () => 'Export' })
  const exportJsonFile = jest.fn(port.exportJsonFile)
  const management = createAgentDefinitionManagement({ repository, files: { ...port, exportJsonFile }, newId: () => 'local-copy' })
  const controller = new AbortController()
  const exporting = management.exportSaved(definition, controller.signal).then(() => undefined, error => error)
  await writing
  controller.abort()
  finishWrite()
  const failure = await exporting

  expect(publishPortableJsonFileToDownloads).not.toHaveBeenCalled()
  expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(failure).toMatchObject({ name: 'AbortError' })
  expect(exportJsonFile).toHaveBeenCalledWith(encodeAgentDefinition(definition), { signal: controller.signal })
  expect(exportJsonFile.mock.calls[0][1]?.signal).toBe(controller.signal)
})

test.each([
  ['available', 'downloads'],
  ['unavailable', 'downloadsWithoutSharing'],
  ['failed', 'downloadsWithoutSharing'],
] as const)('reports the native Downloads copy without returning file paths when sharing is %s', async (sharing, expected) => {
  const { repository } = fixture()
  const files = createExpoPortableDataTransferPort({ maxImportBytes: 65536, exportDialogTitle: () => 'Export' })
  const management = createAgentDefinitionManagement({ repository, files, newId: () => 'unused' })
  jest.mocked(publishPortableJsonFileToDownloads).mockResolvedValueOnce('content://media/downloads/fixture')
  jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(sharing !== 'unavailable')
  if (sharing === 'failed') jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(new Error('Share unavailable'))
  await expect(management.exportSaved(definition)).resolves.toBe(expected)
})
