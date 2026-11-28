import { createId, type NetworkHostQuery, type NetworkHostScope, type NetworkHostSummary } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, networkHosts, repoBindings, teamMembers, teams } from '@kitman/db'
import { and, asc, eq, getTableColumns, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import type { SecretActor } from './secret.store'

/** Who changes a network host: the actor's person, their Workspace role and the Private Teams they cannot see. */
export type NetworkHostActor = SecretActor & {
  readonly userId?: string
  readonly hiddenTeamIds?: ReadonlySet<string>
}

export type NetworkHostChange = NetworkHostScope & {
  readonly workspaceId: string
  readonly host: string
  readonly actor: NetworkHostActor
}

export interface NetworkHostStoreValue {
  /**
   * Allows a host for a Team's or a RepoBinding's agent Steps and checks. A Team's, or its RepoBinding's, takes a
   * member of that Team or a Workspace owner or admin; a RepoBinding the Workspace owns takes an owner or admin.
   * Audited; adding a host twice changes nothing.
   */
  readonly add: (input: NetworkHostChange) => Effect.Effect<NetworkHostSummary, Error>
  /** Takes a host away again, by the same rule as `add`. Audited. */
  readonly remove: (input: NetworkHostChange) => Effect.Effect<void, Error>
  /** The Workspace's hosts, or only a Team's or a RepoBinding's, without those of Teams hidden from the viewer. */
  readonly list: (
    input: NetworkHostQuery & { readonly workspaceId: string; readonly hiddenTeamIds?: ReadonlySet<string> }
  ) => Effect.Effect<readonly NetworkHostSummary[], Error>
  /** What a Step or check of a Run in `teamId` and on `repoBindingId` may also reach. */
  readonly allowed: (input: {
    readonly teamId: string | null
    readonly repoBindingId: string | null
  }) => Effect.Effect<readonly string[], Error>
}

export class NetworkHostStore extends Context.Service<NetworkHostStore, NetworkHostStoreValue>()('NetworkHostStore') {}

type Reader = KitmanDbValue | Transaction

const allowedNetworkHosts = (
  db: Reader,
  input: { readonly teamId: string | null; readonly repoBindingId: string | null }
) =>
  input.teamId === null && input.repoBindingId === null
    ? Effect.succeed<readonly string[]>([])
    : db
        .selectDistinct({ host: networkHosts.host })
        .from(networkHosts)
        .where(
          or(
            input.teamId === null ? undefined : eq(networkHosts.teamId, input.teamId),
            input.repoBindingId === null ? undefined : eq(networkHosts.repoBindingId, input.repoBindingId)
          ) ?? sql`false`
        )
        .orderBy(asc(networkHosts.host))
        .pipe(Effect.map(rows => rows.map(row => row.host)))

const summary = (row: typeof networkHosts.$inferSelect): NetworkHostSummary => ({
  host: row.host,
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId }),
  addedByActorType: row.addedByActorType,
  addedByActorId: row.addedByActorId,
  addedAt: row.addedAt.toISOString()
})

const inScope = (scope: NetworkHostScope & { readonly workspaceId: string }, host: string) =>
  and(
    eq(networkHosts.workspaceId, scope.workspaceId),
    'teamId' in scope ? eq(networkHosts.teamId, scope.teamId) : eq(networkHosts.repoBindingId, scope.repoBindingId),
    eq(networkHosts.host, host)
  )

const auditIn = (
  tx: Transaction,
  row: typeof networkHosts.$inferSelect,
  actor: NetworkHostActor,
  action: 'network_host.added' | 'network_host.removed'
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: row.workspaceId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action,
    entityType: row.teamId === null ? 'repo_binding' : 'team',
    entityId: row.teamId ?? row.repoBindingId ?? row.id,
    metadataJson: {
      host: row.host,
      ...(row.teamId === null ? undefined : { teamId: row.teamId }),
      ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId })
    }
  })

export const NetworkHostStoreLive = Layer.effect(
  NetworkHostStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const workspaceManager = (actor: NetworkHostActor) =>
      actor.workspaceRole === 'owner' || actor.workspaceRole === 'admin'

    const requireTeamMember = (teamId: string, actor: NetworkHostActor) =>
      Effect.gen(function* () {
        if (workspaceManager(actor)) return

        const [membership] =
          actor.userId === undefined
            ? []
            : yield* db
                .select({ id: teamMembers.id })
                .from(teamMembers)
                .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, actor.userId)))

        if (membership === undefined)
          return yield* new ApplicationError(
            'forbidden',
            "Only a member of the Team, or a Workspace owner or admin, may change the Team's network hosts"
          )
      })

    /** Fails unless the scope is in the Workspace and the actor may change it. */
    const requireChangeable = (input: NetworkHostChange) =>
      Effect.gen(function* () {
        if ('teamId' in input) {
          const [team] = yield* db
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.id, input.teamId), eq(teams.organizationId, input.workspaceId)))

          if (team === undefined || input.actor.hiddenTeamIds?.has(team.id) === true)
            return yield* new ApplicationNotFoundError('Team not found')

          return yield* requireTeamMember(team.id, input.actor)
        }

        const [binding] = yield* db
          .select({ teamId: repoBindings.teamId })
          .from(repoBindings)
          .where(and(eq(repoBindings.id, input.repoBindingId), eq(repoBindings.workspaceId, input.workspaceId)))

        if (
          binding === undefined ||
          (binding.teamId !== null && input.actor.hiddenTeamIds?.has(binding.teamId) === true)
        )
          return yield* new ApplicationNotFoundError('Repository not found')

        if (binding.teamId !== null) return yield* requireTeamMember(binding.teamId, input.actor)

        if (!workspaceManager(input.actor))
          return yield* new ApplicationError(
            'forbidden',
            "Only a Workspace owner or admin may change the network hosts of the Workspace's repositories"
          )
      })

    return NetworkHostStore.of({
      add: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)
          const host = input.host.toLowerCase()
          const now = yield* currentDate

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [existing] = yield* tx.select().from(networkHosts).where(inScope(input, host))

              if (existing !== undefined) return summary(existing)

              const [row] = yield* tx
                .insert(networkHosts)
                .values({
                  id: createId(),
                  workspaceId: input.workspaceId,
                  teamId: 'teamId' in input ? input.teamId : null,
                  repoBindingId: 'repoBindingId' in input ? input.repoBindingId : null,
                  host,
                  addedByActorType: input.actor.actorType,
                  addedByActorId: input.actor.actorId,
                  addedAt: now
                })
                .onConflictDoNothing()
                .returning()

              // Another request added it meanwhile, and audited that.
              if (row === undefined) {
                const [added] = yield* tx.select().from(networkHosts).where(inScope(input, host))

                if (added === undefined) return yield* new ApplicationNotFoundError('Network host not found')

                return summary(added)
              }

              yield* auditIn(tx, row, input.actor, 'network_host.added')

              return summary(row)
            })
          )
        }),
      remove: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx
                .delete(networkHosts)
                .where(inScope(input, input.host.toLowerCase()))
                .returning()

              if (removed === undefined) return yield* new ApplicationNotFoundError('Network host not found')

              yield* auditIn(tx, removed, input.actor, 'network_host.removed')
            })
          )
        }),
      list: input =>
        db
          .select({ ...getTableColumns(networkHosts), bindingTeamId: repoBindings.teamId })
          .from(networkHosts)
          .leftJoin(repoBindings, eq(repoBindings.id, networkHosts.repoBindingId))
          .where(
            and(
              eq(networkHosts.workspaceId, input.workspaceId),
              input.teamId === undefined ? undefined : eq(networkHosts.teamId, input.teamId),
              input.repoBindingId === undefined ? undefined : eq(networkHosts.repoBindingId, input.repoBindingId)
            )
          )
          .orderBy(asc(networkHosts.teamId), asc(networkHosts.repoBindingId), asc(networkHosts.host))
          .pipe(
            Effect.map(rows =>
              rows
                .filter(row => {
                  const owner = row.teamId ?? row.bindingTeamId

                  return owner === null || input.hiddenTeamIds?.has(owner) !== true
                })
                .map(row => summary(row))
            )
          ),
      allowed: input => allowedNetworkHosts(db, input)
    })
  })
)
