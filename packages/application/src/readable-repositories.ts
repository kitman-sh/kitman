import type { RunnerRepository } from '@kitman/core/runner-size'
import { repoBindings } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** The repositories of `workspaceIds` that the TeamReader may read, by their RepoBinding's id. */
export const readableRepositories = (db: Pick<Transaction, 'select'>, workspaceIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const rows = yield* db
      .select({
        repoBindingId: repoBindings.id,
        host: repoBindings.host,
        owner: repoBindings.owner,
        name: repoBindings.name,
        pathPrefix: repoBindings.pathPrefix
      })
      .from(repoBindings)
      .where(and(inArray(repoBindings.workspaceId, workspaceIds), readableTeam(repoBindings.teamId, reader)))

    return new Map(
      rows.map(({ pathPrefix, ...repository }): readonly [string, RunnerRepository] => [
        repository.repoBindingId,
        { ...repository, ...(pathPrefix === null ? undefined : { pathPrefix }) }
      ])
    )
  })
