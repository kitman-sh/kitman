import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { agentRunnerOn, expectFinishedOnce, threeLines } from './agent-runner.test-support'
import { dockerObstacle, Machines, realEngineTests } from './environments.test-support'

const steer = 'Keep the names'

/** The sessions Claude Code has written in an Environment, and the processes it runs as there. */
const sessionsIn = (environment: string) =>
  Effect.flatMap(Machines, machines =>
    machines.shell(
      environment,
      `find / -xdev -path '*/projects/*.jsonl' -not -path '/proc/*' -not -path '*/subagents/*' 2>/dev/null | sort
grep -lx claude /proc/[0-9]*/comm`,
      '0'
    )
  ).pipe(Effect.orDie)

realEngineTests(it => {
  it.effect(
    'keeps one session and its whole Transcript, and hears a steer, after its Runner is killed and starts again',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const services = yield* Effect.context<Machines>()
        const sessions: string[] = []

        const ran = yield* agentRunnerOn(
          threeLines,
          (call, { environment, runner }) =>
            Effect.gen(function* () {
              if (call === 1) {
                sessions.push(yield* sessionsIn(environment))
                yield* runner.end('SIGKILL')
              }

              // The agent has worked on alone by now.
              if (call === 2) yield* Effect.andThen(runner.start, runner.isBack)

              if (call === 3) sessions.push(yield* sessionsIn(environment))
            }).pipe(Effect.provide(services)),
          { steers: [steer] }
        )

        yield* expectFinishedOnce(ran)
        expect(ran.claims).toBe(2)
        expect(sessions[0]).toMatch(/^\S+\.jsonl\n(?:\/proc\/\d+\/comm\n)+$/u)
        expect(sessions[1]).toBe(sessions[0])
        expect(ran.conversation).toContain(steer)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'takes the Output an agent submitted while its Runner was stopped, once that starts again',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const ran = yield* agentRunnerOn(threeLines, (call, { runner }) => {
          if (call === 1) return runner.end('SIGTERM')

          return call === 3 ? Effect.asVoid(Effect.forkDetach(Effect.delay(runner.start, '10 seconds'))) : Effect.void
        })

        yield* expectFinishedOnce(ran)
        expect(ran.claims).toBe(2)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
