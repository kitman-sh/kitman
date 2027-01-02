import type { PmAnswerKind, Precedent } from '@kitman/core/decision'
import {
  changeRequests,
  changeRequestTasks,
  decisions,
  memories,
  missions,
  proposalRevisions,
  repoBindings,
  runs,
  runVerifications,
  tasks,
  teamDeliverySettings,
  type questions
} from '@kitman/db'
import { readableMission, readableTeam, readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { linked } from '../change-request-tasks'
import { ApplicationError } from '../errors'
import type { Transaction } from '../program-journal'
import { readerOf } from './missions'

type QuestionRow = typeof questions.$inferSelect

type RunRow = typeof runs.$inferSelect

const hasText = (value: string | null | undefined): value is string =>
  value !== null && value !== undefined && value.trim().length > 0

/** A Decision scope, or Taste Memory scope, that `reader` can see inside `workspaceId`. */
const isScopeVisibleIn = (
  tx: Transaction,
  workspaceId: string,
  scopeType: string,
  scopeId: string,
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    switch (scopeType) {
      case 'workspace':
      case 'kit':
        return scopeId === workspaceId || scopeType === 'kit'
      case 'team': {
        const [team] = yield* tx
          .select({ id: sql<string>`id` })
          .from(sql`teams`)
          .where(and(sql`id = ${scopeId}`, sql`workspace_id = ${workspaceId}`, readableTeam(sql`id`, reader)))
          .limit(1)

        return team !== undefined
      }

      case 'task': {
        const [task] = yield* tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, scopeId), eq(tasks.workspaceId, workspaceId), readableTeam(tasks.teamId, reader)))
          .limit(1)

        return task !== undefined
      }

      case 'mission': {
        const [mission] = yield* tx
          .select({ id: missions.id })
          .from(missions)
          .where(
            and(eq(missions.id, scopeId), eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader))
          )
          .limit(1)

        return mission !== undefined
      }

      case 'vision': {
        const [vision] = yield* tx
          .select({ id: sql<string>`id` })
          .from(sql`visions`)
          .where(and(sql`id = ${scopeId}`, sql`workspace_id = ${workspaceId}`, readableVision(sql`id`, reader)))
          .limit(1)

        return vision !== undefined
      }

      default:
        return false
    }
  })

/** The repositories a Mission works in, from its Tasks, ChangeRequests, Teams, and optional Run binding. */
export const missionRepoBindingIdsIn = (
  tx: Transaction,
  scope: {
    readonly workspaceId: string
    readonly missionId: string
    readonly branch: string | null
    readonly extraRepoBindingId?: string | null
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, missionId, branch, extraRepoBindingId } = scope
    const inMission = and(eq(tasks.missionId, missionId), eq(tasks.workspaceId, workspaceId))
    const missionTeams = tx.select({ teamId: tasks.teamId }).from(tasks).where(inMission)

    const rows = yield* tx
      .select({ id: repoBindings.id })
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, workspaceId),
          or(
            extraRepoBindingId === null || extraRepoBindingId === undefined
              ? undefined
              : eq(repoBindings.id, extraRepoBindingId),
            inArray(repoBindings.id, tx.select({ id: tasks.repoBindingId }).from(tasks).where(inMission)),
            inArray(repoBindings.teamId, missionTeams),
            inArray(
              repoBindings.id,
              tx
                .select({ id: teamDeliverySettings.defaultRepoBindingId })
                .from(teamDeliverySettings)
                .where(inArray(teamDeliverySettings.teamId, missionTeams))
            ),
            inArray(
              repoBindings.id,
              tx
                .select({ id: changeRequests.repoBindingId })
                .from(changeRequestTasks)
                .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
                .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
                .where(and(linked, inMission))
            ),
            branch === null
              ? undefined
              : inArray(
                  repoBindings.id,
                  tx
                    .select({ id: changeRequests.repoBindingId })
                    .from(changeRequests)
                    .where(and(eq(changeRequests.workspaceId, workspaceId), eq(changeRequests.sourceBranch, branch)))
                )
          )
        )
      )

    return rows.map(row => row.id)
  })

export type DeclaredGuide = {
  readonly repoBindingId: string
  readonly surface: string
  readonly path: string
}

/**
 * The Surface `guide` paths declared in the latest completed base-branch Repository Profile read for each of
 * `repoBindingIds`.
 */
const emptyGuides: readonly DeclaredGuide[] = []

export const baseBranchGuidesIn = (tx: Transaction, repoBindingIds: readonly string[]) =>
  repoBindingIds.length === 0
    ? Effect.succeed(emptyGuides)
    : tx
        .selectDistinctOn([runVerifications.repoBindingId], {
          repoBindingId: runVerifications.repoBindingId,
          read: runVerifications.surfacesReadJson
        })
        .from(runVerifications)
        .innerJoin(repoBindings, eq(repoBindings.id, runVerifications.repoBindingId))
        .innerJoin(runs, eq(runs.id, runVerifications.runId))
        .where(
          and(
            inArray(runVerifications.repoBindingId, [...repoBindingIds]),
            eq(runVerifications.status, 'completed'),
            isNotNull(runVerifications.surfacesReadJson),
            or(
              eq(runVerifications.profileBranch, repoBindings.defaultTargetBranch),
              and(
                isNull(runVerifications.profileBranch),
                or(eq(runs.baseBranch, repoBindings.defaultTargetBranch), isNull(runs.baseBranch))
              )
            )
          )
        )
        .orderBy(runVerifications.repoBindingId, desc(runVerifications.completedAt), desc(runVerifications.id))
        .pipe(
          Effect.map(rows =>
            rows.flatMap(({ repoBindingId, read }) =>
              (read?.surfaces ?? []).flatMap(({ definition }) =>
                definition.guide === undefined
                  ? []
                  : [{ repoBindingId, surface: definition.name, path: definition.guide }]
              )
            )
          )
        )

/** A Mission's `problem` (`description`), `promise`, and linked proposal `scope`. */
export const missionPrecedentPartsIn = (tx: Transaction, workspaceId: string, missionId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        id: missions.id,
        description: missions.description,
        promise: missions.promise,
        scopeJson: missions.scopeJson,
        visionId: missions.visionId,
        targetBranch: missions.targetBranch,
        proposed: proposalRevisions.payloadJson
      })
      .from(missions)
      .leftJoin(
        proposalRevisions,
        and(
          eq(proposalRevisions.proposalId, missions.proposalId),
          eq(proposalRevisions.revisionNumber, missions.proposalRevision)
        )
      )
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, workspaceId)))
      .limit(1)

    if (row === undefined) return undefined

    const scope = row.scopeJson ?? row.proposed?.mission?.scope
    const hasScope = scope !== undefined && (scope.in.length > 0 || scope.out.length > 0)

    return {
      id: row.id,
      visionId: row.visionId,
      targetBranch: row.targetBranch,
      problem: hasText(row.description) ? row.description : undefined,
      promise: hasText(row.promise) ? row.promise : undefined,
      scope: hasScope ? { in: scope.in, out: scope.out } : undefined
    }
  })

/** Active Decisions on a Mission visible to the PM Run's Delivery Owner, oldest first. */
export const activeMissionDecisionsIn = (
  tx: Transaction,
  workspaceId: string,
  missionId: string,
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    const [mission] = yield* tx
      .select({ id: missions.id })
      .from(missions)
      .where(
        and(eq(missions.id, missionId), eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader))
      )
      .limit(1)

    if (mission === undefined) return []

    const rows = yield* tx
      .select({
        id: decisions.id,
        title: decisions.title,
        decision: decisions.decision,
        kind: decisions.kind
      })
      .from(decisions)
      .where(
        and(
          eq(decisions.workspaceId, workspaceId),
          eq(decisions.scopeType, 'mission'),
          eq(decisions.scopeId, missionId),
          eq(decisions.status, 'active')
        )
      )
      .orderBy(asc(decisions.createdAt), asc(decisions.id))

    return rows.map(row => ({
      id: row.id,
      title: row.title,
      decision: row.decision,
      ...(row.kind === null ? undefined : { kind: row.kind })
    }))
  })

/** Active Decisions on a Vision visible to the PM Run's Delivery Owner, oldest first. */
export const activeVisionDecisionsIn = (
  tx: Transaction,
  workspaceId: string,
  visionId: string,
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    const [vision] = yield* tx
      .select({ id: sql<string>`id` })
      .from(sql`visions`)
      .where(and(sql`id = ${visionId}`, sql`workspace_id = ${workspaceId}`, readableVision(sql`id`, reader)))
      .limit(1)

    if (vision === undefined) return []

    const rows = yield* tx
      .select({
        id: decisions.id,
        title: decisions.title,
        decision: decisions.decision,
        kind: decisions.kind
      })
      .from(decisions)
      .where(
        and(
          eq(decisions.workspaceId, workspaceId),
          eq(decisions.scopeType, 'vision'),
          eq(decisions.scopeId, visionId),
          eq(decisions.status, 'active')
        )
      )
      .orderBy(asc(decisions.createdAt), asc(decisions.id))

    return rows.map(row => ({
      id: row.id,
      title: row.title,
      decision: row.decision,
      ...(row.kind === null ? undefined : { kind: row.kind })
    }))
  })

/** Accepted Taste Memories relevant to a Mission and visible to the PM Run's Delivery Owner, oldest first. */
export const acceptedTasteMemoriesIn = (
  tx: Transaction,
  workspaceId: string,
  missionId: string,
  visionId: string | null,
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({
        id: memories.id,
        content: memories.content,
        scopeType: memories.scopeType,
        scopeId: memories.scopeId
      })
      .from(memories)
      .where(
        and(
          eq(memories.workspaceId, workspaceId),
          eq(memories.kind, 'taste'),
          eq(memories.status, 'accepted'),
          or(
            and(eq(memories.scopeType, 'workspace'), eq(memories.scopeId, workspaceId)),
            and(eq(memories.scopeType, 'mission'), eq(memories.scopeId, missionId)),
            visionId === null ? undefined : and(eq(memories.scopeType, 'vision'), eq(memories.scopeId, visionId))
          )
        )
      )
      .orderBy(asc(memories.createdAt), asc(memories.id))

    const visible: {
      readonly id: string
      readonly content: string
      readonly scopeType: string
      readonly scopeId: string
    }[] = []

    for (const row of rows) {
      if (yield* isScopeVisibleIn(tx, workspaceId, row.scopeType, row.scopeId, reader)) visible.push(row)
    }

    return visible
  })

const refuse = (code: string, message: string) => Effect.fail(new ApplicationError(code, message))

/**
 * Checks a PM's answer before Kitman accepts it (ADR-0121 items 2 and 3):
 * - A Question of kind `direction`, `irreversible`, `person_approval`, `mission_scope`, or `deadline` is never answered.
 * - A `taste` answer cites a Decision, a Taste Memory, or a Surface guide, never the Mission's own text.
 * - A cited Decision is active and visible to the PM Run's Delivery Owner.
 * - A cited Taste Memory is kind `taste`, accepted, and visible to the PM Run's Delivery Owner.
 * - A cited guide path is the `guide` of a Surface in the base-branch Repository Profile of a repository the Mission works in (`section` is never matched).
 * - A cited Mission part (`problem`, `promise`, `scope`) is set.
 */
export const checkPmAnswerIn = (
  tx: Transaction,
  input: {
    readonly caller: RunRow
    readonly asking: RunRow
    readonly question: QuestionRow
    readonly missionId: string | undefined
    readonly kind: PmAnswerKind
    readonly precedent: Precedent
  }
) =>
  Effect.gen(function* () {
    const { caller, asking, question, missionId, kind, precedent } = input

    const questionKind = question.decisionKind ?? question.pmKind

    if (questionKind !== null && questionKind !== 'taste')
      return yield* refuse(
        'pm_answer_hand_on_kind',
        `A Question of kind ${questionKind} is never answered by a PM: hand it on`
      )

    if (kind === 'taste' && 'mission' in precedent)
      return yield* refuse(
        'pm_answer_taste_needs_precedent',
        "A taste answer must cite a Decision, a Taste Memory, or a Surface guide, not the Mission's own text"
      )

    const readerInfo = yield* readerOf(tx, caller)

    if (!readerInfo.member)
      return yield* refuse(
        'pm_answer_precedent_not_visible',
        "The PM Run's Delivery Owner is no longer in this Workspace"
      )

    const reader: TeamReaderValue = { person: readerInfo.person }

    if ('decision' in precedent) {
      const [row] = yield* tx
        .select({
          id: decisions.id,
          status: decisions.status,
          scopeType: decisions.scopeType,
          scopeId: decisions.scopeId
        })
        .from(decisions)
        .where(and(eq(decisions.id, precedent.decision), eq(decisions.workspaceId, caller.workspaceId)))
        .limit(1)

      if (row === undefined || !(yield* isScopeVisibleIn(tx, caller.workspaceId, row.scopeType, row.scopeId, reader)))
        return yield* refuse(
          'pm_answer_decision_not_visible',
          `Cited Decision ${precedent.decision} was not found or is not visible to the PM Run's Delivery Owner`
        )

      if (row.status !== 'active')
        return yield* refuse(
          'pm_answer_decision_not_active',
          `Cited Decision ${precedent.decision} is ${row.status}, not active`
        )

      return
    }

    if ('tasteMemory' in precedent) {
      const [row] = yield* tx
        .select({
          id: memories.id,
          kind: memories.kind,
          status: memories.status,
          scopeType: memories.scopeType,
          scopeId: memories.scopeId
        })
        .from(memories)
        .where(and(eq(memories.id, precedent.tasteMemory), eq(memories.workspaceId, caller.workspaceId)))
        .limit(1)

      if (row === undefined || !(yield* isScopeVisibleIn(tx, caller.workspaceId, row.scopeType, row.scopeId, reader)))
        return yield* refuse(
          'pm_answer_taste_memory_not_visible',
          `Cited Taste Memory ${precedent.tasteMemory} was not found or is not visible to the PM Run's Delivery Owner`
        )

      if (row.kind !== 'taste')
        return yield* refuse(
          'pm_answer_taste_memory_not_taste',
          `Cited Memory ${precedent.tasteMemory} is a ${row.kind}, not a taste memory`
        )

      if (row.status !== 'accepted')
        return yield* refuse(
          'pm_answer_taste_memory_not_accepted',
          `Cited Taste Memory ${precedent.tasteMemory} is ${row.status}, not accepted`
        )

      return
    }

    if ('guide' in precedent) {
      if (missionId === undefined)
        return yield* refuse(
          'pm_answer_guide_repo_not_in_mission',
          'A Surface guide can only be cited for a Question of a Mission'
        )

      const parts = yield* missionPrecedentPartsIn(tx, caller.workspaceId, missionId)

      const repoIds = yield* missionRepoBindingIdsIn(tx, {
        workspaceId: caller.workspaceId,
        missionId,
        branch: parts?.targetBranch ?? null,
        extraRepoBindingId: asking.repoBindingId
      })

      if (!repoIds.includes(precedent.guide.repoBindingId))
        return yield* refuse(
          'pm_answer_guide_repo_not_in_mission',
          `Repository ${precedent.guide.repoBindingId} is not a repository Mission ${missionId} works in`
        )

      const guides = yield* baseBranchGuidesIn(tx, [precedent.guide.repoBindingId])

      if (!guides.some(guide => guide.path === precedent.guide.path))
        return yield* refuse(
          'pm_answer_guide_not_declared',
          `No Surface in the base-branch Repository Profile of ${precedent.guide.repoBindingId} declares guide ${precedent.guide.path}`
        )

      return
    }

    const { missionId: citedMissionId, part } = precedent.mission

    if (
      !(yield* isScopeVisibleIn(tx, caller.workspaceId, 'mission', citedMissionId, reader)) ||
      (missionId !== undefined && citedMissionId !== missionId)
    )
      return yield* refuse(
        'pm_answer_mission_not_visible',
        `Cited Mission ${citedMissionId} is not this Question's Mission or is not visible to the PM Run's Delivery Owner`
      )

    const parts = yield* missionPrecedentPartsIn(tx, caller.workspaceId, citedMissionId)

    if (parts === undefined)
      return yield* refuse('pm_answer_mission_not_visible', `Cited Mission ${citedMissionId} was not found`)

    if (parts[part] === undefined)
      return yield* refuse('pm_answer_mission_part_unset', `Mission ${citedMissionId}'s ${part} is not set`)
  })
