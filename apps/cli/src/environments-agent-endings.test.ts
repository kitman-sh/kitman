import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { CheckEnvironmentLost } from '@kitman/agent-runtime/environment-shell'
import { EngineUnderTest } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import type { ReportedEnvironmentEnd } from '@kitman/core/runner-environment'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const lost = Exit.fail(expect.any(CheckEnvironmentLost))

realEngineTests(it => {
  it.effect(
    'gives a Step back whose Environment is lost while its agent works, and pushes nothing',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, environments, runnerId } = yield* agentStepsOn
        const { kill } = yield* EngineUnderTest
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = agentWork(origin)

        const { outcome, outputs } = yield* run(work, {
          calls: [runsInShell('echo work >work.txt'), submitsOutput],
          before: (call, environment) => (call === 1 ? kill(environment) : Effect.void)
        })

        const ends: ReportedEnvironmentEnd[] = []
        yield* environments.report(reported => Effect.sync(() => void ends.push(...reported)))

        expect(outcome).toEqual(lost)
        expect(outputs).toEqual([])
        expect(ends).toEqual([expect.objectContaining({ workUnitId: work.id, end: 'lost' })])
        expect(yield* origin.branches).not.toContain('worked')
        expect(yield* engine.list({ runnerId })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'gives a Step back whose Environment is lost once its Output is in, before its change is out',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const { kill } = yield* EngineUnderTest
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const { outcome, outputs } = yield* run(agentWork(origin), {
          calls: [runsInShell('echo work >work.txt'), submitsOutput, runsInShell('true')],
          before: (call, environment) => (call === 2 ? kill(environment) : Effect.void)
        })

        expect(outputs).toHaveLength(1)
        expect(outcome).toEqual(lost)
        expect(yield* origin.branches).not.toContain('worked')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'gives a Step back whose Environment is lost before its Harness starts',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const { kill } = yield* EngineUnderTest
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const { outcome } = yield* run(agentWork(origin), { calls: [submitsOutput], beforePreflight: kill })

        expect(outcome).toEqual(lost)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'gives a Step back whose Environment cannot start',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const image = EnvironmentImage.make(`registry.invalid/nothing@sha256:${'0'.repeat(64)}`)

        const { outcome } = yield* run(agentWork(origin), { calls: [submitsOutput], using: { image } })

        expect(outcome).toEqual(lost)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'fails a Step whose Harness exits without an Output as srt does, and pushes nothing',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const calls = [runsInShell('kill -KILL $PPID')]
        const inSrt = yield* run(agentWork(origin), { in: 'srt', calls })
        const inVm = yield* run(agentWork(origin), { calls })

        const failed = Exit.succeed(
          expect.objectContaining({
            status: 'failed',
            failureSummary: 'The agent finished without submitting its Output.'
          })
        )

        expect(inVm.outcome).toEqual(failed)
        expect(inSrt.outcome).toEqual(failed)
        expect(yield* origin.branches).not.toContain('worked')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
