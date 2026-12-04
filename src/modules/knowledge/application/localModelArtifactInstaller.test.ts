import { createLocalModelArtifactInstaller } from './localModelArtifactInstaller'

const rootDirectory = 'file:///owned/islemind-models/'
const model = {
  id: 'owned-model', name: 'Owned model', sizeBytes: 1, downloadBaseUrl: 'https://fixture.invalid',
  files: [{ path: 'model.onnx', bytes: 1, sha256: '0'.repeat(64) }],
}
const stale = [`${model.id}.tmp-1`, `${model.id}.bak-2`]

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const port = {
    ensureDirectory: jest.fn().mockResolvedValue(undefined),
    listDirectory: jest.fn().mockResolvedValue([...stale, 'unrelated-model.tmp-1']),
    delete: jest.fn().mockResolvedValue(undefined),
    move: jest.fn(),
    download: jest.fn(),
    getInfo: jest.fn().mockResolvedValue({ exists: true, size: 1 }),
    sha256File: jest.fn(),
  }
  return { port, installer: createLocalModelArtifactInstaller(port) }
}

it('waits for every started stale deletion before reporting installation cancellation', async () => {
  const { port, installer } = fixture()
  const bothStarted = deferred()
  const finishFirstDelete = deferred()
  const failSecondDelete = deferred()
  port.delete.mockReturnValueOnce(finishFirstDelete.promise).mockImplementationOnce(async () => {
    bothStarted.resolve()
    await failSecondDelete.promise
    throw new Error('File disappeared before deletion')
  })
  const controller = new AbortController()
  const settled = jest.fn()
  const installation = installer.install(model, { rootDirectory, signal: controller.signal }).then(settled, settled)

  try {
    await bothStarted.promise
    controller.abort()
    failSecondDelete.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
  } finally {
    finishFirstDelete.resolve()
    await installation
  }

  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }))
  expect(port.delete.mock.calls).toEqual(stale.map(name => [`${rootDirectory}${name}`, controller.signal]))
  expect(port.ensureDirectory).toHaveBeenCalledTimes(1)
  expect(port.download).not.toHaveBeenCalled()
})

it('still treats ordinary stale-directory deletion errors as best effort', async () => {
  const { port, installer } = fixture()
  port.delete.mockRejectedValueOnce(new Error('Stale directory could not be deleted'))

  await expect(installer.cleanupStaleDirectories(model.id, rootDirectory)).resolves.toBeUndefined()
  expect(port.delete.mock.calls).toEqual(stale.map(name => [`${rootDirectory}${name}`, undefined]))
})
