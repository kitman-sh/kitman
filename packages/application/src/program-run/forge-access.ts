import type { ForgeAccessPurpose } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { repoBindings, runVerifications, stepAttempts, workUnits } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { heldLeaseWhere } from '../lease'
import { leaseHolderServes } from '../runner-eligibility'
import { claimOf, type ProgramLease, type StoreContext } from './shared'

export interface ForgeAccessStore {
  /**
   * The RepoBinding of the Work Unit `lease` holds. Fails with `stale_lease` when it holds none, and with
   * `capability_denied` when the Work Unit's checkout does not allow `purpose`; a Step that captures or was given a
   * Surface may always `fetch`.
   */
  readonly leasedRepository: (
    lease: ProgramLease,
    purpose: ForgeAccessPurpose
  ) => Effect.Effect<typeof repoBindings.$inferSelect, Error>
}

export const forgeAccessStore = ({ db }: StoreContext): ForgeAccessStore => ({
  leasedRepository: (lease, purpose) =>
    Effect.gen(function* () {
      const [held] = yield* db
        .select({
          kind: workUnits.kind,
          stepCheckout: stepAttempts.checkout,
          usesSurface: sql<boolean>`${stepAttempts.captureJson} IS NOT NULL
            OR coalesce(jsonb_array_length(${stepAttempts.launchJson} -> 'surfaces'), 0) > 0`,
          commandBranch: sql<string | null>`${runVerifications.commandJson} ->> 'branch'`,
          train: runVerifications.trainJson,
          repoBinding: repoBindings
        })
        .from(workUnits)
        .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
        .leftJoin(runVerifications, eq(runVerifications.id, workUnits.id))
        .leftJoin(
          repoBindings,
          eq(repoBindings.id, sql`coalesce(${stepAttempts.repoBindingId}, ${runVerifications.repoBindingId})`)
        )
        .where(
          and(
            eq(workUnits.id, lease.workUnitId),
            sql`${workUnits.status} = 'active'`,
            heldLeaseWhere(workUnits, claimOf(lease), yield* currentDate),
            leaseHolderServes(workUnits)
          )
        )
        .limit(1)

      if (held === undefined)
        return yield* new ApplicationError('stale_lease', 'The Runner does not hold this Work Unit')

      // A verification only reads, unless its command's change goes to the Run's branch or it pushes a train.
      const verificationCheckout = held.commandBranch === null && held.train === null ? 'read' : 'write'
      // A Surface comes up from a checkout of its own, which a Step without one still has to fetch.
      const stepCheckout = held.stepCheckout === 'none' && held.usesSurface ? 'read' : held.stepCheckout
      const checkout = held.kind === 'verification' ? verificationCheckout : stepCheckout

      if (held.repoBinding === null || (checkout !== 'read' && checkout !== 'write'))
        return yield* new ApplicationError('capability_denied', 'This Work Unit has no repository checkout')

      if (purpose === 'push' && checkout !== 'write')
        return yield* new ApplicationError('capability_denied', 'This Work Unit has a read checkout, so it cannot push')

      return held.repoBinding
    })
})
