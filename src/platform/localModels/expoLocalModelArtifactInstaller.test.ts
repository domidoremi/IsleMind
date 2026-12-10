import { createExpoLocalModelArtifactInstallerPort } from './expoLocalModelArtifactInstaller'

jest.mock('react-native', () => ({ Platform: { OS: 'android' }, NativeModules: {} }))
jest.mock('expo-file-system/legacy', () => jest.requireActual('expo-file-system/legacy'))
jest.mock('../../../node_modules/expo-file-system/src/legacy/ExponentFileSystem', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  addListener: (_name: string, listener: () => void) => {
    mockProgressListeners.add(listener)
    return { remove: () => mockProgressListeners.delete(listener) }
  },
  downloadResumableStartAsync: () => mockDownload(),
  downloadResumablePauseAsync: () => mockPause(),
  networkTaskCancelAsync: () => mockCancel(),
}))

const mockProgressListeners = new Set<() => void>()
const mockDownload = jest.fn<Promise<{ status: number } | undefined>, []>()
const mockPause = jest.fn<Promise<{ resumeData: string }>, []>()
const mockCancel = jest.fn<Promise<void>, []>()
const uri = 'file:///docs/islemind-models/staging/model.onnx'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  mockProgressListeners.clear()
  mockDownload.mockReset().mockResolvedValue({ status: 200 })
  mockPause.mockReset().mockResolvedValue({ resumeData: '0' })
  mockCancel.mockReset().mockResolvedValue(undefined)
})

it.each(['success', 'http failure', 'native failure', 'cancelled result'] as const)(
  'releases the real Expo progress subscription after a %s', async outcome => {
    const failure = new Error('Download connection failed')
    if (outcome === 'http failure') mockDownload.mockResolvedValueOnce({ status: 503 })
    if (outcome === 'native failure') mockDownload.mockRejectedValueOnce(failure)
    if (outcome === 'cancelled result') mockDownload.mockResolvedValueOnce(undefined)
    const port = createExpoLocalModelArtifactInstallerPort()
    const pending = port.download('https://fixture.invalid/model.onnx', uri, jest.fn()).catch(error => error)

    expect(mockProgressListeners.size).toBe(1)
    if (outcome === 'native failure') await expect(pending).resolves.toBe(failure)
    else await expect(pending).resolves.toEqual(outcome === 'cancelled result' ? null : {
      status: outcome === 'http failure' ? 503 : 200,
    })
    expect(mockProgressListeners.size).toBe(0)
  },
)

it.each(['success', 'failure'] as const)('keeps the original %s when native disposal rejects', async outcome => {
  const failure = new Error('Download connection failed')
  if (outcome === 'failure') mockDownload.mockRejectedValueOnce(failure)
  mockCancel.mockRejectedValueOnce(new Error('Native task already finished'))
  const pending = createExpoLocalModelArtifactInstallerPort().download(
    'https://fixture.invalid/model.onnx', uri, jest.fn(),
  )

  if (outcome === 'failure') await expect(pending).rejects.toBe(failure)
  else await expect(pending).resolves.toEqual({ status: 200 })
  expect(mockProgressListeners.size).toBe(0)
})

it('drains disposal before publishing the completed download', async () => {
  const cleanup = deferred<void>()
  mockCancel.mockReturnValueOnce(cleanup.promise)
  const settled = jest.fn()
  const pending = createExpoLocalModelArtifactInstallerPort().download(
    'https://fixture.invalid/model.onnx', uri, jest.fn(),
  ).then(settled)
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
    expect(mockProgressListeners.size).toBe(0)
  } finally {
    cleanup.resolve()
    await pending
  }
  expect(settled).toHaveBeenCalledWith({ status: 200 })
})

it('releases progress even when pausing an aborted download rejects', async () => {
  const download = deferred<{ status: number }>()
  mockDownload.mockReturnValueOnce(download.promise)
  mockPause.mockRejectedValueOnce(new Error('Native pause failed'))
  const controller = new AbortController()
  const pending = createExpoLocalModelArtifactInstallerPort().download(
    'https://fixture.invalid/model.onnx', uri, jest.fn(), controller.signal,
  )
  controller.abort()
  download.resolve({ status: 200 })

  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockProgressListeners.size).toBe(0)
})
