import { stripPrivateProtocolText } from './privateProtocolText'

export type ProcessTraceType = 'reasoning' | 'tool' | 'retrieval' | 'search' | 'memory' | 'knowledge' | 'system'
export type ProcessTraceStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped' | 'cancelled'

export interface ProcessTrace {
  id: string
  type: ProcessTraceType
  title: string
  content?: string
  status: ProcessTraceStatus
  startedAt?: number
  completedAt?: number
  durationMs?: number
  metadata?: Record<string, unknown>
}

export interface ToolContentBlock {
  type: 'text' | 'image' | 'resource'
  text?: string
  mimeType?: string
  uri?: string
  data?: string
  name?: string
}

export function formatToolBlocks(blocks: readonly ToolContentBlock[]): string {
  return blocks.map((block) => {
    if (block.type === 'text') return block.text ?? ''
    if (block.type === 'resource') return [block.uri, block.text].filter(Boolean).join('\n')
    if (block.type === 'image') return block.mimeType ? `[image:${block.mimeType}]` : '[image]'
    return ''
  }).filter(Boolean).join('\n\n')
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:proxy-)?authorization\s*[:=]\s*["']?(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}["']?(?=$|[^A-Za-z0-9._~+/=-])/gi,
  /(api[_-]?key|authorization|bearer|password|secret|token)\s*[:=]\s*["']?[^"'\s,}]+/gi,
  /\b(sk|tp)-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
]

const SAFE_TRACE_TOKEN_METADATA_KEYS = new Set([
  'estimatedtokens',
  'inputtoken',
  'inputtokens',
  'maxtokens',
  'outputtoken',
  'outputtokens',
  'tokencount',
  'tokencounts',
  'tokenbudget',
  'tokenlimit',
])

export function redactSensitiveText(input: string): string {
  return SECRET_PATTERNS.reduce((value, pattern) => value.replace(pattern, '[redacted]'), input)
}

export function containsSensitiveText(input: string): boolean {
  return SECRET_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0
    return pattern.test(input)
  })
}

export function sanitizeTraceMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!metadata) return undefined
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(metadata)) {
    safe[key] = isSensitiveTraceMetadataKey(key) ? '[redacted]' : sanitizeTraceMetadataValue(value)
  }
  return safe
}

export function sanitizeTraceMetadataValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return value.map(sanitizeTraceMetadataValue)
  if (value && typeof value === 'object') {
    const safe: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      safe[key] = isSensitiveTraceMetadataKey(key) ? '[redacted]' : sanitizeTraceMetadataValue(child)
    }
    return safe
  }
  return value
}

export function sanitizeProcessTraceForBoundary(trace: ProcessTrace): ProcessTrace {
  return {
    ...trace,
    title: redactSensitiveText(trace.title),
    content: typeof trace.content === 'string' ? redactSensitiveText(trace.content) : undefined,
    metadata: sanitizeTraceMetadata(trace.metadata),
  }
}

export function sanitizeProcessTracesForBoundary(traces: ProcessTrace[] | undefined): ProcessTrace[] | undefined {
  if (!Array.isArray(traces)) return undefined
  return traces.map(sanitizeProcessTraceForBoundary)
}

export function clampTraceText(input: string, limit: number): string {
  const max = Math.max(0, limit)
  if (input.length <= max) return input
  if (max < 32) return input.slice(0, max)
  return `${input.slice(0, Math.max(0, max - 32)).trimEnd()}\n[output truncated]`
}

export function projectProcessTrace(trace: ProcessTrace): ProcessTrace {
  const completedAt = trace.completedAt ?? Date.now()
  const startedAt = trace.startedAt ?? completedAt
  return {
    ...trace,
    title: redactSensitiveText(trace.title),
    content: trace.content
      ? clampTraceText(redactSensitiveText(trace.content), trace.type === 'tool' ? 1600 : 1200)
      : undefined,
    completedAt,
    durationMs: Math.max(0, trace.durationMs ?? completedAt - startedAt),
    metadata: sanitizeTraceMetadata(trace.metadata),
  }
}

export function isSensitiveTraceMetadataKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  if (!normalized || SAFE_TRACE_TOKEN_METADATA_KEYS.has(normalized)) return false
  return normalized.includes('apikey') ||
    normalized.includes('authorization') ||
    normalized.includes('bearer') ||
    normalized.includes('credential') ||
    normalized.includes('password') ||
    normalized.includes('privatekey') ||
    normalized.includes('secret') ||
    normalized === 'token' ||
    normalized.endsWith('token')
}

/** Bounded user-visible summaries; excludes private protocol blocks and credentials. */
export function sanitizeTraceDisplayText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  let text = stripPrivateProtocolText(value).trim()
  // Tool arguments/results commonly contain JSON. Redact structural secret
  // keys as well as plain-text credentials before exposing or truncating them.
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') text = JSON.stringify(sanitizeTraceMetadataValue(parsed))
  } catch {
    // A log can contain embedded JSON, or the stored trace may already have
    // been truncated mid-value. Keep those quoted credentials private too.
    text = text.replace(/("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*(?:"|$))/g, (match, key: string) => {
      let decodedKey = key
      try { decodedKey = JSON.parse(key) as string } catch { /* malformed log text, not JSON */ }
      return isSensitiveTraceMetadataKey(decodedKey) ? `${key}:"[redacted]"` : match
    })
  }
  return clampTraceText(redactSensitiveText(text), limit)
}
