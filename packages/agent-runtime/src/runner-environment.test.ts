import { describe, expect, it } from '@effect/vitest'
import type { WorkUnit, WorkUnitOutcome } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { TestClock } from 'effect/testing'
import { runningKindOf, withVerificationEnvironment, type RunnerMachine, type RunningKind } from './runner-environment'

const verification = (isolated: boolean) => ({
  id: 'verification-1',
  ...(isolated ? { isolated: true as const } : undefined)
})

const evidence = { head: { revision: 'abc123', tree: 'tree-1', checks: [] } }

describe('withVerificationEnvironment', () => {
  it.effect('records the load and the other work the Runner ran when the verification started and finished', () =>
    Effect.gen(function* () {
      const running = new Map<string, WorkUnit['kind']>([
        ['verification-1', 'verification'],
        ['verification-2', 'verification'],
        ['step-1', 'agent_step'],
        ['step-2', 'agent_step'],
        ['program-1', 'orchestration']
      ])

      let load = [6.5, 4, 2]

      const machine: RunnerMachine = {
        cores: 8,
        totalMemoryMb: 32_000,
        loadAverage: () => load,
        freeMemoryMb: () => (load[0] === 6.5 ? 4_000 : 2_500)
      }

      const execution = Effect.gen(function* () {
        running.delete('verification-2')
        load = [9.25, 7, 3]
        yield* TestClock.adjust('5 minutes')

        return { status: 'completed', evidence } satisfies WorkUnitOutcome
      })

      const outcome = yield* withVerificationEnvironment(verification(false), {
        machine,
        running: Effect.succeed(running)
      })(execution)

      expect(outcome.evidence?.environment).toEqual({
        cores: 8,
        totalMemoryMb: 32_000,
        isolated: false,
        started: {
          at: '1970-01-01T00:00:00.000Z',
          loadAverage: [6.5, 4, 2],
          freeMemoryMb: 4_000,
          otherWork: { verifications: 1, agentSteps: 2, programs: 1 }
        },
        finished: {
          at: '1970-01-01T00:05:00.000Z',
          loadAverage: [9.25, 7, 3],
          freeMemoryMb: 2_500,
          otherWork: { verifications: 0, agentSteps: 2, programs: 1 }
        }
      })
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('counts no other Verification beside an isolated one while a resolve runs', () =>
    Effect.gen(function* () {
      const machine: RunnerMachine = { cores: 4, totalMemoryMb: 8_000, loadAverage: () => [1], freeMemoryMb: () => 1 }
      const idle = { verifications: 0, agentSteps: 0, programs: 0 }

      const works = [
        { ...verification(true), kind: 'verification' },
        { id: 'pin', kind: 'verification', resolve: { revisions: ['origin/main'] } }
      ] as const

      const running = new Map<string, RunningKind>(works.map(work => [work.id, runningKindOf(work)]))

      const outcome = yield* withVerificationEnvironment(verification(true), {
        machine,
        running: Effect.succeed(running)
      })(Effect.succeed<WorkUnitOutcome>({ status: 'completed', evidence }))

      expect(running.size).toBe(2)
      expect(outcome.evidence?.environment).toMatchObject({
        isolated: true,
        started: { otherWork: idle },
        finished: { otherWork: idle }
      })
    })
  )

  it.effect('says when the verification ran isolated, and leaves an outcome with no evidence as it is', () =>
    Effect.gen(function* () {
      const machine: RunnerMachine = { cores: 4, totalMemoryMb: 8_000, loadAverage: () => [1], freeMemoryMb: () => 1 }
      const options = { machine, running: Effect.succeed(new Map<string, WorkUnit['kind']>()) }

      const isolated = yield* withVerificationEnvironment(
        verification(true),
        options
      )(Effect.succeed<WorkUnitOutcome>({ status: 'completed', evidence }))

      const failed = yield* withVerificationEnvironment(
        verification(true),
        options
      )(Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: 'no checkout' }))

      expect(isolated.evidence?.environment?.isolated).toBe(true)
      expect(failed).toEqual({ status: 'failed', failureSummary: 'no checkout' })
    })
  )
})
