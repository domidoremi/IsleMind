import type { UsageRecord } from '../contracts'

export const LEGACY_CALL_ID_PREFIX = 'provider-call:'
export const LEGACY_CALL_ORDER_PREFIX = 'provider-call-v1:'
export const CALL_SEQUENCE_WIDTH = 16

/** Timestamps win; stored sequences only recover ties within the same writer process. */
export function compareUsageAttempts(left: UsageRecord, right: UsageRecord): number {
  return left.occurredAt - right.occurredAt || left.completedAt - right.completedAt
    || compareBinaryText(attemptOrderKey(left), attemptOrderKey(right))
    || compareBinaryText(left.id, right.id)
}

function attemptOrderKey({ id, occurredAt }: UsageRecord): string {
  if (!id.startsWith(LEGACY_CALL_ID_PREFIX)) return id
  const fields = /^([^\0]*):(0|[1-9][0-9]*):(0|[1-9][0-9]{0,15})$/u.exec(id.slice(LEGACY_CALL_ID_PREFIX.length))
  if (!fields || fields[2] !== String(occurredAt) || Number(fields[3]) >= Number.MAX_SAFE_INTEGER) return id
  return `${LEGACY_CALL_ORDER_PREFIX}${fields[3]!.padStart(CALL_SEQUENCE_WIDTH, '0')}`
}

// SQLite BINARY collation compares UTF-8 bytes; for Unicode text this is code point order.
function compareBinaryText(left: string, right: string): number {
  for (let index = 0; index < Math.min(left.length, right.length);) {
    const leftPoint = left.codePointAt(index)!
    const rightPoint = right.codePointAt(index)!
    if (leftPoint !== rightPoint) return leftPoint - rightPoint
    index += leftPoint > 0xffff ? 2 : 1
  }
  return left.length - right.length
}
