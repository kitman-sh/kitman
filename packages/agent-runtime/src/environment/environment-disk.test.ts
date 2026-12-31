import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { RunnerSettings } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import type * as Scope from 'effect/Scope'
import * as TestClock from 'effect/testing/TestClock'
import { makeCheckEnvironments } from '../check-environments'
import { makeMemoryFiles } from '../memory-files.test-support'
import { Engine, EnvironmentImage, type EnvironmentWork, GiB } from './engine'
import { engineFiles } from './engine-files'
import { pausableEngine } from './engine-pause'
import { environmentDiskBudget, environmentDiskHost, makeEnvironmentDisk } from './environment-disk'
import { pinnedHarnesses } from './harness-releases'
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { parkedStep } from './parked-step'

const gib = 1024 ** 3

const hour = 60 * 60 * 1000

/** When every test begins, so that what was used at an hour before it is idle. */
const start = 100 * hour

const files = engineFiles('/data', 'runner-1')

const hash = (digit: string) => digit.repeat(64)

const image = EnvironmentImage.make(`registry.test/environment@sha256:${hash('0')}`)

const checkOf = (repoBindingId: string): EnvironmentWork => ({
  kind: 'check',
  runId: 'run-1',
  workUnitId: 'unit-1',
  repoBindingId
})

const seeds = `${files.state}/.cache/smolvm/image-seeds`

const unpacked = `${files.state}/.cache/smolvm/vms/_shared`

const snapshotOf = (repo: string) => `${files.snapshots}/workspace-1/${repo}/snapshot-1`

const imageOf = (repo: string, digit = '1') => `${files.images}/projects/${repo}/${hash(digit)}.tar`

type DiskState = {
  others: number
  setting: RunnerSettings['environmentDiskGib']
  mayDelete: boolean
  isMeasured: boolean
  versionInUse: string | undefined
  /** The unpacked snapshots a machine holds. */
  readonly leased: Set<string>
  /** What an Environment waits for before it is made. */
  creating: Effect.Effect<void>
  withheldSpare: Effect.Effect<void, never, Scope.Scope>
}

/** A Runner's Engine directory on a disk in memory of `size` GiB, on which other files take `others`. */
const onDisk = ({ size, others = 0 }: { readonly size: number; readonly others?: number }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start)
    const memory = makeMemoryFiles()
    const fake = makeInMemoryEngine()
    const inMemory = Context.get(yield* Layer.build(fake.layer), Engine)

    const state: DiskState = {
      others,
      setting: 'auto',
      mayDelete: true,
      isMeasured: true,
      versionInUse: '1.45.0',
      leased: new Set(),
      creating: Effect.void,
      withheldSpare: Effect.void
    }

    const engine = pausableEngine({
      ...inMemory,
      create: spec =>
        Effect.andThen(
          Effect.suspend(() => state.creating),
          inMemory.create(spec)
        )
    })

    const disk = yield* makeEnvironmentDisk({
      files,
      engine,
      settings: () => ({ environmentDiskGib: state.setting, concurrency: 1 }),
      mayDelete: () => state.mayDelete,
      versionInUse: Effect.sync(() => state.versionInUse),
      withheldSpare: Effect.suspend(() => state.withheldSpare),
      host: {
        space: Effect.sync(() => ({
          paths: [files.directory],
          size: size * gib,
          available: (size - state.others) * gib - memory.bytesIn(files.directory)
        })),
        use: Effect.sync(() =>
          state.isMeasured
            ? {
                snapshots: memory.bytesIn(files.snapshots),
                images: memory.bytesIn(files.images),
                harnesses: memory.bytesIn(files.harnesses),
                versions: memory.bytesIn(files.versions),
                state: memory.bytesIn(files.state)
              }
            : undefined
        ),
        flush: Effect.void,
        pruneUnpacked: checksum =>
          Effect.sync(() => {
            if (!state.leased.has(checksum)) memory.forget(`${unpacked}/${checksum}`)
          })
      }
    }).pipe(Effect.provideService(FileSystem.FileSystem, memory.fs))

    const put = (path: string, sizeGib: number, hoursAgo: number, usedBy?: string) =>
      memory.put(path, sizeGib * gib, start - hoursAgo * hour, usedBy)

    return {
      state,
      memory,
      engine,
      fake,
      disk,
      /** What it reports once it has looked, and made room. */
      looked: Effect.map(disk.check, () => disk.report()),
      put,
      putSnapshot: (repo: string, sizeGib: number, hoursAgo: number) => {
        put(`${snapshotOf(repo)}/snapshot`, sizeGib, hoursAgo, snapshotOf(repo))
        put(`${snapshotOf(repo)}/about.json`, 0, hoursAgo, snapshotOf(repo))
      },
      environmentFor: (repo: string) =>
        engine.engine.create({ runnerId: 'runner-1', work: checkOf(repo), image, cpus: 1, memory: GiB.make(1) })
    }
  })

describe("a Runner's machine", () => {
  it.live('measures each part of the Engine, a file with two names once, and has its smolvm delete copies', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const here = engineFiles(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-disk-' }), 'runner-1')
      const smolvm = `${here.versions}/1.44.0/smolvm`

      for (const directory of [here.harnesses, here.images, `${here.versions}/1.44.0`])
        yield* fs.makeDirectory(directory, { recursive: true })
      yield* fs.writeFile(`${here.harnesses}/codex`, new Uint8Array(4 * 1024 ** 2).fill(1))
      yield* fs.link(`${here.harnesses}/codex`, `${here.harnesses}/codex-in-a-set`)
      yield* fs.writeFile(`${here.images}/environment.tar`, new Uint8Array(1024 ** 2).fill(1))
      yield* fs.writeFileString(smolvm, `#!/bin/sh\necho "$*" >"${here.directory}/asked"\n`, { mode: 0o755 })

      const host = yield* environmentDiskHost({
        files: here,
        version: Effect.succeed('1.44.0'),
        space: Effect.undefined
      })

      const { harnesses = 0, images = 0, snapshots } = (yield* host.use) ?? {}
      expect(harnesses / 1024 ** 2).toBeCloseTo(4, 0)
      expect(images / 1024 ** 2).toBeCloseTo(1, 0)
      expect(snapshots).toBe(0)

      yield* host.flush
      yield* host.pruneUnpacked('0badcafe')
      expect(yield* fs.readFileString(`${here.directory}/asked`)).toBe(
        `--state-dir ${here.state} pack prune --artifact 0badcafe\n`
      )
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('measures nothing before there is an Engine', () =>
    Effect.gen(function* () {
      const host = yield* environmentDiskHost({
        files: engineFiles('/nowhere', 'runner-1'),
        version: Effect.undefined,
        space: Effect.undefined
      })

      expect(yield* host.use).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('the disk budget of Environments', () => {
  it('is a third of the disk on auto, never under 20 GiB nor above the disk, and a number as set', () => {
    expect(environmentDiskBudget('auto', 900 * gib)).toBe(300 * gib)
    expect(environmentDiskBudget('auto', 45 * gib)).toBe(20 * gib)
    expect(environmentDiskBudget('auto', 15 * gib)).toBe(15 * gib)
    expect(environmentDiskBudget(50, 900 * gib)).toBe(50 * gib)
    expect(environmentDiskBudget(500, 100 * gib)).toBe(100 * gib)
  })

  it.effect('deletes snapshots by last use before any image, and no more than it must', () =>
    Effect.gen(function* () {
      const { disk, looked, memory, put, putSnapshot, state } = yield* onDisk({ size: 900 })
      state.setting = 20
      putSnapshot('repo-1', 5, 3)
      putSnapshot('repo-2', 5, 9)
      putSnapshot('repo-3', 5, 5)
      put(imageOf('repo-1'), 10, 50)
      put(imageOf('repo-2'), 10, 40)

      yield* looked
      expect(memory.removed).toEqual([snapshotOf('repo-2'), snapshotOf('repo-3'), snapshotOf('repo-1')])
      expect(memory.bytesIn(files.directory)).toBe(20 * gib)

      put(imageOf('repo-3'), 10, 45)
      // How much is used is measured anew every minute.
      yield* TestClock.adjust('1 minute')
      expect(yield* looked).toMatchObject({ hasRoom: true, problem: undefined })
      expect(memory.removed.slice(3)).toEqual([imageOf('repo-1')])
      expect(disk.budgetGib(20)).toBe(20)
    })
  )

  it.effect('deletes images by last use, then what is no longer pinned, and never what is', () =>
    Effect.gen(function* () {
      const { looked, memory, put, state } = yield* onDisk({ size: 900 })
      const { current, previous } = pinnedHarnesses.codex

      const entryOf = ({ version, archives }: typeof current) =>
        `${files.harnesses}/codex/${version}-${archives[process.arch]?.sha256.slice(0, 12)}`

      const pinned = [entryOf(current), entryOf(previous), `${files.versions}/1.45.0`]
      const old = `${files.harnesses}/codex/0.1.0-aaaaaaaaaaaa`
      const oldEngine = `${files.versions}/1.40.0`
      const programs = ['1', '2'].map(digit => `${files.harnesses}/kitman/${digit.repeat(12)}`)
      const defaultImage = `${files.images}/environment.tar`
      state.setting = 20

      for (const path of pinned) put(`${path}/program`, 10, 90, path)
      put(defaultImage, 10, 90)
      put(`${old}/program`, 1, 80, old)
      put(`${oldEngine}/smolvm`, 1, 70, oldEngine)
      put(`${programs[0]}/kitman`, 1, 60, programs[0])
      put(`${programs[1]}/kitman`, 1, 50, programs[1])
      put(imageOf('repo-1'), 1, 2)
      put(imageOf('repo-2'), 1, 3)
      put(`${seeds}/${hash('a')}/storage.raw`, 1, 4)

      expect(yield* looked).toEqual({ hasRoom: false, problem: undefined })
      expect(memory.removed.filter(path => !path.includes('.evicting-'))).toEqual([
        `${seeds}/${hash('a')}`,
        imageOf('repo-2'),
        imageOf('repo-1'),
        old,
        oldEngine,
        programs[0]
      ])

      for (const path of [...pinned, defaultImage, programs[1] ?? '']) expect(memory.has(path)).toBe(true)
    })
  )

  it.effect('deletes nothing a live Environment uses, listed or on its way, nor what was used just now', () =>
    Effect.gen(function* () {
      const { engine, environmentFor, looked, memory, put, putSnapshot, state } = yield* onDisk({
        size: 100,
        others: 80
      })

      const old = `${files.harnesses}/sets/codex@0.1.0-aaaaaaaaaaaa`
      const oldEngine = `${files.versions}/1.40.0`
      const seed = `${seeds}/${hash('a')}`

      for (const repo of ['listed', 'paused', 'coming']) {
        putSnapshot(repo, 2, 20)
        put(imageOf(repo), 1, 20)
      }

      putSnapshot('recent', 1, 0.05)
      put(`${old}/codex/codex`, 1, 20, old)
      put(`${oldEngine}/smolvm`, 1, 20, oldEngine)
      put(`${seed}/storage.raw`, 1, 20)
      put(`${unpacked}/0badcafe/disk`, 1, 20)
      put(`${unpacked}/deadbeef/disk`, 1, 20)
      state.leased.add('0badcafe')

      yield* environmentFor('listed')
      const paused = yield* environmentFor('paused')
      yield* engine.engine.start(paused.id)
      yield* engine.engine.pause(paused.id)
      yield* engine.engine.create({
        runnerId: 'runner-1',
        work: { kind: 'other' },
        image,
        cpus: 1,
        memory: GiB.make(1),
        mounts: [{ source: old, target: '/opt/kitman' }]
      })

      // It is made only once the disk was looked at.
      state.creating = Deferred.await(yield* Deferred.make<void>())
      yield* Effect.forkChild(environmentFor('coming'), { startImmediately: true })
      expect(engine.launching()).toMatchObject([{ repoBindingId: 'coming' }])

      const report = yield* looked
      expect(memory.removed).toEqual([])
      expect(memory.has(`${unpacked}/deadbeef`)).toBe(false)
      expect(memory.has(`${unpacked}/0badcafe`)).toBe(true)

      for (const repo of ['listed', 'paused', 'coming']) {
        expect(memory.has(snapshotOf(repo))).toBe(true)
        expect(memory.has(imageOf(repo))).toBe(true)
      }

      for (const path of [snapshotOf('recent'), old, oldEngine, seed]) expect(memory.has(path)).toBe(true)
      expect(report.problem?.message).toContain('It deleted 1 snapshot copy.')
    })
  )

  it.effect('deletes the spare, and none is made meanwhile, only when it has to make room', () =>
    Effect.gen(function* () {
      const { disk, engine, memory, put, state } = yield* onDisk({ size: 100, others: 40 })
      const seed = `${seeds}/${hash('a')}`
      const archive = `${files.state}/.cache/smolvm-image-archives/${hash('b')}`
      const oldEngine = `${files.versions}/1.40.0`
      put(`${seed}/storage.raw`, 1, 20)
      put(`${archive}/image.tar`, 1, 20)
      put(`${oldEngine}/smolvm`, 1, 20, oldEngine)

      const { id } = yield* engine.engine.create({
        runnerId: 'runner-1',
        work: { kind: 'spare' },
        image,
        cpus: 1,
        memory: GiB.make(1)
      })

      const withheld: string[] = []

      state.withheldSpare = Effect.acquireRelease(
        Effect.andThen(
          Effect.sync(() => void withheld.push('withheld')),
          Effect.orDie(engine.engine.remove(id))
        ),
        () => Effect.sync(() => void withheld.push(`given back with ${disk.report().hasRoom ? '' : 'no '}room`))
      )

      yield* disk.check
      expect(withheld).toEqual([])
      expect(yield* engine.engine.list({})).toHaveLength(1)

      state.others = 90
      yield* disk.check
      expect(withheld).toEqual(['withheld', 'given back with no room'])

      for (const path of [seed, archive, oldEngine]) expect(memory.has(path)).toBe(false)
      expect(disk.report().problem?.message).toContain('It deleted 2 image copies and 1 Engine version.')
    })
  )

  it.effect('deletes nothing while the Engine does not say what is in use, or another process may use it', () =>
    Effect.gen(function* () {
      const { disk, fake, memory, putSnapshot, state } = yield* onDisk({ size: 100, others: 90 })
      putSnapshot('repo-1', 5, 20)
      yield* fake.stopService

      const looking = yield* Effect.forkChild(disk.check)
      yield* TestClock.adjust('6 seconds')
      yield* Fiber.join(looking)
      expect(disk.report().problem?.message).toContain('it cannot tell now what is in use')

      yield* fake.startService
      state.mayDelete = false
      yield* disk.check
      expect(memory.removed).toEqual([])
      expect(disk.report().hasRoom).toBe(false)

      state.mayDelete = true
      yield* disk.check
      expect(memory.removed).toEqual([snapshotOf('repo-1')])
    })
  )

  it.effect('removes a build that a crash cut off once it is old, and not one under way', () =>
    Effect.gen(function* () {
      const { looked, memory, put } = yield* onDisk({ size: 100, others: 90 })
      put(`${snapshotOf('old')}/snapshot`, 1, 2, snapshotOf('old'))
      put(`${snapshotOf('new')}/snapshot`, 1, 0.5, snapshotOf('new'))
      const staging = (repo: string) => `${files.images}/projects/${repo}/.build-1`
      put(`${staging('old')}/image.tar`, 1, 2, staging('old'))
      put(`${staging('new')}/image.tar`, 1, 0.5, staging('new'))

      yield* looked
      expect(memory.removed).toEqual([snapshotOf('old'), staging('old')])
    })
  )

  it.effect(
    'reports what it deleted and what takes room while that is not enough, and nothing once there is room',
    () =>
      Effect.gen(function* () {
        const { disk, environmentFor, looked, put, putSnapshot, state } = yield* onDisk({ size: 100, others: 80 })
        putSnapshot('repo-1', 2, 20)
        putSnapshot('repo-2', 2, 21)
        put(imageOf('repo-1'), 1, 20)
        putSnapshot('live', 3, 20)
        put(`${files.state}/.cache/smolvm/vms/machine/overlay`, 9, 1)
        yield* environmentFor('live')

        const { hasRoom, problem } = yield* looked
        expect(hasRoom).toBe(false)
        expect(problem).toMatchObject({
          code: 'disk_nearly_full',
          message: `The disk is nearly full, so this Runner starts no new work in VMs until there is room: 8.0 GiB free of 100.0 GiB where ${files.directory} is. It deleted 2 snapshots and 1 image. What still takes room: other files on that disk 80.0 GiB, Environments and caches 9.0 GiB and snapshots 3.0 GiB.`
        })
        // It says so for as long as the disk is nearly full.
        expect((yield* looked).problem).toEqual(problem)

        state.others = 40
        expect(yield* looked).toEqual({ hasRoom: true, problem: undefined })

        state.others = 86
        expect((yield* looked).problem?.message).toContain('It found nothing unused to delete.')
        expect(disk.budgetGib('auto')).toBe(33.33)
      })
  )

  it.effect('goes by the free space alone when it cannot measure what is used', () =>
    Effect.gen(function* () {
      const { looked, memory, putSnapshot, state } = yield* onDisk({ size: 900 })
      state.setting = 20
      state.isMeasured = false
      putSnapshot('repo-1', 50, 20)
      expect(yield* looked).toEqual({ hasRoom: true, problem: undefined })

      state.others = 840
      yield* looked
      expect(memory.removed).toEqual([snapshotOf('repo-1')])
    })
  )

  it.effect(
    'deletes paused Environments longest paused first before any snapshot, and a deleted parked Step falls back',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(start)
        const memory = makeMemoryFiles()
        const fake = makeInMemoryEngine()
        const inMemory = Context.get(yield* Layer.build(fake.layer), Engine)
        const vmPaths = new Map<string, string>()

        const rawEngine = {
          ...inMemory,
          remove: (id: string) =>
            Effect.andThen(
              inMemory.remove(id),
              Effect.sync(() => {
                const path = vmPaths.get(id)

                if (path !== undefined) {
                  vmPaths.delete(id)
                  memory.forget(path)
                }
              })
            )
        }

        const engine = pausableEngine(rawEngine)
        const environments = makeCheckEnvironments({ engine: engine.engine, runnerId: 'runner-1', noteKey: 'note-key' })

        const disk = yield* makeEnvironmentDisk({
          files,
          engine,
          settings: () => ({ environmentDiskGib: 20, concurrency: 1 }),
          mayDelete: () => true,
          versionInUse: Effect.succeed('1.45.0'),
          withheldSpare: Effect.void,
          paused: {
            pausedAt: environments.pausedAt,
            remove: environments.removePaused
          },
          host: {
            space: Effect.sync(() => ({
              paths: [files.directory],
              size: 900 * gib,
              available: 900 * gib - memory.bytesIn(files.directory)
            })),
            use: Effect.sync(() => ({
              snapshots: memory.bytesIn(files.snapshots),
              images: memory.bytesIn(files.images),
              harnesses: memory.bytesIn(files.harnesses),
              versions: memory.bytesIn(files.versions),
              state: memory.bytesIn(files.state)
            })),
            flush: Effect.void,
            pruneUnpacked: () => Effect.void
          }
        }).pipe(Effect.provideService(FileSystem.FileSystem, memory.fs))

        // Old snapshot on disk (10 GiB, older mtime than the paused Environments).
        const snap = snapshotOf('repo-snap')
        memory.put(`${snap}/snapshot`, 10 * gib, start - 10 * hour, snap)
        memory.put(`${snap}/about.json`, 0, start - 10 * hour, snap)

        // Parked Step paused first (T = start - 2h, 8 GiB on disk).
        yield* TestClock.setTime(start - 2 * hour)

        const older = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* environments.using(
              { workUnitId: 'step-parked', kind: 'agent' },
              Effect.flatMap(
                engine.engine.create({
                  runnerId: 'runner-1',
                  work: { kind: 'agent', runId: 'run-1', workUnitId: 'step-parked', repoBindingId: 'repo-1' },
                  image,
                  cpus: 1,
                  memory: GiB.make(4)
                }),
                created => Effect.as(engine.engine.start(created.id), created.id)
              )
            )

            yield* environments.park(env)
            const path = `${files.state}/.cache/smolvm/vms/${env}/mem`
            vmPaths.set(env, path)
            memory.put(path, 8 * gib, start - 2 * hour)

            return env
          })
        )

        // Idle Run Environment paused later (T = start - 1h, 8 GiB on disk).
        yield* TestClock.setTime(start - hour)

        const newer = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* environments.using(
              { workUnitId: 'step-idle', kind: 'agent' },
              Effect.flatMap(
                engine.engine.create({
                  runnerId: 'runner-1',
                  work: { kind: 'agent', runId: 'run-2', workUnitId: 'step-idle', repoBindingId: 'repo-2' },
                  image,
                  cpus: 1,
                  memory: GiB.make(4)
                }),
                created => Effect.as(engine.engine.start(created.id), created.id)
              )
            )

            yield* environments.tryClaimForRun('run-2', env)
            yield* environments.idleForRun(env, { runId: 'run-2', repoBindingId: 'repo-2', hasLogin: false })
            const path = `${files.state}/.cache/smolvm/vms/${env}/mem`
            vmPaths.set(env, path)
            memory.put(path, 8 * gib, start - hour)

            return env
          })
        )

        yield* TestClock.setTime(start)
        yield* environments.pauseNextIdle(new Set())

        // Total is 26 GiB > 20 GiB budget. Deleting `older` (8 GiB) drops it to 18 GiB <= 20 GiB.
        yield* disk.check
        expect(disk.report()).toEqual({ hasRoom: true, problem: undefined })
        expect(memory.has(snap)).toBe(true)
        expect(memory.removed).toEqual([])
        expect(yield* engine.engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: newer, state: 'paused' }])
        // Its parked Environment is gone, so the Run's next Step sees no parked Environment and starts from the checkpoint.
        expect(
          yield* Effect.scoped(parkedStep({ engine: engine.engine, environments, files }, 'step-parked'))
        ).toBeUndefined()
        expect(older).not.toBe(newer)
      })
  )

  it.effect('uses a stable firstSeenPaused order when pausedAt is unknown after a restart', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start - hour)
      const memory = makeMemoryFiles()
      const fake = makeInMemoryEngine()
      const inMemory = Context.get(yield* Layer.build(fake.layer), Engine)
      const vmPaths = new Map<string, string>()

      const rawEngine = {
        ...inMemory,
        remove: (id: string) =>
          Effect.andThen(
            inMemory.remove(id),
            Effect.sync(() => {
              const path = vmPaths.get(id)

              if (path !== undefined) {
                vmPaths.delete(id)
                memory.forget(path)
              }
            })
          )
      }

      const engine = pausableEngine(rawEngine)
      const removed: string[] = []

      const createPaused = (workUnitId: string, runId: string, repoBindingId: string, sizeGib: number) =>
        Effect.gen(function* () {
          const created = yield* engine.engine.create({
            runnerId: 'runner-1',
            work: { kind: 'agent', runId, workUnitId, repoBindingId },
            image,
            cpus: 1,
            memory: GiB.make(4)
          })

          yield* engine.engine.start(created.id)
          yield* engine.engine.pause(created.id)
          const path = `${files.state}/.cache/smolvm/vms/${created.id}/mem`
          vmPaths.set(created.id, path)
          memory.put(path, sizeGib * gib, start)

          return created.id
        })

      const disk = yield* makeEnvironmentDisk({
        files,
        engine,
        settings: () => ({ environmentDiskGib: 20, concurrency: 1 }),
        mayDelete: () => true,
        versionInUse: Effect.succeed('1.45.0'),
        withheldSpare: Effect.void,
        paused: {
          pausedAt: () => undefined,
          remove: id =>
            rawEngine.remove(id).pipe(
              Effect.tap(() => Effect.sync(() => removed.push(id))),
              Effect.as(true),
              Effect.orElseSucceed(() => false)
            )
        },
        host: {
          space: Effect.sync(() => ({
            paths: [files.directory],
            size: 900 * gib,
            available: 900 * gib - memory.bytesIn(files.directory)
          })),
          use: Effect.sync(() => ({
            snapshots: memory.bytesIn(files.snapshots),
            images: memory.bytesIn(files.images),
            harnesses: memory.bytesIn(files.harnesses),
            versions: memory.bytesIn(files.versions),
            state: memory.bytesIn(files.state)
          })),
          flush: Effect.void,
          pruneUnpacked: () => Effect.void
        }
      }).pipe(Effect.provideService(FileSystem.FileSystem, memory.fs))

      // First paused Environment (`first`) is seen when within the 20 GiB budget.
      const first = yield* createPaused('step-z', 'run-z', 'repo-z', 12)
      yield* disk.check
      expect(removed).toEqual([])

      // Second paused Environment appears later when total (24 GiB) exceeds the 20 GiB budget.
      yield* TestClock.setTime(start)
      const second = yield* createPaused('step-a', 'run-a', 'repo-a', 12)
      // An earlier check recorded `first`'s timestamp without overwriting it, so `first` is evicted before `second`.
      yield* disk.check
      expect(removed).toEqual([first])
      expect(yield* engine.engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: second, state: 'paused' }])
    })
  )
})
