import {
  surfaceDefinitionDigest,
  type DescribedSurfaces,
  type DescribedSurfacesReading,
  type SurfaceDefinition,
  type SurfaceRef,
  type SurfaceRefusal
} from '@kitman/core'
import { runs, stepAttempts } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { baselineBranchIn } from './agent-steps'
import { runRepository, type ChangeRequestRepository } from './forge-effects'
import { readDefinitionIn } from './surface-readings'
import { requireCapability, requireLease, type ProgramLease, type StoreContext } from './shared'

/** A Runner's read of a repository's Surfaces as the `surfaces` Step gives them: digests in place of the definitions. */
export const describedSurfaces = (repoBindingId: string, read: DescribedSurfacesReading): DescribedSurfaces => ({
  binding: { repoBindingId, baseCommit: read.baseCommit },
  surfaces: read.surfaces.map(({ definition, guide }) => ({
    name: definition.name,
    paths: [...definition.paths],
    guide,
    variants: Object.keys(definition.variants),
    hasCapture: definition.capture !== undefined,
    skills: [...definition.skills],
    definitionDigest: surfaceDefinitionDigest(definition)
  })),
  problems: [...read.problems]
})

export const surfaceRefused = (refusal: SurfaceRefusal, message: string) => new ApplicationError(refusal, message)

/** What a Surface reference is judged by: where its commit must be, and the definition Kitman holds for it. */
export type SurfaceStanding = {
  readonly repository: ChangeRequestRepository
  /** The branches its `baseCommit` may be on: the Run's target, then the default branch, should the target be gone. */
  readonly branches: readonly string[]
  /** The Surface as a Runner read it at `baseCommit` for the Run or one above it. */
  readonly definition?: SurfaceDefinition
}

/** Refuses a Surface of another repository than the Run's. */
export const requireRunBinding = (run: { readonly repoBindingId: string | null }, ref: SurfaceRef) =>
  run.repoBindingId === ref.repoBindingId
    ? Effect.void
    : Effect.fail(
        surfaceRefused(
          'SurfaceBindingRefused',
          `Surface ${ref.name} is of repository ${ref.repoBindingId}, not the Run's`
        )
      )

export interface SurfacesStore {
  /** Reads, under an agent or `capture` Step's lease, how a Surface reference stands; refused when it is of another repository. */
  readonly surfaceStanding: (lease: ProgramLease, ref: SurfaceRef) => Effect.Effect<SurfaceStanding, Error>
  /** The Run and Step a Surface's Secrets are delivered to, while the lease is current. */
  readonly surfaceSecretRecipient: (
    lease: ProgramLease
  ) => Effect.Effect<{ readonly runId: string; readonly step: string }, Error>
}

/** Locks an agent or `capture` Step's lease, and checks its Run was granted `surfaces`. */
const requireSurfaces = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const unit = yield* requireLease(tx, lease, 'agent_step')
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    yield* requireCapability(run, 'surfaces')

    return run
  })

export const surfacesStore = ({ db }: StoreContext): SurfacesStore => ({
  surfaceStanding: (lease, ref) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireSurfaces(tx, lease)

        yield* requireRunBinding(run, ref)

        const { row, target } = yield* runRepository(tx, run)
        const baseline = yield* baselineBranchIn(tx, { runId: run.id, repoBindingId: ref.repoBindingId })

        const definition = yield* readDefinitionIn(tx, run.id, ref)

        return {
          repository: target,
          branches: [...new Set([...(baseline === null ? [] : [baseline]), row.defaultTargetBranch])],
          ...(definition === undefined ? undefined : { definition })
        }
      })
    ),
  surfaceSecretRecipient: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireSurfaces(tx, lease)

        const [attempt] = yield* tx
          .select({ step: stepAttempts.stepKey })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, lease.workUnitId))
          .limit(1)

        if (attempt === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

        return { runId: run.id, step: attempt.step }
      })
    )
})
