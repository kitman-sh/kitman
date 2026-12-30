import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { engineRunningHere, inVm, verifying } from './check-engine.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork } from './checked-origin.test-support'
import { type EngineValue, EnvironmentImage } from './environment/engine'
import { CheckPostgresUnavailable } from './check-postgres-container'
import {
  makeEnvironmentSnapshots,
  snapshotAboutFile,
  type SnapshotContent,
  snapshotIdentity,
  snapshotKey,
  SnapshotNotMade,
  snapshotRetryTime
} from './environment-snapshots'
import {
  declaring,
  setup,
  installed,
  onPostgres,
  installing,
  withPostgres,
  takingNoFiles,
  checkingNothingOut,
  notBuiltSaid,
  runner
} from './environment-snapshots.test-support'

const keyNamed = (madeOf: string, size = 'small') => ({ madeOf, size })

// The scripts are written for the GNU tools of an Environment.
describe.skipIf(process.platform !== 'linux')('The snapshots Environments start from', () => {
  it.live('are kept when only bringing the repository fails, and no end of theirs is reported', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      yield* verify(work)
      yield* built(1)
      const triedOut = here.restored.length
      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })

      const engine = takingNoFiles(here.engine, here.restored, () => true)

      const outcome = yield* verifying(
        {
          sandbox: inVm(engine, undefined, { environments, snapshots }),
          resolveChecks: ({ checks }) => Effect.succeed({ checks })
        },
        work
      )

      const reported: string[] = []
      yield* environments.report(ends => Effect.sync(() => void reported.push(...ends.map(end => end.environment))))

      expect(outcome.evidence?.head.checks).toMatchObject([{ outputTail: 'lock of main\n' }])
      expect(here.restored).toHaveLength(triedOut + 1)
      expect(reported).toHaveLength(1)
      expect(here.restored).not.toContain(reported[0])
      expect(here.saved).toHaveLength(1)
      expect(yield* fs.exists(here.saved[0] ?? '')).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are built again once bringing the repository failed three times in a row', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      yield* verify(work)
      yield* built(1)
      const [broken = ''] = here.saved

      const verifyWhere = (isBroken: boolean) =>
        verifying(
          {
            sandbox: inVm(
              takingNoFiles(here.engine, here.restored, () => isBroken),
              undefined,
              { snapshots }
            ),
            resolveChecks: ({ checks }) => Effect.succeed({ checks })
          },
          work
        )

      for (const isBroken of [true, true, false, true, true]) yield* verifyWhere(isBroken)
      expect(yield* fs.exists(broken)).toBe(true)

      expect((yield* verifyWhere(true)).evidence?.head.checks).toMatchObject([{ outputTail: 'lock of main\n' }])
      yield* built(2)
      expect(yield* fs.exists(broken)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('give way to the image when their checkout fails, and are built again once it did three times in a row', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      yield* verify(work)
      yield* built(1)
      const [broken = ''] = here.saved
      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })

      const verifyWhere = (isBroken: boolean) =>
        verifying(
          {
            sandbox: inVm(
              checkingNothingOut(here.engine, here.restored, () => isBroken),
              undefined,
              { environments, snapshots }
            ),
            resolveChecks: ({ checks }) => Effect.succeed({ checks })
          },
          work
        )

      const fromImage = [{ status: 'passed', outputTail: 'lock of main\n' }]
      const fromSnapshot = [{ status: 'passed', outputTail: 'lock of main\nlock of main\n' }]

      for (const isBroken of [true, true, false, true, true])
        expect((yield* verifyWhere(isBroken)).evidence?.head.checks).toMatchObject(isBroken ? fromImage : fromSnapshot)

      expect(yield* fs.exists(broken)).toBe(true)
      expect((yield* verifyWhere(true)).evidence?.head.checks).toMatchObject(fromImage)
      yield* built(2)
      expect(yield* fs.exists(broken)).toBe(false)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are not blamed when the machine ends the VM of one for memory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      yield* verify(work)
      yield* built(1)
      const [kept = ''] = here.saved

      const endingAt = (isEnding: (command: readonly string[]) => boolean): EngineValue => ({
        ...here.engine,
        run: (environment, spec) =>
          here.restored.includes(environment) && isEnding(spec.command)
            ? Effect.andThen(here.memory.kill(environment, 'out_of_memory'), here.engine.run(environment, spec))
            : here.engine.run(environment, spec)
      })

      const whileReadied = endingAt(() => true)
      const whileCheckedOut = endingAt(command => command.some(word => word.endsWith('/checkout-1')))

      for (const engine of [whileReadied, whileCheckedOut, whileReadied, whileCheckedOut])
        expect(
          yield* verifying(
            {
              sandbox: inVm(engine, undefined, { snapshots }),
              resolveChecks: ({ checks }) => Effect.succeed({ checks })
            },
            work
          )
        ).toMatchObject({ status: 'failed', outOfMemory: { work: { kind: 'setup' } } })

      expect(yield* fs.exists(kept)).toBe(true)
      expect(here.saved).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are not saved when setup leaves what git cannot delete', ({ skip }) => {
    const said: string[] = []

    return Effect.gen(function* () {
      // Root can delete what a closed directory holds.
      skip(process.getuid?.() === 0)

      const repository = yield* checkedOrigin({
        main: declaring({ commands: { setup: 'mkdir closed && touch closed/file && chmod 500 closed' } }),
        feature: {}
      })

      const { here, kept, verify } = yield* runner
      const work = checkedWork(repository, [{ name: 'test', command: 'true' }])
      expect((yield* verify(work)).evidence?.head.checks).toMatchObject([{ status: 'passed' }])

      yield* Effect.sync(() => said.length > 0).pipe(
        Effect.repeat({ until: heard => heard, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('20 seconds')
      )
      expect((yield* verify(work)).evidence?.head.checks).toMatchObject([{ status: 'passed' }])

      expect(said).toEqual([expect.stringContaining('closed/file')])
      expect(here.saved).toEqual([])
      expect(yield* kept).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(BunServices.layer, notBuiltSaid(said))))
  })

  it.effect('are named by the digest in the name of an image built for a project, without a read of it', () =>
    Effect.gen(function* () {
      const { engine } = yield* engineRunningHere()

      const keyOf = (digit: string) =>
        snapshotKey({
          engine,
          owner: { workspaceId: 'workspace-1', repoBindingId: 'repo-1' },
          image: EnvironmentImage.make(`/nowhere/${digit.repeat(64)}.tar`),
          size: { cpus: 1, memory: 2 },
          base: { revision: 'r', setup: 's', lockfiles: 'l', versions: 'v', services: 'p', secrets: 'n' }
        })

      expect(yield* keyOf('a')).toEqual(yield* keyOf('a'))
      expect((yield* keyOf('a')).madeOf).not.toBe((yield* keyOf('b')).madeOf)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stop no measure or command by a check that is not valid', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({
        main: {
          ...installing,
          ...declaring({
            commands: { setup, look: 'echo looked' },
            checks: { test: { command: 'true', directory: '../outside' } }
          })
        },
        feature: {}
      })

      const { here, verify } = yield* runner
      const looked = yield* verify({ ...checkedWork(repository, []), command: { run: 'look' } })

      const measured = yield* verify({
        ...checkedWork(repository, []),
        measure: {
          base: 'origin/main',
          samples: 1,
          calibrate: false,
          plan: { command: 'true', metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] }
        }
      })

      expect(looked.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
      expect(measured).toMatchObject({ status: 'completed' })
      expect(here.saved).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are used no more once the checks have a Secret that setup already named', () =>
    Effect.gen(function* () {
      const names = { commands: { setup: 'echo "$REGISTRY_TOKEN" >token' } }
      const repository = yield* checkedOrigin({ main: declaring(names), feature: {} })
      const { here, kept, verify, built } = yield* runner
      const work = checkedWork(repository, [{ name: 'test', command: 'true' }])
      yield* verify(work)
      yield* built(1)
      const triedOut = here.restored.length

      yield* repository.git('checkout', '--quiet', 'main')
      yield* repository.write(
        declaring({ ...names, checks: { publishes: { command: 'true', secrets: ['REGISTRY_TOKEN'] } } })
      )
      yield* repository.git('commit', '--quiet', '--all', '-m', 'with a Secret')
      yield* verify(work)

      yield* kept.pipe(
        Effect.repeat({ until: names => names.length === 0, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('20 seconds')
      )
      yield* verify(work)

      expect(here.restored).toHaveLength(triedOut)
      expect(here.saved).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leave no Postgres behind that does not answer, and start another', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: { ...installing, ...withPostgres }, feature: {} })
      const { here, verify, built } = yield* runner
      const work = checkedWork(repository, [onPostgres])
      yield* verify(work)
      yield* built(1)
      const before = (yield* here.dockerCalls).length
      yield* here.silencePostgres('snapshot')
      const outcome = yield* verify(work)
      const since = (yield* here.dockerCalls).slice(before)

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
      expect(since.filter(call => call.startsWith('run '))).toHaveLength(2)
      expect(since.filter(call => call.startsWith('rm ') && call.includes('snapshot'))).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('are tried again an hour after a build failed, whatever it failed on, and not when that lasts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-snapshots-' })
      const snapshots = yield* makeEnvironmentSnapshots({ directory })
      const tries = { failing: 0, dying: 0, lasting: 0 }

      const ends = {
        failing: Effect.fail(new CheckPostgresUnavailable({ reason: 'the registry was away' })),
        dying: Effect.die('a fault'),
        lasting: Effect.fail(new SnapshotNotMade({ reason: 'its setup names a Secret' }))
      }

      const build = (repoBindingId: keyof typeof tries, size?: string) =>
        Effect.gen(function* () {
          const tried = yield* Deferred.make<void>()

          yield* snapshots.build({ workspaceId: 'workspace-1', repoBindingId }, keyNamed('key', size), 'revision', () =>
            Effect.gen(function* () {
              tries[repoBindingId] += 1
              yield* Deferred.succeed(tried, undefined)

              return yield* ends[repoBindingId]
            })
          )

          return tried
        })

      for (const kind of ['failing', 'dying', 'lasting'] as const) {
        yield* Effect.flatMap(build(kind), Deferred.await)
        // Its failure is noted once its directory is gone.
        yield* fs.readDirectory(`${directory}/workspace-1/${kind}`).pipe(
          Effect.andThen(names => (names.length === 0 ? Effect.void : Effect.fail('not yet' as const))),
          Effect.eventually
        )
        yield* Effect.yieldNow
        yield* build(kind)
      }

      expect(tries).toEqual({ failing: 1, dying: 1, lasting: 1 })
      yield* TestClock.adjust(snapshotRetryTime)

      for (const kind of ['failing', 'dying'] as const) yield* Effect.flatMap(build(kind), Deferred.await)
      yield* build('lasting')
      expect(tries).toEqual({ failing: 2, dying: 2, lasting: 1 })

      yield* Effect.flatMap(build('lasting', 'large'), Deferred.await)
      yield* Effect.yieldNow
      yield* build('lasting')
      expect(tries.lasting).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keep the Postgres that was ready for their checks when another attempt takes them up', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const gate = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-gate-' })}/open`
      const repository = yield* checkedOrigin({ main: { ...installing, ...withPostgres }, feature: {} })
      const { here, snapshots, verify, built } = yield* runner

      const work = checkedWork(repository, [
        { ...onPostgres, command: `while [ ! -e ${gate} ]; do sleep 0.05; done; ${onPostgres.command}` }
      ])

      yield* fs.writeFileString(gate, '')
      yield* verify(work)
      yield* built(1)
      yield* fs.remove(gate)

      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const resolveChecks = () => Effect.succeed({ checks: work.checks })
      const ranBefore = here.memory.ran.length
      const startsBefore = (yield* here.dockerCalls).filter(call => call.startsWith('run ')).length

      const stopped = yield* Effect.forkChild(
        verifying({ sandbox: inVm(here.engine, undefined, { environments, snapshots }), resolveChecks }, work)
      )

      yield* Effect.sync(() => here.memory.ran.slice(ranBefore).some(({ name }) => name === 'database')).pipe(
        Effect.repeat({ until: runs => runs, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('20 seconds')
      )
      yield* environments.leave(work.id)
      yield* Fiber.interrupt(stopped)
      yield* fs.writeFileString(gate, '')

      const again = yield* verifying({ sandbox: inVm(here.engine, undefined, { snapshots }), resolveChecks }, work)
      const starts = (yield* here.dockerCalls).filter(call => call.startsWith('run ')).slice(startsBefore)

      expect(again.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
      expect(starts).toEqual([expect.stringContaining('baseline')])
      expect(here.memory.ran.slice(ranBefore).filter(({ name }) => name === 'database')).toHaveLength(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('hold no container or process that setup left, which it starts again', () =>
    Effect.gen(function* () {
      const serving = [
        'mkdir -p node_modules',
        'touch node_modules/server',
        'mv node_modules/server node_modules/of-snapshot',
        'docker create container of-setup',
        '{ sleep 300 >/dev/null 2>&1 & echo $! >node_modules/server; }'
      ].join(' && ')

      const repository = yield* checkedOrigin({
        main: { ...installing, ...declaring({ commands: { setup: serving } }) },
        feature: {}
      })

      const { here, verify, built } = yield* runner

      const work = checkedWork(repository, [
        { name: 'containers', command: 'docker ps' },
        // `kill -0` finds one that ended too, until its parent asks for its exit code.
        { name: 'server', command: 'grep -q sleep "/proc/$(cat node_modules/server)/cmdline"' },
        {
          name: 'of-snapshot',
          command: 'test -s node_modules/of-snapshot && ! grep -q sleep "/proc/$(cat node_modules/of-snapshot)/cmdline"'
        }
      ])

      yield* verify(work)
      yield* built(1)

      expect((yield* verify(work)).evidence?.head.checks).toMatchObject([
        { outputTail: 'of-setup\n' },
        { status: 'passed' },
        { status: 'passed' }
      ])
      expect(here.saved).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are built only while no other process of the Runner uses its directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-snapshots-' })
      const owner = { workspaceId: 'workspace-1', repoBindingId: 'repo-1' }
      const started = yield* Deferred.make<void>()
      const mayEnd = yield* Deferred.make<void>()
      let isAlone = true

      const older = yield* makeEnvironmentSnapshots({ directory, isAlone: () => isAlone })
      const newer = yield* makeEnvironmentSnapshots({ directory, isAlone: () => isAlone })

      const building = (snapshots: typeof older, key: string, before: Effect.Effect<void>) =>
        snapshots.build(owner, keyNamed(key), 'revision', file =>
          before.pipe(
            Effect.andThen(fs.writeFileString(file, key)),
            Effect.as({ revision: 'revision', lfsObjects: [] })
          )
        )

      const found = (key: string) =>
        newer
          .find(owner, keyNamed(key))
          .pipe(
            Effect.repeat({ until: snapshot => snapshot !== undefined, schedule: Schedule.spaced('20 millis') }),
            Effect.timeout('20 seconds')
          )

      yield* building(older, 'older', Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(mayEnd)))
      yield* Deferred.await(started)
      isAlone = false
      yield* building(newer, 'newer', Effect.void)
      yield* Deferred.succeed(mayEnd, undefined)

      expect(yield* found('older')).toBeDefined()
      expect(yield* newer.find(owner, keyNamed('newer'))).toBeUndefined()

      isAlone = true
      yield* building(newer, 'newer', Effect.void)
      expect(yield* found('newer')).toBeDefined()
      expect(yield* newer.find(owner, keyNamed('older'))).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are built only while the disk has room, and show when one was last started from', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-snapshots-' })
      const owner = { workspaceId: 'workspace-1', repoBindingId: 'repo-1' }
      let hasRoom = false
      let builds = 0
      const snapshots = yield* makeEnvironmentSnapshots({ directory, hasRoom: () => hasRoom })

      const build = snapshots.build(owner, keyNamed('key'), 'revision', file =>
        Effect.gen(function* () {
          builds += 1
          yield* fs.writeFileString(file, 'saved')

          return { revision: 'revision', lfsObjects: [] }
        }).pipe(Effect.orDie)
      )

      yield* build
      expect(yield* fs.readDirectory(directory)).toEqual([])

      hasRoom = true
      yield* build

      const { directory: built = '' } =
        (yield* snapshots
          .find(owner, keyNamed('key'))
          .pipe(
            Effect.repeat({ until: snapshot => snapshot !== undefined, schedule: Schedule.spaced('20 millis') }),
            Effect.timeout('20 seconds')
          )) ?? {}

      expect(builds).toBe(1)
      yield* fs.utimes(built, 1000, 1000)
      yield* snapshots.find(owner, keyNamed('another key'))
      const usedAt = Effect.map(fs.stat(built), ({ mtime }) => Option.getOrUndefined(mtime)?.getTime() ?? 0)
      expect(yield* usedAt).toBe(1_000_000)

      const before = yield* Clock.currentTimeMillis
      yield* snapshots.find(owner, keyNamed('key'))
      expect(yield* usedAt).toBeGreaterThanOrEqual(before - 1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are built by no Run on another branch', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, verify } = yield* runner
      const work = { ...checkedWork(repository, [installed]), baseline: 'origin/other' }
      yield* verify(work)
      yield* verify(work)

      expect(here.saved).toEqual([])
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('give a command their tools, and a checkout with nothing of setup in it', () =>
    Effect.gen(function* () {
      const files = declaring({ commands: { setup, look: 'ls -A; git status --porcelain' } })
      const repository = yield* checkedOrigin({ main: { ...installing, ...files }, feature: {} })
      const { here, verify, built } = yield* runner
      const work = { ...checkedWork(repository, []), command: { run: 'look' } }
      yield* verify(work)
      yield* built(1)
      const triedOut = here.restored.length
      const outcome = yield* verify(work)

      expect(here.restored).toHaveLength(triedOut + 1)
      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
      expect(encodeUnknownJsonStringSync(outcome.evidence?.commanded)).not.toContain('node_modules')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reuses owner-scoped kept snapshots across sizes matching runtime identity without building', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-snapshots-' })
      const owner = { workspaceId: 'workspace-1', repoBindingId: 'repo-1' }
      const otherWorkspace = { workspaceId: 'workspace-2', repoBindingId: 'repo-1' }
      const otherRepo = { workspaceId: 'workspace-1', repoBindingId: 'repo-2' }
      const image = EnvironmentImage.make(`/nowhere/${'a'.repeat(64)}.tar`)
      const otherImage = EnvironmentImage.make(`/nowhere/${'b'.repeat(64)}.tar`)
      const engine = { version: Effect.succeed('1.2.3') }
      const baseIdentity = yield* snapshotIdentity({ engine, image, size: { cpus: 2, memory: 4 } })

      const writeSnapshot = (
        targetOwner: typeof owner,
        entryName: string,
        content: Partial<SnapshotContent>,
        mtimeSeconds: number
      ) =>
        Effect.gen(function* () {
          const entry = `${directory}/${targetOwner.workspaceId}/${targetOwner.repoBindingId}/${entryName}`
          yield* fs.makeDirectory(entry, { recursive: true })
          yield* fs.writeFileString(`${entry}/snapshot`, 'saved')
          yield* fs.writeFileString(
            `${entry}/${snapshotAboutFile}`,
            encodeUnknownJsonStringSync({
              key: { madeOf: entryName, size: `${content.cpus ?? 1} CPUs, ${content.memoryGiB ?? 2} GiB` },
              content: { revision: 'rev-1', lfsObjects: [], ...content }
            })
          )
          yield* fs.utimes(entry, mtimeSeconds, mtimeSeconds)

          return entry
        })

      // Without an engine, findExistingForStep returns undefined and builds nothing.
      const withoutEngine = yield* makeEnvironmentSnapshots({ directory })
      yield* writeSnapshot(owner, 'exact-no-engine', { ...baseIdentity, cpus: 2, memoryGiB: 4 }, 5000)
      expect(yield* withoutEngine.findExistingForStep(owner, { image, cpus: 2, memory: 4 })).toBeUndefined()

      // Clear and test full matching rules with an engine.
      yield* fs.remove(directory, { recursive: true, force: true })
      const snapshots = yield* makeEnvironmentSnapshots({ directory, engine })

      // Legacy about.json without identity/size fields decodes cleanly and is skipped.
      yield* writeSnapshot(owner, 'legacy', {}, 9000)
      // Mismatching each of the four identity fields is skipped.
      yield* writeSnapshot(
        owner,
        'bad-image',
        {
          ...baseIdentity,
          imageDigest: (yield* snapshotIdentity({ engine, image: otherImage, size: { cpus: 2, memory: 4 } }))
            .imageDigest
        },
        9000
      )
      yield* writeSnapshot(owner, 'bad-engine', { ...baseIdentity, engineVersion: '9.9.9' }, 9000)
      yield* writeSnapshot(owner, 'bad-cpu', { ...baseIdentity, cpuModel: 'other-cpu-model' }, 9000)
      yield* writeSnapshot(owner, 'bad-layout', { ...baseIdentity, layout: baseIdentity.layout + 1 }, 9000)
      // Oversized and undersized entries are skipped.
      yield* writeSnapshot(owner, 'too-many-cpus', { ...baseIdentity, cpus: 5, memoryGiB: 4 }, 9000)
      yield* writeSnapshot(owner, 'too-much-memory', { ...baseIdentity, cpus: 2, memoryGiB: 9 }, 9000)
      yield* writeSnapshot(owner, 'zero-cpus', { ...baseIdentity, cpus: 0, memoryGiB: 2 }, 9000)
      yield* writeSnapshot(owner, 'tiny-memory', { ...baseIdentity, cpus: 1, memoryGiB: 1 }, 9000)
      // Other Workspace and other RepoBinding are never scanned.
      yield* writeSnapshot(otherWorkspace, 'other-ws', { ...baseIdentity, cpus: 4, memoryGiB: 8 }, 9999)
      yield* writeSnapshot(otherRepo, 'other-repo', { ...baseIdentity, cpus: 4, memoryGiB: 8 }, 9999)

      expect(yield* snapshots.findExistingForStep(owner, { image, cpus: 4, memory: 8 })).toBeUndefined()

      // Among bounded cross-size matches, the most recently modified is selected.
      yield* writeSnapshot(owner, 'older-small', { ...baseIdentity, cpus: 1, memoryGiB: 2 }, 1000)
      const newerMedium = yield* writeSnapshot(owner, 'newer-medium', { ...baseIdentity, cpus: 2, memoryGiB: 4 }, 2000)
      const beforeHit = yield* Clock.currentTimeMillis
      const crossHit = yield* snapshots.findExistingForStep(owner, { image, cpus: 4, memory: 8 })
      expect(crossHit?.directory).toBe(newerMedium)
      const hitMtime = Option.getOrUndefined((yield* fs.stat(newerMedium)).mtime)?.getTime() ?? 0
      expect(hitMtime).toBeGreaterThanOrEqual(beforeHit - 1)

      // An exact { cpus, memory } match wins over a newer smaller match.
      const exact = yield* writeSnapshot(owner, 'exact', { ...baseIdentity, cpus: 4, memoryGiB: 8 }, 1500)
      yield* fs.utimes(newerMedium, 3000, 3000)
      const exactHit = yield* snapshots.findExistingForStep(owner, { image, cpus: 4, memory: 8 })
      expect(exactHit?.directory).toBe(exact)

      // No snapshot fits a request smaller than every matching snapshot.
      expect(yield* snapshots.findExistingForStep(owner, { image, cpus: 1, memory: 1 })).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('records runtime identity and size fields in about.json when saving a snapshot', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, verify, built } = yield* runner
      yield* verify(checkedWork(repository, [installed]))
      yield* built(1)
      const [saved = ''] = here.saved
      const aboutPath = saved.replace(/\/snapshot$/u, `/${snapshotAboutFile}`)
      const about = Option.getOrUndefined(decodeJsonStringOption(yield* fs.readFileString(aboutPath)))

      expect(about).toMatchObject({
        content: {
          imageDigest: expect.any(String),
          engineVersion: expect.any(String),
          cpuModel: expect.any(String),
          layout: 1,
          cpus: expect.any(Number),
          memoryGiB: expect.any(Number)
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
