import { createHash } from 'node:crypto'
import { createKeyValueTavernWorkspaceRepository } from './keyValueTavernWorkspaceRepository'
import { createTavernPortableWorkspaceImportRuntime } from '../application/tavernPortableWorkspaceImport'
import { createEmptyTavernSnapshot, tavernSnapshotCodec, upsertTavernCharacter } from '../domain/tavernSnapshotPolicy'

const now = () => 100
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const empty = createEmptyTavernSnapshot(now())
const character = upsertTavernCharacter(empty, { id: 'character', name: 'Visible character' }, now())
const source = {
  scopes: [{ scopeId: 'scope-aa', snapshot: character }, { scopeId: 'scope-z', snapshot: empty }],
  activeScopeLinks: { 'chat-aa': 'scope-aa', 'chat-z': 'scope-z' },
}
const input = {
  backupId: 'portable-import', expectedSourceRevision: 1,
  entries: [{ scopeId: 'new-z', snapshot: character }, { scopeId: 'new-aa', snapshot: empty }],
  activeScopeLinks: { 'chat-z': 'new-z', 'chat-aa': 'new-aa' },
}

async function fixture() {
  const stored = new Map<string, string>()
  const storage = {
    get: async (key: string) => stored.get(key) ?? null,
    set: jest.fn(async (key: string, value: string) => { stored.set(key, value) }),
    remove: async (key: string) => { stored.delete(key) },
  }
  const open = () => createKeyValueTavernWorkspaceRepository({ storage, codec: tavernSnapshotCodec, now })
  const backups = new Map<string, string>()
  const runtime = () => createTavernPortableWorkspaceImportRuntime({
    repository: open(), digest: { digest }, now,
    backups: {
      read: async key => backups.get(key),
      async create(key, value) {
        if (backups.has(key)) return 'exists'
        backups.set(key, value)
        return 'created'
      },
    },
  })
  expect(await open().replaceAll({ ...source, expectedRepositoryRevision: 0 })).toMatchObject({ ok: true })
  storage.set.mockClear()
  return { open, runtime, writes: storage.set, backups, raw: () => backups.get(input.backupId)! }
}

async function importUnderLocale(locale: string) {
  const f = await fixture()
  const compare = new Intl.Collator(locale).compare
  const ordering = jest.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other) {
    return compare(String(this), other)
  })
  try {
    await expect(f.runtime().importWorkspace(input)).resolves.toMatchObject({ ok: true, value: { status: 'imported' } })
  } finally { ordering.mockRestore() }
  return f
}

// v1 used the system collation for both object keys and scope IDs (Danish sorts aa after z).
function danishV1(raw: string) {
  const compare = new Intl.Collator('da-DK').compare
  const encode = (value: unknown) => JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.keys(item).sort(compare).map(key => [key, item[key]]))
  })
  const backup = JSON.parse(raw)
  backup.schema = 'islemind.tavern-portable-workspace-backup.v1'
  for (const [payload, identity] of [['sourceExact', 'sourceIdentity'], ['targetContents', 'targetIdentity']] as const) {
    const value = JSON.parse(backup[payload])
    value.scopes.sort((a: { scopeId: string }, b: { scopeId: string }) => compare(a.scopeId, b.scopeId))
    backup[payload] = encode(value)
    backup[identity] = { characters: backup[payload].length, digest: digest(backup[payload]) }
  }
  return encode(backup)
}

test('new immutable Tavern backups are byte-identical under different system collations', async () => {
  const english = await importUnderLocale('en-US')
  const danish = await importUnderLocale('da-DK')
  expect(JSON.parse(english.raw()).schema).toBe('islemind.tavern-portable-workspace-backup.v2')
  expect(digest(english.raw())).toBe(digest(danish.raw()))
})

test('import interrupted after v1 backup creation can resume on the original workspace', async () => {
  const legacy = danishV1((await importUnderLocale('da-DK')).raw())
  const f = await fixture()
  f.backups.set(input.backupId, legacy)
  await expect(f.runtime().importWorkspace(input)).resolves.toMatchObject({
    ok: true, value: { status: 'imported', backupDigest: digest(legacy) },
  })
  await expect(f.open().load()).resolves.toMatchObject({
    ok: true, value: { scopes: expect.arrayContaining(input.entries.map(entry => expect.objectContaining(entry))),
      activeScopeLinks: input.activeScopeLinks, revision: 2 },
  })
  expect(f.writes).toHaveBeenCalledTimes(1)
  expect(f.raw()).toBe(legacy)
})

test.each(['current', 'v1'])('reopening a %s backup in another locale retries and restores exactly once', async version => {
  const f = await importUnderLocale('da-DK')
  const original = version === 'v1' ? danishV1(f.raw()) : f.raw()
  f.backups.set(input.backupId, original)
  const backupDigest = digest(original)
  await expect(f.runtime().importWorkspace(input)).resolves.toMatchObject({
    ok: true, value: { status: 'already_imported', backupDigest },
  })
  await expect(f.runtime().importWorkspace({ ...input, activeScopeLinks: {} })).resolves.toMatchObject({
    ok: false, error: { code: 'backup_mismatch' },
  })
  expect(f.writes).toHaveBeenCalledTimes(1)
  await expect(f.runtime().restore(input.backupId)).resolves.toMatchObject({
    ok: true, value: { status: 'restored', backupDigest },
  })
  await expect(f.runtime().restore(input.backupId)).resolves.toMatchObject({
    ok: true, value: { status: 'already_restored', backupDigest },
  })
  await expect(f.open().load()).resolves.toMatchObject({ ok: true, value: { ...source, revision: 3 } })
  expect(f.writes).toHaveBeenCalledTimes(2)
  expect(f.raw()).toBe(original)
})

test('locale compatibility still requires the original digests, canonical data and no later edits', async () => {
  const f = await importUnderLocale('en-US')
  const legacy = danishV1(f.raw())
  const backup = JSON.parse(legacy)
  const check = async (raw: string, code: string) => {
    f.backups.set(input.backupId, raw)
    await expect(f.runtime().restore(input.backupId)).resolves.toMatchObject({ ok: false, error: { code } })
  }
  await check(legacy.replace(backup.sourceIdentity.digest, '0'.repeat(64)), 'backup_mismatch')
  await check(legacy + ' ', 'backup_corrupt')
  await check(legacy.replace('backup.v1', 'backup.v2'), 'backup_corrupt')
  backup.targetContents += ' '
  backup.targetIdentity = { characters: backup.targetContents.length, digest: digest(backup.targetContents) }
  await check(JSON.stringify(backup), 'backup_corrupt')
  expect(f.writes).toHaveBeenCalledTimes(1)
  expect(await f.open().createScope({ scopeId: 'later', snapshot: character, updatedAt: now() })).toMatchObject({ ok: true })
  await check(legacy, 'source_drift')
  expect(f.writes).toHaveBeenCalledTimes(2)
})
