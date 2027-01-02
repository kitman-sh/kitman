import {
  checkedOutSurface,
  isAddressRef,
  surfaceDefinitionDigest,
  type DescribedSurfaces,
  type DescribedSurfacesReading,
  type CapturedRef,
  type SurfaceDefinition,
  type SurfaceRef,
  type SurfaceRefusal,
  type SurfacesReading,
  type SurfacesSpec
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { runs, stepAttempts } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { baselineBranchIn, requireStepLease } from './agent-steps'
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

/** What the Step that asked for `spec` gives of what its Runner `read`; undefined when that answers something else. */
export const surfacesResult = (spec: SurfacesSpec, repoBindingId: string, read: SurfacesReading | undefined) => {
  if (spec.kind === 'describe') return read?.kind === 'described' ? describedSurfaces(repoBindingId, read) : undefined

  if (spec.kind === 'changed') return read?.kind === 'changed' ? [...read.surfaces] : undefined

  return read?.kind === 'deleted' ? [...read.files] : undefined
}

export const surfaceRefused = (refusal: SurfaceRefusal, message: string) => new ApplicationError(refusal, message)

/** What a Surface reference is judged by: where its commit must be, and the definition Kitman holds for it. */
export type SurfaceStanding = {
  readonly repository: ChangeRequestRepository
  /** The branches its `baseCommit` may be on: the Run's target, then the default branch, should the target be gone. */
  readonly branches: readonly string[]
  /** The Surface as a Runner read it at `baseCommit`, for the Run or one above it, or for the Step's own baseline. */
  readonly definition?: SurfaceDefinition
}

/** Refuses a Surface of another repository than the Run's. */
export const requireRunBinding = (run: { readonly repoBindingId: string | null }, ref: CapturedRef) =>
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
  /** The Surface the `captureBaseline` Step under this lease captures, at its base commit, and how that commit is judged. */
  readonly baselineStanding: (
    lease: ProgramLease
  ) => Effect.Effect<{ readonly surface: SurfaceRef } & Omit<SurfaceStanding, 'definition'>, Error>
  /** Keeps what the Step's Runner read of its Surface at the base commit; null when that commit declares none. */
  readonly recordBaseDefinition: (
    lease: ProgramLease,
    definition: SurfaceDefinition | null
  ) => Effect.Effect<void, Error>
  /** The Run and Step a Surface's Secrets are delivered to, while the lease is current; a capture of an address gets none. */
  readonly surfaceSecretRecipient: (
    lease: ProgramLease
  ) => Effect.Effect<{ readonly runId: string; readonly step: string }, Error>
}

/** What an agent or `capture` Step captures; none for an agent's. */
const captureOf = (tx: Transaction, lease: ProgramLease) =>
  Effect.map(
    tx
      .select({ capture: stepAttempts.captureJson })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, lease.workUnitId))
      .limit(1),
    ([attempt]) => attempt?.capture ?? undefined
  )

/** What a `captureBaseline` Step captures; any other Step is refused. */
const requireBaseline = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const capture = yield* captureOf(tx, lease)

    return capture?.baseline === undefined ? yield* new ApplicationNotFoundError('Baseline capture not found') : capture
  })

/** Whose repository a Run's Surfaces are of, and the branches their commits may be on. */
const surfaceBranches = (tx: Transaction, run: typeof runs.$inferSelect, repoBindingId: string) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run)
    const baseline = yield* baselineBranchIn(tx, { runId: run.id, repoBindingId })

    return {
      repository: target,
      branches: [...new Set([...(baseline === null ? [] : [baseline]), row.defaultTargetBranch])]
    }
  })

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

        const capture = yield* captureOf(tx, lease)

        const definition =
          capture?.baseline === undefined
            ? yield* readDefinitionIn(tx, run.id, ref)
            : capture.surface.name === ref.name && checkedOutSurface(capture.surface).commit === ref.baseCommit
              ? (capture.baseDefinition ?? undefined)
              : undefined

        return {
          ...(yield* surfaceBranches(tx, run, ref.repoBindingId)),
          ...(definition === undefined ? undefined : { definition })
        }
      })
    ),
  baselineStanding: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireSurfaces(tx, lease)
        const surface = checkedOutSurface((yield* requireBaseline(tx, lease)).surface)

        yield* requireRunBinding(run, surface)

        return {
          surface: { ...surface, baseCommit: surface.commit },
          ...(yield* surfaceBranches(tx, run, surface.repoBindingId))
        }
      })
    ),
  recordBaseDefinition: (lease, definition) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        yield* requireStepLease(tx, lease)
        yield* requireSurfaces(tx, lease)
        const capture = yield* requireBaseline(tx, lease)

        yield* tx
          .update(stepAttempts)
          .set({ captureJson: { ...capture, baseDefinition: definition }, updatedAt: yield* currentDate })
          .where(eq(stepAttempts.id, lease.workUnitId))
      })
    ),
  surfaceSecretRecipient: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireSurfaces(tx, lease)

        const [attempt] = yield* tx
          .select({ step: stepAttempts.stepKey, capture: stepAttempts.captureJson })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, lease.workUnitId))
          .limit(1)

        if (attempt === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

        if (attempt.capture !== null && isAddressRef(attempt.capture.surface))
          return yield* new ApplicationError(
            'SurfaceSecretNotApproved',
            `Surface ${attempt.capture.surface.name} is captured at an address, which runs no prepare hook`
          )

        return { runId: run.id, step: attempt.step }
      })
    )
})
