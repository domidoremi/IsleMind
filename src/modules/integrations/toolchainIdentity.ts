import { measureJsonCharacters, sha256Hex } from '@/core'

/** Exact bounded identity for persisted execution and authorization decisions. */
export function stableIdentityDigest(input: unknown): string {
  measureJsonCharacters(input)
  return `sha256:${sha256Hex(stableIdentityString(input))}`
}

/** Compact legacy/catalog identity. Do not use it to authorize or deduplicate effects. */
export function stableIdentityHash(input: unknown): string {
  const text = stableIdentityString(input)
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash.toString(36)
}

export function stableIdentityString(input: unknown): string {
  if (input === null || input === undefined) return 'null'
  if (Array.isArray(input)) return `[${input.map(stableIdentityString).join(',')}]`
  if (typeof input === 'object') {
    const record = input as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableIdentityString(record[key])}`)
      .join(',')}}`
  }
  if (typeof input === 'number') return Number.isFinite(input) ? input.toString() : '0'
  if (typeof input === 'boolean') return input ? 'true' : 'false'
  return JSON.stringify(String(input))
}
