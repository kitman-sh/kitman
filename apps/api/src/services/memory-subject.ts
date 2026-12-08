import type { MemorySubjectScope } from '@kitman/core'
import { members, missions, visions } from '@kitman/db'
import { reviewerOf } from '@kitman/db/memory-reviewer'
import { readableMission, readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { NotFoundError } from '../http-error'
import type { DbValue } from '../infra/db'

type MemorySubjectDb = Pick<DbValue, 'select'>

/** Who may review Memory about a Vision or a Mission: each a person of the Workspace who can see it. */
export function createMemorySubjectModule(db: MemorySubjectDb) {
  /** Fails with NotFound when the subject is missing or the reader cannot see it. */
  const find = (
    workspaceId: string,
    scopeType: MemorySubjectScope,
    scopeId: string,
    reader: TeamReaderValue | undefined
  ) =>
    Effect.gen(function* () {
      const rows =
        scopeType === 'vision'
          ? yield* db
              .select({ id: visions.id, name: visions.name })
              .from(visions)
              .where(
                and(eq(visions.workspaceId, workspaceId), eq(visions.id, scopeId), readableVision(visions.id, reader))
              )
              .limit(1)
          : yield* db
              .select({ id: missions.id, name: missions.name })
              .from(missions)
              .where(
                and(
                  eq(missions.workspaceId, workspaceId),
                  eq(missions.id, scopeId),
                  readableMission(missions.id, reader)
                )
              )
              .limit(1)

      const row = rows.find(candidate => candidate.id === scopeId)

      if (row === undefined)
        return yield* new NotFoundError(scopeType === 'vision' ? 'Vision not found' : 'Mission not found')

      return row
    })

  /**
   * A Vision's owner and admins; a Mission's lead, its Vision's owner and admins, or for a lead-less Mission its
   * Vision's owner, else admins. Each must be in the Workspace and see the subject; empty when nobody can.
   */
  const reviewers = (workspaceId: string, scopeType: MemorySubjectScope, scopeId: string) =>
    db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.organizationId, workspaceId), reviewerOf(scopeType, scopeId, workspaceId, members.userId)))
      .pipe(Effect.map(rows => [...new Set(rows.map(row => row.userId))]))

  return { find, reviewers } as const
}
