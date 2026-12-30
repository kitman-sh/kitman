import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { inVm, verifying } from './check-engine.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork } from './checked-origin.test-support'
import { Engine, type EngineValue } from './environment/engine'
import { type EnvironmentSize, SizeReports } from './environment/environment-sizes'
import { measuredEngine } from './environment/measured-engine'
import { reportsHere } from './environment-reports.test-support'
import type { EnvironmentSandbox } from './verification-executor'
import {
  declaring,
  installed,
  onPostgres,
  installing,
  withPostgres,
  notBuiltSaid,
  runner
} from './environment-snapshots.test-support'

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
})
