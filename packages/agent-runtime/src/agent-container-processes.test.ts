import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import { ChildProcessSpawner } from 'effect/process'
import { agentContainerProcesses } from './agent-container-processes'
import { runProcess } from './command'
import { startDetachedGrandchild, stopProcess } from './detached-process.test-support'
import { ContainerError, type ContainerRunner } from './docker-sandbox'
import { stepProcessEnvironment } from './step-processes'

/** A container that is this host: its commands run here. */
const hostAsContainer = (asked: string[]) =>
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): Pick<ContainerRunner, 'exec'> => ({
    exec: ({ container, command, timeout }) => {
      asked.push(container)

      return runProcess(['env', ...command], { timeout }).pipe(
        Effect.mapError(error => new ContainerError({ message: error.message })),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
    }
  }))

describe.skipIf(process.platform !== 'linux')('agentContainerProcesses on Linux', () => {
  it.live('lists what the agent runs in its container, and when it started', () =>
    Effect.gen(function* () {
      const asked: string[] = []
      const containers = yield* hostAsContainer(asked)
      const before = yield* Clock.currentTimeMillis

      const pid = yield* startDetachedGrandchild(stepProcessEnvironment('runner-1', `attempt-${process.pid}`))
      yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

      // The host may run other Steps, whose processes are listed too.
      const sleeping = yield* agentContainerProcesses(containers, 'attempt:1').pipe(
        Effect.map(found =>
          found.find(({ command, startedAt }) => command === '/bin/sleep 300' && startedAt >= before - 1_000)
        ),
        Effect.repeat({ until: found => found !== undefined, schedule: Schedule.spaced('20 millis'), times: 50 })
      )

      expect(sleeping?.startedAt).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + 1_000)
      expect(asked[0]).toBe('kitman-agent-attempt-1')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('agentContainerProcesses', () => {
  it.effect('lists none when the container cannot be asked', () =>
    Effect.gen(function* () {
      const gone = { exec: () => Effect.fail(new ContainerError({ message: 'No such container' })) }
      const refused = { exec: () => Effect.succeed({ exitCode: 1, output: 'sh: not found' }) }

      expect(yield* agentContainerProcesses(gone, 'attempt-1')).toEqual([])
      expect(yield* agentContainerProcesses(refused, 'attempt-1')).toEqual([])
    })
  )
})
