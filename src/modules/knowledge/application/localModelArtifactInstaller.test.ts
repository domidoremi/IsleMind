import { createLocalModelArtifactInstaller, LocalModelArtifactCleanupError } from './localModelArtifactInstaller'

const rootDirectory = 'file:///owned/islemind-models/'
const model = {
  id: 'owned-model', name: 'Owned model', sizeBytes: 1, downloadBaseUrl: 'https://fixture.invalid',
  files: [{ path: 'model.onnx', bytes: 1, sha256: '0'.repeat(64) }],
}
const stale = [`${model.id}.tmp-1`, `${model.id}.bak-2`]
const stagingDirectory = `${rootDirectory}${model.id}.tmp-3/`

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
  return { port, installer: createLocalModelArtifactInstaller(port, { now: () => 3 }) }
}

it('rejects a download with an incomplete file manifest before touching files or the network', async () => {
  const { port, installer } = fixture()
  port.download.mockResolvedValue({ status: 200 })
  port.sha256File.mockResolvedValue(model.files[0].sha256)
  const incomplete = {
    ...model, sizeBytes: 2,
    files: [...model.files, { path: 'tokenizer.json', bytes: 1, sha256: 'placeholder-to-be-verified' }],
  }

  await expect(installer.install(incomplete, { rootDirectory })).rejects.toThrow('complete download manifest')
  for (const operation of Object.values(port)) expect(operation).not.toHaveBeenCalled()
})

it('removes owned staging created before mkdir reports cancellation', async () => {
  const { port, installer } = fixture()
  const controller = new AbortController()
  const reason = new Error('Cancelled during staging creation')
  const directories = new Set<string>()
  port.listDirectory.mockResolvedValue([])
  port.ensureDirectory.mockImplementation(async (uri: string) => {
    directories.add(uri)
    if (uri === stagingDirectory) {
      controller.abort(reason)
      throw reason
    }
  })
  port.delete.mockImplementation(async (uri: string) => { directories.delete(uri) })

  await expect(installer.install(model, { rootDirectory, signal: controller.signal })).rejects.toBe(reason)
  expect(directories).toEqual(new Set([rootDirectory]))
  expect(port.delete).toHaveBeenLastCalledWith(stagingDirectory)
  expect(port.download).not.toHaveBeenCalled()
})

it('reports a failed owned staging cleanup alongside the installation failure', async () => {
  const { port, installer } = fixture()
  const signal = new AbortController().signal
  const primary = new Error('Fixture download failed')
  const cleanup = new Error('Fixture staging removal failed')
  port.listDirectory.mockResolvedValue([])
  port.download.mockRejectedValueOnce(primary)
  port.delete.mockResolvedValueOnce(undefined).mockRejectedValueOnce(cleanup)

  const installation = installer.install(model, { rootDirectory, signal })
  await expect(installation).rejects.toBeInstanceOf(LocalModelArtifactCleanupError)
  await expect(installation).rejects.toMatchObject({ errors: [primary, cleanup] })
  expect(port.delete.mock.calls).toEqual([[stagingDirectory, signal], [stagingDirectory]])
})

it('reports rollback failure and preserves the prior model backup after cancellation', async () => {
  const { port, installer } = fixture()
  const controller = new AbortController()
  const restore = new Error('Fixture backup restoration failed')
  const finalDirectory = `${rootDirectory}${model.id}/`
  const backupDirectory = `${rootDirectory}${model.id}.bak-3/`
  port.listDirectory.mockResolvedValue([])
  port.download.mockResolvedValue({ status: 200 })
  port.sha256File.mockResolvedValue(model.files[0].sha256)
  port.move.mockResolvedValueOnce(undefined)
    .mockImplementationOnce(async () => { controller.abort() })
    .mockRejectedValueOnce(restore)

  const installation = installer.install(model, { rootDirectory, signal: controller.signal })
  await expect(installation).rejects.toBeInstanceOf(LocalModelArtifactCleanupError)
  await expect(installation).rejects.toMatchObject({ errors: [expect.objectContaining({ name: 'AbortError' }), restore] })
  expect(port.move.mock.calls).toEqual([
    [finalDirectory, backupDirectory, controller.signal],
    [stagingDirectory, finalDirectory, controller.signal],
    [backupDirectory, finalDirectory],
  ])
  expect(port.delete.mock.calls).toEqual([[stagingDirectory, controller.signal], [finalDirectory], [stagingDirectory]])
})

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
