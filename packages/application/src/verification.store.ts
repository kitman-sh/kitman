import { createId, type ActorType, type ApprovedVerification, type RepositoryCheck } from '@kitman/core'
import { approvedVerifications, auditEvents } from '@kitman/db'
import { and, asc, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'

type Actor = { readonly actorType: ActorType; readonly actorId: string }

type Approval = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly repoBindingId: string
  readonly check: RepositoryCheck
  readonly actor: Actor
  /** How the approval arrived: the CLI, the web or an answered Question. */
  readonly via?: 'question'
}

const auditIn = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly repoBindingId: string; readonly actor: Actor },
  action: 'verification.approved' | 'verification.removed',
  check: RepositoryCheck & { readonly via?: string }
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: input.workspaceId,
    actorType: input.actor.actorType,
    actorId: input.actor.actorId,
    action,
    entityType: 'repo_binding',
    entityId: input.repoBindingId,
    metadataJson: check
  })

/** Approves a check for a repository, replacing one of the same name, and audits it. */
export const approveVerificationIn = (tx: Transaction, input: Approval) =>
  Effect.gen(function* () {
    const workingDirectory = input.check.workingDirectory ?? null
    // An approval that leaves the flag out, as an answered Question does, keeps a re-approved check's.
    const pipeline = input.check.pipeline === undefined ? undefined : { pipeline: input.check.pipeline }
    const readsTarget = input.check.readsTarget === undefined ? undefined : { readsTarget: input.check.readsTarget }

    const [approved] = yield* tx
      .insert(approvedVerifications)
      .values({
        id: createId(),
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        repoBindingId: input.repoBindingId,
        name: input.check.name,
        command: input.check.command,
        workingDirectory,
        ...pipeline,
        ...readsTarget,
        approvedByUserId: input.actor.actorId
      })
      .onConflictDoUpdate({
        target: [approvedVerifications.repoBindingId, approvedVerifications.name],
        set: {
          command: input.check.command,
          workingDirectory,
          ...pipeline,
          ...readsTarget,
          approvedByUserId: input.actor.actorId
        }
      })
      .returning()

    yield* auditIn(tx, input, 'verification.approved', {
      ...input.check,
      ...(input.via === undefined ? undefined : { via: input.via })
    })

    if (approved === undefined) return yield* new ApplicationNotFoundError('Approved verification not found')

    return fromRow(approved)
  })

const fromRow = (row: typeof approvedVerifications.$inferSelect): ApprovedVerification => ({
  id: row.id,
  repoBindingId: row.repoBindingId,
  name: row.name,
  command: row.command,
  ...(row.workingDirectory === null ? undefined : { workingDirectory: row.workingDirectory }),
  ...(row.pipeline ? { pipeline: true } : undefined),
  ...(row.readsTarget ? { readsTarget: true } : undefined),
  approvedByUserId: row.approvedByUserId,
  createdAt: row.createdAt.toISOString()
})

export interface VerificationStoreValue {
  readonly list: (repoBindingId: string) => Effect.Effect<readonly ApprovedVerification[], Error>
  readonly approve: (input: Approval) => Effect.Effect<ApprovedVerification, Error>
  readonly remove: (input: {
    readonly repoBindingId: string
    readonly name: string
    readonly actor: Actor
  }) => Effect.Effect<void, Error>
}

/** A repository's approved verifications. Only humans change them, and never through the branch. */
export class VerificationStore extends Context.Service<VerificationStore, VerificationStoreValue>()(
  'VerificationStore'
) {}

export const VerificationStoreLive = Layer.effect(
  VerificationStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    return VerificationStore.of({
      list: repoBindingId =>
        db
          .select()
          .from(approvedVerifications)
          .where(eq(approvedVerifications.repoBindingId, repoBindingId))
          .orderBy(asc(approvedVerifications.name))
          .pipe(Effect.map(rows => rows.map(fromRow))),
      approve: input => db.transaction(tx => approveVerificationIn(tx, input)),
      remove: input =>
        db.transaction(tx =>
          Effect.gen(function* () {
            const [removed] = yield* tx
              .delete(approvedVerifications)
              .where(
                and(
                  eq(approvedVerifications.repoBindingId, input.repoBindingId),
                  eq(approvedVerifications.name, input.name)
                )
              )
              .returning()

            if (removed === undefined) return yield* new ApplicationNotFoundError('Approved verification not found')

            yield* auditIn(tx, { ...input, workspaceId: removed.workspaceId }, 'verification.removed', {
              name: removed.name,
              command: removed.command,
              ...(removed.workingDirectory === null ? undefined : { workingDirectory: removed.workingDirectory }),
              ...(removed.pipeline ? { pipeline: true } : undefined),
              ...(removed.readsTarget ? { readsTarget: true } : undefined)
            })
          })
        )
    })
  })
)
