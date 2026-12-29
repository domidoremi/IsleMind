type ImportRetry = () => Promise<void>

// The application owner lives in the lazy module. Until it loads, only the
// hydrated root can offer a retry to a task page that loaded independently.
let pending: ImportRetry | undefined

export function getAgentTaskScheduleImportRetry() { return pending }

export function offerAgentTaskScheduleImportRetry(retry: ImportRetry) {
  pending = retry
  return () => { if (pending === retry) pending = undefined }
}
