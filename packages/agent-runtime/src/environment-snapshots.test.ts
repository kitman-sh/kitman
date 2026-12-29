import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { VerificationWorkUnit } from '@kitman/core'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { RepositoryProfile } from '@kitman-sh/sdk/repository'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { engineRunningHere, inVm, verifying } from './check-engine.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork } from './checked-origin.test-support'
import { Engine, EngineRefused, type EngineValue, EnvironmentImage } from './environment/engine'
import { type EnvironmentSize, SizeReports } from './environment/environment-sizes'
import { measuredEngine } from './environment/measured-engine'
import { CheckPostgresUnavailable } from './check-postgres-container'
import { reportsHere } from './environment-reports.test-support'
import {
  makeEnvironmentSnapshots,
  snapshotAboutFile,
  snapshotKey,
  SnapshotNotMade,
  snapshotRetryTime
} from './environment-snapshots'
import { budget } from './check-environment.test-support'
import { budgetWithMemory } from './resource-budget'
import type { EnvironmentSandbox } from './verification-executor'

const declaring = (profile: RepositoryProfile) => ({
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync(profile)})
`
})

/** The key of a snapshot of `madeOf` in an Environment of `size`. */
const keyNamed = (madeOf: string, size = 'small') => ({ madeOf, size })

/** A setup that notes each lockfile it installed from in what it leaves. */
const setup = 'mkdir -p node_modules && cat bun.lock >>node_modules/installed'

const installed = {
  name: 'installed',
  command: 'cat node_modules/installed; git status --porcelain; git fsck --connectivity-only --no-dangling'
}

const onPostgres = { name: 'database', command: 'printf %s "$POSTGRES_URL"' }

const installing = {
  '.gitignore': 'node_modules\n',
  'bun.lock': 'lock of main\n',
  ...declaring({ commands: { setup } })
}

const withPostgres = declaring({
  commands: { setup },
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})

/** `engine` with no Environment of `restored` taking a file while `isBroken`. */
const takingNoFiles = (engine: EngineValue, restored: readonly string[], isBroken: () => boolean): EngineValue => ({
  ...engine,
  writeFile: (environment, path, bytes) =>
    isBroken() && restored.includes(environment)
      ? Effect.fail(new EngineRefused({ operation: 'write a file', reason: 'it was busy' }))
      : engine.writeFile(environment, path, bytes)
})

/** `engine` with each checkout in an Environment of `restored` failing while `isBroken`. */
const checkingNothingOut = (
  engine: EngineValue,
  restored: readonly string[],
  isBroken: () => boolean
): EngineValue => ({
  ...engine,
  run: (environment, spec) =>
    engine.run(
      environment,
      isBroken() && restored.includes(environment) && spec.command.some(word => word.endsWith('/checkout-1'))
        ? { ...spec, command: ['sh', '-c', 'echo not removed; exit 1'] }
        : spec
    )
})

/** Adds to `said` what a Runner logs of each snapshot that did not come about. */
const notBuiltSaid = (said: string[]) =>
  Logger.layer([
    Logger.make(({ message }) => {
      const text = encodeUnknownJsonStringSync(message)

      if (text.includes('environment_snapshot_not_built')) said.push(text)
    })
  ])

/** A Runner that keeps snapshots, and verifies one Work Unit after another. */
const runner = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const here = yield* engineRunningHere()
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-snapshots-' })
  const snapshots = yield* makeEnvironmentSnapshots({ directory })
  let verified = 0

  /** Those that are whole, which may take a while. */
  const kept = Effect.map(fs.readDirectory(directory, { recursive: true }), names =>
    names.filter(name => name.endsWith('/about.json'))
  )

  return {
    here,
    snapshots,
    kept,
    /** Waits until the Runner has built `count` in all, and the last can be started from. */
    built: (count: number) =>
      Effect.gen(function* () {
        const last = here.saved.at(-1)

        if (here.saved.length !== count || last === undefined) return false

        const about = yield* fs
          .readFileString(path.join(path.dirname(last), snapshotAboutFile))
          .pipe(Effect.orElseSucceed(() => ''))

        // A file still being written does not decode.
        return Option.isSome(decodeJsonStringOption(about))
      }).pipe(
        Effect.repeat({ until: ready => ready, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('20 seconds')
      ),
    /** With Environments of `memoryGib`, or of the default size. */
    verify: (work: VerificationWorkUnit, memoryGib?: number) =>
      Effect.suspend(() => {
        verified += 1

        return verifying(
          {
            sandbox: inVm(here.engine, undefined, { snapshots }),
            resolveChecks: ({ checks }) => Effect.succeed({ checks }),
            ...(memoryGib === undefined
              ? undefined
              : { budget, environmentBudget: budgetWithMemory(budget, memoryGib * 1024 ** 3) })
          },
          { ...work, id: `verification-${verified}` }
        )
      })
  }
})

// The scripts are written for the GNU tools of an Environment.
describe.skipIf(process.platform !== 'linux')("Environments that start from their repository's snapshot", () => {
  it.live("start a change with another lockfile from the base branch's, and save none of it", () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: { 'bun.lock': 'lock of feature\n' } })
      const { here, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      const first = yield* verify(work)

      expect(first.evidence?.head.checks).toMatchObject([{ outputTail: 'lock of feature\n' }])
      yield* built(1)
      const triedOut = here.restored.length
      const second = yield* verify(work)

      expect(here.restored).toHaveLength(triedOut + 1)
      expect(second.evidence?.head.checks).toMatchObject([{ outputTail: 'lock of main\nlock of feature\n' }])
      expect(second.evidence?.baseline?.checks).toMatchObject([{ outputTail: 'lock of main\n' }])
      expect(here.saved).toHaveLength(1)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('build one only once the Runner has room for its preparation', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, built } = yield* runner
      const asked = yield* Deferred.make<unknown>()
      const fits = yield* Deferred.make<void>()

      const room: EnvironmentSandbox['room'] = {
        reserve: work => Effect.andThen(Deferred.succeed(asked, work), Deferred.await(fits)),
        startsNone: () => Effect.void
      }

      yield* verifying(
        {
          sandbox: inVm(here.engine, undefined, { snapshots, room }),
          resolveChecks: ({ checks }) => Effect.succeed({ checks })
        },
        checkedWork(repository, [installed])
      )

      expect(yield* Deferred.await(asked)).toEqual({
        kind: 'preparation',
        repoBindingId: checkedWork(repository, []).repoBinding.id
      })
      expect(yield* here.engine.list({ kind: 'preparation' })).toEqual([])
      expect(here.saved).toEqual([])

      yield* Deferred.succeed(fits, undefined)
      yield* built(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('have Kitman told of the Environment each is made in, which its size names, and of its trial', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, built } = yield* runner
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-sizes-' })
      const sizes: EnvironmentSize[] = []

      const engine = Context.get(
        yield* Layer.build(
          measuredEngine({ runnerId: 'runner-1', file: `${directory}/sizes.json` }).pipe(
            Layer.provide(Layer.succeed(Engine, here.engine)),
            Layer.provide(Layer.succeed(SizeReports, { report: size => Effect.sync(() => void sizes.push(size)) }))
          )
        ),
        Engine
      )

      const { told, toldOf, start } = yield* reportsHere(engine)

      yield* verifying(
        {
          sandbox: inVm(engine, undefined, { snapshots, reports: yield* start }),
          resolveChecks: ({ checks }) => Effect.succeed({ checks })
        },
        checkedWork(repository, [installed])
      )
      yield* built(1)
      yield* toldOf(6)

      const wholeOnes = () => sizes.filter(({ work, name }) => work.kind === 'preparation' && name === undefined)
      yield* Effect.sleep('100 millis').pipe(
        Effect.repeat({ until: () => wholeOnes().length >= 1 }),
        Effect.timeout('20 seconds')
      )

      const [preparedIn] = wholeOnes().map(({ environment }) => environment)
      const preparation = { kind: 'preparation', repoBindingId: checkedWork(repository, []).repoBinding.id }

      const statesOf = (reported: typeof told, environment: string | undefined) => {
        const of = { ...preparation, id: reported[0]?.id, at: expect.any(String) }

        return [
          { ...of, state: 'wanted' },
          { ...of, state: 'started', environment },
          { ...of, state: 'ended' }
        ]
      }

      expect(told.slice(0, 3)).toEqual(statesOf(told.slice(0, 3), preparedIn))
      expect(told.slice(3)).toEqual(statesOf(told.slice(3), here.restored[0]))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('have Kitman told that the Environment one was made in ended, once a killed Runner starts again', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots } = yield* runner
      const saving = yield* Deferred.make<string>()

      const engine: EngineValue = {
        ...here.engine,
        save: environment => Effect.andThen(Deferred.succeed(saving, environment), Effect.never)
      }

      const { told, toldOf, start } = yield* reportsHere(engine)

      // Nothing of this process ends before the test does, as with one that is killed.
      yield* verifying(
        {
          sandbox: inVm(engine, undefined, { snapshots, reports: yield* start }),
          resolveChecks: ({ checks }) => Effect.succeed({ checks })
        },
        checkedWork(repository, [installed])
      )
      const environment = yield* Deferred.await(saving)
      yield* toldOf(2)
      expect(told).toMatchObject([{ state: 'wanted' }, { state: 'started', environment }])

      const next = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      yield* next.sweep(() => Effect.succeed([]))
      expect(here.removed).toContain(environment)
      yield* start
      yield* toldOf(3)

      expect(told).toHaveLength(3)
      expect(told[2]).toMatchObject({ id: told[0]?.id, state: 'ended' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('move the checkout of one to the base branch as it is now, while what it was made of stays the same', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, verify, built } = yield* runner
      yield* verify(checkedWork(repository, [installed]))
      yield* built(1)

      yield* repository.git('checkout', '--quiet', 'main')
      yield* repository.git('rm', '--quiet', 'app/VERSION')
      yield* repository.git('commit', '--quiet', '-m', 'without a version')
      const moved = yield* repository.git('rev-parse', 'HEAD')

      const outcome = yield* verify({
        ...checkedWork(repository, [
          { name: 'moved', command: 'git rev-parse HEAD origin/main; test ! -e app/VERSION' },
          installed
        ]),
        revision: 'origin/main'
      })

      expect(outcome.evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: `${moved}\n${moved}\n` },
        { status: 'passed', outputTail: 'lock of main\nlock of main\n' }
      ])
      expect(here.saved).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keep one for each size of Environment until the base branch changes what they are made of', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, kept, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      yield* verify(work, 8)
      yield* built(1)
      yield* verify(work, 14)
      yield* built(2)
      const triedOut = here.restored.length

      for (const memoryGib of [8, 14, 8])
        expect((yield* verify(work, memoryGib)).evidence?.head.checks).toMatchObject([
          { outputTail: 'lock of main\nlock of main\n' }
        ])

      expect(here.restored).toHaveLength(triedOut + 3)
      expect(here.saved).toHaveLength(2)
      expect(yield* kept).toHaveLength(2)

      yield* repository.git('checkout', '--quiet', 'main')
      yield* repository.write({ 'bun.lock': 'newer lock of main\n' })
      yield* repository.git('commit', '--quiet', '--all', '-m', 'with another lockfile')
      yield* verify(work, 8)
      yield* built(3)

      expect(yield* kept).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('share none between two RepoBindings of one repository, nor between two Workspaces', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      const fresh = [{ outputTail: 'lock of main\n' }]
      yield* verify(work)
      yield* built(1)

      const others = [
        { ...work, repoBinding: { ...work.repoBinding, id: 'repo-2' } },
        { ...work, workspaceId: 'workspace-2' }
      ]

      for (const [index, other] of others.entries()) {
        expect((yield* verify(other)).evidence?.head.checks).toMatchObject(fresh)
        yield* built(index + 2)
      }

      expect(new Set(here.saved).size).toBe(3)
      const startedBefore = here.restored.length

      for (const each of [work, ...others]) yield* verify(each)

      expect(here.restored).toHaveLength(startedBefore + 3)
      expect(here.saved).toHaveLength(3)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('do the work without one that is corrupt, and have it built again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, kept, verify, built } = yield* runner
      const work = checkedWork(repository, [installed])
      yield* verify(work)
      yield* built(1)
      const [corrupt = ''] = here.saved
      yield* fs.writeFileString(corrupt, 'corrupt')

      expect((yield* verify(work)).evidence?.head.checks).toMatchObject([{ outputTail: 'lock of main\n' }])
      yield* built(2)
      expect(yield* fs.exists(corrupt)).toBe(false)
      expect(yield* kept).toHaveLength(1)
      expect((yield* verify(work)).evidence?.head.checks).toMatchObject([
        { outputTail: 'lock of main\nlock of main\n' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are saved for no setup that names a Secret, which the Runner says', () => {
    const said: string[] = []

    return Effect.gen(function* () {
      for (const command of ['echo "$REGISTRY_TOKEN" >token', 'echo secret://team/registry-token >token']) {
        const repository = yield* checkedOrigin({
          main: declaring({
            commands: { setup: command },
            checks: { publishes: { command: 'true', secrets: ['REGISTRY_TOKEN'] } }
          }),
          feature: {}
        })

        const { here, kept, verify } = yield* runner
        const before = said.length
        const work = checkedWork(repository, [{ name: 'test', command: 'true' }])
        expect((yield* verify(work)).evidence?.head.checks).toMatchObject([{ status: 'passed' }])

        yield* Effect.sync(() => said.length > before).pipe(
          Effect.repeat({ until: heard => heard, schedule: Schedule.spaced('20 millis') }),
          Effect.timeout('20 seconds')
        )
        yield* verify(work)

        expect(said.slice(before)).toEqual([expect.stringMatching(/its setup names the Secret .*egistry/iu)])
        expect(here.saved).toEqual([])
        expect(here.restored).toEqual([])
        expect(yield* kept).toEqual([])
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(BunServices.layer, notBuiltSaid(said))))
  })

  it.live('leave the old one once the base branch adds a service, and have one built with that running', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, kept, verify, built } = yield* runner
      const work = checkedWork(repository, [onPostgres])
      yield* verify(work)
      yield* built(1)
      const triedOut = here.restored.length

      yield* repository.git('checkout', '--quiet', 'main')
      yield* repository.write(withPostgres)
      yield* repository.git('commit', '--quiet', '--all', '-m', 'with Postgres')
      yield* verify(work)
      yield* built(2)

      // One of them tried the new one out: the work itself started from none.
      expect(here.restored).toHaveLength(triedOut + 1)
      expect(yield* kept).toHaveLength(1)

      const startsOfPostgres = Effect.map(here.dockerCalls, calls => calls.filter(call => call.startsWith('run ')))
      const before = yield* startsOfPostgres
      const outcome = yield* verify(work)
      const since = (yield* startsOfPostgres).slice(before.length)

      expect(outcome.evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: expect.stringMatching(/^postgres:/u) }
      ])
      // The head has the one that runs in the snapshot, and only the baseline one started for it.
      expect(since).toEqual([expect.stringContaining('baseline')])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const { where, once } of [
    { where: 'in its checkout', once: 'mkdir node_modules' },
    { where: 'on its machine', once: 'mkdir "$HOME/.tool"' }
  ])
    it.live(`never decide a result: a setup that fails on what one has ${where} runs again without one`, () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin({
          main: { ...installing, ...declaring({ commands: { setup: once } }) },
          feature: {}
        })

        const { here, verify, built } = yield* runner
        // With a baseline of its own, setup would run on the machine twice whatever it started from.
        const work = { ...checkedWork(repository, [{ name: 'test', command: 'true' }]), revision: 'origin/main' }
        const passed = [{ status: 'passed' }]
        expect((yield* verify(work)).evidence?.head.checks).toMatchObject(passed)
        yield* built(1)
        const triedOut = here.restored.length

        expect((yield* verify(work)).evidence?.head.checks).toMatchObject(passed)
        expect(here.restored).toHaveLength(triedOut + 1)
        expect(here.saved).toHaveLength(1)
        expect(yield* here.engine.list({})).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.live(
    'never decide a rerun: a setup that fails for it alone runs again without one, once the baseline is gone',
    () =>
      Effect.gen(function* () {
        // The snapshot's, the head's and the baseline's come before the rerun's.
        const failsFourth = 'echo x >>"$HOME/setups"; test "$(wc -l <"$HOME/setups")" -ne 4'

        const repository = yield* checkedOrigin({
          main: {
            ...installing,
            ...declaring({
              commands: { setup: failsFourth },
              checks: { database: 'true', again: 'true' },
              sandbox: { services: [{ kind: 'postgres', checks: ['database', 'again'] }] }
            })
          },
          feature: {}
        })

        const { here, verify, built } = yield* runner
        const failsAtHead = 'echo setups: $(wc -l <"$HOME/setups"); test ! -e feature.txt'

        const work = checkedWork(repository, [
          { name: 'database', command: failsAtHead },
          { name: 'again', command: failsAtHead }
        ])

        yield* verify(work)
        yield* built(1)
        const triedOut = here.restored.length
        const outcome = yield* verify(work)

        expect(outcome).toMatchObject({ status: 'completed' })
        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'failed' }, { status: 'failed' }])
        expect(outcome.evidence?.baseline?.checks).toMatchObject([{ status: 'passed' }, { status: 'passed' }])
        expect(here.restored).toHaveLength(triedOut + 1)
        expect(here.memory.ran.filter(({ name }) => name === 'database')).toHaveLength(6)
        expect(yield* here.engine.list({})).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fail a setup that fails without one too', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: { 'bun.lock': 'broken\n' } })
      yield* repository.git('checkout', '--quiet', 'main')
      yield* repository.write(declaring({ commands: { setup: '! grep broken bun.lock' } }))
      yield* repository.git('commit', '--quiet', '--all', '-m', 'refuses a broken lockfile')
      const { here, verify, built } = yield* runner
      const work = checkedWork(repository, [{ name: 'test', command: 'true' }])
      expect(yield* verify(work)).toMatchObject({ status: 'failed' })
      yield* built(1)

      expect(yield* verify(work)).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringContaining('grep broken bun.lock')
      })
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('have a measure prepare both its sides again when setup fails on what one has', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const flag = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-flag-' })}/fails`
      // It fails for the second side alone, in the Environment that started from the snapshot.
      const setupOnce = `echo x >>"$HOME/setups"; test ! -e ${flag} || test "$(wc -l <"$HOME/setups")" -ne 3`

      const repository = yield* checkedOrigin({
        main: { ...installing, ...declaring({ commands: { setup: setupOnce } }) },
        feature: {}
      })

      const { here, verify, built } = yield* runner
      yield* verify(checkedWork(repository, [{ name: 'test', command: 'true' }]))
      yield* built(1)
      yield* fs.writeFileString(flag, '')
      const triedOut = here.restored.length

      const outcome = yield* verify({
        ...checkedWork(repository, []),
        measure: {
          base: 'origin/main',
          samples: 1,
          calibrate: false,
          plan: {
            prepare: 'touch prepared',
            command: 'test -e prepared',
            metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
          }
        }
      })

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(here.restored).toHaveLength(triedOut + 1)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('have a measure prepare again without one when its prepare command fails on what one has', () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({
        main: { ...installing, ...declaring({ commands: { setup: 'echo x >>"$HOME/setups"' } }) },
        feature: {}
      })

      const { here, verify, built } = yield* runner
      yield* verify(checkedWork(repository, [{ name: 'test', command: 'true' }]))
      yield* built(1)
      const triedOut = here.restored.length

      const measuring = (prepare: string) =>
        verify({
          ...checkedWork(repository, []),
          measure: {
            base: 'origin/main',
            samples: 1,
            calibrate: false,
            plan: { prepare, command: 'true', metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] }
          }
        })

      // The snapshot's own setup is one more than the sides prepared.
      const likeSetups = 'echo x >>"$HOME/prepared"; test "$(wc -l <"$HOME/prepared")" -eq "$(wc -l <"$HOME/setups")"'

      expect(yield* measuring(likeSetups)).toMatchObject({ status: 'completed' })
      expect(here.restored).toHaveLength(triedOut + 1)
      expect(yield* measuring('echo broken; false')).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/^The prepare command failed: broken/u)
      })
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("hold no certificate of the Runner's, which each Environment that starts from one is given", () =>
    Effect.gen(function* () {
      const repository = yield* checkedOrigin({ main: installing, feature: {} })
      const { here, snapshots, verify, built } = yield* runner
      const work = checkedWork(repository, [{ name: 'trusts', command: 'printf %s "$GIT_SSL_CAINFO"' }])
      yield* verify(work)
      yield* built(1)
      const { trusted, ran } = here.memory
      const [first] = trusted.keys()

      const preparing = ran.filter(({ environment }) => environment !== first)
      expect(preparing).not.toEqual([])
      expect(preparing.filter(({ env }) => env?.['GIT_SSL_CAINFO'] !== undefined)).toEqual([])
      expect([...trusted]).toEqual([[first, 'certificate of runner-1']])

      const outcome = yield* verifying(
        {
          sandbox: inVm(here.engine, undefined, { snapshots, certificate: Effect.succeed('renewed') }),
          resolveChecks: ({ checks }) => Effect.succeed({ checks })
        },
        work
      )

      expect(outcome.evidence?.head.checks).toMatchObject([{ outputTail: '/etc/kitman/trust.pem' }])
      expect([...trusted].slice(1)).toEqual([[here.restored.at(-1), 'renewed']])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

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
})
