import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core'
import * as Context from 'effect/Context'
import { initiativeMembers, initiatives, projectMembers, projects, teamMembers, teams } from './schema'

/** The person a read is for; none when an agent acts for nobody. */
export type TeamReaderValue = { readonly person: string | undefined }

/** Whom this fiber reads for. Kitman's own work reads for no one and sees every Team, Project and Initiative. */
export const TeamReader = Context.Reference<TeamReaderValue | undefined>('TeamReader', {
  defaultValue: () => undefined
})

/** Holds unless `id` names a private row of `table` the reader is not a member of. */
const privateTo =
  (table: PgTable, members: PgTable, memberOf: string) =>
  (id: AnyPgColumn | SQL, reader: TeamReaderValue | undefined): SQL | undefined =>
    reader === undefined
      ? undefined
      : sql`NOT EXISTS (SELECT 1 FROM ${table} AS readable WHERE readable.id = ${id} AND readable.visibility = 'private' AND NOT EXISTS (SELECT 1 FROM ${members} AS readable_member WHERE readable_member.${sql.raw(memberOf)} = readable.id AND readable_member.user_id = ${reader.person ?? ''}))`

export const readableTeam = privateTo(teams, teamMembers, 'team_id')

export const readableProject = privateTo(projects, projectMembers, 'project_id')

export const readableInitiative = privateTo(initiatives, initiativeMembers, 'initiative_id')
