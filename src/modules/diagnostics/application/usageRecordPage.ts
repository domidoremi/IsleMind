import { UsageRecordRepositoryDataError, type UsageRecord, type UsageRecordPage, type UsageRecordPageRequest } from '../contracts'

export function pageUsageRecords(
  all: readonly UsageRecord[],
  { limit: size = 100, offset = 0 }: UsageRecordPageRequest,
): UsageRecordPage {
  if (!Number.isFinite(size)) throw new UsageRecordRepositoryDataError('Usage page limit is invalid.')
  if (!Number.isSafeInteger(offset) || offset < 0) throw new UsageRecordRepositoryDataError('Usage page offset is invalid.')
  const limit = Math.max(1, Math.min(Math.floor(size), 500))
  const records = all.slice(offset, offset + limit)
  return { records, total: all.length, hasMore: offset + records.length < all.length }
}
