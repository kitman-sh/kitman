import { toDate } from '@kitman/core/time'
import { and, eq, gt, isNull } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'

/** The lease columns every Work Unit table carries. */
type LeaseColumns = {
  readonly leaseOwnerId: string | null
  readonly leaseRunnerReplicaId: string | null
  readonly leaseId: string | null
  readonly fencingToken: string | null
  readonly capacitySlot: string | null
}

export type LeaseClaim = {
  readonly runnerId: string
  readonly runnerReplicaId?: string
  readonly leaseId: string
  readonly fencingToken: string
  readonly capacitySlot?: string
}

export const holdsLease = (row: LeaseColumns, lease: LeaseClaim) =>
  row.leaseOwnerId === lease.runnerId &&
  row.leaseRunnerReplicaId === (lease.runnerReplicaId ?? null) &&
  row.leaseId === lease.leaseId &&
  row.fencingToken === lease.fencingToken &&
  row.capacitySlot === (lease.capacitySlot ?? null)

/** `holdsLease` on an unexpired lease, as a condition a write carries so it renews the lease in one statement. */
export const heldLeaseWhere = (
  columns: { readonly [Column in keyof LeaseColumns | 'leaseExpiresAt']: AnyPgColumn },
  lease: LeaseClaim,
  now: Date
) =>
  and(
    eq(columns.leaseOwnerId, lease.runnerId),
    lease.runnerReplicaId === undefined
      ? isNull(columns.leaseRunnerReplicaId)
      : eq(columns.leaseRunnerReplicaId, lease.runnerReplicaId),
    eq(columns.leaseId, lease.leaseId),
    eq(columns.fencingToken, lease.fencingToken),
    lease.capacitySlot === undefined ? isNull(columns.capacitySlot) : eq(columns.capacitySlot, lease.capacitySlot),
    gt(columns.leaseExpiresAt, now)
  )

export const leaseExpiry = (now: Date, leaseDurationSeconds?: number) =>
  toDate(now.getTime() + (leaseDurationSeconds ?? 60) * 1_000)

/** Every new lease fences out the previous holder. */
export const nextFencingToken = (row: LeaseColumns) => {
  const previous = row.fencingToken === null ? 0 : Number(row.fencingToken)

  return !Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER
    ? Effect.fail(new ApplicationError('invalid_fencing_token', 'Work Unit fencing token is invalid'))
    : Effect.succeed(String(previous + 1))
}
