import { describe, expect, it } from '@effect/vitest'
import type { ResourceClass, WorkUnitOutcome } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { TestClock } from 'effect/testing'
import { runningKindOf, withVerificationEnvironment, type RunnerMachine, type RunningWork } from './runner-environment'

const verification = (resourceClass: ResourceClass) => ({ id: 'verification-1', resourceClass })

const evidence = { head: { revision: 'abc123', tree: 'tree-1', checks: [] } }

describe('withVerificationEnvironment', () => {
  it.effect('records the load and the other work the Runner ran when the verification started and finished', () =>
    Effect.gen(function* () {
      const running = new Map<string, RunningWork>([
        ['verification-1', { kind: 'verification', resourceClass: 'compute' }],
        ['verification-2', { kind: 'verification', resourceClass: 'compute' }],
        ['step-1', { kind: 'agent_step', resourceClass: 'io' }],
        ['step-2', { kind: 'agent_step', resourceClass: 'compute' }],
        ['program-1', { kind: 'orchestration', resourceClass: 'io' }]
      ])

      let load = [6.5, 4, 2]

      const machine: RunnerMachine = {
        cores: 8,
        machineCores: 24,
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

      const outcome = yield* withVerificationEnvironment(verification('compute'), {
        machine,
        running: Effect.succeed(running)
      })(execution)

      expect(outcome.evidence?.environment).toEqual({
        cores: 8,
        machineCores: 24,
        totalMemoryMb: 32_000,
        isolated: false,
        started: {
          at: '1970-01-01T00:00:00.000Z',
          loadAverage: [6.5, 4, 2],
          freeMemoryMb: 4_000,
          otherWork: { verifications: 1, agentSteps: 2, programs: 1, compute: 2 }
        },
        finished: {
          at: '1970-01-01T00:05:00.000Z',
          loadAverage: [9.25, 7, 3],
          freeMemoryMb: 2_500,
          otherWork: { verifications: 0, agentSteps: 2, programs: 1, compute: 1 }
        }
      })
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('counts no compute beside exclusive work while a resolve runs', () =>
    Effect.gen(function* () {
      const machine: RunnerMachine = {
        cores: 4,
        machineCores: 4,
        totalMemoryMb: 8_000,
        loadAverage: () => [1],
        freeMemoryMb: () => 1
      }

      const idle = { verifications: 0, agentSteps: 0, programs: 0, compute: 0 }

      const works = [
        { ...verification('exclusive'), kind: 'verification' },
        { id: 'pin', kind: 'verification', resourceClass: 'io', resolve: { revisions: ['origin/main'] } },
        {
          id: 'checked',
          kind: 'verification',
          resourceClass: 'io',
          profileChange: { base: 'origin/main', head: 'origin/feature' }
        }
      ] as const

      const running = new Map<string, RunningWork>(
        works.map(work => [work.id, { kind: runningKindOf(work), resourceClass: work.resourceClass }])
      )

      const outcome = yield* withVerificationEnvironment(verification('exclusive'), {
        machine,
        running: Effect.succeed(running)
      })(Effect.succeed<WorkUnitOutcome>({ status: 'completed', evidence }))

      expect(running.size).toBe(3)
      expect(outcome.evidence?.environment).toMatchObject({
        isolated: true,
        started: { otherWork: idle },
        finished: { otherWork: idle }
      })
    })
  )

  it.effect('says when the verification ran isolated, and leaves an outcome with no evidence as it is', () =>
    Effect.gen(function* () {
      const machine: RunnerMachine = {
        cores: 4,
        machineCores: 4,
        totalMemoryMb: 8_000,
        loadAverage: () => [1],
        freeMemoryMb: () => 1
      }

      const options = { machine, running: Effect.succeed(new Map<string, RunningWork>()) }

      const isolated = yield* withVerificationEnvironment(
        verification('exclusive'),
        options
      )(Effect.succeed<WorkUnitOutcome>({ status: 'completed', evidence }))

      const failed = yield* withVerificationEnvironment(
        verification('exclusive'),
        options
      )(Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: 'no checkout' }))

      expect(isolated.evidence?.environment?.isolated).toBe(true)
      expect(failed).toEqual({ status: 'failed', failureSummary: 'no checkout' })
    })
  )
})
