import type {
  HeldBackWork,
  RunnerRunSandboxes,
  RunnerVmWork,
  RunSandbox,
  SizedWork,
  VerificationToSize,
  WorkSize
} from '@kitman/core'
import { afterOutOfMemory } from '@kitman/core/runner-size'
import { type runVerifications, workUnits } from '@kitman/db'
import { and, isNull, not, or, type SQL, sql } from 'drizzle-orm'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { expectedSize } from '../expected-size'
import type { Transaction } from '../program-journal'

/** What a claim says of the Environments its Runner runs work in. */
export interface EnvironmentClaim {
  /** The work this Runner runs in Environments; none when left out. */
  readonly inEnvironments?: readonly RunnerVmWork[] | undefined
  /** The memory the Runner has for one more Environment; no limit when left out. */
  readonly freeMemoryMib?: number | undefined
  /** The most memory the Runner gives one Environment; unknown when left out. */
  readonly environmentMemoryMib?: number | undefined
  /** Offered no work that needs an Environment of its own. */
  readonly withoutEnvironments?: boolean | undefined
  /** Offered no work of a Run a person started in `vm`. */
  readonly withoutVmRuns?: boolean | undefined
  /** Where the Runner runs a Run's work when a person chose it; none when left out. */
  readonly runSandboxes?: RunnerRunSandboxes | undefined
}

export const leavesOut = ({ withoutEnvironments, inEnvironments }: EnvironmentClaim, work: RunnerVmWork) =>
  withoutEnvironments === true && inEnvironments?.includes(work) === true

/** The work of this kind a claim is offered while its Runner starts no Environment for some of it; all when undefined. */
export const offeredOutsideEnvironments = (
  claim: EnvironmentClaim,
  work: RunnerVmWork,
  offered: {
    /** The Runner starts no Environment for work its own settings run in one. */
    readonly without: boolean | undefined
    readonly needsNone: SQL | undefined
    /** Offered all the same. */
    readonly goesOn: SQL | undefined
    /** The work whose Run was started in this sandbox. */
    readonly startedIn: (sandbox: RunSandbox) => SQL | undefined
  }
) => {
  const inVm = offered.startedIn('vm')
  const outsideVmRuns = inVm === undefined ? undefined : not(inVm)

  if (offered.without === true || leavesOut(claim, work))
    return or(and(offered.needsNone, outsideVmRuns), offered.goesOn, offered.startedIn('current'))

  if (claim.withoutEnvironments !== true && claim.withoutVmRuns !== true) return undefined

  return outsideVmRuns === undefined ? undefined : or(outsideVmRuns, offered.goesOn)
}

/** Whether a Runner that gives an Environment at most `mostMib` can give one more than `ranOutAtMib`. */
export const givesMoreThan = (mostMib: number | undefined, ranOutAtMib: number) =>
  mostMib !== undefined && mostMib > ranOutAtMib

/** The most memory the claim's Runner gives an Environment for `work`; none when it runs that elsewhere, or does not say. */
export const mostMemoryOf = ({ inEnvironments, environmentMemoryMib }: EnvironmentClaim, work: RunnerVmWork) =>
  inEnvironments?.includes(work) === true ? (environmentMemoryMib ?? 0) : 0

/**
 * The Work Units that never ran out of memory, or did with less than the Runner gives an Environment for them:
 * one for the `work` its settings run there, and for that `inVmRun` holds for.
 */
export const unitFitsAfterOutOfMemory = (claim: EnvironmentClaim, work: RunnerVmWork, inVmRun?: SQL) => {
  const ranOutBelow = (mostMib: number) =>
    sql`(${workUnits.outOfMemoryJson}->>'memoryMib')::double precision < ${mostMib}`

  return or(
    isNull(workUnits.outOfMemoryJson),
    ranOutBelow(mostMemoryOf(claim, work)),
    inVmRun === undefined ? undefined : and(inVmRun, ranOutBelow(claim.environmentMemoryMib ?? 0))
  )
}

/** The first work in line that needs an Environment does not fit: the claim is made again without any that needs one. */
export class WorkHeldBack extends Data.TaggedError('WorkHeldBack')<{ readonly heldBack: HeldBackWork }> {
  override get message() {
    const { workUnitId, neededMemoryMib, freeMemoryMib } = this.heldBack

    return `Work Unit ${workUnitId} needs ${neededMemoryMib} MiB of memory, and its Runner has ${freeMemoryMib} MiB`
  }
}

/**
 * What a Runner is expected to need for work it runs in an Environment, and no more memory than it gives one. Work that
 * `ranOutAtMib` needs at least twice that.
 */
export const sizeInEnvironment = (
  tx: Transaction,
  claim: EnvironmentClaim & { readonly runnerId: string },
  work: RunnerVmWork,
  sized: {
    readonly work: SizedWork | VerificationToSize
    readonly repoBindingId: string | null
    /** The Run's own choice, over what the Runner's settings say. */
    readonly runSandbox: RunSandbox | null
    readonly ranOutAtMib?: number | undefined
  }
): Effect.Effect<WorkSize | undefined, Error> =>
  (sized.runSandbox === null ? claim.inEnvironments?.includes(work) === true : sized.runSandbox === 'vm')
    ? Effect.map(
        expectedSize(tx, {
          runnerId: claim.runnerId,
          repoBindingId: sized.repoBindingId ?? undefined,
          work: sized.work
        }),
        learned => {
          const expected = afterOutOfMemory(learned, sized.ranOutAtMib ?? 0)

          return {
            ...expected,
            memoryMib: Math.min(expected.memoryMib, claim.environmentMemoryMib ?? expected.memoryMib)
          }
        }
      )
    : Effect.undefined

/** Fails with `WorkHeldBack` when the claim's Runner has too little memory for what `unit` is expected to need. */
export const holdUnlessItFits = (
  { freeMemoryMib }: EnvironmentClaim,
  unit: Pick<HeldBackWork, 'workUnitId' | 'runId' | 'step'>,
  expected: WorkSize | undefined
) =>
  expected === undefined || freeMemoryMib === undefined || expected.memoryMib <= freeMemoryMib
    ? Effect.void
    : Effect.fail(new WorkHeldBack({ heldBack: { ...unit, neededMemoryMib: expected.memoryMib, freeMemoryMib } }))

type Verification = typeof runVerifications.$inferSelect

/** The names of a Verification's checks, once its Runner selected them or where whoever launched it named them. */
const checksKnown = ({ checksJson, requestJson }: Pick<Verification, 'checksJson' | 'requestJson'>) => {
  if (checksJson.length > 0) return checksJson.map(({ name }) => name)

  return requestJson?.checks === undefined
    ? undefined
    : [...new Set([...requestJson.checks, ...(requestJson.extra ?? []).map(({ name }) => name)])]
}

/** How a verification that runs in an Environment is sized. */
export const verificationSized = (
  verification: Pick<Verification, 'checksJson' | 'requestJson' | 'measureJson' | 'commandJson'>
): SizedWork | VerificationToSize => {
  if (verification.measureJson !== null) return { kind: 'measure' }

  if (verification.commandJson !== null) return { kind: 'command' }
  const checks = checksKnown(verification)

  return { kind: 'verification', ...(checks === undefined ? undefined : { checks }) }
}
