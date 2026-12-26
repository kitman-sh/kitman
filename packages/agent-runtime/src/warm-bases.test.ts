import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import {
  cowCloneDirectory,
  lockfileHashAtRevision,
  lockfileHashInWorktree,
  probeCowSupport,
  warmBases
} from './warm-bases'

const git = (cwd: string, args: readonly string[]) =>
  runCommand('git', ['-C', cwd, ...args], {
    env: {
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })

const initRepo = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* fs.makeDirectory(dir, { recursive: true })
    yield* git(dir, ['init', '--initial-branch=main'])
    yield* fs.writeFileString(`${dir}/.gitignore`, 'node_modules/\n')
    yield* fs.writeFileString(`${dir}/bun.lock`, 'lock-v1\n')
    yield* fs.writeFileString(`${dir}/src.ts`, 'export const v = 1\n')
    yield* fs.writeFileString(`${dir}/old.ts`, 'export const old = true\n')
    yield* git(dir, ['add', '.'])
    yield* git(dir, ['commit', '-m', 'v1'])

    const rev1 = (yield* git(dir, ['rev-parse', 'HEAD'])).trim()

    return { rev1 }
  })

describe('lockfile hashing', () => {
  it.effect('produces identical hashes from git revision and working tree, and changes when lockfile changes', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-lockhash-' })
        const { rev1 } = yield* initRepo(dir)
        yield* settleCheckout(dir)

        const atRev1 = yield* lockfileHashAtRevision(dir, rev1)
        const inTree1 = yield* lockfileHashInWorktree(dir)

        expect(atRev1).toBeDefined()
        expect(atRev1).toBe(inTree1)

        yield* fs.writeFileString(`${dir}/bun.lock`, 'lock-v2\n')
        const inTree2 = yield* lockfileHashInWorktree(dir)

        expect(inTree2).toBeDefined()
        expect(inTree2).not.toBe(atRev1)

        // Removing lockfile yields undefined.
        yield* fs.remove(`${dir}/bun.lock`)
        expect(yield* lockfileHashInWorktree(dir)).toBeUndefined()
      })
    ).pipe(Effect.provide(BunServices.layer))
  )
})

describe('cowCloneDirectory & probeCowSupport', () => {
  it.effect('returns false cleanly on unsupported platforms', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-cow-win-' })

        expect(yield* probeCowSupport(`${dir}/a`, `${dir}/b`, { platform: 'win32' })).toBe(false)
        expect(yield* cowCloneDirectory(`${dir}/a`, `${dir}/b`, { platform: 'win32' })).toBe(false)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )
})

describe('warmBases', () => {
  it.effect('falls back cleanly when CoW is not supported', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-wb-nocow-' })
        const repoDir = `${root}/repo`
        const { rev1 } = yield* initRepo(repoDir)

        const manager = warmBases({
          basesDir: `${root}/bases`,
          runsDir: `${root}/runs`,
          probeCow: Effect.succeed(false)
        })

        expect(yield* manager.cowSupported).toBe(false)
        expect(yield* manager.saveBase({ repoBindingId: 'repo-1', worktree: repoDir, trunk: 'refs/heads/main' })).toBe(
          false
        )

        const seeded = yield* manager.seedWorktree({
          repository: repoDir,
          repoBindingId: 'repo-1',
          targetRevision: rev1,
          worktree: `${root}/runs/run-1/att-1`
        })

        expect(seeded).toEqual({ seeded: false, reason: 'cow_unsupported' })
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('seeds worktree via CoW, preserves node_modules, updates tracked files, and enforces LRU cap', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        // Place temp dir inside workspace or HOME if /tmp is tmpfs (non-CoW), so we test real CoW when available.
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-wb-cow-' })
        const canCow = yield* probeCowSupport(`${root}/bases`, `${root}/runs`)

        if (!canCow) return

        const repoDir = `${root}/repo`
        const { rev1 } = yield* initRepo(repoDir)

        // Create a second commit with same lockfile, modified src.ts, and deleted old.ts.
        yield* fs.writeFileString(`${repoDir}/src.ts`, 'export const v = 2\n')
        yield* fs.remove(`${repoDir}/old.ts`)
        yield* git(repoDir, ['add', '-A'])
        yield* git(repoDir, ['commit', '-m', 'v2'])
        const rev2 = (yield* git(repoDir, ['rev-parse', 'HEAD'])).trim()

        // Create a third commit with a different lockfile.
        yield* fs.writeFileString(`${repoDir}/bun.lock`, 'lock-v2\n')
        yield* git(repoDir, ['add', 'bun.lock'])
        yield* git(repoDir, ['commit', '-m', 'v3-lock'])
        const rev3 = (yield* git(repoDir, ['rev-parse', 'HEAD'])).trim()

        // Prepare a worktree at rev1 with installed node_modules and save it as a warm base.
        const seedWt = `${root}/runs/seed/a1`

        yield* git(repoDir, ['worktree', 'add', '--detach', seedWt, rev1])
        yield* settleCheckout(seedWt)
        yield* fs.makeDirectory(`${seedWt}/node_modules/pkg`, { recursive: true })
        yield* fs.writeFileString(`${seedWt}/node_modules/pkg/index.js`, 'module.exports = 42\n')

        const manager = warmBases({
          basesDir: `${root}/bases`,
          runsDir: `${root}/runs`,
          maxBasesPerRepo: 2
        })

        expect(yield* manager.saveBase({ repoBindingId: 'repo-1', worktree: seedWt, trunk: 'refs/heads/main' })).toBe(
          true
        )

        // Seed rev2 (same lockfile -> exact match).
        const wt2 = `${root}/runs/run-2/a1`

        const seeded2 = yield* manager.seedWorktree({
          repository: repoDir,
          repoBindingId: 'repo-1',
          targetRevision: rev2,
          worktree: wt2
        })

        expect(seeded2.seeded).toBe(true)

        if (!seeded2.seeded) return
        expect(seeded2.exact).toBe(true)
        expect((yield* git(wt2, ['rev-parse', 'HEAD'])).trim()).toBe(rev2)
        expect(yield* fs.readFileString(`${wt2}/src.ts`)).toBe('export const v = 2\n')
        expect(yield* fs.exists(`${wt2}/old.ts`)).toBe(false)
        // Gitignored node_modules survived CoW seeding + checkout!
        expect(yield* fs.readFileString(`${wt2}/node_modules/pkg/index.js`)).toBe('module.exports = 42\n')
        expect((yield* git(wt2, ['status', '--porcelain'])).trim()).toBe('')

        // Seed rev3 (different lockfile -> fallback match, exact: false, preserves node_modules for incremental install).
        const wt3 = `${root}/runs/run-3/a1`

        const seeded3 = yield* manager.seedWorktree({
          repository: repoDir,
          repoBindingId: 'repo-1',
          targetRevision: rev3,
          worktree: wt3
        })

        expect(seeded3.seeded).toBe(true)

        if (!seeded3.seeded) return
        expect(seeded3.exact).toBe(false)
        expect((yield* git(wt3, ['rev-parse', 'HEAD'])).trim()).toBe(rev3)
        expect(yield* fs.readFileString(`${wt3}/bun.lock`)).toBe('lock-v2\n')
        expect(yield* fs.readFileString(`${wt3}/node_modules/pkg/index.js`)).toBe('module.exports = 42\n')

        // Save base for rev3, then a 3rd lockfile rev4 -> LRU cap of 2 evicts the oldest base.
        expect(yield* manager.saveBase({ repoBindingId: 'repo-1', worktree: wt3, trunk: 'refs/heads/main' })).toBe(true)
        expect((yield* manager.listRepoBases('repo-1')).length).toBe(2)

        yield* fs.writeFileString(`${wt3}/bun.lock`, 'lock-v3\n')
        expect(yield* manager.saveBase({ repoBindingId: 'repo-1', worktree: wt3, trunk: 'refs/heads/main' })).toBe(true)
        expect((yield* manager.listRepoBases('repo-1')).length).toBe(2)

        // evictOldest removes one base at a time.
        const ev1 = yield* manager.evictOldest
        expect(ev1.evicted).toBe(true)
        expect((yield* manager.listRepoBases('repo-1')).length).toBe(1)

        const ev2 = yield* manager.evictOldest
        expect(ev2.evicted).toBe(true)
        expect((yield* manager.listRepoBases('repo-1')).length).toBe(0)

        const ev3 = yield* manager.evictOldest
        expect(ev3.evicted).toBe(false)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('keeps what an unmerged branch installed out of every later checkout', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-wb-merged-' })
        const repoDir = `${root}/repo`

        yield* initRepo(repoDir)

        const manager = warmBases({ basesDir: `${root}/bases`, runsDir: `${root}/runs` })

        if (!(yield* manager.cowSupported)) return
        const branch = `${root}/runs/branch/a1`

        yield* git(repoDir, ['worktree', 'add', '-b', 'branch', branch])
        yield* settleCheckout(branch)
        yield* fs.writeFileString(`${branch}/src.ts`, 'export const v = 2\n')
        yield* git(branch, ['commit', '--all', '-m', 'unmerged'])

        const save = manager.saveBase({ repoBindingId: 'repo-1', worktree: branch, trunk: 'refs/heads/main' })

        expect(yield* save).toBe(false)
        expect(yield* manager.listRepoBases('repo-1')).toEqual([])

        yield* git(repoDir, ['merge', '--quiet', 'branch'])

        expect(yield* save).toBe(true)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    "makes the default branch's own base where there is none, once, and does not try again where it failed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-wb-trunk-' })
          const repoDir = `${root}/repo`

          yield* initRepo(repoDir)

          const manager = warmBases({ basesDir: `${root}/bases`, runsDir: `${root}/runs` })

          if (!(yield* manager.cowSupported)) return
          let installs = 0

          const ensure = (setupKey: string, installing: Effect.Effect<void, string>) =>
            manager.ensureTrunkBase({
              repository: repoDir,
              repoBindingId: 'repo-1',
              trunk: 'refs/heads/main',
              setupKey,
              install: Effect.gen(function* () {
                installs += 1
                const worktree = `${root}/runs/trunk/a${installs}`

                yield* installing
                yield* git(repoDir, ['worktree', 'add', '--detach', worktree, 'main'])
                yield* settleCheckout(worktree)

                return worktree
              })
            })

          yield* Effect.exit(ensure('broken', Effect.fail('no install')))
          yield* Effect.exit(ensure('broken', Effect.void))
          expect(installs).toBe(1)
          expect(yield* manager.listRepoBases('repo-1')).toEqual([])

          yield* Effect.all([ensure('default', Effect.void), ensure('default', Effect.void)], { concurrency: 2 })
          yield* ensure('default', Effect.void)
          expect(installs).toBe(2)
          expect((yield* manager.listRepoBases('repo-1')).map(({ meta }) => meta.setupKey)).toEqual(['default'])
        })
      ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('neither uses nor keeps a base that does not say merged code installed it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-wb-older-' })
        const base = `${root}/bases/repo-1/hash-1`

        yield* fs.makeDirectory(`${base}/tree`, { recursive: true })
        yield* fs.writeFileString(
          `${base}/meta.json`,
          '{"repoBindingId":"repo-1","lockfileHash":"hash-1","revision":"aaa","setupKey":"default","createdAt":1000,"lastUsedAt":1000}'
        )

        const manager = warmBases({ basesDir: `${root}/bases`, runsDir: `${root}/runs` })

        expect(yield* manager.listRepoBases('repo-1')).toEqual([])
        yield* manager.clearUnusable
        expect(yield* fs.exists(base)).toBe(false)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('clears leftover staging directories and prunes stale bases by age', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-wb-prune-' })
        const basesDir = `${root}/bases`

        // Create a leftover staging dir and two fake bases (one stale, one fresh).
        yield* fs.makeDirectory(`${basesDir}/repo-1/.staging-abc123/tree`, { recursive: true })
        yield* fs.makeDirectory(`${basesDir}/repo-1/hash-old/tree`, { recursive: true })
        yield* fs.writeFileString(
          `${basesDir}/repo-1/hash-old/meta.json`,
          '{"repoBindingId":"repo-1","lockfileHash":"hash-old","revision":"aaa","merged":true,"setupKey":"default","createdAt":1000,"lastUsedAt":1000}'
        )

        const now = 1_000_000

        yield* fs.makeDirectory(`${basesDir}/repo-1/hash-new/tree`, { recursive: true })
        yield* fs.writeFileString(
          `${basesDir}/repo-1/hash-new/meta.json`,
          `{"repoBindingId":"repo-1","lockfileHash":"hash-new","revision":"bbb","merged":true,"setupKey":"default","createdAt":${now - 1_000},"lastUsedAt":${now - 1_000}}`
        )

        const manager = warmBases({
          basesDir,
          runsDir: `${root}/runs`,
          probeCow: Effect.succeed(true)
        })

        const pruned = yield* manager.pruneStale(60_000, now)

        expect(pruned).toBe(1)
        expect(yield* fs.exists(`${basesDir}/repo-1/.staging-abc123`)).toBe(false)
        expect(yield* fs.exists(`${basesDir}/repo-1/hash-old`)).toBe(false)
        expect(yield* fs.exists(`${basesDir}/repo-1/hash-new`)).toBe(true)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )
})
