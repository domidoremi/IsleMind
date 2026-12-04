import {
  decideDesktopCommandLookup,
  planDesktopCommandRecovery,
} from './remoteCommandRecoveryPolicy'
import {
  parseDesktopCommandLookupResult,
  parseDesktopCommandOutboxReference,
} from '../contracts'

it.each(['prepared', 'unknown', 'accepted', 'running', 'awaiting-approval'] as const)(
  'queries the existing command ID after recovery from %s without replaying its payload',
  status => {
    expect(planDesktopCommandRecovery({ commandId: 'cmd-123', status })).toEqual({
      kind: 'query-status', commandId: 'cmd-123', payloadReplay: 'forbidden',
    })
  },
)

it.each(['succeeded', 'failed', 'cancelled', 'rejected'] as const)(
  'retains terminal command status %s without dispatching it again',
  status => {
    expect(planDesktopCommandRecovery({ commandId: 'cmd-123', status })).toEqual({
      kind: 'retain-terminal', commandId: 'cmd-123', status,
    })
  },
)

it('rejects malformed or extended persisted recovery references', () => {
  expect(parseDesktopCommandOutboxReference({ commandId: ' cmd-123', status: 'unknown' })).toBeUndefined()
  expect(parseDesktopCommandOutboxReference({ commandId: 'cmd-123', status: 'prepared', payload: 'secret' })).toBeUndefined()
  expect(planDesktopCommandRecovery({ commandId: 'cmd-123', status: 'sending' })).toBeUndefined()
})

it('validates Bridge lookup variants and rejects ambiguous status fields', () => {
  expect(parseDesktopCommandLookupResult({ kind: 'found', commandId: 'cmd-123', status: 'accepted' }))
    .toEqual({ kind: 'found', commandId: 'cmd-123', status: 'accepted' })
  expect(parseDesktopCommandLookupResult({ kind: 'found', commandId: 'cmd-123' })).toBeUndefined()
  expect(parseDesktopCommandLookupResult({ kind: 'not-found', commandId: 'cmd-123', status: 'accepted' })).toBeUndefined()
  expect(parseDesktopCommandLookupResult({ kind: 'unavailable', commandId: 'cmd-123', debug: 'private' })).toBeUndefined()
})

it('requires user review when the Bridge has no receipt or reports an unknown outcome', () => {
  expect(decideDesktopCommandLookup('cmd-123', { kind: 'not-found', commandId: 'cmd-123' }))
    .toEqual({ kind: 'require-user-review', reason: 'bridge-has-no-record' })
  expect(decideDesktopCommandLookup('cmd-123', { kind: 'found', commandId: 'cmd-123', status: 'unknown' }))
    .toEqual({ kind: 'require-user-review', reason: 'result-unknown' })
})

it('retries only the status query when Bridge is unavailable and ignores stale replies', () => {
  expect(decideDesktopCommandLookup('cmd-123', { kind: 'unavailable', commandId: 'cmd-123' }))
    .toEqual({ kind: 'retry-status-query' })
  expect(decideDesktopCommandLookup('cmd-123', { kind: 'found', commandId: 'cmd-old', status: 'succeeded' }))
    .toEqual({ kind: 'ignore-stale-response' })
  expect(decideDesktopCommandLookup(null, { kind: 'found', commandId: 'cmd-123', status: 'succeeded' }))
    .toEqual({ kind: 'ignore-stale-response' })
})

it.each(['accepted', 'running', 'awaiting-approval', 'succeeded', 'failed', 'cancelled', 'rejected'] as const)(
  'projects a verified Bridge status %s without creating a dispatch decision',
  status => {
    expect(decideDesktopCommandLookup('cmd-123', { kind: 'found', commandId: 'cmd-123', status }))
      .toEqual({ kind: 'show-status', status })
  },
)
