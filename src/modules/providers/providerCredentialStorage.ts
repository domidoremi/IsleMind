import type { SecureKeyValueStoragePort } from '@/core'

export type ProviderCredentialStorageErrorCode =
  | 'invalid_identity'
  | 'read_failed'
  | 'write_failed'
  | 'delete_failed'
  | 'verification_failed'
  | 'rollback_failed'
  | 'legacy_recovery_required'

export type ProviderCredentialStorageScope = 'provider' | 'credential_group' | 'replacement'

export class ProviderCredentialStorageError extends Error {
  readonly code: ProviderCredentialStorageErrorCode
  readonly scope: ProviderCredentialStorageScope

  constructor(code: ProviderCredentialStorageErrorCode, scope: ProviderCredentialStorageScope) {
    super(code === 'legacy_recovery_required'
      ? 'Legacy provider credential migration requires credential re-entry or recovery.'
      : `Provider credential storage ${scope} operation failed.`)
    this.name = 'ProviderCredentialStorageError'
    this.code = code
    this.scope = scope
  }
}

export interface ProviderCredentialInventory {
  readonly providerId: string
  readonly credentialGroupIds?: readonly string[]
}

export interface ProviderCredentialReplacement {
  readonly providerId: string
  readonly credential?: string | null
  readonly credentialGroups?: readonly Readonly<{
    groupId: string
    credential?: string | null
  }>[]
}

export interface ProviderCredentialReplacementInput {
  readonly current: readonly ProviderCredentialInventory[]
  readonly replacement: readonly ProviderCredentialReplacement[]
}

export interface ProviderCredentialReadOptions {
  readonly signal?: AbortSignal
  readonly beforeRead?: () => void
}

export interface ProviderCredentialSnapshot {
  readonly credential: string | null
  readonly credentialGroups: readonly {
    readonly groupId: string
    readonly credential: string | null
  }[]
}

export interface ProviderCredentialMutation {
  readonly providerId: string
  readonly groupId?: string
  readonly credential: string | null
}

export type ProviderCredentialSlot = Pick<ProviderCredentialMutation, 'providerId' | 'groupId'>

export interface ProviderCredentialMutationOptions {
  signal?: AbortSignal
  beforeMutation?: () => void
  /** Commit related metadata while rollback and the mutation fence still apply. */
  commitMetadata?: () => void | Promise<void>
}

export interface ProviderCredentialStorage {
  /** One-time upgrade of the persisted pre-import inventory; reads never fall back to legacy keys. */
  migrateLegacyCredentials(
    inventory: readonly ProviderCredentialInventory[],
    reservedLegacyKeys: readonly string[],
    readLegacyRecoverySources?: () => Promise<readonly ProviderCredentialSlot[]>,
  ): Promise<void>
  getProviderCredential(providerId: string): Promise<string | null>
  getProviderCredentials(providerId: string, credentialGroupIds: readonly string[], options?: ProviderCredentialReadOptions): Promise<ProviderCredentialSnapshot>
  setProviderCredential(providerId: string, credential: string): Promise<void>
  deleteProviderCredential(providerId: string): Promise<void>
  getCredentialGroupCredential(providerId: string, groupId: string): Promise<string | null>
  setCredentialGroupCredential(providerId: string, groupId: string, credential: string): Promise<void>
  deleteCredentialGroupCredential(providerId: string, groupId: string): Promise<void>
  applyMutations(mutations: readonly ProviderCredentialMutation[], options?: ProviderCredentialMutationOptions): Promise<void>
  replaceCredentials(input: ProviderCredentialReplacementInput): Promise<void>
  runIfCredentialCurrent(slot: ProviderCredentialSlot, expected: string, work: () => Promise<void>): Promise<void>
}

export interface ProviderCredentialMutationLifecycle {
  /** Secret-free fence around the existing verified/rollback-capable mutation. */
  withMutation(providerIds: readonly string[], mutate: () => Promise<void>, changed: readonly ProviderCredentialSlot[]): Promise<void>
}

export function providerCredentialStorageKey(providerId: string): string {
  return `islemind.credentials.v2.provider.${credentialIdentitySegment(providerId, 'provider')}`
}

export function providerCredentialGroupStorageKey(providerId: string, groupId: string): string {
  return `islemind.credentials.v2.group.${credentialIdentitySegment(providerId, 'provider')}.${credentialIdentitySegment(groupId, 'credential_group')}`
}

const LEGACY_MIGRATION_KEY = 'islemind.credentials.v2.migration'

/**
 * Owns stable provider key identities, verified effects, and rollback of a
 * portable-import credential replacement. No error includes a key or secret.
 */
export function createProviderCredentialStorage(
  storage: SecureKeyValueStoragePort,
  lifecycle?: ProviderCredentialMutationLifecycle,
): ProviderCredentialStorage {
  let operationQueue: Promise<void> = Promise.resolve()

  function enqueue<Value>(operation: () => Promise<Value>): Promise<Value> {
    const result = operationQueue.then(operation, operation)
    operationQueue = result.then(() => undefined, () => undefined)
    return result
  }

  async function readKey(key: string, scope: ProviderCredentialStorageScope): Promise<string | null> {
    try {
      return await storage.getItem(key)
    } catch (error) {
      throw projectStorageError(error, scope, 'read_failed')
    }
  }

  async function setKey(key: string, value: string, scope: ProviderCredentialStorageScope): Promise<void> {
    if (!value) throw new ProviderCredentialStorageError('write_failed', scope)
    try {
      await storage.setItem(key, value)
    } catch (error) {
      throw projectStorageError(error, scope, 'write_failed')
    }
  }

  async function deleteKey(key: string, scope: ProviderCredentialStorageScope): Promise<void> {
    try {
      await storage.removeItem(key)
    } catch (error) {
      throw projectStorageError(error, scope, 'delete_failed')
    }
  }

  async function applyTarget(target: ReadonlyMap<string, ProviderCredentialMutation>, options: ProviderCredentialMutationOptions = {}): Promise<void> {
    const check = () => {
      if (options.signal?.aborted) {
        if (options.signal.reason !== undefined) throw options.signal.reason
        throw Object.assign(new Error('Provider credential operation cancelled'), { name: 'AbortError' })
      }
      options.beforeMutation?.()
    }
    check()
    const keys = [...target.keys()].sort()
    const before = new Map<string, string | null>()
    for (const key of keys) before.set(key, await readKey(key, 'replacement'))

    const mutate = async () => {
      check()
      let committing = false
      try {
        for (const key of keys) {
          const value = target.get(key)!.credential
          if (value === null) await deleteKey(key, 'replacement')
          else await setKey(key, value, 'replacement')
        }
        if (options.commitMetadata) {
          committing = true
          check()
          const commit = options.commitMetadata()
          if (commit) await commit
        }
      } catch (error) {
        let rollbackFailed = false
        for (const key of [...keys].reverse()) {
          try {
            const value = before.get(key) ?? null
            if (value === null) await deleteKey(key, 'replacement')
            else await setKey(key, value, 'replacement')
          } catch {
            rollbackFailed = true
          }
        }
        if (rollbackFailed) throw new ProviderCredentialStorageError('rollback_failed', 'replacement')
        if (committing || error instanceof ProviderCredentialStorageError) throw error
        throw new ProviderCredentialStorageError('write_failed', 'replacement')
      }
    }
    // Comparing values here only detects a secure-storage mutation. It never
    // attributes an execution or discloses a credential/fingerprint to the fence.
    const changed = keys.flatMap(key => {
      const { providerId, groupId, credential } = target.get(key)!
      return before.get(key) !== credential ? [{ providerId, groupId }] : []
    })
    if (lifecycle && changed.length) {
      await lifecycle.withMutation([...new Set(changed.map(slot => slot.providerId))], mutate, changed)
    } else await mutate()
  }

  async function mutateOne(slot: ProviderCredentialSlot, key: string, value: string | null, scope: ProviderCredentialStorageScope) {
    const mutate = () => value === null ? deleteKey(key, scope) : setKey(key, value, scope)
    if (lifecycle && await readKey(key, scope) !== value) await lifecycle.withMutation([slot.providerId], mutate, [slot])
    else await mutate()
  }

  return Object.freeze({
    migrateLegacyCredentials(
      inventory: readonly ProviderCredentialInventory[],
      reservedLegacyKeys: readonly string[],
      readLegacyRecoverySources?: () => Promise<readonly ProviderCredentialSlot[]>,
    ) {
      // Capture before queuing, as for regular credential mutations.
      const slots = inventory.flatMap(({ providerId, credentialGroupIds = [] }) => [
        { providerId }, ...credentialGroupIds.map(groupId => ({ providerId, groupId })),
      ])
      const reserved = new Set(reservedLegacyKeys)
      const candidates = slots.map((slot: ProviderCredentialSlot) => ({
        slot,
        key: slot.groupId === undefined ? providerCredentialStorageKey(slot.providerId)
          : providerCredentialGroupStorageKey(slot.providerId, slot.groupId),
        legacyKey: legacyCredentialStorageKey(slot),
      }))
      const counts = new Map<string, number>()
      for (const { legacyKey } of candidates) counts.set(legacyKey, (counts.get(legacyKey) ?? 0) + 1)
      return enqueue(async () => {
        if (await readKey(LEGACY_MIGRATION_KEY, 'replacement') === 'complete') return
        const owned = new Set(candidates.map(candidate => candidate.key))
        // Old recovery sidecars may already contain a value copied through a
        // colliding legacy key. Validate every source before creating any v2 key.
        for (const slot of await readLegacyRecoverySources?.() ?? []) {
          const key = slot.groupId === undefined ? providerCredentialStorageKey(slot.providerId)
            : providerCredentialGroupStorageKey(slot.providerId, slot.groupId)
          const legacyKey = legacyCredentialStorageKey(slot)
          if (!owned.has(key) || reserved.has(legacyKey) || counts.get(legacyKey) !== 1
            || !isUnambiguousLegacyIdentity(slot)) {
            throw new ProviderCredentialStorageError('legacy_recovery_required', 'replacement')
          }
        }
        for (const { slot, key, legacyKey } of candidates) {
          // Lossy IDs and shared/reserved keys have no provable owner. Preserve
          // them for recovery; the connection needs an explicitly entered key.
          if (reserved.has(legacyKey) || counts.get(legacyKey) !== 1
            || !isUnambiguousLegacyIdentity(slot)) continue
          const source = await readKey(legacyKey, 'replacement')
          if (source === null) continue
          let current = await readKey(key, 'replacement')
          if (current === null) {
            try {
              await setKey(key, source, 'replacement')
              current = await readKey(key, 'replacement')
              if (current !== source) throw new ProviderCredentialStorageError('verification_failed', 'replacement')
            } catch (error) {
              // The old value remains authoritative until the copy is verified.
              try { await deleteKey(key, 'replacement') }
              catch { throw new ProviderCredentialStorageError('rollback_failed', 'replacement') }
              throw error
            }
          }
          // A later explicit v2 write wins; never replace it with an old value.
          if (current !== source) continue
          await deleteKey(legacyKey, 'replacement')
          if (await readKey(legacyKey, 'replacement') !== null) {
            throw new ProviderCredentialStorageError('verification_failed', 'replacement')
          }
        }
        await setKey(LEGACY_MIGRATION_KEY, 'complete', 'replacement')
        if (await readKey(LEGACY_MIGRATION_KEY, 'replacement') !== 'complete') {
          throw new ProviderCredentialStorageError('verification_failed', 'replacement')
        }
      })
    },
    getProviderCredential(providerId: string) {
      const key = providerCredentialStorageKey(providerId)
      return enqueue(() => readKey(key, 'provider'))
    },
    async getProviderCredentials(providerId: string, credentialGroupIds: readonly string[], options?: ProviderCredentialReadOptions) {
      const key = providerCredentialStorageKey(providerId)
      if (!Array.isArray(credentialGroupIds)) {
        throw new ProviderCredentialStorageError('invalid_identity', 'credential_group')
      }
      const groups = Array.from(credentialGroupIds, groupId => ({
        groupId, key: providerCredentialGroupStorageKey(providerId, groupId),
      }))
      const captured = { signal: options?.signal, beforeRead: options?.beforeRead }
      const check = () => {
        if (captured.signal?.aborted) {
          if (captured.signal.reason !== undefined) throw captured.signal.reason
          throw Object.assign(new Error('Provider credential operation cancelled'), { name: 'AbortError' })
        }
        captured.beforeRead?.()
      }
      // Independently queued mutations cannot interleave a provider's primary/group reads.
      return enqueue(async () => {
        check()
        const credential = await readKey(key, 'provider')
        check()
        const credentialGroups = []
        for (const group of groups) {
          const value = await readKey(group.key, 'credential_group')
          check()
          credentialGroups.push(Object.freeze({ groupId: group.groupId, credential: value }))
        }
        return Object.freeze({ credential, credentialGroups: Object.freeze(credentialGroups) })
      })
    },
    setProviderCredential(providerId: string, credential: string) {
      const key = providerCredentialStorageKey(providerId)
      return enqueue(() => mutateOne({ providerId }, key, credential, 'provider'))
    },
    deleteProviderCredential(providerId: string) {
      const key = providerCredentialStorageKey(providerId)
      return enqueue(() => mutateOne({ providerId }, key, null, 'provider'))
    },
    getCredentialGroupCredential(providerId: string, groupId: string) {
      const key = providerCredentialGroupStorageKey(providerId, groupId)
      return enqueue(() => readKey(key, 'credential_group'))
    },
    setCredentialGroupCredential(providerId: string, groupId: string, credential: string) {
      const key = providerCredentialGroupStorageKey(providerId, groupId)
      return enqueue(() => mutateOne({ providerId, groupId }, key, credential, 'credential_group'))
    },
    deleteCredentialGroupCredential(providerId: string, groupId: string) {
      const key = providerCredentialGroupStorageKey(providerId, groupId)
      return enqueue(() => mutateOne({ providerId, groupId }, key, null, 'credential_group'))
    },
    async applyMutations(mutations: readonly ProviderCredentialMutation[], options?: ProviderCredentialMutationOptions) {
      const target = buildMutationTarget(mutations)
      const captured = { signal: options?.signal, beforeMutation: options?.beforeMutation, commitMetadata: options?.commitMetadata }
      return enqueue(() => applyTarget(target, captured))
    },
    async replaceCredentials(input: ProviderCredentialReplacementInput) {
      const target = buildReplacementTarget(input)
      return enqueue(() => applyTarget(target))
    },
    runIfCredentialCurrent({ providerId, groupId }: ProviderCredentialSlot, expected: string, work: () => Promise<void>) {
      const key = groupId === undefined ? providerCredentialStorageKey(providerId) : providerCredentialGroupStorageKey(providerId, groupId)
      return enqueue(async () => {
        if ((await readKey(key, groupId === undefined ? 'provider' : 'credential_group'))?.trim() === expected.trim()) await work()
      })
    },
  })
}

function buildMutationTarget(mutations: readonly ProviderCredentialMutation[]): Map<string, ProviderCredentialMutation> {
  if (!Array.isArray(mutations)) {
    throw new ProviderCredentialStorageError('invalid_identity', 'replacement')
  }
  const target = new Map<string, ProviderCredentialMutation>()
  for (const mutation of mutations) {
    if (
      !isPlainRecord(mutation) ||
      typeof mutation.providerId !== 'string' ||
      (mutation.groupId !== undefined && typeof mutation.groupId !== 'string') ||
      (mutation.credential !== null && typeof mutation.credential !== 'string')
    ) {
      throw new ProviderCredentialStorageError('invalid_identity', 'replacement')
    }
    const providerId = mutation.providerId as string
    const groupId = mutation.groupId as string | undefined
    const credential = mutation.credential as string | null
    registerTarget(target, providerId, groupId, normalizeReplacementCredential(credential))
  }
  return target
}

function buildReplacementTarget(input: ProviderCredentialReplacementInput): Map<string, ProviderCredentialMutation> {
  if (!isPlainRecord(input) || !Array.isArray(input.current) || !Array.isArray(input.replacement)) {
    throw new ProviderCredentialStorageError('invalid_identity', 'replacement')
  }
  const target = new Map<string, ProviderCredentialMutation>()
  for (const provider of input.current) {
    registerTarget(target, provider.providerId, undefined, null)
    for (const groupId of provider.credentialGroupIds ?? []) {
      registerTarget(target, provider.providerId, groupId, null)
    }
  }

  for (const provider of input.replacement) {
    registerTarget(target, provider.providerId, undefined, normalizeReplacementCredential(provider.credential))
    for (const group of provider.credentialGroups ?? []) {
      registerTarget(target, provider.providerId, group.groupId, normalizeReplacementCredential(group.credential))
    }
  }
  return target
}

function registerTarget(
  target: Map<string, ProviderCredentialMutation>,
  providerId: string,
  groupId: string | undefined,
  credential: string | null,
): void {
  const key = groupId === undefined ? providerCredentialStorageKey(providerId) : providerCredentialGroupStorageKey(providerId, groupId)
  const previous = target.get(key)
  if (previous && (previous.providerId !== providerId || previous.groupId !== groupId)) {
    throw new ProviderCredentialStorageError('invalid_identity', 'replacement')
  }
  target.set(key, { providerId, groupId, credential })
}

function normalizeReplacementCredential(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') {
    throw new ProviderCredentialStorageError('invalid_identity', 'replacement')
  }
  return value
}

function credentialIdentitySegment(value: string, scope: ProviderCredentialStorageScope): string {
  if (typeof value !== 'string' || !value || value.length > 256) {
    throw new ProviderCredentialStorageError('invalid_identity', scope)
  }
  // Fixed-width UTF-16 encoding preserves every accepted JS string, including
  // Unicode and lone surrogates, using only Expo SecureStore's allowed alphabet.
  let encoded = ''
  for (let index = 0; index < value.length; index++) encoded += value.charCodeAt(index).toString(16).padStart(4, '0')
  return encoded
}

function legacyCredentialStorageKey({ providerId, groupId }: ProviderCredentialSlot): string {
  const segment = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '_')
  return `islemind.key.${segment(providerId)}${groupId === undefined ? '' : `.${segment(groupId)}`}`
}

function isUnambiguousLegacyIdentity({ providerId, groupId }: ProviderCredentialSlot): boolean {
  // An underscore could be any previously sanitized character; a dot could
  // belong to a provider or the separator before a group. Neither is claimed.
  return /^[a-zA-Z0-9-]+$/.test(providerId) && (groupId === undefined || /^[a-zA-Z0-9-]+$/.test(groupId))
}

function projectStorageError(
  error: unknown,
  scope: ProviderCredentialStorageScope,
  fallback: ProviderCredentialStorageErrorCode,
): ProviderCredentialStorageError {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (code === 'read_failed' || code === 'write_failed' || code === 'delete_failed' || code === 'verification_failed') {
      return new ProviderCredentialStorageError(code, scope)
    }
  }
  return new ProviderCredentialStorageError(fallback, scope)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
