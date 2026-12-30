import { describe, expect, it, vi } from '@effect/vitest'
import { engineRunningHere } from '@kitman/agent-runtime/check-engine.test-support'
import {
  checkedOrigin,
  checkedWork,
  declaringCommands,
  syncWork
} from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import { EngineRefused, type EngineValue, GiB } from '@kitman/agent-runtime/environment/engine'
import { type ReportedEnvironmentEnd, type ReportedUnclaimedEnvironment, type WorkUnit } from '@kitman/core'
import { type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import { createRunnerStartWork, verification } from './runner-start.test-support'
import { cliTest, makeDir } from './test-support'
import { createVmRunners, environmentImage } from './runner-start.environments.test-support'

const { work, start } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

const { runnerInVm } = createVmRunners(start)

describe('a Runner whose checks run in vm, once an Environment ends', () => {
  const originIn = (home: string) =>
    Effect.gen(function* () {
      const origin = `${home}/origin`
      yield* makeDir(origin)

      const git = (...args: readonly string[]) =>
        runCommand('git', ['-C', origin, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

      yield* git('init', '--quiet', '--initial-branch', 'main')
      yield* git('commit', '--quiet', '--allow-empty', '-m', 'main')

      return origin
    })

  const checkedAt = (origin: string, id: string, command: string) => {
    const unit = verification(id, 'compute-1')

    return {
      ...unit,
      repoBinding: { ...unit.repoBinding, repositoryUrl: origin },
      checks: [{ name: id, command }]
    }
  }

  it.live(
    'deletes at its start what it left of a settled Work Unit, runs checks in an Environment, and gives a Verification whose Environment ends back unrun',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const origin = yield* originIn(home)
          const lose = yield* Deferred.make<string>()

          const here = yield* engineRunningHere({
            before: ({ name, environment }) =>
              name === 'lost' ? Effect.andThen(Deferred.succeed(lose, environment), Effect.never) : Effect.void
          })

          yield* Effect.forkChild(Effect.flatMap(Deferred.await(lose), here.memory.kill))

          const left = yield* here.engine.create({
            runnerId: 'runner-1',
            work: { kind: 'check', runId: 'run-0', workUnitId: 'unit-0', repoBindingId: 'repo-0' },
            image: environmentImage,
            cpus: 1,
            memory: GiB.make(1)
          })

          const checked = (id: string, command: string) => checkedAt(origin, id, command)

          const queued = [checked('kept', 'printf "$KITMAN_CHECK_SANDBOX"'), checked('lost', 'true')]
          const told: ReportedEnvironmentEnd[] = []

          const toldBeforeRelease = yield* Deferred.make<{
            readonly released: Parameters<RunnerRpcClient['release']>[0]
            readonly told: readonly ReportedEnvironmentEnd[]
          }>()

          const { runner, completed } = yield* runnerInVm(
            here.engine,
            slot => (slot === 'compute-1' ? queued.shift() : undefined),
            {
              workUnitHolds: workUnitIds =>
                Effect.succeed(
                  workUnitIds.map(workUnitId => ({ workUnitId, state: workUnitId === 'unit-0' ? 'settled' : 'held' }))
                ),
              reportEnvironments: ({ ends }) => Effect.sync(() => void told.push(...ends)),
              release: input =>
                Effect.suspend(() =>
                  Effect.asVoid(Deferred.succeed(toldBeforeRelease, { released: input, told: [...told] }))
                ),
              resolveChecks: ({ lease }) =>
                Effect.succeed({
                  checks:
                    lease.workUnitId === 'kept'
                      ? checked('kept', 'printf "$KITMAN_CHECK_SANDBOX"').checks
                      : checked('lost', 'true').checks
                })
            }
          )

          expect(yield* completed).toMatchObject({
            workUnitId: 'kept',
            outcome: { evidence: { head: { checks: [{ name: 'kept', status: 'passed', outputTail: 'vm' }] } } }
          })
          expect(yield* Deferred.await(toldBeforeRelease)).toMatchObject({
            released: { workUnitId: 'lost', crashed: { reason: expect.stringContaining('lost its Environment') } },
            told: expect.arrayContaining([
              expect.objectContaining({ workUnitId: 'kept', end: 'ended' }),
              expect.objectContaining({ workUnitId: 'lost', end: 'lost' })
            ])
          })
          expect(here.removed).toContain(left.id)
          expect(yield* here.engine.list({ kind: 'check' })).toEqual([])

          yield* Fiber.interrupt(runner)
          expect(yield* here.engine.list({})).toEqual([])
        })
      ),
    60_000
  )

  it.live(
    "runs a base sync's after-merge in an Environment, and gives a sync whose Environment ends back",
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const origin = yield* checkedOrigin({
            main: declaringCommands({ 'after-merge': 'printf "$KITMAN_CHECK_SANDBOX" >sandbox.txt; true' }),
            feature: {}
          })

          const lose = yield* Deferred.make<string>()
          let ran = 0

          const here = yield* engineRunningHere({
            before: ({ command, environment }) => {
              if (!command.some(word => word.includes('>sandbox.txt'))) return Effect.void
              ran += 1

              return ran === 1 ? Effect.void : Effect.andThen(Deferred.succeed(lose, environment), Effect.never)
            }
          })

          yield* Effect.forkChild(Effect.flatMap(Deferred.await(lose), here.memory.kill))

          const sync = syncWork(origin)

          const syncing = (id: string) => ({
            ...sync,
            id,
            branch: id,
            lease: { ...sync.lease, capacitySlot: 'io-1' },
            brief: { ...sync.brief, stepAttemptId: id }
          })

          const queued = [syncing('kept'), syncing('lost')]

          const told: ReportedUnclaimedEnvironment[] = []

          const { runner, completed, released } = yield* runnerInVm(
            here.engine,
            slot => (slot === 'io-1' ? queued.shift() : undefined),
            { reportUnclaimedEnvironment: reported => Effect.sync(() => void told.push(reported)) }
          )

          expect(yield* completed).toMatchObject({ workUnitId: 'kept', outcome: { cleanSync: 'merged' } })
          expect(yield* origin.git('show', 'kept:sandbox.txt')).toBe('vm')
          expect(yield* released).toMatchObject({
            workUnitId: 'lost',
            crashed: { reason: expect.stringContaining('lost its Environment') }
          })
          expect(yield* origin.branches).not.toContain('lost')

          yield* Fiber.interrupt(runner)
          expect(told.map(({ workUnitId, state }) => [workUnitId, state])).toEqual(
            ['kept', 'lost'].flatMap(id => ['wanted', 'started', 'ended'].map(state => [id, state]))
          )
        })
      ),
    60_000
  )

  it.live(
    'has Kitman told, once it starts again after it was killed, that the Environment of its preparation ended, and not before',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const origin = yield* checkedOrigin({
            main: declaringCommands({ setup: 'mkdir -p node_modules' }),
            feature: {}
          })

          const here = yield* engineRunningHere()
          const saving = yield* Deferred.make<string>()
          const told: ReportedUnclaimedEnvironment[] = []
          const reports = `${home}/.kitman/runner/data/environment-reports/runner-1`
          const fs = yield* FileSystem.FileSystem

          // As for a killed process, nothing is deleted and nothing more is told as the first one stops.
          let isKilled = false

          const engine: EngineValue = {
            ...here.engine,
            save: environment => Effect.andThen(Deferred.succeed(saving, environment), Effect.never),
            remove: environment =>
              isKilled
                ? Effect.fail(new EngineRefused({ operation: 'delete an Environment', reason: 'its Runner is gone' }))
                : here.engine.remove(environment)
          }

          const unit = checkedWork(origin, [{ name: 'check', command: 'true' }])
          const queued: WorkUnit[] = [{ ...unit, lease: { ...unit.lease, capacitySlot: 'compute-1' } }]

          const first = yield* runnerInVm(engine, slot => (slot === 'compute-1' ? queued.shift() : undefined), {
            resolveChecks: () => Effect.succeed({ checks: unit.checks }),
            reportUnclaimedEnvironment: reported =>
              isKilled
                ? Effect.fail(new RunnerRpcError({ code: 'unavailable', message: 'its Runner is gone', status: 503 }))
                : Effect.sync(() => void told.push(reported))
          })

          const environment = yield* Deferred.await(saving)
          yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => told.length >= 2 }))
          expect(told).toMatchObject([
            { kind: 'preparation', state: 'wanted' },
            { kind: 'preparation', state: 'started', environment }
          ])
          const [left = ''] = yield* fs.readDirectory(reports)
          const kept = yield* fs.readFileString(`${reports}/${left}`)
          isKilled = true
          yield* Fiber.interrupt(first.runner)
          yield* fs.writeFileString(`${reports}/${left}`, kept)

          const next = yield* runnerInVm(engine, () => undefined, {
            reportUnclaimedEnvironment: reported => Effect.sync(() => void told.push(reported))
          })

          yield* Effect.sleep('20 millis').pipe(
            Effect.andThen(fs.exists(`${reports}/${left}`)),
            Effect.repeat({ until: isThere => !isThere })
          )
          yield* Effect.sleep('500 millis')
          expect(told).toHaveLength(2)

          yield* here.engine.remove(environment)
          yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => told.length >= 3 }))
          yield* Fiber.interrupt(next.runner)

          expect(told).toHaveLength(3)
          expect(told[2]).toMatchObject({ id: told[0]?.id, kind: 'preparation', state: 'ended' })
        })
      ),
    60_000
  )
})
