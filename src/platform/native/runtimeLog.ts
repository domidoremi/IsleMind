import AsyncStorage from '@react-native-async-storage/async-storage'
import * as FileSystem from 'expo-file-system/legacy'
import type { Settings } from '@/types/settingsContracts'

const SCHEMA = 'islemind.runtime-log.v1'
const DEFAULT_MAX_BYTES = 1048576
const LOG_FILE_NAME = 'islemind-runtime.jsonl'
const REDACTED = '[redacted]'
const MAX_STRING_LENGTH = 160
const MAX_URL_STRING_LENGTH = 2048
const SENSITIVE_QUERY_PARAM_PATTERN = /([?&]([^=&#\s]+)=)([^&#\s]+)/gi
const SENSITIVE_ASSIGNMENT_PATTERN = /((?:^|[\s,;])(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|token|password|credential)\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})/gi
const SETTINGS_STORAGE_KEY = '@islemind/settings'
let runtimeLogMutationChain: Promise<unknown> = Promise.resolve()
// Track when a stored settings read began without adding fields to the caller's options.
const settingsReadEpoch = new WeakMap<RuntimeLogOptions, number>()
let requestedClearEpoch = 0
let successfulClearEpoch = 0

export type RuntimeLogEvent =
  | 'upstream.request'
  | 'upstream.response'
  | 'upstream.error'
  | 'upstream.retry'
  | 'circuit.breaker'
  | 'transport.fallback'
  | 'session.lease'
  | 'session.affinity'
  | 'compact.request'
  | 'compact.usage'
  | 'payload.rule'
  | 'provider.compatibility'
  | 'provider.conformance'
  | 'route.decision'
  | 'route.snapshot'
  | 'fallback.decision'
  | 'request.rectification'
  | 'access.policy'
  | 'proxy.policy'
  | 'app.update'
  | 'mcp.operation'
  | 'context.operation'
  | 'storage.operation'
  | 'render.error'
  | 'android.operation.audit'

export type RuntimeLogLevel = 'debug' | 'info' | 'warning' | 'error'

export interface RuntimeLogOptions {
  enabled?: boolean
  maxBytes?: number
}

export interface RuntimeLogEntry {
  schema: typeof SCHEMA
  ts: string
  event: RuntimeLogEvent
  level: RuntimeLogLevel
  [key: string]: unknown
}

export interface RuntimeLogInfo {
  path: string
  exists: boolean
  size: number
  unavailable?: true
}

export async function readStoredRuntimeLogOptions(): Promise<RuntimeLogOptions> {
  const epoch = requestedClearEpoch
  try {
    const raw = await AsyncStorage.getItem(SETTINGS_STORAGE_KEY)
    if (!raw) return { enabled: false }
    const settings = JSON.parse(raw) as Partial<Settings>
    const options: RuntimeLogOptions = {
      enabled: settings.runtimeLogEnabled === true,
      maxBytes: typeof settings.runtimeLogMaxBytes === 'number' ? settings.runtimeLogMaxBytes : undefined,
    }
    settingsReadEpoch.set(options, epoch)
    return options
  } catch {
    return { enabled: false }
  }
}

export function getRuntimeLogPath(): string {
  return `${FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? ''}${LOG_FILE_NAME}`
}

export async function getRuntimeLogInfo(): Promise<RuntimeLogInfo> {
  const path = getRuntimeLogPath()
  // The Web file system shim has neither a document directory nor a cache directory.
  if (!FileSystem.documentDirectory && !FileSystem.cacheDirectory) return { path, exists: false, size: 0 }
  try {
    const info = await FileSystem.getInfoAsync(path)
    if (info.isDirectory) throw new Error('Runtime log path is a directory')
    return {
      path,
      exists: info.exists,
      size: info.exists && 'size' in info && typeof info.size === 'number' ? info.size : 0,
    }
  } catch {
    return { path, exists: false, size: 0, unavailable: true }
  }
}

export async function readRuntimeLogText(maxBytes = 12000, options?: { throwOnError?: boolean }): Promise<string> {
  if (!FileSystem.documentDirectory && !FileSystem.cacheDirectory) return ''
  const path = getRuntimeLogPath()
  const normalizedMax = normalizeMaxBytes(maxBytes)
  try {
    const info = await FileSystem.getInfoAsync(path)
    if (!info.exists) return ''
    if (info.isDirectory) throw new Error('Runtime log path is a directory')
    const size = 'size' in info && typeof info.size === 'number' ? info.size : 0
    if (size <= 0) return ''
    const text = await readRuntimeLogTail(path, size, normalizedMax)
    if (options?.throwOnError && size > normalizedMax && !text) throw new Error('No complete runtime log entry in the requested range')
    return text
  } catch (error) {
    if (options?.throwOnError) throw error
    return ''
  }
}

export async function clearRuntimeLog(): Promise<void> {
  const path = getRuntimeLogPath()
  const epoch = ++requestedClearEpoch
  await enqueueRuntimeLogMutation(async () => {
    const info = await FileSystem.getInfoAsync(path)
    if (info.exists) await FileSystem.deleteAsync(path, { idempotent: true })
    successfulClearEpoch = epoch
  })
}

export async function appendRuntimeLog(event: RuntimeLogEvent, data: Record<string, unknown>, options: RuntimeLogOptions = {}): Promise<void> {
  if (!options.enabled) return
  const root = FileSystem.documentDirectory ?? FileSystem.cacheDirectory
  if (!root) return
  const uri = `${root}${LOG_FILE_NAME}`
  const maxBytes = normalizeMaxBytes(options.maxBytes)
  const redactedData = redactRuntimeLogRecord(data)
  const entry: RuntimeLogEntry = {
    ...redactedData,
    schema: SCHEMA,
    ts: new Date().toISOString(),
    event,
    level: resolveRuntimeLogLevel(event, redactedData),
  }
  try {
    await enqueueRuntimeLogMutation(async () => {
      // A clear ahead of us may still fail; decide only after it settles.
      const epoch = settingsReadEpoch.get(options)
      if (epoch !== undefined && epoch < successfulClearEpoch) return
      const line = `${JSON.stringify(entry)}\n`
      const boundedLine = utf8ByteLength(line) <= maxBytes
        ? line
        : `${JSON.stringify({ schema: SCHEMA, ts: entry.ts, event, level: entry.level, truncated: true })}\n`
      await writeRuntimeLogLine(uri, boundedLine, maxBytes)
    })
  } catch {
    // Logging must not change the chat request result.
  }
}

export function resolveRuntimeLogLevel(
  event: RuntimeLogEvent,
  data: Readonly<Record<string, unknown>> = {},
): RuntimeLogLevel {
  if (event === 'upstream.error' || event === 'render.error') return 'error'
  if (event === 'upstream.response') {
    const status = typeof data.statusCode === 'number'
      ? data.statusCode
      : typeof data.status === 'number'
        ? data.status
        : undefined
    if (status !== undefined && status >= 500) return 'error'
    if (status !== undefined && status >= 400) return 'warning'
    return 'info'
  }
  if (
    event === 'upstream.retry' ||
    event === 'circuit.breaker' ||
    event === 'transport.fallback' ||
    event === 'fallback.decision' ||
    event === 'request.rectification'
  ) return 'warning'
  if (
    event === 'upstream.request' ||
    event === 'payload.rule' ||
    event === 'provider.compatibility' ||
    event === 'provider.conformance' ||
    event === 'route.snapshot' ||
    event === 'session.lease' ||
    event === 'session.affinity'
  ) return 'debug'
  return 'info'
}

export function redactRuntimeLogValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactRuntimeLogValue)
  if (!value || typeof value !== 'object') {
    return typeof value === 'string' ? redactString(value) : value
  }
  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      output[key] = REDACTED
      continue
    }
    if (isPayloadBodyKey(key)) {
      output[key] = summarizePayloadBody(item)
      continue
    }
    output[key] = redactRuntimeLogValue(item)
  }
  return output
}

function redactRuntimeLogRecord(value: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactRuntimeLogValue(value)
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted) ? redacted as Record<string, unknown> : {}
}

function normalizeMaxBytes(value: number | undefined): number {
  return Number.isFinite(value) && value! > 0 ? Math.max(4096, Math.floor(value!)) : DEFAULT_MAX_BYTES
}

function trimLeadingPartialLine(value: string): string {
  if (!value) return ''
  const newlineIndex = value.indexOf('\n')
  if (newlineIndex < 0) return ''
  return value.slice(newlineIndex + 1)
}

async function readRuntimeLogTail(uri: string, size: number, maxBytes: number): Promise<string> {
  const position = Math.max(0, size - maxBytes)
  // Include the preceding byte to preserve a complete line at the tail boundary.
  const leadingBytes = position > 0 ? 1 : 0
  const text = await FileSystem.readAsStringAsync(uri, {
    // iOS rejects UTF-8 ranges starting within a character; trim bytes first.
    encoding: position > 0 ? FileSystem.EncodingType.Base64 : FileSystem.EncodingType.UTF8,
    position: position - leadingBytes,
    length: maxBytes + leadingBytes,
  })
  if (size > 0 && !text) throw new Error('Runtime log read returned no bytes')
  if (position === 0) return text
  const binary = trimLeadingPartialLine(atob(text))
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  return new TextDecoder('utf-8').decode(bytes)
}

function enqueueRuntimeLogMutation<T>(task: () => Promise<T>): Promise<T> {
  const run = runtimeLogMutationChain.catch(() => undefined).then(task)
  runtimeLogMutationChain = run.then(() => undefined, () => undefined)
  return run
}

async function writeRuntimeLogLine(uri: string, line: string, maxBytes: number): Promise<void> {
  const info = await FileSystem.getInfoAsync(uri)
  const existing = info.exists ? await readRuntimeLogTail(uri, info.size, maxBytes) : ''
  const combined = trimToMaxBytes(`${existing}${line}`, maxBytes)
  await FileSystem.writeAsStringAsync(uri, combined, { encoding: FileSystem.EncodingType.UTF8 })
}

function trimToMaxBytes(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) return value
  const lines = value.split('\n').filter(Boolean)
  const kept: string[] = []
  let size = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = `${lines[index]}\n`
    const lineSize = utf8ByteLength(line)
    if (size + lineSize > maxBytes) break
    size += lineSize
    kept.unshift(line)
  }
  return kept.join('')
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0
    if (codePoint <= 0x7f) bytes += 1
    else if (codePoint <= 0x7ff) bytes += 2
    else if (codePoint <= 0xffff) bytes += 3
    else bytes += 4
  }
  return bytes
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[-_ ]/g, '').toLowerCase()
  if (/^(?:input|output|total|cached|cachedinput|cachecreationinput|cachereadinput|reasoning|estimatedsaved|max|prompt|completion)tokens?$/.test(normalized)) {
    return false
  }
  if (/^(?:input|output|total|cached|reasoning)tokencount$/.test(normalized)) return false
  if (/^credential[-_ ]?group[-_ ]?ids?$/i.test(key)) return false
  return /authorization|api[-_]?key|token|secret|password|credential|bearer/i.test(key)
}

function isPayloadBodyKey(key: string): boolean {
  return /body|payload|prompt|message|content|response|base64|file_data|image_url/i.test(key)
}

function summarizePayloadBody(value: unknown): unknown {
  if (typeof value === 'string') {
    return { redacted: true, length: value.length, keys: parseJsonKeys(value) }
  }
  if (Array.isArray(value)) return { redacted: true, itemCount: value.length }
  if (value && typeof value === 'object') {
    const existingSummary = value as Record<string, unknown>
    if (
      existingSummary.redacted === true &&
      (Array.isArray(existingSummary.keys) || typeof existingSummary.length === 'number' || typeof existingSummary.itemCount === 'number')
    ) {
      return value
    }
    return { redacted: true, keys: Object.keys(existingSummary).sort() }
  }
  return value
}

function parseJsonKeys(value: string): string[] | undefined {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.keys(parsed).sort()
      : undefined
  } catch {
    return undefined
  }
}

function redactSensitiveQueryParams(value: string): string {
  return value.replace(
    SENSITIVE_QUERY_PARAM_PATTERN,
    (match: string, prefix: string, rawKey: string) => (isSensitiveQueryParamKey(rawKey) ? `${prefix}[redacted]` : match)
  )
}

function redactSensitiveAssignments(value: string): string {
  return value.replace(SENSITIVE_ASSIGNMENT_PATTERN, (_match, prefix: string, quote: string) => `${prefix}${quote}[redacted]${quote}`)
}

function redactUrlUserInfo(value: string): string {
  return value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, (_match, scheme: string) => `${scheme}[redacted]@`)
}

function redactString(value: string): string {
  let next = redactUrlUserInfo(redactSensitiveAssignments(redactSensitiveQueryParams(value)))
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}(?=$|[^A-Za-z0-9._~+/=-])/gi, '$1 [redacted]')
    .replace(/\b(Basic)\s+[A-Za-z0-9+/=-]{8,}(?=$|[^A-Za-z0-9+/=-])/gi, '$1 [redacted]')
    .replace(/\b(?:sk|tp)-[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g, REDACTED)
    .replace(/\bAIza[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/\bya29\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
  const maxLength = isLikelyUrl(next) ? MAX_URL_STRING_LENGTH : MAX_STRING_LENGTH
  if (next.length > maxLength) next = `${next.slice(0, maxLength)}...`
  return next
}

function isSensitiveQueryParamKey(key: string): boolean {
  const normalized = key.trim().toLowerCase()
  if (!normalized) return false
  if (normalized === 'key' || normalized === 'token' || normalized === 'sig' || normalized === 'signature') return true
  if (normalized.includes('password') || normalized.includes('secret') || normalized.includes('credential')) return true
  if (normalized.includes('api') && normalized.includes('key')) return true
  if (normalized.includes('access') && normalized.includes('token')) return true
  if (normalized.includes('refresh') && normalized.includes('token')) return true
  if (normalized.startsWith('x-amz-') && (normalized.endsWith('credential') || normalized.endsWith('signature') || normalized.endsWith('security-token'))) return true
  if (normalized.startsWith('x-goog-') && (normalized.endsWith('credential') || normalized.endsWith('signature') || normalized.endsWith('token'))) return true
  return false
}

function isLikelyUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
}
