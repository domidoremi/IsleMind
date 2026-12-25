import * as FileSystem from 'expo-file-system/legacy'
import * as ImagePicker from 'expo-image-picker'
import * as ImageManipulator from 'expo-image-manipulator'
import { PermissionStatus } from 'expo'
import { Image, Platform } from 'react-native'
import { MAX_IMPORT_TEXT_FILE_BYTES } from '@/platform/native/boundedImportFile'
import {
  buildAnthropicAttachmentPart,
  buildGoogleAttachmentPart,
  buildOpenAIChatAttachmentPart,
  buildOpenAIResponsesAttachmentPart,
} from '@/modules/providers/providerAttachments'
import { pickImage, takePhoto } from './attachment'

jest.mock('expo-document-picker', () => ({}))
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(), launchCameraAsync: jest.fn(), requestCameraPermissionsAsync: jest.fn(),
}))
jest.mock('expo-image-manipulator', () => ({ manipulateAsync: jest.fn(), SaveFormat: { JPEG: 'jpeg' } }))
jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(), readAsStringAsync: jest.fn(), deleteAsync: jest.fn(),
  cacheDirectory: 'file:///cache/', documentDirectory: 'file:///documents/', EncodingType: { Base64: 'base64' },
}))

const MiB = 1024 * 1024
const originalUri = 'file:///cache/original-image'
const jpegUri = 'file:///cache/compressed.jpg'
const jpegBase64 = '/9j/2Q=='
const originalBase64 = 'AQIDBA=='
const libraryPicker = jest.mocked(ImagePicker.launchImageLibraryAsync)
const cameraPicker = jest.mocked(ImagePicker.launchCameraAsync)
const cameraPermission = jest.mocked(ImagePicker.requestCameraPermissionsAsync)
const grantedCameraPermission: ImagePicker.CameraPermissionResponse = {
  granted: true, status: PermissionStatus.GRANTED, canAskAgain: true, expires: 'never',
}
const manipulate = jest.mocked(ImageManipulator.manipulateAsync)
let originalSize: number
let compressedSize: number

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<Value>((finish, fail) => { resolve = finish; reject = fail })
  return { promise, resolve, reject }
}

function selectImage(fileName: string | null, mimeType: string) {
  const result = { canceled: false as const, assets: [{ uri: originalUri, fileName, mimeType, fileSize: originalSize, width: 2400, height: 1800 }] }
  libraryPicker.mockResolvedValue(result)
  cameraPicker.mockResolvedValue(result)
  return result
}

beforeEach(() => {
  jest.clearAllMocks()
  cameraPermission.mockReset().mockResolvedValue(grantedCameraPermission)
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  originalSize = 6 * MiB
  compressedSize = MiB
  jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => success(2400, 1800))
  manipulate.mockReset().mockResolvedValue({ uri: jpegUri, width: 1600, height: 1200 })
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async uri => ({
    exists: true, uri, isDirectory: false, modificationTime: 1, size: uri === originalUri ? originalSize : compressedSize,
  }))
  jest.mocked(FileSystem.readAsStringAsync).mockImplementation(async uri => uri === jpegUri ? jpegBase64 : originalBase64)
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})
afterEach(() => jest.restoreAllMocks())

it('opens the iOS camera only after permission is granted', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  selectImage('photo.jpg', 'image/jpeg')
  const permission = deferred<ImagePicker.CameraPermissionResponse>()
  cameraPermission.mockReturnValueOnce(permission.promise)
  const picking = takePhoto()
  try {
    expect(cameraPermission).toHaveBeenCalledTimes(1)
    expect(cameraPicker).not.toHaveBeenCalled()
  } finally { permission.resolve(grantedCameraPermission); await picking }

  await expect(picking).resolves.toMatchObject({ name: 'photo.jpg', mimeType: 'image/jpeg', base64: jpegBase64 })
  expect(cameraPicker).toHaveBeenCalledTimes(1)
})

it.each([true, false])('rejects denied iOS camera permission when asking again is %s', async canAskAgain => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  selectImage('photo.jpg', 'image/jpeg')
  cameraPermission.mockResolvedValueOnce({
    ...grantedCameraPermission, granted: false, status: PermissionStatus.DENIED, canAskAgain,
  })

  await expect(takePhoto()).rejects.toThrow('Camera permission')
  expect(cameraPicker).not.toHaveBeenCalled()
  expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each([true, false])('does not open the iOS camera for a cancelled permission request resolving with granted=%s', async granted => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  selectImage('photo.jpg', 'image/jpeg')
  const permission = deferred<ImagePicker.CameraPermissionResponse>()
  cameraPermission.mockReturnValueOnce(permission.promise)
  const controller = new AbortController()
  const outcome = takePhoto(controller.signal).then(value => value, error => error)
  controller.abort()
  permission.resolve({ ...grantedCameraPermission, granted, status: granted ? PermissionStatus.GRANTED : PermissionStatus.DENIED })

  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(cameraPicker).not.toHaveBeenCalled()
  expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it('preserves an iOS camera permission request failure without opening the camera', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  selectImage('photo.jpg', 'image/jpeg')
  const failure = new Error('Permission service unavailable')
  cameraPermission.mockRejectedValueOnce(failure)

  await expect(takePhoto()).rejects.toBe(failure)
  expect(cameraPicker).not.toHaveBeenCalled()
})

it.each(['android', 'web'] as const)('opens the %s camera directly from the user action', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  cameraPicker.mockResolvedValueOnce({ canceled: true, assets: null })
  const picking = takePhoto()

  expect(cameraPicker).toHaveBeenCalledTimes(1)
  expect(cameraPermission).not.toHaveBeenCalled()
  await expect(picking).resolves.toBeNull()
})

it.each([
  { source: 'library', pick: pickImage, fileName: 'screenshot.png', mimeType: 'image/png' },
  { source: 'library', pick: pickImage, fileName: 'camera.HEIC', mimeType: 'image/heic' },
  { source: 'camera', pick: takePhoto, fileName: 'screenshot.png', mimeType: 'image/png' },
  { source: 'camera', pick: takePhoto, fileName: 'camera.HEIC', mimeType: 'image/heic' },
] as const)('labels a transcoded $source $fileName image with the output JPEG format', async ({ pick, fileName, mimeType }) => {
  selectImage(fileName, mimeType)
  const attachment = await pick()
  expect(manipulate).toHaveBeenCalledWith(originalUri, [{ resize: { width: 1600, height: 1200 } }], expect.objectContaining({ format: 'jpeg' }))
  expect(attachment).toMatchObject({
    type: 'image', uri: jpegUri, name: fileName.replace(/\.[^.]+$/, '.jpg'),
    mimeType: 'image/jpeg', size: 4, base64: jpegBase64,
  })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(jpegUri, { encoding: 'base64' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(jpegUri, { idempotent: true })
})

it('uses the transcoded MIME in all four image request encodings', async () => {
  selectImage('screenshot.png', 'image/png')
  const attachment = await pickImage()
  if (!attachment) throw new Error('Expected a selected image')
  const dataUrl = `data:image/jpeg;base64,${jpegBase64}`
  expect(buildOpenAIChatAttachmentPart(attachment)).toMatchObject({ image_url: { url: dataUrl } })
  expect(buildOpenAIResponsesAttachmentPart(attachment)).toMatchObject({ image_url: dataUrl })
  expect(buildAnthropicAttachmentPart(attachment)).toMatchObject({ source: { media_type: 'image/jpeg', data: jpegBase64 } })
  expect(buildGoogleAttachmentPart(attachment)).toMatchObject({ inline_data: { mime_type: 'image/jpeg', data: jpegBase64 } })
})

it.each([
  { source: 'library', pick: pickImage, fileName: 'capture', expectedName: 'capture.jpg' },
  { source: 'camera', pick: takePhoto, fileName: 'holiday.backup.heic', expectedName: 'holiday.backup.jpg' },
  { source: 'library', pick: pickImage, fileName: null, expectedName: 'image.jpg' },
  { source: 'camera', pick: takePhoto, fileName: null, expectedName: 'photo.jpg' },
] as const)('keeps a usable JPEG name for $source with source name $fileName', async ({ pick, fileName, expectedName }) => {
  selectImage(fileName, 'image/heic')
  await expect(pick()).resolves.toMatchObject({ name: expectedName, mimeType: 'image/jpeg' })
})

it.each([
  { pick: pickImage, mimeType: 'image/png', name: 'image.png', bytes: 'iVBORw0KGgo=', skip: true },
  { pick: takePhoto, mimeType: 'image/webp', name: 'photo.webp', bytes: 'UklGRgQAAABXRUJQ', skip: false },
  { pick: pickImage, mimeType: 'image/jpeg', name: 'image.jpg', bytes: jpegBase64, skip: true },
  { pick: takePhoto, mimeType: 'image/unknown', name: 'photo', bytes: originalBase64, skip: true },
])('names an unnamed $mimeType source $name when keeping its original bytes', async ({ pick, mimeType, name, bytes, skip }) => {
  if (skip) originalSize = MiB / 2
  else compressedSize = originalSize + 1
  selectImage(null, mimeType)
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce(bytes)
  const attachment = await pick()
  expect(attachment).toMatchObject({ name, uri: originalUri, mimeType, base64: bytes })
  expect(manipulate).toHaveBeenCalledTimes(skip ? 0 : 1)
})

it('does not present the Android picker cache JPEG name as the original HEIC file name', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  originalSize = MiB / 2
  const result = selectImage('export.jpeg', 'image/heic')
  result.assets[0].uri = 'file:///cache/ImagePicker/export.jpeg'
  await expect(pickImage()).resolves.toMatchObject({ name: 'image.heic', mimeType: 'image/heic', base64: originalBase64 })
  expect(manipulate).not.toHaveBeenCalled()
})

it('retains an existing JPEG extension after transcoding', async () => {
  selectImage('photo.JPEG', 'image/jpeg')
  await expect(takePhoto()).resolves.toMatchObject({ name: 'photo.JPEG', mimeType: 'image/jpeg', base64: jpegBase64 })
})

it.each([
  { source: 'library', pick: pickImage, extraBytes: 100 },
  { source: 'camera', pick: takePhoto, extraBytes: 100 },
  { source: 'library', pick: pickImage, extraBytes: 0 },
  { source: 'camera', pick: takePhoto, extraBytes: 0 },
])('keeps the $source image format and bytes when transcoding adds $extraBytes bytes', async ({ pick, extraBytes }) => {
  compressedSize = originalSize + extraBytes
  selectImage('screenshot.png', 'image/png')
  await expect(pick()).resolves.toMatchObject({
    uri: originalUri, name: 'screenshot.png', mimeType: 'image/png', size: 4, base64: originalBase64,
  })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(originalUri, { encoding: 'base64' })
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual([
    [jpegUri, { idempotent: true }],
    [originalUri, { idempotent: true }],
  ])
})

it('preserves the source format and name when compression is skipped', async () => {
  originalSize = MiB
  selectImage('screenshot.png', 'image/png')
  await expect(pickImage()).resolves.toMatchObject({
    uri: originalUri, name: 'screenshot.png', mimeType: 'image/png', base64: originalBase64,
  })
  expect(manipulate).not.toHaveBeenCalled()
})

it.each([
  { source: 'library', picker: libraryPicker, pick: pickImage },
  { source: 'camera', picker: cameraPicker, pick: takePhoto },
])('keeps the $source picker bytes consistent with the source MIME before compression', async ({ picker, pick }) => {
  originalSize = MiB
  const webpBase64 = 'UklGRgQAAABXRUJQ'
  const result = selectImage('photo.webp', 'image/webp')
  picker.mockImplementationOnce(async options => {
    // Expo Android re-encodes WebP as JPEG below maximum quality, but returns the source MIME.
    const exportedBase64 = options?.quality === 1 ? webpBase64 : jpegBase64
    jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce(exportedBase64)
    return result
  })

  const attachment = await pick()

  expect(attachment).toMatchObject({ name: 'photo.webp', mimeType: 'image/webp', base64: webpBase64, size: 12 })
  expect(manipulate).not.toHaveBeenCalled()
  if (!attachment) throw new Error('Expected a selected image')
  const dataUrl = `data:image/webp;base64,${webpBase64}`
  expect(buildOpenAIChatAttachmentPart(attachment)).toMatchObject({ image_url: { url: dataUrl } })
  expect(buildOpenAIResponsesAttachmentPart(attachment)).toMatchObject({ image_url: dataUrl })
  expect(buildAnthropicAttachmentPart(attachment)).toMatchObject({ source: { media_type: 'image/webp', data: webpBase64 } })
  expect(buildGoogleAttachmentPart(attachment)).toMatchObject({ inline_data: { mime_type: 'image/webp', data: webpBase64 } })
})

it.each(['dimension lookup', 'transcoding'])('preserves the source format and name when %s fails', async stage => {
  const failure = new Error('Native image processing failed')
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  if (stage === 'dimension lookup') {
    jest.mocked(Image.getSize).mockImplementationOnce((_uri, _success, onFailure) => onFailure?.(failure))
  } else {
    manipulate.mockRejectedValueOnce(failure)
  }
  selectImage('photo.HEIC', 'image/heic')
  await expect(takePhoto()).resolves.toMatchObject({
    uri: originalUri, name: 'photo.HEIC', mimeType: 'image/heic', base64: originalBase64,
  })
  expect(errorLog).toHaveBeenCalledWith('[ImageCompression] Failed:', failure)
  if (stage === 'dimension lookup') expect(manipulate).not.toHaveBeenCalled()
})

it.each([
  { source: 'library', pick: pickImage, failedQuery: 1 },
  { source: 'library', pick: pickImage, failedQuery: 2 },
  { source: 'camera', pick: takePhoto, failedQuery: 1 },
  { source: 'camera', pick: takePhoto, failedQuery: 2 },
])('reads the original $source image when source stat query $failedQuery fails', async ({ pick, failedQuery }) => {
  const failure = new Error('Source image stat failed')
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  selectImage('screenshot.png', 'image/png')
  if (failedQuery === 2) {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
      exists: true, uri: originalUri, isDirectory: false, modificationTime: 1, size: originalSize,
    })
  }
  jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(failure)

  await expect(pick()).resolves.toMatchObject({
    uri: originalUri, name: 'screenshot.png', mimeType: 'image/png', size: 4, base64: originalBase64,
  })
  expect(Image.getSize).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(originalUri, { encoding: 'base64' })
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual([[originalUri, { idempotent: true }]])
  expect(errorLog).toHaveBeenCalledWith('[ImageCompression] Failed:', failure)
})

it.each([1, 2])('does not read the image after cancellation while source stat query %i rejects', async failedQuery => {
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  selectImage('screenshot.png', 'image/png')
  if (failedQuery === 2) {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
      exists: true, uri: originalUri, isDirectory: false, modificationTime: 1, size: originalSize,
    })
  }
  const entered = deferred<void>()
  const metadata = deferred<Awaited<ReturnType<typeof FileSystem.getInfoAsync>>>()
  jest.mocked(FileSystem.getInfoAsync).mockImplementationOnce(() => { entered.resolve(); return metadata.promise })
  const controller = new AbortController()
  const outcome = pickImage(controller.signal).then(value => value, error => error)
  expect(await Promise.race([entered.promise.then(() => true), outcome.then(() => false)])).toBe(true)

  controller.abort()
  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
  metadata.reject(new Error('Source stat failed after cancellation'))
  await Promise.resolve()
  expect(Image.getSize).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual([[originalUri, { idempotent: true }]])
  expect(errorLog).not.toHaveBeenCalled()
})

it('still rejects an oversized original after source stat fails and cleans its temporary copy', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  selectImage('screenshot.png', 'image/png')
  jest.mocked(FileSystem.getInfoAsync).mockRejectedValueOnce(new Error('Source image stat failed'))
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce(Buffer.alloc(MAX_IMPORT_TEXT_FILE_BYTES + 1).toString('base64'))

  await expect(pickImage()).rejects.toThrow('error.fileTooLarge')
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(originalUri, { encoding: 'base64' })
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual([[originalUri, { idempotent: true }]])
})

it.each([
  { source: 'library', pick: pickImage },
  { source: 'camera', pick: takePhoto },
])('cleans the generated JPEG and still reads the $source image when output stat fails', async ({ pick }) => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  selectImage('screenshot.png', 'image/png')
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async uri => {
    if (uri === jpegUri) throw new Error('Compressed image stat failed')
    return { exists: true, uri, isDirectory: false, modificationTime: 1, size: originalSize }
  })
  await expect(pick()).resolves.toMatchObject({
    uri: originalUri, name: 'screenshot.png', mimeType: 'image/png', size: 4, base64: originalBase64,
  })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(originalUri, { encoding: 'base64' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(2)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(jpegUri, { idempotent: true })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
})

it.each([
  { source: 'library', picker: libraryPicker, pick: pickImage, fallback: 'skipped' },
  { source: 'library', picker: libraryPicker, pick: pickImage, fallback: 'failed' },
  { source: 'camera', picker: cameraPicker, pick: takePhoto, fallback: 'skipped' },
  { source: 'camera', picker: cameraPicker, pick: takePhoto, fallback: 'failed' },
])('preserves a non-cache $source original when compression is $fallback', async ({ picker, pick, fallback }) => {
  const persistentUri = 'file:///documents/original.png'
  originalSize = fallback === 'skipped' ? MiB : 6 * MiB
  picker.mockResolvedValueOnce({ canceled: false, assets: [{
    uri: persistentUri, fileName: 'original.png', mimeType: 'image/png', fileSize: originalSize, width: 2400, height: 1800,
  }] })
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async uri => ({
    exists: true, uri, isDirectory: false, modificationTime: 1, size: originalSize,
  }))
  if (fallback === 'failed') {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    manipulate.mockRejectedValueOnce(new Error('Native image transcode failed'))
  }
  await expect(pick()).resolves.toMatchObject({
    uri: persistentUri, name: 'original.png', mimeType: 'image/png', size: 4, base64: originalBase64,
  })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each([
  { source: 'gallery JPEG', pick: pickImage, sourceSize: 6 * MiB, readUri: jpegUri },
  { source: 'camera original', pick: takePhoto, sourceSize: MiB, readUri: originalUri },
])('rejects an oversized $source payload after reading and releases its temporary copies', async ({ pick, sourceSize, readUri }) => {
  originalSize = sourceSize
  selectImage('photo.png', 'image/png')
  jest.mocked(FileSystem.readAsStringAsync).mockResolvedValueOnce(Buffer.alloc(MAX_IMPORT_TEXT_FILE_BYTES + 1).toString('base64'))

  const outcome = await pick().then(() => 'accepted', error => error.message)
  expect(outcome).toBe('error.fileTooLarge')
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith(readUri, { encoding: 'base64' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(readUri === jpegUri ? 2 : 1)
  if (readUri === jpegUri) expect(FileSystem.deleteAsync).toHaveBeenCalledWith(jpegUri, { idempotent: true })
})

it.each([
  { source: 'library', picker: libraryPicker, pick: pickImage },
  { source: 'camera', picker: cameraPicker, pick: takePhoto },
])('does not open the $source picker for an already cancelled draft', async ({ picker, pick }) => {
  selectImage('photo.png', 'image/png')
  const controller = new AbortController()
  controller.abort()

  await expect(pick(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(picker).not.toHaveBeenCalled()
  expect(cameraPermission).not.toHaveBeenCalled()
  expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it.each([
  { source: 'library', picker: libraryPicker, pick: pickImage },
  { source: 'camera', picker: cameraPicker, pick: takePhoto },
])('cleans a late $source selection without processing a cancelled draft', async ({ picker, pick }) => {
  const selection = selectImage('photo.png', 'image/png')
  const selected = deferred<typeof selection>()
  const opened = deferred<void>()
  picker.mockImplementationOnce(() => { opened.resolve(); return selected.promise })
  const controller = new AbortController()
  const outcome = pick(controller.signal).then(value => value, error => error)
  await opened.promise
  expect(picker).toHaveBeenCalledTimes(1)

  controller.abort()
  selected.resolve(selection)

  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.getInfoAsync).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual([[originalUri, { idempotent: true }]])
})

it('does not start image compression after cancellation during source metadata lookup', async () => {
  const selection = selectImage('photo.png', 'image/png')
  libraryPicker.mockResolvedValueOnce({ ...selection, assets: [{ ...selection.assets[0], fileSize: undefined }] })
  const entered = deferred<void>()
  const metadata = deferred<Awaited<ReturnType<typeof FileSystem.getInfoAsync>>>()
  jest.mocked(FileSystem.getInfoAsync).mockImplementationOnce(() => { entered.resolve(); return metadata.promise })
  const controller = new AbortController()
  const outcome = pickImage(controller.signal).then(value => value, error => error)
  expect(await Promise.race([entered.promise.then(() => true), outcome.then(() => false)])).toBe(true)

  controller.abort()
  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
  metadata.resolve({ exists: true, uri: originalUri, isDirectory: false, modificationTime: 1, size: originalSize })
  await metadata.promise
  expect(FileSystem.getInfoAsync).toHaveBeenCalledTimes(1)
  expect(Image.getSize).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
})

it('releases both camera copies before cancelled output metadata arrives without starting a read', async () => {
  selectImage('photo.png', 'image/png')
  const entered = deferred<void>()
  const metadata = deferred<Awaited<ReturnType<typeof FileSystem.getInfoAsync>>>()
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(uri => {
    if (uri === jpegUri) { entered.resolve(); return metadata.promise }
    return Promise.resolve({ exists: true, uri, isDirectory: false, modificationTime: 1, size: originalSize })
  })
  const controller = new AbortController()
  const picking = takePhoto(controller.signal)
  await entered.promise
  controller.abort()

  await expect(picking).rejects.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(jpegUri, { idempotent: true })
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
  metadata.resolve({ exists: true, uri: jpegUri, isDirectory: false, modificationTime: 1, size: compressedSize })
  await metadata.promise
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(2)
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled()
})

it('drains an admitted image read before cleaning a cancelled attachment', async () => {
  originalSize = MiB
  selectImage('photo.png', 'image/png')
  const entered = deferred<void>()
  const read = deferred<string>()
  jest.mocked(FileSystem.readAsStringAsync).mockImplementationOnce(() => { entered.resolve(); return read.promise })
  const controller = new AbortController()
  const outcome = pickImage(controller.signal).then(value => value, error => error)
  expect(await Promise.race([entered.promise.then(() => true), outcome.then(() => false)])).toBe(true)

  controller.abort()
  await Promise.resolve()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  read.resolve(originalBase64)

  await expect(outcome).resolves.toMatchObject({ name: 'AbortError' })
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(originalUri, { idempotent: true })
})
