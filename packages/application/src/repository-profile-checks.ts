import type { RepositoryCheck } from '@kitman/core'
import { repoBindings, runVerifications } from '@kitman/db'
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'

/**
 * The checks of the Repository Profile a Runner last read for each of these repositories at the head of its default
 * target branch; a repository none has been read for there yet has none.
 */
export const repositoryProfileChecks = (db: KitmanDbValue | Transaction, repoBindingIds: readonly string[]) =>
  repoBindingIds.length === 0
    ? Effect.succeed(new Map<string, readonly RepositoryCheck[]>())
    : db
        .selectDistinctOn([runVerifications.repoBindingId], {
          repoBindingId: runVerifications.repoBindingId,
          checks: runVerifications.profileChecksJson
        })
        .from(runVerifications)
        .innerJoin(
          repoBindings,
          and(
            eq(repoBindings.id, runVerifications.repoBindingId),
            eq(repoBindings.defaultTargetBranch, runVerifications.profileBranch)
          )
        )
        .where(
          and(
            inArray(runVerifications.repoBindingId, [...repoBindingIds]),
            isNotNull(runVerifications.profileChecksJson)
          )
        )
        .orderBy(runVerifications.repoBindingId, desc(runVerifications.createdAt))
        .pipe(Effect.map(rows => new Map(rows.map(row => [row.repoBindingId, row.checks ?? []] as const))))

/**
 * The checks of the Repository Profile a Runner last read for a repository at the head of `branch`; none when no Runner
 * has read it there, so a profile from another branch never stands in.
 */
export const repositoryProfileChecksOn = (
  db: KitmanDbValue | Transaction,
  on: { readonly repoBindingId: string; readonly branch: string }
) =>
  db
    .select({ checks: runVerifications.profileChecksJson })
    .from(runVerifications)
    .where(
      and(
        eq(runVerifications.repoBindingId, on.repoBindingId),
        isNotNull(runVerifications.profileChecksJson),
        eq(runVerifications.profileBranch, on.branch)
      )
    )
    .orderBy(desc(runVerifications.createdAt))
    .limit(1)
    .pipe(Effect.map(([row]) => row?.checks ?? []))

/**
 * The checks of the Repository Profile a Runner last read for a repository at the head of `branch` when it was
 * `revision`; none when no Runner has read it there, so a profile from another branch or an older head never stands in.
 */
export const repositoryProfileChecksAt = (
  db: KitmanDbValue | Transaction,
  at: { readonly repoBindingId: string; readonly branch: string; readonly revision: string }
) =>
  db
    .select({ checks: runVerifications.profileChecksJson })
    .from(runVerifications)
    .where(
      and(
        eq(runVerifications.repoBindingId, at.repoBindingId),
        isNotNull(runVerifications.profileChecksJson),
        eq(runVerifications.profileBranch, at.branch),
        // A forge may name the target's head by a short sha.
        sql`starts_with(lower(${runVerifications.profileRevision}), lower(${at.revision}))`
      )
    )
    .orderBy(desc(runVerifications.createdAt))
    .limit(1)
    .pipe(Effect.map(([row]) => (row === undefined ? undefined : (row.checks ?? []))))
