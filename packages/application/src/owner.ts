import { createId, type ActorType, type OwnerMoved, type SecretDeployTarget } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, decisions, memories, repoBindings, secrets, teamMembers, teams } from '@kitman/db'
import {
  enqueueEmbeddingSourceIn,
  enqueueParentMovedOutEmbeddingSourcesIn,
  lockTeamsForShareIn,
  retargetEmbeddingSourceIn,
  retargetParentEmbeddingSourcesIn
} from '@kitman/db/embeddings'
import { and, eq, notExists, notInArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { SecretKeyring } from './secret-keyring'
import { deployColumns, isSecret, requireSecretChanger, secretContext } from './secret.store'

/** Who moves a resource: the person behind the actor, with their Workspace role. */
export type OwnerActor = {
  readonly actorType: ActorType
  readonly actorId: string
  readonly userId?: string
  readonly workspaceRole?: string
}

/** A resource that can move; a Secret is named within its current owner, the Workspace without `team`. */
export type OwnedRef =
  | { readonly kind: 'repository' | 'memory' | 'decision'; readonly id: string }
  | {
      readonly kind: 'secret'
      readonly name: string
      readonly team?: string
      readonly deployTarget?: SecretDeployTarget
    }

export interface OwnersValue {
  /**
   * Gives a resource to a Team, or to the Workspace when `team` is null. Moving to a Team takes its membership;
   * moving a Secret into or out of the Workspace, or a Deploy Target's, takes a Workspace owner or admin. Nothing is copied. Audited.
   */
  readonly move: (input: {
    readonly workspaceId: string
    readonly ref: OwnedRef
    readonly team: string | null
    readonly actor: OwnerActor
  }) => Effect.Effect<OwnerMoved, Error>
}

export class Owners extends Context.Service<Owners, OwnersValue>()('Owners') {}

const forbidden = (message: string) => new ApplicationError('forbidden', message)

/** A Memory or Decision scoped to the Workspace or a Team: its owning Team, or null for the Workspace. */
const scopedOwner = (row: { readonly scopeType: string; readonly scopeId: string } | undefined, kind: string) =>
  Effect.gen(function* () {
    if (row === undefined) return yield* new ApplicationNotFoundError(`${kind} not found`)

    if (row.scopeType === 'workspace') return null

    if (row.scopeType === 'team') return row.scopeId

    return yield* new ApplicationError('not_owned', `A ${kind} about a ${row.scopeType} moves with it`)
  })

const scopeOf = (workspaceId: string, team: string | null) =>
  team === null
    ? { scopeType: 'workspace' as const, scopeId: workspaceId }
    : { scopeType: 'team' as const, scopeId: team }

export const OwnersLive = Layer.effect(
  Owners,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const keyring = yield* SecretKeyring

    const requireTarget = (tx: Transaction, workspaceId: string, team: string, actor: OwnerActor) =>
      Effect.gen(function* () {
        const [found] = yield* tx
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.id, team), eq(teams.organizationId, workspaceId)))

        if (found === undefined) return yield* new ApplicationError('team_not_found', 'Team not found')

        const [membership] =
          actor.userId === undefined
            ? []
            : yield* tx
                .select({ id: teamMembers.id })
                .from(teamMembers)
                .where(and(eq(teamMembers.teamId, team), eq(teamMembers.userId, actor.userId)))

        if (membership === undefined) return yield* forbidden('Only a member of a Team may give it something')
      })

    /** A private Team's resource is not found by anyone outside the Team. */
    const requireSource = (tx: Transaction, from: string | null, actor: OwnerActor, kind: string) =>
      Effect.gen(function* () {
        if (from === null) return

        const [hidden] = yield* tx
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.id, from),
              eq(teams.visibility, 'private'),
              notExists(
                tx
                  .select({ id: teamMembers.id })
                  .from(teamMembers)
                  .where(and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, actor.userId ?? '')))
              )
            )
          )

        if (hidden !== undefined) return yield* new ApplicationNotFoundError(`${kind} not found`)
      })

    /** Moves the resource and answers whom it belonged to before. */
    const reassign = (tx: Transaction, workspaceId: string, ref: OwnedRef, team: string | null, actor: OwnerActor) =>
      Effect.gen(function* () {
        switch (ref.kind) {
          case 'repository': {
            const [row] = yield* tx
              .select({ teamId: repoBindings.teamId })
              .from(repoBindings)
              .where(and(eq(repoBindings.id, ref.id), eq(repoBindings.workspaceId, workspaceId)))
              .for('update')

            if (row === undefined) return yield* new ApplicationError('repo_binding_not_found', 'Repository not found')

            yield* requireSource(tx, row.teamId, actor, 'Repository')

            if (actor.workspaceRole !== 'owner' && actor.workspaceRole !== 'admin')
              return yield* forbidden("Only a Workspace owner or admin may change a repository's Owner")

            const movedAt = yield* currentDate

            yield* tx.update(repoBindings).set({ teamId: team, updatedAt: movedAt }).where(eq(repoBindings.id, ref.id))

            if (row.teamId !== team) {
              const optedOutTeams = yield* lockTeamsForShareIn(tx, workspaceId, [row.teamId, team])
              const wasOptedOut = row.teamId !== null && optedOutTeams.has(row.teamId)

              yield* retargetParentEmbeddingSourcesIn(tx, {
                workspaceId,
                parentType: 'repository',
                parentId: ref.id,
                ownerTeamId: team,
                now: movedAt
              })

              if (wasOptedOut) {
                yield* enqueueParentMovedOutEmbeddingSourcesIn(tx, {
                  workspaceId,
                  parentType: 'repository',
                  parentId: ref.id,
                  ownerTeamId: team,
                  now: movedAt
                })
              }
            }

            return { id: ref.id, from: row.teamId }
          }

          case 'memory': {
            const [row] = yield* tx
              .select({ scopeType: memories.scopeType, scopeId: memories.scopeId, status: memories.status })
              .from(memories)
              .where(
                and(
                  eq(memories.id, ref.id),
                  eq(memories.workspaceId, workspaceId),
                  // Memory about a Vision or Mission never moves; it is not found rather than named.
                  notInArray(memories.scopeType, ['vision', 'mission'])
                )
              )
              .for('update')

            const from = yield* scopedOwner(row, 'Memory')

            yield* requireSource(tx, from, actor, 'Memory')

            const movedAt = yield* currentDate

            yield* tx
              .update(memories)
              .set({ ...scopeOf(workspaceId, team), updatedAt: movedAt })
              .where(eq(memories.id, ref.id))

            if (from !== team) {
              const optedOutTeams = yield* lockTeamsForShareIn(tx, workspaceId, [from, team])
              const wasOptedOut = from !== null && optedOutTeams.has(from)

              yield* retargetEmbeddingSourceIn(
                tx,
                { workspaceId, sourceType: 'memory', sourceId: ref.id },
                team,
                undefined,
                movedAt,
                { targetTeamOptedOut: team !== null && optedOutTeams.has(team) }
              )

              if (wasOptedOut && row?.status === 'accepted') {
                yield* enqueueEmbeddingSourceIn(tx, {
                  workspaceId,
                  sourceType: 'memory',
                  sourceId: ref.id,
                  parentType: 'memory',
                  parentId: ref.id,
                  ownerTeamId: team,
                  now: movedAt
                })
              }
            }

            return { id: ref.id, from }
          }

          case 'decision': {
            const [row] = yield* tx
              .select({ scopeType: decisions.scopeType, scopeId: decisions.scopeId })
              .from(decisions)
              .where(and(eq(decisions.id, ref.id), eq(decisions.workspaceId, workspaceId)))
              .for('update')

            const from = yield* scopedOwner(row, 'Decision')

            yield* requireSource(tx, from, actor, 'Decision')

            const movedAt = yield* currentDate

            yield* tx
              .update(decisions)
              .set({ ...scopeOf(workspaceId, team), updatedAt: movedAt })
              .where(eq(decisions.id, ref.id))

            if (from !== team) {
              const optedOutTeams = yield* lockTeamsForShareIn(tx, workspaceId, [from, team])
              const wasOptedOut = from !== null && optedOutTeams.has(from)

              yield* retargetEmbeddingSourceIn(
                tx,
                { workspaceId, sourceType: 'decision', sourceId: ref.id },
                team,
                undefined,
                movedAt,
                { targetTeamOptedOut: team !== null && optedOutTeams.has(team) }
              )

              if (wasOptedOut) {
                yield* enqueueEmbeddingSourceIn(tx, {
                  workspaceId,
                  sourceType: 'decision',
                  sourceId: ref.id,
                  parentType: 'decision',
                  parentId: ref.id,
                  ownerTeamId: team,
                  now: movedAt
                })
              }
            }

            return { id: ref.id, from }
          }

          case 'secret': {
            const from = ref.team ?? null

            yield* requireSource(tx, from, actor, 'Secret')

            const { name, deployTarget } = ref

            const named = (owner: string | null) => ({
              workspaceId,
              name,
              ...(owner === null ? undefined : { teamId: owner }),
              ...(deployTarget === undefined ? undefined : { deployTarget })
            })

            yield* requireSecretChanger(named(from === null ? null : team), actor)

            const [row] = yield* tx
              .select()
              .from(secrets)
              .where(isSecret(named(from)))

            if (row === undefined) return yield* new ApplicationNotFoundError('Secret not found')

            if (from === team) return { id: row.id, from }

            const [taken] = yield* tx
              .select({ id: secrets.id })
              .from(secrets)
              .where(isSecret(named(team)))

            if (taken !== undefined)
              return yield* new ApplicationError('owner_taken', `Its new owner already has a Secret named ${name}`)

            const sealed = yield* keyring.seal(
              yield* keyring.open(row, secretContext(row)),
              secretContext({ workspaceId, teamId: team, name, ...deployColumns(deployTarget) })
            )

            yield* tx
              .update(secrets)
              .set({ ...sealed, teamId: team })
              .where(eq(secrets.id, row.id))

            return { id: row.id, from }
          }
        }
      })

    return Owners.of({
      move: ({ workspaceId, ref, team, actor }) =>
        db.transaction(tx =>
          Effect.gen(function* () {
            if (team !== null) yield* requireTarget(tx, workspaceId, team, actor)

            const moved = yield* reassign(tx, workspaceId, ref, team, actor)

            if (moved.from !== team)
              yield* tx.insert(auditEvents).values({
                id: createId(),
                workspaceId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                action: 'owner.changed',
                entityType: ref.kind,
                entityId: moved.id,
                metadataJson: {
                  kind: ref.kind,
                  ...(ref.kind === 'secret' ? { name: ref.name } : undefined),
                  ...(ref.kind === 'secret' && ref.deployTarget !== undefined
                    ? { repoBindingId: ref.deployTarget.repoBindingId, deployTarget: ref.deployTarget.target }
                    : undefined),
                  from: moved.from,
                  to: team
                }
              })

            return { kind: ref.kind, id: moved.id, team }
          })
        )
    })
  })
)
