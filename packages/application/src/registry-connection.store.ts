import {
  createId,
  isUnderPathPrefix,
  RegistryRepository,
  type RegistryConnectionAdd,
  type RegistryConnectionSummary
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, registryConnections, teamMembers, teams } from '@kitman/db'
import { and, asc, eq, isNull, or } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as HttpClient from 'effect/http/HttpClient'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { NetworkHostActor } from './network-host.store'
import type { Transaction } from './program-journal'
import { requestPushToken, type RegistryPushToken } from './registry-token'
import { SecretKeyring } from './secret-keyring'
import type { SecretScopeRef } from './secret.store'

export type { RegistryPushToken } from './registry-token'

/** Who changes a Registry Connection: the actor's person, their Workspace role and the Private Teams hidden from them. */
export type RegistryConnectionActor = NetworkHostActor

type RegistryConnectionRef = SecretScopeRef & { readonly name: string }

type RegistryConnectionChange = RegistryConnectionRef & { readonly actor: RegistryConnectionActor }

export interface RegistryConnectionStoreValue {
  /**
   * Adds a Registry Connection, or replaces the one of that name, once its registry grants the credential a push. A
   * Team's takes a member of that Team or a Workspace owner or admin; the Workspace's takes an owner or admin. Audited.
   */
  readonly add: (
    input: RegistryConnectionChange &
      Omit<RegistryConnectionAdd, 'credential' | 'teamId'> & { readonly credential: Redacted.Redacted<string> }
  ) => Effect.Effect<RegistryConnectionSummary, Error>
  /** Removes a Registry Connection, by the same rule as `add`. Audited. */
  readonly remove: (input: RegistryConnectionChange) => Effect.Effect<void, Error>
  /** The Workspace's connections, or only a Team's, without credentials or those of Teams hidden from the viewer. */
  readonly list: (
    input: SecretScopeRef & { readonly hiddenTeamIds?: ReadonlySet<string> }
  ) => Effect.Effect<readonly RegistryConnectionSummary[], Error>
  /**
   * A short-lived token that pushes to `repository` alone, from the connection of that name of the Team, else of the
   * Workspace. Never the credential.
   */
  readonly pushToken: (
    input: RegistryConnectionRef & { readonly repository: string }
  ) => Effect.Effect<RegistryPushToken, Error>
}

export class RegistryConnectionStore extends Context.Service<RegistryConnectionStore, RegistryConnectionStoreValue>()(
  'RegistryConnectionStore'
) {}

type Row = typeof registryConnections.$inferSelect

/** What a ciphertext is bound to, so a credential moved to another connection or host does not decrypt. */
export const registryConnectionContext = (row: Pick<Row, 'workspaceId' | 'teamId' | 'name' | 'host'>) =>
  `registry-connection/${row.workspaceId}/${row.teamId ?? ''}/${row.name}/${row.host}`

const summary = (row: Row): RegistryConnectionSummary => ({
  name: row.name,
  scope: row.teamId === null ? 'workspace' : 'team',
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  host: row.host,
  ...(row.pathPrefix === null ? undefined : { pathPrefix: row.pathPrefix }),
  username: row.username,
  setByActorType: row.setByActorType,
  setByActorId: row.setByActorId,
  setAt: row.setAt.toISOString()
})

const named = (ref: RegistryConnectionRef) =>
  and(
    eq(registryConnections.workspaceId, ref.workspaceId),
    ref.teamId === undefined ? isNull(registryConnections.teamId) : eq(registryConnections.teamId, ref.teamId),
    eq(registryConnections.name, ref.name)
  )

const auditIn = (
  tx: Transaction,
  row: Row,
  actor: RegistryConnectionActor,
  action: 'registry_connection.added' | 'registry_connection.replaced' | 'registry_connection.removed'
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: row.workspaceId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action,
    entityType: 'registry_connection',
    entityId: row.id,
    metadataJson: {
      name: row.name,
      host: row.host,
      ...(row.pathPrefix === null ? undefined : { pathPrefix: row.pathPrefix }),
      ...(row.teamId === null ? undefined : { teamId: row.teamId })
    }
  })

const invalid = (message: string) => new ApplicationError('validation_failed', message)

const requireUnderPrefix = (repository: string, pathPrefix: string | null | undefined) =>
  pathPrefix === null || pathPrefix === undefined || isUnderPathPrefix(repository, pathPrefix)
    ? Effect.void
    : Effect.fail(invalid(`${repository} is outside the Registry Connection's path prefix ${pathPrefix}`))

export const RegistryConnectionStoreLive = Layer.effect(
  RegistryConnectionStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const keyring = yield* SecretKeyring
    const http = yield* HttpClient.HttpClient

    const requireChangeable = ({ workspaceId, teamId, actor }: RegistryConnectionChange) =>
      Effect.gen(function* () {
        const managesWorkspace = actor.workspaceRole === 'owner' || actor.workspaceRole === 'admin'

        if (teamId === undefined) {
          if (managesWorkspace) return

          return yield* new ApplicationError(
            'forbidden',
            "Only a Workspace owner or admin may change the Workspace's Registry Connections"
          )
        }

        const [team] = yield* db
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))

        if (team === undefined || actor.hiddenTeamIds?.has(teamId) === true)
          return yield* new ApplicationNotFoundError('Team not found')

        if (managesWorkspace) return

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
            "Only a member of the Team, or a Workspace owner or admin, may change the Team's Registry Connections"
          )
      })

    return RegistryConnectionStore.of({
      add: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)
          const checked = input.repository ?? input.pathPrefix

          if (checked === undefined)
            return yield* invalid('Name a path prefix, or a repository to check that the credential can push to')

          yield* requireUnderPrefix(checked, input.pathPrefix)
          yield* requestPushToken(http, input, checked)

          const owned = { workspaceId: input.workspaceId, teamId: input.teamId ?? null, name: input.name }

          const sealed = yield* keyring.seal(
            input.credential,
            registryConnectionContext({ ...owned, host: input.host })
          )

          const changed = {
            ...sealed,
            host: input.host,
            pathPrefix: input.pathPrefix ?? null,
            username: input.username,
            setByActorType: input.actor.actorType,
            setByActorId: input.actor.actorId,
            setAt: yield* currentDate
          }

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [existing] = yield* tx
                .select({ id: registryConnections.id })
                .from(registryConnections)
                .where(named(input))

              const [row] =
                existing === undefined
                  ? yield* tx
                      .insert(registryConnections)
                      .values({ id: createId(), ...owned, ...changed })
                      .returning()
                  : yield* tx
                      .update(registryConnections)
                      .set(changed)
                      .where(eq(registryConnections.id, existing.id))
                      .returning()

              if (row === undefined) return yield* new ApplicationNotFoundError('Registry Connection not found')

              yield* auditIn(
                tx,
                row,
                input.actor,
                existing === undefined ? 'registry_connection.added' : 'registry_connection.replaced'
              )

              return summary(row)
            })
          )
        }),
      remove: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx.delete(registryConnections).where(named(input)).returning()

              if (removed === undefined) return yield* new ApplicationNotFoundError('Registry Connection not found')

              yield* auditIn(tx, removed, input.actor, 'registry_connection.removed')
            })
          )
        }),
      list: input =>
        db
          .select()
          .from(registryConnections)
          .where(
            and(
              eq(registryConnections.workspaceId, input.workspaceId),
              input.teamId === undefined ? undefined : eq(registryConnections.teamId, input.teamId)
            )
          )
          .orderBy(asc(registryConnections.teamId), asc(registryConnections.name))
          .pipe(
            Effect.map(rows =>
              rows.filter(row => row.teamId === null || input.hiddenTeamIds?.has(row.teamId) !== true).map(summary)
            )
          ),
      pushToken: input =>
        Effect.gen(function* () {
          if (!Schema.is(RegistryRepository)(input.repository))
            return yield* invalid('Name one image repository, without a tag or digest')

          const rows = yield* db
            .select()
            .from(registryConnections)
            .where(
              or(
                named({ workspaceId: input.workspaceId, name: input.name }),
                input.teamId === undefined ? undefined : named(input)
              )
            )

          const row = rows.find(found => found.teamId !== null) ?? rows[0]

          if (row === undefined) return yield* new ApplicationNotFoundError('Registry Connection not found')

          yield* requireUnderPrefix(input.repository, row.pathPrefix)
          const credential = yield* keyring.open(row, registryConnectionContext(row))

          return yield* requestPushToken(http, { ...row, credential }, input.repository)
        })
    })
  })
)
