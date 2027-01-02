import { cpus, freemem, loadavg, totalmem } from 'node:os'
import type { RunnerLoad, VerificationWorkUnit, WorkUnit, WorkUnitOutcome } from '@kitman/core'
import { resourcePool, type ResourceClass } from '@kitman/core/resource-class'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import { effectiveCores } from './thread-budget'
import type { HeldBack } from './verification-executor'

type Verified = Pick<VerificationWorkUnit, 'id' | 'resourceClass'>

/**
 * A Work Unit's kind as its Runner process counts it: a `resolveRevisions`, `profileChange` or `releaseBuild` Step runs
 * no check, so it is no Verification.
 */
export type RunningKind = WorkUnit['kind'] | 'resolve'

export const runningKindOf = (work: {
  readonly kind: WorkUnit['kind']
  readonly resolve?: unknown
  readonly profileChange?: unknown
  readonly releaseBuild?: unknown
}): RunningKind =>
  work.kind === 'verification' &&
  (work.resolve !== undefined || work.profileChange !== undefined || work.releaseBuild !== undefined)
    ? 'resolve'
    : work.kind

/** What a Runner process runs now of one Work Unit. */
export type RunningWork = { readonly kind: RunningKind; readonly resourceClass: ResourceClass }

/** The resource class a Work Unit runs in; a program's own replay and a capture are always `io`. */
export const resourceClassOf = (work: WorkUnit): ResourceClass =>
  work.kind === 'orchestration' || work.kind === 'capture' ? 'io' : work.resourceClass

/** What a Runner reads of its machine. */
export type RunnerMachine = {
  /** Those the Runner may use. */
  readonly cores: number
  /** All it has, which its load is on. */
  readonly machineCores: number
  readonly totalMemoryMb: number
  readonly loadAverage: () => readonly number[]
  readonly freeMemoryMb: () => number
}

const megabytes = (bytes: number) => Math.floor(bytes / 1_048_576)

export const hostMachine = (): RunnerMachine => ({
  cores: effectiveCores(),
  machineCores: cpus().length,
  totalMemoryMb: megabytes(totalmem()),
  loadAverage: () => loadavg(),
  freeMemoryMb: () => megabytes(freemem())
})

const loadNow = (
  work: Verified,
  machine: RunnerMachine,
  running: Effect.Effect<ReadonlyMap<string, RunningWork>>
): Effect.Effect<RunnerLoad> =>
  Effect.gen(function* () {
    const now = yield* DateTime.now
    const others = [...(yield* running)].flatMap(([id, other]) => (id === work.id ? [] : [other]))
    const counted = (kind: WorkUnit['kind']) => others.filter(other => other.kind === kind).length

    return {
      at: DateTime.formatIso(now),
      loadAverage: [...machine.loadAverage()],
      freeMemoryMb: Math.max(0, Math.floor(machine.freeMemoryMb())),
      otherWork: {
        verifications: counted('verification'),
        agentSteps: counted('agent_step') + counted('capture'),
        programs: counted('orchestration'),
        compute: others.filter(other => resourcePool(other.resourceClass) === 'compute').length
      }
    }
  })

/**
 * Adds to a verification's evidence how busy its Runner was when it started and finished: the machine's load and the
 * Work Units its process ran beside it, save `resolveRevisions` and `releaseBuild` Steps, so a failure there can be told from the code's.
 */
export const withVerificationEnvironment =
  (
    work: Verified,
    input: {
      readonly machine: RunnerMachine
      /** The Work Units the Runner process runs now, by id. */
      readonly running: Effect.Effect<ReadonlyMap<string, RunningWork>>
    }
  ) =>
  <E, R>(execution: Effect.Effect<WorkUnitOutcome | HeldBack, E, R>): Effect.Effect<WorkUnitOutcome | HeldBack, E, R> =>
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
            machineCores: input.machine.machineCores,
            totalMemoryMb: Math.max(0, Math.floor(input.machine.totalMemoryMb)),
            isolated: work.resourceClass === 'exclusive',
            started,
            finished
          }
        }
      }
    })
