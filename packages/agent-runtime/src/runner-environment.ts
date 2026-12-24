import { freemem, loadavg, totalmem } from 'node:os'
import type { RunnerLoad, VerificationWorkUnit, WorkUnit, WorkUnitOutcome } from '@kitman/core'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import { effectiveCores } from './thread-budget'

type Verified = Pick<VerificationWorkUnit, 'id' | 'isolated'>

/** A Work Unit's kind as its Runner process counts it: a `resolveRevisions` Step runs no check, so it is no Verification. */
export type RunningKind = WorkUnit['kind'] | 'resolve'

export const runningKindOf = (work: { readonly kind: WorkUnit['kind']; readonly resolve?: unknown }): RunningKind =>
  work.kind === 'verification' && work.resolve !== undefined ? 'resolve' : work.kind

/** What a Runner reads of its machine. */
export type RunnerMachine = {
  readonly cores: number
  readonly totalMemoryMb: number
  readonly loadAverage: () => readonly number[]
  readonly freeMemoryMb: () => number
}

const megabytes = (bytes: number) => Math.floor(bytes / 1_048_576)

export const hostMachine = (): RunnerMachine => ({
  cores: effectiveCores(),
  totalMemoryMb: megabytes(totalmem()),
  loadAverage: () => loadavg(),
  freeMemoryMb: () => megabytes(freemem())
})

const loadNow = (
  work: Verified,
  machine: RunnerMachine,
  running: Effect.Effect<ReadonlyMap<string, RunningKind>>
): Effect.Effect<RunnerLoad> =>
  Effect.gen(function* () {
    const now = yield* DateTime.now
    const others = [...(yield* running)].flatMap(([id, kind]) => (id === work.id ? [] : [kind]))
    const counted = (kind: WorkUnit['kind']) => others.filter(other => other === kind).length

    return {
      at: DateTime.formatIso(now),
      loadAverage: [...machine.loadAverage()],
      freeMemoryMb: Math.max(0, Math.floor(machine.freeMemoryMb())),
      otherWork: {
        verifications: counted('verification'),
        agentSteps: counted('agent_step') + counted('capture'),
        programs: counted('orchestration')
      }
    }
  })

/**
 * Adds to a verification's evidence how busy its Runner was when it started and finished: the machine's load and the
 * Work Units its process ran beside it, save `resolveRevisions` Steps, so a failure there can be told from the code's.
 */
export const withVerificationEnvironment =
  (
    work: Verified,
    input: {
      readonly machine: RunnerMachine
      /** The Work Units the Runner process runs now, by id. */
      readonly running: Effect.Effect<ReadonlyMap<string, RunningKind>>
    }
  ) =>
  <E, R>(execution: Effect.Effect<WorkUnitOutcome, E, R>): Effect.Effect<WorkUnitOutcome, E, R> =>
    Effect.gen(function* () {
      const started = yield* loadNow(work, input.machine, input.running)
      const outcome = yield* execution

      if (outcome.evidence === undefined) return outcome

      const finished = yield* loadNow(work, input.machine, input.running)

      return {
        ...outcome,
        evidence: {
          ...outcome.evidence,
          environment: {
            cores: Math.max(0, Math.floor(input.machine.cores)),
            totalMemoryMb: Math.max(0, Math.floor(input.machine.totalMemoryMb)),
            isolated: work.isolated === true,
            started,
            finished
          }
        }
      }
    })
