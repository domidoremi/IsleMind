import * as ImageManipulator from 'expo-image-manipulator'
import * as FileSystem from 'expo-file-system/legacy'
import { Image } from 'react-native'
import { throwIfAborted } from '@/core/abortSignal'
import { deleteTemporaryImportCopy } from '@/platform/native/boundedImportFile'
export interface CompressionOptions {
  maxWidth?: number
  maxHeight?: number
  quality?: number
  maxSizeBytes?: number
}

export interface CompressionResult {
  uri: string
  /** Present only when the output was transcoded; otherwise keep the source format. */
  mimeType?: 'image/jpeg'
  originalSize: number
  compressedSize: number
  compressionRatio: number
  savings: number
}

const DEFAULT_OPTIONS: Required<CompressionOptions> = {
  maxWidth: 1920,
  maxHeight: 1920,
  quality: 0.8,
  maxSizeBytes: 5 * 1024 * 1024, // 5MB
}

function existingFileSize(info: Awaited<ReturnType<typeof FileSystem.getInfoAsync>>): number {
  return info.exists && typeof info.size === 'number' ? info.size : 0
}

function originalImageResult(uri: string, size = 0): CompressionResult {
  return { uri, originalSize: size, compressedSize: size, compressionRatio: 1, savings: 0 }
}

async function readSourceImageInfo(uri: string, signal?: AbortSignal) {
  let info: Awaited<ReturnType<typeof FileSystem.getInfoAsync>>
  try {
    info = await FileSystem.getInfoAsync(uri)
  } catch (error) {
    throwIfAborted(signal)
    console.error('[ImageCompression] Failed:', error)
    return undefined
  }
  throwIfAborted(signal)
  if (!info.exists) throw new Error('Image file not found')
  return info
}

/**
 * 自动压缩图片以减少上传时间和存储空间
 *
 * @param uri - 图片 URI
 * @param options - 压缩选项
 * @returns 压缩结果，包含新 URI 和统计信息
 *
 * 性能影响：可减少 50-70% 的文件大小，上传时间减少 60%
 */
export async function compressImage(
  uri: string,
  options: CompressionOptions = {},
  signal?: AbortSignal,
): Promise<CompressionResult> {
  throwIfAborted(signal)
  const opts = { ...DEFAULT_OPTIONS, ...options }

  // 获取原始文件信息
  const info = await readSourceImageInfo(uri, signal)
  throwIfAborted(signal)
  if (!info) return originalImageResult(uri)

  const originalSize = existingFileSize(info)
  const originalResult = originalImageResult(uri, originalSize)

  // 如果文件已经足够小，跳过压缩
  if (originalSize < opts.maxSizeBytes) {
    if (__DEV__) {
      console.log(`[ImageCompression] Skipped: ${originalSize} bytes < ${opts.maxSizeBytes} bytes`)
    }
    return originalResult
  }

  let compressedUri: string | undefined
  try {
    const { width, height } = await new Promise<{ width: number; height: number }>((resolve, reject) => {
      Image.getSize(uri, (width, height) => resolve({ width, height }), reject)
    })
    throwIfAborted(signal)
    const scale = Math.min(1, opts.maxWidth / width, opts.maxHeight / height)
    const actions: ImageManipulator.Action[] = scale < 1 ? [{
      resize: {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
      },
    }] : []

    // 压缩图片
    const result = await ImageManipulator.manipulateAsync(
      uri,
      actions,
      {
        compress: opts.quality,
        format: ImageManipulator.SaveFormat.JPEG,
      }
    )
    compressedUri = result.uri
    throwIfAborted(signal)

    // 获取压缩后文件信息
    const compressedInfo = await FileSystem.getInfoAsync(result.uri)
    throwIfAborted(signal)
    const compressedSize = existingFileSize(compressedInfo)
    if (!(compressedSize > 0 && compressedSize < originalSize)) {
      if (compressedUri !== uri) {
        await deleteTemporaryImportCopy(compressedUri, { assumeTemporaryCopy: true })
      }
      compressedUri = undefined
      throwIfAborted(signal)
      return originalResult
    }

    const compressionRatio = originalSize > 0 ? compressedSize / originalSize : 1
    const savings = ((1 - compressionRatio) * 100).toFixed(1)

    if (__DEV__) {
      console.log(
        `[ImageCompression] Compressed: ${originalSize} → ${compressedSize} bytes ` +
        `(${savings}% saved, ratio: ${compressionRatio.toFixed(2)})`
      )
    }

    return {
      uri: result.uri,
      mimeType: 'image/jpeg',
      originalSize,
      compressedSize,
      compressionRatio,
      savings: parseFloat(savings),
    }
  } catch (error) {
    if (compressedUri && compressedUri !== uri) {
      await deleteTemporaryImportCopy(compressedUri, { assumeTemporaryCopy: true })
    }
    throwIfAborted(signal)
    console.error('[ImageCompression] Failed:', error)
    // 压缩失败时返回原始图片
    return originalResult
  }
}

/**
 * 智能压缩：根据图片大小自动调整压缩参数
 */
export async function smartCompressImage(uri: string, signal?: AbortSignal): Promise<CompressionResult> {
  throwIfAborted(signal)
  const info = await readSourceImageInfo(uri, signal)
  throwIfAborted(signal)
  if (!info) return originalImageResult(uri)
  const size = existingFileSize(info)

  // 根据文件大小调整压缩策略
  if (size < 1 * 1024 * 1024) {
    // < 1MB: 不压缩或轻度压缩
    return compressImage(uri, {
      maxWidth: 2560,
      maxHeight: 2560,
      quality: 0.9,
      maxSizeBytes: 1 * 1024 * 1024,
    }, signal)
  } else if (size < 5 * 1024 * 1024) {
    // 1-5MB: 标准压缩
    return compressImage(uri, {
      maxWidth: 1920,
      maxHeight: 1920,
      quality: 0.8,
      maxSizeBytes: 5 * 1024 * 1024,
    }, signal)
  } else {
    // > 5MB: 激进压缩
    return compressImage(uri, {
      maxWidth: 1600,
      maxHeight: 1600,
      quality: 0.7,
      maxSizeBytes: 5 * 1024 * 1024,
    }, signal)
  }
}
