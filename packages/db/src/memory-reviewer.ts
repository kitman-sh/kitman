import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { readableMission, readableVision, type TeamReaderValue } from './team-reader'

type Value = AnyPgColumn | SQL | string

const inWorkspace = (workspaceId: Value, userId: Value) =>
  sql`EXISTS (SELECT 1 FROM members AS reviewer_member WHERE reviewer_member.organization_id = ${workspaceId} AND reviewer_member.user_id = ${userId})`

const isAdmin = (workspaceId: Value, userId: Value) =>
  sql`EXISTS (SELECT 1 FROM members AS reviewer_admin WHERE reviewer_admin.organization_id = ${workspaceId} AND reviewer_admin.user_id = ${userId} AND reviewer_admin.role IN ('owner', 'admin'))`

const visionReviewer = (visionId: Value, workspaceId: Value, userId: Value) =>
  sql`EXISTS (SELECT 1 FROM visions AS reviewed_vision WHERE reviewed_vision.id = ${visionId} AND reviewed_vision.workspace_id = ${workspaceId} AND (reviewed_vision.visibility = 'workspace' OR EXISTS (SELECT 1 FROM vision_members AS reviewer_seat WHERE reviewer_seat.vision_id = reviewed_vision.id AND reviewer_seat.user_id = ${userId})) AND ${inWorkspace(workspaceId, userId)} AND (reviewed_vision.owner_id = ${userId} OR ${isAdmin(workspaceId, userId)}))`

const seesMission = (userId: Value | SQL) =>
  sql`(reviewed_mission.visibility = 'workspace' OR EXISTS (SELECT 1 FROM mission_members AS reviewer_seat WHERE reviewer_seat.mission_id = reviewed_mission.id AND reviewer_seat.user_id = ${userId}))`

/** A lead-less Mission falls back to admins only when its Vision's owner cannot review it. */
const missionReviewer = (missionId: Value, workspaceId: Value, userId: Value) => {
  const owner = sql.raw('served_vision.owner_id')

  const ownerReviews = sql`(${owner} IS NOT NULL AND EXISTS (SELECT 1 FROM members AS owner_member WHERE owner_member.organization_id = ${workspaceId} AND owner_member.user_id = ${owner}) AND ${seesMission(owner)})`

  return sql`EXISTS (SELECT 1 FROM missions AS reviewed_mission LEFT JOIN visions AS served_vision ON served_vision.id = reviewed_mission.vision_id WHERE reviewed_mission.id = ${missionId} AND reviewed_mission.workspace_id = ${workspaceId} AND ${seesMission(userId)} AND ${inWorkspace(workspaceId, userId)} AND (reviewed_mission.lead_id = ${userId} OR ${owner} = ${userId} OR (${isAdmin(workspaceId, userId)} AND (reviewed_mission.lead_id IS NOT NULL OR NOT ${ownerReviews}))))`
}

/** Holds when `userId` reviews Memory about the Vision or Mission `scopeType` and `scopeId` name; never for another scope. */
export const memorySubjectReviewer = (scopeType: Value, scopeId: Value, workspaceId: Value, userId: Value): SQL =>
  sql`((${scopeType} = 'vision' AND ${visionReviewer(scopeId, workspaceId, userId)}) OR (${scopeType} = 'mission' AND ${missionReviewer(scopeId, workspaceId, userId)}))`

/** As `memorySubjectReviewer`, for a scope known to be a Vision or a Mission. */
export const reviewerOf = (scopeType: 'vision' | 'mission', scopeId: Value, workspaceId: Value, userId: Value): SQL =>
  scopeType === 'vision' ? visionReviewer(scopeId, workspaceId, userId) : missionReviewer(scopeId, workspaceId, userId)

export const isMemorySubjectScopeSql = (scopeType: Value): SQL => sql`${scopeType} IN ('vision', 'mission')`

/** Holds for Memory about a Vision or Mission that no longer exists, when the reader is a Workspace owner or admin. */
export const goneMemorySubjectForAdmin = (
  scopeType: Value,
  scopeId: Value,
  workspaceId: Value,
  reader: TeamReaderValue
): SQL =>
  sql`(((${scopeType} = 'vision' AND NOT EXISTS (SELECT 1 FROM visions AS gone_vision WHERE gone_vision.id = ${scopeId})) OR (${scopeType} = 'mission' AND NOT EXISTS (SELECT 1 FROM missions AS gone_mission WHERE gone_mission.id = ${scopeId}))) AND ${isAdmin(workspaceId, reader.person ?? '')})`

/** Holds for any other scope, and for a Vision or Mission of the Workspace that still exists and the reader can see. */
export const readableMemorySubject = (
  scopeType: Value,
  scopeId: Value,
  workspaceId: Value,
  reader: TeamReaderValue | undefined
): SQL => {
  const vision = readableVision(sql.raw('subject_vision.id'), reader)
  const mission = readableMission(sql.raw('subject_mission.id'), reader)

  return sql`(NOT ${isMemorySubjectScopeSql(scopeType)} OR (${scopeType} = 'vision' AND EXISTS (SELECT 1 FROM visions AS subject_vision WHERE subject_vision.id = ${scopeId} AND subject_vision.workspace_id = ${workspaceId}${vision === undefined ? sql`` : sql` AND ${vision}`})) OR (${scopeType} = 'mission' AND EXISTS (SELECT 1 FROM missions AS subject_mission WHERE subject_mission.id = ${scopeId} AND subject_mission.workspace_id = ${workspaceId}${mission === undefined ? sql`` : sql` AND ${mission}`})))`
}
