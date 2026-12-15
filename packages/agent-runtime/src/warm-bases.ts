import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { runCommand } from './command'

const randomId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap(random => random.uuidV4()),
  Effect.provide(SecureRandom.layerWebCrypto)
)

/** Lockfiles hashed to key warm base checkouts per `(repoBinding, lockfileHash)`. */
export const warmBaseLockfiles = [
  'bun.lock',
  'bun.lockb',
  'pnpm-lock.yaml',
  'yarn.lock',
  'package-lock.json',
  'uv.lock',
  'go.mod',
  'go.sum',
  'Cargo.lock'
] as const

export const DefaultMaxWarmBasesPerRepo = 2

export const DefaultWarmBaseMaxAgeMs = 7 * 24 * 60 * 60 * 1_000

const WarmBaseMetadataSchema = Schema.Struct({
  repoBindingId: Schema.String,
  lockfileHash: Schema.String,
  revision: Schema.String,
  setupKey: Schema.String,
  createdAt: Schema.Finite,
  lastUsedAt: Schema.Finite
})

export type WarmBaseMetadata = typeof WarmBaseMetadataSchema.Type

const WarmBaseMetadataJson = Schema.fromJsonString(WarmBaseMetadataSchema)

const decodeMeta = Schema.decodeOption(WarmBaseMetadataJson)

const encodeMeta = Schema.encodeEffect(WarmBaseMetadataJson)

const hashLines = (entries: readonly (readonly [file: string, oid: string])[]) => {
  if (entries.length === 0) return undefined

  const sorted = [...entries].toSorted(([a], [b]) => a.localeCompare(b))
  const digest = new Bun.CryptoHasher('sha256')

  for (const [file, oid] of sorted) digest.update(`${file}:${oid}\n`)

  return digest.digest('hex').slice(0, 16)
}

/** Computes a deterministic lockfile hash for `revision` in `repository` using git's tree blob OIDs. */
export const lockfileHashAtRevision = (repository: string, revision: string) =>
  runCommand('git', ['-C', repository, 'ls-tree', revision, '--', ...warmBaseLockfiles], {
    timeout: '30 seconds'
  }).pipe(
    Effect.map(output => {
      const entries: (readonly [string, string])[] = []

      for (const line of output.split('\n')) {
        const trimmed = line.trim()

        if (trimmed === '') continue
        const tab = trimmed.indexOf('\t')

        if (tab < 0) continue
        const meta = trimmed.slice(0, tab).split(/\s+/)
        const oid = meta[2]
        const file = trimmed.slice(tab + 1)

        if (oid !== undefined && file !== '') entries.push([file, oid])
      }

      return hashLines(entries)
    }),
    Effect.orElseSucceed(() => undefined)
  )

/** Computes the same deterministic lockfile hash for the working tree files on disk in `worktree`. */
export const lockfileHashInWorktree = (worktree: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const present: string[] = []

    for (const file of warmBaseLockfiles) {
      const fullPath = path.join(worktree, file)
      const stat = yield* fs.stat(fullPath).pipe(Effect.option)

      if (Option.isSome(stat) && stat.value.type === 'File') present.push(file)
    }

    if (present.length === 0) return undefined

    const output = yield* runCommand('git', ['-C', worktree, 'hash-object', '--', ...present], {
      timeout: '30 seconds'
    })

    const oids = output
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== '')

    if (oids.length !== present.length) return undefined

    const entries = present.map((file, index) => [file, oids[index] ?? ''] as const)

    return hashLines(entries)
  }).pipe(Effect.orElseSucceed(() => undefined))

/** Probes whether CoW reflinks (`cp --reflink=always` on Linux, `cp -c` on macOS) work from `sourceDir` to `targetDir`. */
export const probeCowSupport = (
  sourceDir: string,
  targetDir: string,
  options: { readonly platform?: NodeJS.Platform } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const platform = options.platform ?? process.platform

    if (platform !== 'linux' && platform !== 'darwin') return false

    yield* fs.makeDirectory(sourceDir, { recursive: true })
    yield* fs.makeDirectory(targetDir, { recursive: true })

    const id = yield* randomId
    const src = path.join(sourceDir, `.kitman-cow-probe-${id}`)
    const dst = path.join(targetDir, `.kitman-cow-probe-${id}`)

    return yield* Effect.gen(function* () {
      yield* fs.writeFileString(src, 'cow-probe')
      const args = platform === 'linux' ? ['--reflink=always', src, dst] : ['-c', src, dst]

      const cloned = yield* Effect.exit(runCommand('cp', args, { timeout: '10 seconds' }))

      return Exit.isSuccess(cloned)
    }).pipe(
      Effect.ensuring(
        Effect.all([Effect.ignore(fs.remove(src, { force: true })), Effect.ignore(fs.remove(dst, { force: true }))], {
          discard: true
        })
      ),
      Effect.orElseSucceed(() => false)
    )
  })

/**
 * Clones `sourceDir` to `targetDir` using copy-on-write reflinks (`cp --reflink=always -a` on Linux,
 * `cp -c -R -p` on macOS). Removes any partial `targetDir` and returns `false` if CoW cloning fails.
 */
export const cowCloneDirectory = (
  sourceDir: string,
  targetDir: string,
  options: { readonly platform?: NodeJS.Platform } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const platform = options.platform ?? process.platform

    if (platform !== 'linux' && platform !== 'darwin') return false

    yield* fs.makeDirectory(path.dirname(targetDir), { recursive: true })

    if (yield* fs.exists(targetDir)) yield* fs.remove(targetDir, { recursive: true, force: true })

    const args =
      platform === 'linux' ? ['--reflink=always', '-a', sourceDir, targetDir] : ['-c', '-R', '-p', sourceDir, targetDir]

    const result = yield* Effect.exit(runCommand('cp', args, { timeout: '5 minutes' }))

    if (Exit.isSuccess(result)) return true

    yield* Effect.ignore(fs.remove(targetDir, { recursive: true, force: true }))

    return false
  }).pipe(Effect.orElseSucceed(() => false))

export type SeedWorktreeResult =
  | {
      readonly seeded: true
      /** True when the warm base matched both `lockfileHash` and `setupKey` (no full install needed). */
      readonly exact: boolean
      readonly lockfileHash: string
      readonly targetLockfileHash: string
      readonly setupKey: string
    }
  | {
      readonly seeded: false
      readonly reason: 'cow_unsupported' | 'no_lockfile' | 'no_base' | 'clone_failed' | 'git_attach_failed'
      readonly targetLockfileHash?: string | undefined
    }

const stagingPrefix = '.staging-'

/**
 * Manages Copy-on-Write warm base checkouts under `<basesDir>/<repoBindingId>/<lockfileHash>`.
 * Each warm base holds a pre-installed workspace tree (`tree/`) and metadata (`meta.json`).
 * New Runs seed their worktree via CoW clone, attach as a proper git worktree, and skip full dependency
 * installation when the lockfile hash matches.
 */
export const warmBases = (input: {
  readonly basesDir: string
  readonly runsDir: string
  readonly maxBasesPerRepo?: number
  readonly platform?: NodeJS.Platform
  readonly probeCow?: Effect.Effect<boolean>
}) => {
  const maxPerRepo = Math.max(1, input.maxBasesPerRepo ?? DefaultMaxWarmBasesPerRepo)
  const platform = input.platform ?? process.platform
  const repoPermits = new Map<string, Semaphore.Semaphore>()
  const inUse = new Map<string, number>()
  let cowSupportCache: boolean | undefined

  const baseKey = (repoBindingId: string, lockfileHash: string) => `${repoBindingId}/${lockfileHash}`

  const withRepoLock =
    (repoBindingId: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const permit = repoPermits.get(repoBindingId) ?? Semaphore.makeUnsafe(1)

      repoPermits.set(repoBindingId, permit)

      return permit.withPermits(1)(effect)
    }

  const withBaseInUse =
    (key: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => inUse.set(key, (inUse.get(key) ?? 0) + 1)),
        () => effect,
        () =>
          Effect.sync(() => {
            const next = (inUse.get(key) ?? 1) - 1

            if (next <= 0) inUse.delete(key)
            else inUse.set(key, next)
          })
      )

  const cowSupported = Effect.gen(function* () {
    if (cowSupportCache !== undefined) return cowSupportCache

    cowSupportCache =
      input.probeCow !== undefined
        ? yield* input.probeCow
        : yield* probeCowSupport(input.basesDir, input.runsDir, { platform })

    return cowSupportCache
  })

  const readBaseMeta = (repoBindingId: string, lockfileHash: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = path.join(input.basesDir, repoBindingId, lockfileHash)
      const treeDir = path.join(dir, 'tree')
      const metaPath = path.join(dir, 'meta.json')

      if (!(yield* fs.exists(treeDir)) || !(yield* fs.exists(metaPath))) return undefined

      const raw = yield* fs.readFileString(metaPath).pipe(Effect.orElseSucceed(() => ''))
      const parsed = decodeMeta(raw)

      if (Option.isNone(parsed)) return undefined

      return { dir, treeDir, metaPath, meta: parsed.value }
    })

  const listRepoBases = (repoBindingId: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repoDir = path.join(input.basesDir, repoBindingId)

      if (!(yield* fs.exists(repoDir))) return []

      const entries = yield* fs.readDirectory(repoDir).pipe(Effect.orElseSucceed((): readonly string[] => []))

      const bases = yield* Effect.forEach(
        entries.filter(entry => !entry.startsWith(stagingPrefix)),
        entry => readBaseMeta(repoBindingId, entry)
      )

      return bases
        .filter((base): base is NonNullable<typeof base> => base !== undefined)
        .toSorted(
          (a, b) => b.meta.lastUsedAt - a.meta.lastUsedAt || a.meta.lockfileHash.localeCompare(b.meta.lockfileHash)
        )
    })

  const listAllBases = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* fs.exists(input.basesDir))) return []

    const repos = yield* fs.readDirectory(input.basesDir).pipe(Effect.orElseSucceed((): readonly string[] => []))
    const nested = yield* Effect.forEach(repos, listRepoBases)

    return nested.flat()
  })

  const touchBase = (metaPath: string, meta: WarmBaseMetadata) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const now = yield* Clock.currentTimeMillis
      const updated: WarmBaseMetadata = { ...meta, lastUsedAt: now }

      yield* Effect.flatMap(encodeMeta(updated), encoded => fs.writeFileString(metaPath, encoded)).pipe(Effect.ignore)
    })

  const enforceRepoCap = (repoBindingId: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const bases = yield* listRepoBases(repoBindingId)

      if (bases.length <= maxPerRepo) return 0

      let removed = 0

      for (const base of bases.slice(maxPerRepo)) {
        if (inUse.has(baseKey(repoBindingId, base.meta.lockfileHash))) continue
        yield* Effect.ignore(fs.remove(base.dir, { recursive: true, force: true }))
        removed += 1
      }

      return removed
    })

  /**
   * Attempts to seed `worktree` via CoW clone from a matching (or most-recent) warm base for `repoBindingId`,
   * then attaches it as a proper git worktree at `targetRevision` (or `checkpoint`).
   */
  const seedWorktree = (options: {
    readonly repository: string
    readonly repoBindingId: string
    readonly targetRevision: string
    readonly worktree: string
    readonly setupKey?: string
    readonly checkpoint?: { readonly revision: string }
  }) =>
    Effect.gen(function* () {
      if (!(yield* cowSupported)) return { seeded: false, reason: 'cow_unsupported' } satisfies SeedWorktreeResult

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const targetRev = options.checkpoint === undefined ? options.targetRevision : `${options.checkpoint.revision}^`
      const targetLockfileHash = yield* lockfileHashAtRevision(options.repository, targetRev)

      if (targetLockfileHash === undefined) return { seeded: false, reason: 'no_lockfile' } satisfies SeedWorktreeResult

      const bases = yield* listRepoBases(options.repoBindingId)
      const wantedSetup = options.setupKey ?? 'default'

      const exactMatch = bases.find(
        base => base.meta.lockfileHash === targetLockfileHash && base.meta.setupKey === wantedSetup
      )

      const fallbackMatch = exactMatch ?? bases.find(base => base.meta.setupKey === wantedSetup) ?? bases[0]

      if (fallbackMatch === undefined)
        return { seeded: false, reason: 'no_base', targetLockfileHash } satisfies SeedWorktreeResult

      const key = baseKey(options.repoBindingId, fallbackMatch.meta.lockfileHash)

      return yield* withBaseInUse(key)(
        Effect.gen(function* () {
          const cloned = yield* cowCloneDirectory(fallbackMatch.treeDir, options.worktree, { platform })

          if (!cloned) return { seeded: false, reason: 'clone_failed', targetLockfileHash } satisfies SeedWorktreeResult

          const metaTmp = `${options.worktree}.gitmeta-${(yield* randomId).slice(0, 8)}`

          const attached = yield* Effect.gen(function* () {
            const worktreeGit = path.join(options.worktree, '.git')

            if (yield* fs.exists(worktreeGit)) yield* fs.remove(worktreeGit, { recursive: true, force: true })

            const resolvedTarget = (yield* runCommand(
              'git',
              ['-C', options.repository, 'rev-parse', `${targetRev}^{commit}`],
              {
                timeout: '30 seconds'
              }
            )).trim()

            yield* runCommand(
              'git',
              ['-C', options.repository, 'worktree', 'add', '--no-checkout', '--detach', metaTmp, resolvedTarget],
              { timeout: '1 minute' }
            )

            yield* fs.rename(path.join(metaTmp, '.git'), worktreeGit)
            yield* fs.remove(metaTmp, { recursive: true, force: true })
            yield* runCommand('git', ['-C', options.repository, 'worktree', 'repair', options.worktree], {
              timeout: '30 seconds'
            })

            if (fallbackMatch.meta.revision === resolvedTarget) {
              // Working tree already matches resolvedTarget; populate index without touching files on disk.
              yield* runCommand('git', ['-C', options.worktree, 'read-tree', resolvedTarget], { timeout: '1 minute' })
            } else {
              // Seed index from base's revision so git cleanly removes deleted tracked files and updates changed ones
              // while preserving gitignored dependencies (e.g. node_modules) untouched via CoW.
              const hasBaseCommit = Exit.isSuccess(
                yield* Effect.exit(
                  runCommand('git', [
                    '-C',
                    options.repository,
                    'cat-file',
                    '-e',
                    `${fallbackMatch.meta.revision}^{commit}`
                  ])
                )
              )

              if (hasBaseCommit) {
                yield* runCommand('git', ['-C', options.worktree, 'read-tree', fallbackMatch.meta.revision], {
                  timeout: '1 minute'
                })
                yield* runCommand('git', ['-C', options.worktree, 'checkout', '--force', '--detach', resolvedTarget], {
                  timeout: '2 minutes'
                })
              } else {
                yield* runCommand('git', ['-C', options.worktree, 'reset', '--hard', '--quiet', resolvedTarget], {
                  timeout: '2 minutes'
                })
              }
            }

            if (options.checkpoint !== undefined) {
              yield* runCommand(
                'git',
                ['-C', options.worktree, 'read-tree', '-u', '--reset', options.checkpoint.revision],
                {
                  timeout: '2 minutes'
                }
              )
              yield* runCommand('git', ['-C', options.worktree, 'reset', '--quiet'], { timeout: '30 seconds' })
            }

            return true
          }).pipe(
            Effect.catch(() =>
              Effect.all(
                [
                  Effect.ignore(fs.remove(metaTmp, { recursive: true, force: true })),
                  Effect.ignore(fs.remove(options.worktree, { recursive: true, force: true })),
                  Effect.ignore(runCommand('git', ['-C', options.repository, 'worktree', 'prune']))
                ],
                { discard: true }
              ).pipe(Effect.as(false))
            )
          )

          if (!attached)
            return { seeded: false, reason: 'git_attach_failed', targetLockfileHash } satisfies SeedWorktreeResult

          yield* touchBase(fallbackMatch.metaPath, fallbackMatch.meta)

          return {
            seeded: true,
            exact: exactMatch !== undefined,
            lockfileHash: fallbackMatch.meta.lockfileHash,
            targetLockfileHash,
            setupKey: fallbackMatch.meta.setupKey
          } satisfies SeedWorktreeResult
        })
      )
    })

  /**
   * Saves a freshly-installed `worktree` as a warm base for `(repoBindingId, lockfileHash)` via atomic CoW clone,
   * then enforces the per-repo LRU cap.
   */
  const saveBase = (options: {
    readonly repoBindingId: string
    readonly worktree: string
    readonly revision: string
    readonly setupKey?: string
  }) =>
    withRepoLock(options.repoBindingId)(
      Effect.gen(function* () {
        if (!(yield* cowSupported)) return false

        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const lockfileHash = yield* lockfileHashInWorktree(options.worktree)

        if (lockfileHash === undefined) return false

        const repoDir = path.join(input.basesDir, options.repoBindingId)
        const targetDir = path.join(repoDir, lockfileHash)
        const setupKey = options.setupKey ?? 'default'

        const existing = yield* readBaseMeta(options.repoBindingId, lockfileHash)

        if (existing !== undefined && existing.meta.setupKey === setupKey) {
          yield* touchBase(existing.metaPath, existing.meta)
          yield* enforceRepoCap(options.repoBindingId)

          return true
        }

        const stagingDir = path.join(repoDir, `${stagingPrefix}${(yield* randomId).slice(0, 8)}`)
        const stagingTree = path.join(stagingDir, 'tree')

        return yield* Effect.gen(function* () {
          yield* fs.makeDirectory(stagingDir, { recursive: true })
          const cloned = yield* cowCloneDirectory(options.worktree, stagingTree, { platform })

          if (!cloned) return false

          const stagedGit = path.join(stagingTree, '.git')

          if (yield* fs.exists(stagedGit)) yield* fs.remove(stagedGit, { recursive: true, force: true })

          const now = yield* Clock.currentTimeMillis

          const meta: WarmBaseMetadata = {
            repoBindingId: options.repoBindingId,
            lockfileHash,
            revision: options.revision,
            setupKey,
            createdAt: now,
            lastUsedAt: now
          }

          const encodedMeta = yield* encodeMeta(meta)

          yield* fs.writeFileString(path.join(stagingDir, 'meta.json'), encodedMeta)

          if (yield* fs.exists(targetDir)) {
            if (!inUse.has(baseKey(options.repoBindingId, lockfileHash))) {
              yield* fs.remove(targetDir, { recursive: true, force: true })
              yield* fs.rename(stagingDir, targetDir)
            } else {
              yield* fs.remove(stagingDir, { recursive: true, force: true })
            }
          } else {
            yield* fs.rename(stagingDir, targetDir)
          }

          yield* enforceRepoCap(options.repoBindingId)

          return true
        }).pipe(
          Effect.ensuring(Effect.ignore(fs.remove(stagingDir, { recursive: true, force: true }))),
          Effect.orElseSucceed(() => false)
        )
      })
    )

  /** Evicts the globally least-recently-used unused warm base across all repositories. */
  const evictOldest = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const all = yield* listAllBases

    const candidate = all
      .filter(base => !inUse.has(baseKey(base.meta.repoBindingId, base.meta.lockfileHash)))
      .toSorted(
        (a, b) =>
          a.meta.lastUsedAt - b.meta.lastUsedAt ||
          a.meta.repoBindingId.localeCompare(b.meta.repoBindingId) ||
          a.meta.lockfileHash.localeCompare(b.meta.lockfileHash)
      )[0]

    if (candidate === undefined) return { evicted: false as const }

    yield* Effect.ignore(fs.remove(candidate.dir, { recursive: true, force: true }))

    return {
      evicted: true as const,
      repoBindingId: candidate.meta.repoBindingId,
      lockfileHash: candidate.meta.lockfileHash
    }
  })

  /** Removes leftover `.staging-*` directories from interrupted warm-base saves; call at startup. */
  const clearStaging = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (!(yield* fs.exists(input.basesDir))) return

    const repos = yield* fs.readDirectory(input.basesDir).pipe(Effect.orElseSucceed((): readonly string[] => []))

    for (const repo of repos) {
      const repoDir = path.join(input.basesDir, repo)
      const entries = yield* fs.readDirectory(repoDir).pipe(Effect.orElseSucceed((): readonly string[] => []))

      for (const entry of entries) {
        if (entry.startsWith(stagingPrefix))
          yield* Effect.ignore(fs.remove(path.join(repoDir, entry), { recursive: true, force: true }))
      }
    }
  })

  /** Prunes unused warm bases whose `lastUsedAt` is older than `maxAgeMs`, plus leftover staging directories. */
  const pruneStale = (maxAgeMs = DefaultWarmBaseMaxAgeMs, now?: number) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const current = now ?? (yield* Clock.currentTimeMillis)
      const all = yield* listAllBases
      let removed = 0

      yield* clearStaging

      for (const base of all) {
        if (inUse.has(baseKey(base.meta.repoBindingId, base.meta.lockfileHash))) continue

        if (current - base.meta.lastUsedAt >= maxAgeMs) {
          yield* Effect.ignore(fs.remove(base.dir, { recursive: true, force: true }))
          removed += 1
        }
      }

      return removed
    })

  return {
    cowSupported,
    listRepoBases,
    listAllBases,
    seedWorktree,
    saveBase,
    evictOldest,
    clearStaging,
    pruneStale
  }
}

export type WarmBases = ReturnType<typeof warmBases>
