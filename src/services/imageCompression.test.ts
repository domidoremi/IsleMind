import { Image } from 'react-native'
import * as FileSystem from 'expo-file-system/legacy'
import * as ImageManipulator from 'expo-image-manipulator'
import { compressImage, smartCompressImage } from './imageCompression'

jest.mock('expo-image-manipulator', () => ({ manipulateAsync: jest.fn(), SaveFormat: { JPEG: 'jpeg' } }))
jest.mock('expo-file-system/legacy', () => ({ getInfoAsync: jest.fn(), deleteAsync: jest.fn() }))

const MiB = 1024 * 1024
const sourceUri = 'file:///cache/source.png'
const outputUri = 'file:///cache/compressed.jpg'
const manipulate = jest.mocked(ImageManipulator.manipulateAsync)
let sourceWidth: number
let sourceHeight: number
let sourceBytes: number

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  sourceWidth = 4000
  sourceHeight = 3000
  sourceBytes = 6 * MiB
  jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
    queueMicrotask(() => success(sourceWidth, sourceHeight))
  })
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async uri => ({
    exists: true, uri, isDirectory: false, modificationTime: 1, size: uri === sourceUri ? sourceBytes : MiB,
  }))
  manipulate.mockReset().mockResolvedValue({ uri: outputUri, width: 1920, height: 1440 })
  jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined)
})
afterEach(() => jest.restoreAllMocks())

it.each([
  { shape: 'landscape', width: 4000, height: 3000, targetWidth: 1920, targetHeight: 1440 },
  { shape: 'portrait', width: 3000, height: 4000, targetWidth: 1440, targetHeight: 1920 },
  { shape: 'square', width: 3000, height: 3000, targetWidth: 1920, targetHeight: 1920 },
  { shape: 'panorama', width: 4000, height: 1000, targetWidth: 1920, targetHeight: 480 },
  { shape: 'one-pixel-wide', width: 1, height: 4000, targetWidth: 1, targetHeight: 1920 },
])('keeps $shape proportions within the compression bounds', async ({ width, height, targetWidth, targetHeight }) => {
  sourceWidth = width
  sourceHeight = height
  await expect(compressImage(sourceUri)).resolves.toMatchObject({ uri: outputUri, mimeType: 'image/jpeg' })
  expect(manipulate).toHaveBeenCalledWith(sourceUri,
    [{ resize: { width: targetWidth, height: targetHeight } }],
    { compress: 0.8, format: 'jpeg' })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each([
  { width: 1000, height: 4000, maxWidth: 1920, maxHeight: 1080, targetWidth: 270, targetHeight: 1080 },
  { width: 4000, height: 2000, maxWidth: 800, maxHeight: 1600, targetWidth: 800, targetHeight: 400 },
])('fits $width by $height into $maxWidth by $maxHeight without stretching', async ({ width, height, maxWidth, maxHeight, targetWidth, targetHeight }) => {
  sourceWidth = width
  sourceHeight = height
  await compressImage(sourceUri, { maxWidth, maxHeight })
  expect(manipulate).toHaveBeenCalledWith(sourceUri,
    [{ resize: { width: targetWidth, height: targetHeight } }], expect.any(Object))
})

it.each([
  { width: 800, height: 600 },
  { width: 1920, height: 1440 },
])('still transcodes a byte-heavy $width by $height image without enlarging it', async ({ width, height }) => {
  sourceWidth = width
  sourceHeight = height
  await expect(compressImage(sourceUri)).resolves.toMatchObject({ uri: outputUri, mimeType: 'image/jpeg' })
  expect(manipulate).toHaveBeenCalledWith(sourceUri, [], { compress: 0.8, format: 'jpeg' })
})

it('preserves the smart compression tier while keeping the original aspect ratio', async () => {
  await smartCompressImage(sourceUri)
  expect(manipulate).toHaveBeenCalledWith(sourceUri,
    [{ resize: { width: 1600, height: 1200 } }], { compress: 0.7, format: 'jpeg' })
})

it('skips dimension lookup and transformation below the byte threshold', async () => {
  sourceBytes = MiB
  await expect(compressImage(sourceUri)).resolves.toEqual({
    uri: sourceUri, originalSize: MiB, compressedSize: MiB, compressionRatio: 1, savings: 0,
  })
  expect(Image.getSize).not.toHaveBeenCalled()
  expect(manipulate).not.toHaveBeenCalled()
})

it.each([
  { output: 'larger than the source', size: 7 * MiB },
  { output: 'the same size as the source', size: 6 * MiB },
  { output: 'empty', size: 0 },
  { output: 'missing', size: undefined },
])('keeps the source format and removes an output that is $output', async ({ size }) => {
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async uri => uri === sourceUri
    ? { exists: true, uri, isDirectory: false, modificationTime: 1, size: sourceBytes }
    : size === undefined ? { exists: false, uri, isDirectory: false }
      : { exists: true, uri, isDirectory: false, modificationTime: 1, size })

  await expect(compressImage(sourceUri)).resolves.toEqual({
    uri: sourceUri, originalSize: sourceBytes, compressedSize: sourceBytes, compressionRatio: 1, savings: 0,
  })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(outputUri, { idempotent: true })
})

it('never deletes the source if transformation returns the original URI', async () => {
  manipulate.mockResolvedValueOnce({ uri: sourceUri, width: 1920, height: 1440 })
  await expect(compressImage(sourceUri)).resolves.toEqual({
    uri: sourceUri, originalSize: sourceBytes, compressedSize: sourceBytes, compressionRatio: 1, savings: 0,
  })
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('preserves the original format when image dimensions cannot be decoded', async () => {
  const failure = new Error('Image dimension lookup failed')
  jest.mocked(Image.getSize).mockImplementationOnce((_uri, _success, onFailure) => onFailure?.(failure))
  await expect(compressImage(sourceUri)).resolves.toEqual({
    uri: sourceUri, originalSize: sourceBytes, compressedSize: sourceBytes, compressionRatio: 1, savings: 0,
  })
  expect(manipulate).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(console.error).toHaveBeenCalledWith('[ImageCompression] Failed:', failure)
})

it.each([false, true])('releases an unusable output and keeps the source when output stat fails (delete failure: %s)', async deleteFails => {
  const failure = new Error('Compressed image stat failed')
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async uri => {
    if (uri === outputUri) throw failure
    return { exists: true, uri, isDirectory: false, modificationTime: 1, size: sourceBytes }
  })
  if (deleteFails) jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('Temporary output removal failed'))
  await expect(compressImage(sourceUri)).resolves.toEqual({
    uri: sourceUri, originalSize: sourceBytes, compressedSize: sourceBytes, compressionRatio: 1, savings: 0,
  })
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(outputUri, { idempotent: true })
  expect(console.error).toHaveBeenCalledWith('[ImageCompression] Failed:', failure)
})
