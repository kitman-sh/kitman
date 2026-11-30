import { createId, type ActorType, type ApprovedVerification, type RepositoryCheck } from '@kitman/core'
import { approvedVerifications, auditEvents } from '@kitman/db'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'

type Actor = { readonly actorType: ActorType; readonly actorId: string }

type Approval = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly repoBindingId: string
  readonly check: RepositoryCheck
  /** A command runs only in a `command` Step that names it; a check when left out. */
  readonly kind?: 'check' | 'command'
  readonly actor: Actor
  /** How the approval arrived: the CLI, the web or an answered Question. */
  readonly via?: 'question'
}

const auditIn = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly repoBindingId: string; readonly actor: Actor },
  action: 'verification.approved' | 'verification.removed',
  check: RepositoryCheck & { readonly via?: string; readonly kind?: 'command' }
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

/** Whether the repository has approved a command of this name. */
export const isApprovedCommandIn = (tx: Transaction, repoBindingId: string, name: string) =>
  tx
    .select({ id: approvedVerifications.id })
    .from(approvedVerifications)
    .where(
      and(
        eq(approvedVerifications.repoBindingId, repoBindingId),
        eq(approvedVerifications.name, name),
        eq(approvedVerifications.kind, 'command')
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/** A Run suggests checks only: its Question never replaces an approved command. */
export const refuseSuggestedCommandIn = (tx: Transaction, repoBindingId: string, name: string) =>
  Effect.gen(function* () {
    if (yield* isApprovedCommandIn(tx, repoBindingId, name))
      return yield* new ApplicationError(
        'verification_is_command',
        `"${name}" is an approved command; a Run's suggested check cannot replace it`
      )
  })

/** Approves a check for a repository, replacing one of the same name, and audits it. */
export const approveVerificationIn = (tx: Transaction, input: Approval) =>
  Effect.gen(function* () {
    if (input.via === 'question') yield* refuseSuggestedCommandIn(tx, input.repoBindingId, input.check.name)

    const workingDirectory = input.check.workingDirectory ?? null
    // A person's approval that leaves the kind out keeps a re-approved entry's.
    const kind = input.kind === undefined ? undefined : { kind: input.kind }
    // A command is no check, so it has neither flag.
    const flags = (flag: boolean | undefined) => (input.kind === 'command' ? false : flag)
    // An approval that leaves the flag out, as an answered Question does, keeps a re-approved check's.
    const pipelineFlag = flags(input.check.pipeline)
    const readsTargetFlag = flags(input.check.readsTarget)
    const pipeline = pipelineFlag === undefined ? undefined : { pipeline: pipelineFlag }
    const readsTarget = readsTargetFlag === undefined ? undefined : { readsTarget: readsTargetFlag }

    // A re-approved command whose approval leaves the kind out stays a command, with neither flag.
    const kept = (flag: boolean) =>
      kind === undefined
        ? sql<boolean>`CASE WHEN ${approvedVerifications.kind} = 'command' THEN false ELSE ${flag} END`
        : flag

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
        ...kind,
        approvedByUserId: input.actor.actorId
      })
      .onConflictDoUpdate({
        target: [approvedVerifications.repoBindingId, approvedVerifications.name],
        set: {
          command: input.check.command,
          workingDirectory,
          ...(pipelineFlag === undefined ? undefined : { pipeline: kept(pipelineFlag) }),
          ...(readsTargetFlag === undefined ? undefined : { readsTarget: kept(readsTargetFlag) }),
          ...kind,
          approvedByUserId: input.actor.actorId
        }
      })
      .returning()

    yield* auditIn(tx, input, 'verification.approved', {
      ...input.check,
      ...(approved?.kind === 'command' ? { kind: 'command' as const } : undefined),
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
  ...(row.kind === 'command' ? { kind: 'command' } : undefined),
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
              ...(removed.readsTarget ? { readsTarget: true } : undefined),
              ...(removed.kind === 'command' ? { kind: 'command' } : undefined)
            })
          })
        )
    })
  })
)
