import { createId, type DeployBinding, type DeployBindingCreate, type RepoBindingProvider } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { deployBindings, teams, repoBindings } from '@kitman/db'
import { and, asc, eq } from 'drizzle-orm'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'

/** A Deploy Binding with the repository a pipeline's token must come from. */
export type DeployBindingCandidate = DeployBinding & {
  readonly provider: RepoBindingProvider
  readonly host: string
  readonly owner: string
  readonly name: string
}

export interface DeployBindingStoreValue {
  readonly create: (
    input: DeployBindingCreate & { readonly workspaceId: string; readonly createdByUserId: string }
  ) => Effect.Effect<DeployBinding, Error>
  readonly list: (workspaceId: string) => Effect.Effect<readonly DeployBinding[], Error>
  readonly remove: (input: { readonly workspaceId: string; readonly id: string }) => Effect.Effect<void, Error>
  /** The Workspace's bindings, or only those for one Kit, that a pipeline may authenticate through. */
  readonly candidates: (input: {
    readonly workspaceId: string
    readonly kitName?: string
  }) => Effect.Effect<readonly DeployBindingCandidate[], Error>
}

export class DeployBindingStore extends Context.Service<DeployBindingStore, DeployBindingStoreValue>()(
  'DeployBindingStore'
) {}

type Row = { readonly binding: typeof deployBindings.$inferSelect; readonly repo: typeof repoBindings.$inferSelect }

const candidateFromRow = ({ binding, repo }: Row): DeployBindingCandidate => ({
  id: binding.id,
  repoBindingId: binding.repoBindingId,
  repository: `${repo.owner}/${repo.name}`,
  branch: binding.branch,
  kitName: binding.kitName,
  layer: binding.layer,
  ...(binding.teamId === null ? undefined : { teamId: binding.teamId }),
  createdByUserId: binding.createdByUserId,
  createdAt: binding.createdAt.toISOString(),
  provider: repo.provider,
  host: repo.host,
  owner: repo.owner,
  name: repo.name
})

const bindingFromRow = (row: Row): DeployBinding => {
  const { provider: _provider, host: _host, owner: _owner, name: _name, ...binding } = candidateFromRow(row)

  return binding
}

export const DeployBindingStoreLive = Layer.effect(DeployBindingStore)(
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const select = (where: ReturnType<typeof and>) =>
      db
        .select({ binding: deployBindings, repo: repoBindings })
        .from(deployBindings)
        .innerJoin(repoBindings, eq(repoBindings.id, deployBindings.repoBindingId))
        .where(where)
        .orderBy(asc(deployBindings.kitName), asc(deployBindings.createdAt))

    return DeployBindingStore.of({
      create: input =>
        Effect.gen(function* () {
          const [repo] = yield* db
            .select({ id: repoBindings.id })
            .from(repoBindings)
            .where(and(eq(repoBindings.id, input.repoBindingId), eq(repoBindings.workspaceId, input.workspaceId)))

          if (repo === undefined) return yield* new ApplicationNotFoundError('RepoBinding not found')

          if (input.teamId !== undefined) {
            const [team] = yield* db
              .select({ id: teams.id })
              .from(teams)
              .where(and(eq(teams.id, input.teamId), eq(teams.organizationId, input.workspaceId)))

            if (team === undefined) return yield* new ApplicationNotFoundError('Team not found')
          }

          const id = createId()

          const inserted = yield* db
            .insert(deployBindings)
            .values({
              id,
              workspaceId: input.workspaceId,
              repoBindingId: input.repoBindingId,
              branch: input.branch,
              kitName: input.kitName,
              layer: input.teamId === undefined ? 'workspace' : 'team',
              teamId: input.teamId ?? null,
              createdByUserId: input.createdByUserId,
              createdAt: yield* currentDate
            })
            .onConflictDoNothing()
            .returning({ id: deployBindings.id })

          if (inserted.length === 0)
            return yield* new ApplicationError('deploy_binding_exists', 'That branch is already bound to that Kit')

          const [row] = yield* select(eq(deployBindings.id, id))

          if (row === undefined) return yield* new ApplicationNotFoundError('Deploy Binding not found')

          return bindingFromRow(row)
        }),
      list: workspaceId =>
        Effect.flatMap(TeamReader, reader =>
          select(and(eq(deployBindings.workspaceId, workspaceId), readableTeam(repoBindings.teamId, reader)))
        ).pipe(Effect.map(rows => rows.map(bindingFromRow))),
      remove: input =>
        Effect.gen(function* () {
          const removed = yield* db
            .delete(deployBindings)
            .where(and(eq(deployBindings.id, input.id), eq(deployBindings.workspaceId, input.workspaceId)))
            .returning({ id: deployBindings.id })

          if (removed.length === 0) return yield* new ApplicationNotFoundError('Deploy Binding not found')
        }),
      candidates: input =>
        Effect.map(
          select(
            and(
              eq(deployBindings.workspaceId, input.workspaceId),
              input.kitName === undefined ? undefined : eq(deployBindings.kitName, input.kitName)
            )
          ),
          rows => rows.map(candidateFromRow)
        )
    })
  })
)
