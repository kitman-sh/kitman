import { visionMeasureValues } from '@kitman/db'
import { sql, type SQL } from 'drizzle-orm'

/** A Vision's visibility and the rows of its readers' `user_id`, as SQL. */
export type VisionRef = { readonly visibility: SQL; readonly readers: SQL }

const membersOf = (visionId: SQL) =>
  sql`(SELECT vision_reader.user_id FROM vision_members AS vision_reader WHERE vision_reader.vision_id = ${visionId})`

export const visionRef = (vision: { readonly id: SQL; readonly visibility: SQL }): VisionRef => ({
  visibility: vision.visibility,
  readers: membersOf(vision.id)
})

export const visionRefOf = (vision: { readonly id: string; readonly visibility: string }) =>
  visionRef({ id: sql`${vision.id}::text`, visibility: sql`${vision.visibility}::text` })

/** A Vision as it would be read with these readers and visibility. */
export const audienceRef = (audience: { readonly visibility: string; readonly memberIds: readonly string[] }) => ({
  visibility: sql`${audience.visibility}::text`,
  readers: sql`(SELECT unnest(ARRAY[${sql.join(
    audience.memberIds.map(id => sql`${id}`),
    sql`, `
  )}]::text[]) AS user_id)`
})

type Scoped = { readonly id: SQL; readonly visibility: SQL }

const everyReaderIn = (vision: VisionRef, members: 'mission_members' | 'team_members', target: SQL) =>
  sql`(${vision.visibility} = 'private' AND NOT EXISTS (SELECT 1 FROM ${vision.readers} AS reader WHERE NOT EXISTS (SELECT 1 FROM ${sql.raw(members)} AS member WHERE member.${sql.raw(members === 'mission_members' ? 'mission_id' : 'team_id')} = ${target} AND member.user_id = reader.user_id)))`

/**
 * Every reader of the Vision can see the Mission: a public Vision only its public Missions, a private one also the
 * private Missions all its members are in.
 */
export const missionSeenBy = (vision: VisionRef, mission: Scoped) =>
  sql`(${mission.visibility} = 'workspace' OR ${everyReaderIn(vision, 'mission_members', mission.id)})`

export const teamSeenBy = (vision: VisionRef, team: Scoped) =>
  sql`(${team.visibility} = 'workspace' OR ${everyReaderIn(vision, 'team_members', team.id)})`

/** Every reader of the Vision can see Runs of the Team `teamId` names; a Run of no Team is the Workspace's. */
export const teamIdSeenBy = (vision: VisionRef, teamId: SQL) =>
  sql`(${teamId} IS NULL OR EXISTS (SELECT 1 FROM teams AS run_team WHERE run_team.id = ${teamId} AND ${teamSeenBy(vision, { id: sql.raw('run_team.id'), visibility: sql.raw('run_team.visibility') })}))`

/**
 * Every reader of the Vision can see the Run the alias names: its Team, and its Task's Team and Mission. A Child Run
 * can be of a Task another Mission holds.
 */
export const runSeenBy = (vision: VisionRef, run: string) =>
  sql`(${teamIdSeenBy(vision, sql.raw(`${run}.team_id`))} AND (${sql.raw(run)}.task_id IS NULL OR EXISTS (SELECT 1 FROM tasks AS run_task JOIN teams AS run_task_team ON run_task_team.id = run_task.team_id LEFT JOIN missions AS run_mission ON run_mission.id = run_task.mission_id WHERE run_task.id = ${sql.raw(run)}.task_id AND ${teamSeenBy(vision, { id: sql.raw('run_task_team.id'), visibility: sql.raw('run_task_team.visibility') })} AND (run_mission.id IS NULL OR ${missionSeenBy(vision, { id: sql.raw('run_mission.id'), visibility: sql.raw('run_mission.visibility') })}))))`

/** The Teams of the Release and of the linked, merged, unreverted ChangeRequests a `task_releases` row, aliased `row`, was derived from. */
export const deliveryTeamsOf = (row: string) =>
  sql.raw(
    `(SELECT delivered.team_id FROM releases AS delivered WHERE delivered.id = ${row}.release_id UNION SELECT change.team_id FROM change_request_tasks AS linked JOIN change_requests AS change ON change.id = linked.change_request_id WHERE linked.task_id = ${row}.task_id AND linked.unlinked_at IS NULL AND change.status = 'merged' AND change.reverted_at IS NULL)`
  )

/** Every reader of the Vision can see the Release and ChangeRequests the `task_releases` row was derived from. */
export const releaseSeenBy = (vision: VisionRef, row: string) =>
  sql`NOT EXISTS (SELECT 1 FROM ${deliveryTeamsOf(row)} AS delivery(team_id) WHERE NOT ${teamIdSeenBy(vision, sql.raw('delivery.team_id'))})`

const reading = visionRef({ id: sql.raw('reading.id'), visibility: sql.raw('reading.visibility') })

/**
 * Every reader of the value's Vision can still see each Mission and Team it was computed from. One gone since counts
 * as seen only when it was public then.
 */
export const valueSeen = sql`NOT EXISTS (SELECT 1 FROM vision_measures AS owning JOIN visions AS reading ON reading.id = owning.vision_id CROSS JOIN LATERAL jsonb_to_recordset(coalesce(${visionMeasureValues.sources}, '[]'::jsonb)) AS source(kind text, id text, private boolean) WHERE owning.id = ${visionMeasureValues.measureId} AND NOT coalesce(CASE source.kind WHEN 'mission' THEN (SELECT ${missionSeenBy(reading, { id: sql.raw('seen_mission.id'), visibility: sql.raw('seen_mission.visibility') })} FROM missions AS seen_mission WHERE seen_mission.id = source.id) ELSE (SELECT ${teamSeenBy(reading, { id: sql.raw('seen_team.id'), visibility: sql.raw('seen_team.visibility') })} FROM teams AS seen_team WHERE seen_team.id = source.id) END, NOT source.private))`
