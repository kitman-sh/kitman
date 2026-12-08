import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Predicate from 'effect/Predicate'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as TestClock from 'effect/testing/TestClock'
import { dockerContainerRunner, dockerContainerRunnerIn } from './docker-sandbox'

describe('dockerContainerRunner', () => {
  it.effect('gives a container run 30 minutes, the time its image may take to pull', () =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      // Every docker command is a process that runs until stopped, as a long pull does.
      const spawner = ChildProcessSpawner.make(() => real.spawn(ChildProcess.make('sleep', ['3600'])))

      const containers = yield* dockerContainerRunner.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

      const running = yield* Effect.forkChild(
        Effect.flip(
          containers.run({ name: 'agent', image: 'agent@sha256:0', labels: [], mounts: [], env: {}, command: [] })
        )
      )

      yield* TestClock.adjust('29 minutes')
      expect(running.pollUnsafe()).toBeUndefined()

      yield* TestClock.adjust('1 minute')
      expect((yield* Fiber.join(running)).message).toBe('docker failed: timed out')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("runs a container in the Runner's slice when given it", () =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      const ran: (readonly string[])[] = []

      const spawner = ChildProcessSpawner.make(command => {
        if (Predicate.isTagged(command, 'StandardCommand')) ran.push(command.args.map(String))

        return real.spawn(ChildProcess.make('true', []))
      })

      const run = (cgroupParent?: string) =>
        Effect.flatMap(
          dockerContainerRunnerIn(
            cgroupParent === undefined ? {} : { cgroupParent: Effect.succeed(cgroupParent) }
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
          containers =>
            containers.run({ name: 'agent', image: 'agent@sha256:0', labels: [], mounts: [], env: {}, command: [] })
        )

      yield* run('kitman-runner.slice')
      yield* run()

      expect(ran.map(args => args.slice(0, 5))).toEqual([
        ['run', '--detach', '--cgroup-parent', 'kitman-runner.slice', '--name'],
        ['run', '--detach', '--name', 'agent', 'agent@sha256:0']
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )
})
