import {
  type CitedProposalAccess,
  heldTasks,
  ProgramRunStore,
  questionFromRow,
  readQuestion
} from '@kitman/application'
import {
  firstSentence,
  proposalDecision,
  type DecisionInboxAskedBy,
  type DecisionInboxCount,
  type DecisionInboxDecision,
  type DecisionInboxHandedOn,
  type DecisionInboxHeldTask,
  type DecisionInboxMissionRef,
  type DecisionInboxNeedsYou,
  type DecisionInboxRow,
  type DecisionRef,
  type PmQuestionKind,
  type Proposal
} from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { toDate } from '@kitman/core/time'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import {
  decisions,
  members,
  missions,
  missionUpdates,
  proposalRevisions,
  proposals,
  questions,
  runs,
  stepAttempts,
  tasks,
  visions
} from '@kitman/db'
import { readableMission, readableRun, readableTeam, readableVision } from '@kitman/db/team-reader'
import { TaskQueries } from '@kitman/tasks/application'
import { TaskId, UserId } from '@kitman/tasks/domain'
import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { hiddenFrom, requireShown } from './cited-proposal-visibility'
import type { ForgeContentAccess } from './forge-content-access.service'
import { readableMissionProposal } from './mission-proposal-visibility'
import { proposalActionAuthority } from './proposal-action-authority'
import { ProposalService } from './proposal.service'
import { aloneInTeam, proposalTeamIds } from './proposal-sole-approver'
import {
  canManageWorkspace,
  requireTeamContentAccessForActor,
  WorkspaceAccessService
} from './workspace-access.service'

const defaultNeedsYouLimit = 50

const maxNeedsYouLimit = 100

const defaultMessagesLimit = 50

const NeedsYouCursor = Schema.Struct({
  heldCount: Schema.Int,
  askedAt: Schema.String,
  ref: Schema.Literals(['question', 'proposal']),
  id: Schema.String
})

type NeedsYouCursor = (typeof NeedsYouCursor)['Type']

const encodeNeedsYouCursor = (cursor: NeedsYouCursor): string =>
  Buffer.from(encodeUnknownJsonStringSync(cursor), 'utf8').toString('base64url')

const decodeNeedsYouCursor = (raw: string): NeedsYouCursor | undefined => {
  try {
    const decoded = decodeJsonStringOption(Buffer.from(raw, 'base64url').toString('utf8'))

    if (Option.isNone(decoded)) return undefined
    const parsed = Schema.decodeUnknownOption(NeedsYouCursor)(decoded.value)

    return Option.isSome(parsed) ? parsed.value : undefined
  } catch {
    return undefined
  }
}

export type DecisionInboxViewer = {
  readonly workspaceId: string
  readonly userId: string
  readonly workspaceAdmin: boolean
  readonly reader: { readonly person: string }
}

/** Resolves the Decision Inbox viewer; autonomous agents have no Inbox. */
export const resolveDecisionInboxViewer = (actor: ActorContext, workspaceId: string) =>
  Effect.gen(function* () {
    if (actor.actorType === 'agent') return yield* new ForbiddenError('Autonomous agents have no Inbox')

    const membership = yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)
    const userId = actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId

    return {
      workspaceId,
      userId,
      workspaceAdmin: canManageWorkspace(membership),
      reader: { person: userId }
    } satisfies DecisionInboxViewer
  })

const handedOnOf = (
  rows: (typeof questions.$inferSelect)['handedOnJson']
): readonly DecisionInboxHandedOn[] | undefined =>
  rows === null || rows.length === 0
    ? undefined
    : rows.map(({ level, kind, reason }) => ({ level, kind, reason: redactCredentials(reason) }))

const questionKindOf = (question: typeof questions.$inferSelect): PmQuestionKind | undefined =>
  question.handedOnJson?.at(-1)?.kind ?? question.decisionKind ?? question.pmKind ?? undefined

const compareRows = (
  a: Pick<DecisionInboxRow, 'heldCount' | 'askedAt' | 'ref' | 'id'>,
  b: Pick<DecisionInboxRow, 'heldCount' | 'askedAt' | 'ref' | 'id'>
): number => {
  if (a.heldCount !== b.heldCount) return b.heldCount - a.heldCount
  const timeDiff = Date.parse(a.askedAt) - Date.parse(b.askedAt)

  if (timeDiff !== 0) return timeDiff

  if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

const proposalRowToCore = (row: typeof proposals.$inferSelect): Proposal => ({
  id: row.id,
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.taskId === null ? undefined : { taskId: row.taskId }),
  target: {
    type: row.targetType,
    ...(row.targetId === null ? undefined : { id: row.targetId })
  },
  title: row.title,
  summary: row.summary,
  status: row.status,
  riskLevel: row.riskLevel,
  approvalPolicy: row.approvalPolicyJson,
  proposedByActorType:
    row.proposedByActorType === 'human' ||
    row.proposedByActorType === 'delegated_agent' ||
    row.proposedByActorType === 'agent'
      ? row.proposedByActorType
      : 'agent',
  proposedByActorId: row.proposedByActorId,
  ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId }),
  ...(row.missionId === null ? undefined : { missionId: row.missionId }),
  ...(row.pmVisionId === null ? undefined : { pmVisionId: row.pmVisionId }),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString()
})

const proposalAskText = (
  proposal: typeof proposals.$inferSelect,
  visionName?: string,
  missionProposalName?: string
): string => {
  const coreProposal = proposalRowToCore(proposal)

  if (proposal.targetType === 'mission' && missionProposalName !== undefined) {
    const view = proposalDecision({
      kind: 'proposal',
      proposal: { ...coreProposal, title: missionProposalName },
      ...(visionName === undefined ? undefined : { visionName })
    })

    return firstSentence(view.question)
  }

  return firstSentence(
    proposalDecision({
      kind: 'proposal',
      proposal: coreProposal,
      ...(visionName === undefined ? undefined : { visionName })
    }).question
  )
}

const proposalAskedBy = (
  proposal: typeof proposals.$inferSelect,
  loopsByRunId: ReadonlyMap<string, string>
): DecisionInboxAskedBy => {
  if (proposal.proposedByActorId.startsWith('run:')) {
    const runId = proposal.proposedByActorId.slice('run:'.length)
    const loop = loopsByRunId.get(runId)

    return {
      runId,
      ...(loop === undefined ? undefined : { loop })
    }
  }

  if (proposal.proposedByActorType !== 'human') {
    return { agent: proposal.proposedByActorId }
  }

  return {}
}

type ProposalCandidate = typeof proposals.$inferSelect

type QuestionCandidate = {
  readonly question: typeof questions.$inferSelect
  readonly runLoopId: string
  readonly runTaskId: string | null
  readonly runContextJson: (typeof runs.$inferSelect)['contextJson']
}

type DraftCandidate = {
  readonly id: string
  readonly missionId: string
  readonly missionName: string
  readonly health: 'on_track' | 'at_risk' | 'off_track'
  readonly note: string
  readonly draftedAt: Date | null
  readonly draftedByRunId: string | null
  readonly draftedByUserId: string | null
  readonly draftedByAgent: string | null
  readonly writtenFromJson: (typeof missionUpdates.$inferSelect)['writtenFromJson']
  readonly runLoopId: string | null
}

type DecisionCandidates = {
  readonly questions: readonly QuestionCandidate[]
  readonly proposals: readonly ProposalCandidate[]
  readonly drafts: readonly DraftCandidate[]
  readonly visionsById: ReadonlyMap<string, { readonly name: string; readonly ownerId: string | null }>
}

const readCandidates = (
  actor: ActorContext,
  viewer: DecisionInboxViewer
): Effect.Effect<DecisionCandidates, Error, Db | CitedProposalAccess | ForgeContentAccess> =>
  Effect.gen(function* () {
    const db = yield* Db

    const { openQuestions, openProposals, openDrafts, hidden } = yield* Effect.all(
      {
        openQuestions: db
          .select({
            question: questions,
            runLoopId: runs.loopId,
            runTaskId: runs.taskId,
            runContextJson: runs.contextJson
          })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .where(
            and(
              eq(questions.workspaceId, viewer.workspaceId),
              eq(runs.workspaceId, viewer.workspaceId),
              eq(questions.status, 'open'),
              or(
                isNotNull(questions.deferredName),
                isNotNull(questions.stepAttemptId),
                isNotNull(questions.overturnsJson)
              ),
              or(isNull(questions.pmTurn), eq(questions.pmTurn, 'ended')),
              readableRun(viewer.reader),
              or(
                sql`${questions.responderPolicyJson}->'eligibleMemberIds' @> jsonb_build_array(${viewer.userId}::text)`,
                viewer.workspaceAdmin
                  ? sql`(${questions.responderPolicyJson}->>'allowWorkspaceAdmins')::boolean`
                  : sql`false`
              )
            )
          ),
        openProposals: db
          .select()
          .from(proposals)
          .where(
            and(
              eq(proposals.workspaceId, viewer.workspaceId),
              inArray(proposals.status, ['proposed', 'in_review']),
              readableMissionProposal(viewer.reader),
              or(
                eq(proposals.targetType, 'mission'),
                isNull(proposals.teamId),
                readableTeam(proposals.teamId, viewer.reader)
              )
            )
          ),
        openDrafts: db
          .select({
            id: missionUpdates.id,
            missionId: missionUpdates.missionId,
            missionName: missions.name,
            health: missionUpdates.health,
            note: missionUpdates.note,
            draftedAt: missionUpdates.draftedAt,
            draftedByRunId: missionUpdates.draftedByRunId,
            draftedByUserId: missionUpdates.draftedByUserId,
            draftedByAgent: missionUpdates.draftedByAgent,
            writtenFromJson: missionUpdates.writtenFromJson,
            runLoopId: runs.loopId
          })
          .from(missionUpdates)
          .innerJoin(missions, eq(missions.id, missionUpdates.missionId))
          .leftJoin(runs, eq(runs.id, missionUpdates.draftedByRunId))
          .where(
            and(
              eq(missionUpdates.workspaceId, viewer.workspaceId),
              eq(missionUpdates.addresseeUserId, viewer.userId),
              isNull(missionUpdates.postedAt),
              readableMission(missionUpdates.missionId, viewer.reader)
            )
          ),
        hidden: hiddenFrom(actor, viewer.workspaceId)
      },
      { concurrency: 'unbounded' }
    )

    const hiddenProposalIds = new Set(hidden.flatMap(subject => (subject.kind === 'proposal' ? [subject.id] : [])))
    const visibleProposals = openProposals.filter(proposal => !hiddenProposalIds.has(proposal.id))

    const visionIds = [
      ...new Set(
        visibleProposals.flatMap(proposal =>
          proposal.targetType === 'mission' && proposal.targetId !== null ? [proposal.targetId] : []
        )
      )
    ]

    const visionRows =
      visionIds.length === 0
        ? []
        : yield* db
            .select({ id: visions.id, name: visions.name, ownerId: visions.ownerId })
            .from(visions)
            .where(and(eq(visions.workspaceId, viewer.workspaceId), inArray(visions.id, visionIds)))

    const visionsById = new Map(visionRows.map(row => [row.id, { name: row.name, ownerId: row.ownerId }]))

    const soleCandidateProposals = visibleProposals.filter(
      proposal =>
        proposal.delegatedByUserId === viewer.userId &&
        proposal.targetType === 'task' &&
        proposal.approvalPolicyJson.mode === 'require_other_team_member' &&
        actor.actorType === 'human' &&
        proposal.proposedByActorType === 'delegated_agent' &&
        proposal.proposedByActorId.startsWith('run:')
    )

    const teamIdsByProposal =
      soleCandidateProposals.length === 0
        ? new Map<string, string | null>()
        : yield* proposalTeamIds(db, soleCandidateProposals)

    const aloneByTeam = new Map<string, boolean>()

    for (const proposal of soleCandidateProposals) {
      const teamId = teamIdsByProposal.get(proposal.id) ?? null
      const key = teamId ?? '__workspace__'

      if (!aloneByTeam.has(key)) {
        aloneByTeam.set(key, yield* aloneInTeam(db, viewer.workspaceId, teamId, viewer.userId))
      }
    }

    const waitingProposals = visibleProposals.filter(proposal => {
      const visionOwnerId =
        proposal.targetType === 'mission' && proposal.targetId !== null
          ? (visionsById.get(proposal.targetId)?.ownerId ?? null)
          : null

      const teamId = teamIdsByProposal.get(proposal.id) ?? null
      const key = teamId ?? '__workspace__'

      return proposalActionAuthority({
        actor,
        ...(viewer.workspaceAdmin ? { workspaceRole: 'admin' } : { workspaceRole: 'member' }),
        action: 'approve',
        status: proposal.status,
        policyMode: proposal.approvalPolicyJson.mode,
        proposedByActorType: proposal.proposedByActorType,
        proposedByActorId: proposal.proposedByActorId,
        delegatedByUserId: proposal.delegatedByUserId,
        targetType: proposal.targetType,
        nobodyElseCanApprove: aloneByTeam.get(key) === true,
        visionOwnerId
      }).available
    })

    return {
      questions: openQuestions,
      proposals: waitingProposals,
      drafts: openDrafts,
      visionsById
    }
  })

const readPmAnsweredSince = (viewer: DecisionInboxViewer) =>
  Effect.gen(function* () {
    const db = yield* Db

    const { lastDecision, memberRow } = yield* Effect.all(
      {
        lastDecision: db
          .select({ createdAt: decisions.createdAt })
          .from(decisions)
          .where(
            and(
              eq(decisions.workspaceId, viewer.workspaceId),
              or(
                sql`${decisions.chosenByJson}->>'person' = ${viewer.userId}`,
                and(eq(decisions.approvedByActorType, 'human'), eq(decisions.approvedByActorId, viewer.userId))
              )
            )
          )
          .orderBy(desc(decisions.createdAt), desc(decisions.id))
          .limit(1)
          .pipe(Effect.map(([row]) => row)),
        memberRow: db
          .select({ onboardingSeenAt: members.onboardingSeenAt, createdAt: members.createdAt })
          .from(members)
          .where(and(eq(members.organizationId, viewer.workspaceId), eq(members.userId, viewer.userId)))
          .limit(1)
          .pipe(Effect.map(([row]) => row))
      },
      { concurrency: 'unbounded' }
    )

    const since = lastDecision?.createdAt ?? memberRow?.onboardingSeenAt ?? memberRow?.createdAt ?? toDate(0)

    const [row] = yield* db
      .select({ count: sql<number>`count(*)::int` })
      .from(decisions)
      .where(
        and(
          eq(decisions.workspaceId, viewer.workspaceId),
          sql`${decisions.chosenByJson} ? 'pm'`,
          gt(decisions.createdAt, since),
          or(ne(decisions.scopeType, 'mission'), readableMission(decisions.scopeId, viewer.reader)),
          or(ne(decisions.scopeType, 'vision'), readableVision(decisions.scopeId, viewer.reader))
        )
      )

    return {
      count: row?.count ?? 0,
      since: since.toISOString()
    }
  })

const missionRefOf = (
  missionId: string | undefined,
  missionsById: ReadonlyMap<string, string>
): DecisionInboxMissionRef | undefined => {
  if (missionId === undefined) return undefined
  const name = missionsById.get(missionId)

  return name === undefined ? undefined : { id: missionId, name }
}

/** Reads the exact Needs you count for the viewer. */
export const readDecisionInboxCount = (
  actor: ActorContext,
  viewer: DecisionInboxViewer
): Effect.Effect<DecisionInboxCount, Error, Db | CitedProposalAccess | ForgeContentAccess> =>
  Effect.map(readCandidates(actor, viewer), candidates => ({
    count: candidates.questions.length + candidates.proposals.length + candidates.drafts.length
  }))

/** Reads the viewer's Needs you queue, ranked by held count desc then askedAt asc, with header metrics. */
export const readDecisionInboxNeedsYou = (
  actor: ActorContext,
  viewer: DecisionInboxViewer,
  options: { readonly limit?: number; readonly cursor?: string } = {}
): Effect.Effect<DecisionInboxNeedsYou, Error, Db | CitedProposalAccess | ForgeContentAccess> =>
  Effect.gen(function* () {
    const db = yield* Db
    const limit = Math.min(Math.max(options.limit ?? defaultNeedsYouLimit, 1), maxNeedsYouLimit)
    const after = options.cursor === undefined ? undefined : decodeNeedsYouCursor(options.cursor)

    if (options.cursor !== undefined && after === undefined)
      return yield* new BadRequestError('The cursor is not one a page of Needs you returned')

    const { candidates, pmAnsweredSince } = yield* Effect.all(
      {
        candidates: readCandidates(actor, viewer),
        pmAnsweredSince: readPmAnsweredSince(viewer)
      },
      { concurrency: 'unbounded' }
    )

    const questionIds = candidates.questions.map(row => row.question.id)

    const taskIds = [
      ...new Set(
        candidates.questions.flatMap(row => {
          const taskId = row.question.taskId ?? row.runTaskId

          return taskId === null ? [] : [taskId]
        })
      )
    ]

    const stepAttemptIds = [
      ...new Set(
        candidates.questions.flatMap(row => (row.question.stepAttemptId === null ? [] : [row.question.stepAttemptId]))
      )
    ]

    const proposalRunIds = [
      ...new Set(
        candidates.proposals.flatMap(proposal =>
          proposal.proposedByActorId.startsWith('run:') ? [proposal.proposedByActorId.slice('run:'.length)] : []
        )
      )
    ]

    const missionProposalIds = candidates.proposals.flatMap(proposal =>
      proposal.targetType === 'mission' ? [proposal.id] : []
    )

    // Compute held counts for all candidate open Questions in ONE query.
    const { heldByQuestion, taskRows, attemptRows, proposalRuns, missionProposalRevisions } = yield* Effect.all(
      {
        heldByQuestion: heldTasks(db, questionIds, viewer.reader),
        taskRows:
          taskIds.length === 0
            ? Effect.succeed([])
            : db
                .select({ id: tasks.id, title: tasks.title, missionId: tasks.missionId })
                .from(tasks)
                .where(
                  and(
                    eq(tasks.workspaceId, viewer.workspaceId),
                    inArray(tasks.id, taskIds),
                    readableTeam(tasks.teamId, viewer.reader)
                  )
                ),
        attemptRows:
          stepAttemptIds.length === 0
            ? Effect.succeed([])
            : db
                .select({
                  id: stepAttempts.id,
                  agentId: sql<string | null>`${stepAttempts.launchJson}->>'agentId'`
                })
                .from(stepAttempts)
                .where(and(eq(stepAttempts.workspaceId, viewer.workspaceId), inArray(stepAttempts.id, stepAttemptIds))),
        proposalRuns:
          proposalRunIds.length === 0
            ? Effect.succeed([])
            : db
                .select({ id: runs.id, loopId: runs.loopId })
                .from(runs)
                .where(and(eq(runs.workspaceId, viewer.workspaceId), inArray(runs.id, proposalRunIds))),
        missionProposalRevisions:
          missionProposalIds.length === 0
            ? Effect.succeed([])
            : db
                .select({
                  proposalId: proposalRevisions.proposalId,
                  revisionNumber: proposalRevisions.revisionNumber,
                  missionName: sql<string | null>`${proposalRevisions.payloadJson}->'mission'->>'name'`
                })
                .from(proposalRevisions)
                .where(inArray(proposalRevisions.proposalId, missionProposalIds))
                .orderBy(desc(proposalRevisions.revisionNumber))
      },
      { concurrency: 'unbounded' }
    )

    const tasksById = new Map(taskRows.map(row => [row.id, row]))

    const agentsByAttempt = new Map(
      attemptRows.flatMap(row => (row.agentId === null ? [] : [[row.id, row.agentId] as const]))
    )

    const loopsByRunId = new Map(proposalRuns.map(row => [row.id, row.loopId]))
    const missionNamesByProposal = new Map<string, string>()

    for (const row of missionProposalRevisions) {
      if (row.missionName !== null && !missionNamesByProposal.has(row.proposalId)) {
        missionNamesByProposal.set(row.proposalId, row.missionName)
      }
    }

    const missionIds = [
      ...new Set([
        ...candidates.questions.flatMap(row => {
          const taskId = row.question.taskId ?? row.runTaskId
          const taskMissionId = taskId === null ? null : (tasksById.get(taskId)?.missionId ?? null)
          const missionId = row.question.pmMissionId ?? taskMissionId ?? row.runContextJson?.mission?.id ?? null

          return missionId === null ? [] : [missionId]
        }),
        ...candidates.proposals.flatMap(proposal => (proposal.missionId === null ? [] : [proposal.missionId]))
      ])
    ]

    const missionRows =
      missionIds.length === 0
        ? []
        : yield* db
            .select({ id: missions.id, name: missions.name })
            .from(missions)
            .where(
              and(
                eq(missions.workspaceId, viewer.workspaceId),
                inArray(missions.id, missionIds),
                readableMission(missions.id, viewer.reader)
              )
            )

    const missionsById = new Map(missionRows.map(row => [row.id, row.name]))

    const questionItems: DecisionInboxRow[] = candidates.questions.map(row => {
      const { question } = row
      const taskId = question.taskId ?? row.runTaskId
      const task = taskId === null ? undefined : tasksById.get(taskId)
      const missionId = question.pmMissionId ?? task?.missionId ?? row.runContextJson?.mission?.id ?? undefined
      const mission = missionRefOf(missionId, missionsById)
      const kind = questionKindOf(question)
      const handedOn = handedOnOf(question.handedOnJson)
      const agent = question.stepAttemptId === null ? undefined : agentsByAttempt.get(question.stepAttemptId)
      const prompt = redactCredentials(question.prompt)
      const ask = firstSentence(prompt)
      const heldCount = heldByQuestion.get(question.id)?.heldCount ?? 0

      return {
        ref: 'question',
        id: question.id,
        title: task?.title ?? ask,
        ask,
        ...(mission === undefined ? undefined : { mission }),
        ...(kind === undefined ? undefined : { kind }),
        heldCount,
        askedAt: question.createdAt.toISOString(),
        askedBy: {
          runId: question.runId,
          loop: row.runLoopId,
          ...(agent === undefined ? undefined : { agent })
        },
        ...(handedOn === undefined ? undefined : { handedOn })
      }
    })

    const proposalItems: DecisionInboxRow[] = candidates.proposals.map(proposal => {
      const mission = missionRefOf(proposal.missionId ?? undefined, missionsById)

      const visionName =
        proposal.targetType === 'mission' && proposal.targetId !== null
          ? candidates.visionsById.get(proposal.targetId)?.name
          : undefined

      return {
        ref: 'proposal',
        id: proposal.id,
        title: proposal.title,
        ask: proposalAskText(proposal, visionName, missionNamesByProposal.get(proposal.id)),
        ...(mission === undefined ? undefined : { mission }),
        heldCount: 0,
        askedAt: proposal.createdAt.toISOString(),
        askedBy: proposalAskedBy(proposal, loopsByRunId)
      }
    })

    const draftItems: DecisionInboxRow[] = candidates.drafts.map(draft => {
      const ask = firstSentence(
        proposalDecision({
          kind: 'mission_draft',
          draft: {
            id: draft.id,
            projectId: draft.missionId,
            health: draft.health,
            note: draft.note,
            draftedBy:
              draft.draftedByAgent !== null
                ? {
                    kind: 'agent',
                    agent: draft.draftedByAgent,
                    ...(draft.draftedByRunId === null ? undefined : { runId: draft.draftedByRunId })
                  }
                : { kind: 'person', userId: draft.draftedByUserId ?? viewer.userId },
            ...(draft.writtenFromJson === null ? undefined : { writtenFrom: draft.writtenFromJson }),
            ...(draft.draftedAt === null ? undefined : { draftedAt: draft.draftedAt.toISOString() })
          },
          missionName: draft.missionName
        }).question
      )

      return {
        ref: 'proposal',
        id: draft.id,
        title: `${draft.missionName} update`,
        ask,
        mission: { id: draft.missionId, name: draft.missionName },
        heldCount: 0,
        askedAt: (draft.draftedAt ?? toDate(0)).toISOString(),
        askedBy: {
          ...(draft.draftedByRunId === null ? undefined : { runId: draft.draftedByRunId }),
          ...(draft.runLoopId === null ? undefined : { loop: draft.runLoopId }),
          ...(draft.draftedByAgent === null ? undefined : { agent: draft.draftedByAgent })
        }
      }
    })

    const ranked = [...questionItems, ...proposalItems, ...draftItems].sort(compareRows)
    const heldTotal = ranked.reduce((sum, item) => sum + item.heldCount, 0)

    const segments = ranked.map(item => ({
      id: item.id,
      heldCount: item.heldCount,
      ...(item.mission === undefined ? undefined : { missionId: item.mission.id })
    }))

    const remaining = after === undefined ? ranked : ranked.filter(item => compareRows(item, after) > 0)
    const items = remaining.slice(0, limit)
    const last = remaining.length > limit ? items.at(-1) : undefined

    return {
      header: {
        heldTotal,
        segments,
        pmAnsweredSince
      },
      items,
      ...(last === undefined
        ? undefined
        : {
            nextCursor: encodeNeedsYouCursor({
              heldCount: last.heldCount,
              askedAt: last.askedAt,
              ref: last.ref,
              id: last.id
            })
          })
    }
  })

/** Reads one decision in full by `DecisionRef`, with viewer-only pending answer and projected held Tasks. */
export const readDecisionInboxDecision = (
  actor: ActorContext,
  viewer: DecisionInboxViewer,
  ref: DecisionRef,
  options: { readonly messagesLimit?: number } = {}
): Effect.Effect<
  DecisionInboxDecision,
  Error,
  | Db
  | WorkspaceAccessService
  | ProposalService
  | CitedProposalAccess
  | ForgeContentAccess
  | TaskQueries
  | ProgramRunStore
> =>
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const messagesLimit = Math.min(Math.max(options.messagesLimit ?? defaultMessagesLimit, 1), 100)

    if (ref.ref === 'question') {
      const [row] = yield* db
        .select({
          question: questions,
          runTeamId: runs.teamId,
          runTaskId: runs.taskId,
          runLoopId: runs.loopId,
          runContextJson: runs.contextJson
        })
        .from(questions)
        .innerJoin(runs, eq(runs.id, questions.runId))
        .where(
          and(
            eq(questions.id, ref.id),
            eq(questions.workspaceId, viewer.workspaceId),
            eq(runs.workspaceId, viewer.workspaceId),
            readableRun(viewer.reader)
          )
        )
        .limit(1)

      if (row === undefined) return yield* new NotFoundError('Question not found')

      yield* Effect.catchIf(
        requireTeamContentAccessForActor(workspaceAccess, actor, {
          workspaceId: viewer.workspaceId,
          teamId: row.runTeamId
        }),
        error => error instanceof ForbiddenError,
        () => Effect.fail(new NotFoundError('Question not found'))
      )

      const { question: questionRow } = row
      const taskId = questionRow.taskId ?? row.runTaskId

      const { heldMap, ownTaskRows, attemptRow, messages } = yield* Effect.all(
        {
          heldMap: heldTasks(db, [questionRow.id], viewer.reader),
          ownTaskRows:
            taskId === null
              ? Effect.succeed([])
              : db
                  .select({ id: tasks.id, title: tasks.title, missionId: tasks.missionId })
                  .from(tasks)
                  .where(
                    and(
                      eq(tasks.workspaceId, viewer.workspaceId),
                      eq(tasks.id, taskId),
                      readableTeam(tasks.teamId, viewer.reader)
                    )
                  )
                  .limit(1),
          attemptRow:
            questionRow.stepAttemptId === null
              ? Effect.undefined
              : db
                  .select({ agentId: sql<string | null>`${stepAttempts.launchJson}->>'agentId'` })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.id, questionRow.stepAttemptId))
                  .limit(1)
                  .pipe(Effect.map(([attempt]) => attempt)),
          messages: Effect.flatMap(ProgramRunStore, store =>
            store.questionMessages(questionRow.id, { limit: messagesLimit })
          )
        },
        { concurrency: 'unbounded' }
      )

      const ownTask = ownTaskRows[0]
      const held = heldMap.get(questionRow.id) ?? { heldTasks: [], heldCount: 0 }
      const heldTaskIds = held.heldTasks.map(item => item.id)

      const missionId = questionRow.pmMissionId ?? ownTask?.missionId ?? row.runContextJson?.mission?.id ?? undefined

      const { heldTaskTitles, heldStatuses, missionRow } = yield* Effect.all(
        {
          heldTaskTitles:
            heldTaskIds.length === 0
              ? Effect.succeed([])
              : db
                  .select({ id: tasks.id, key: tasks.taskKey, title: tasks.title })
                  .from(tasks)
                  .where(and(eq(tasks.workspaceId, viewer.workspaceId), inArray(tasks.id, heldTaskIds))),
          heldStatuses:
            heldTaskIds.length === 0
              ? Effect.succeed(new Map())
              : Effect.flatMap(TaskQueries, queries =>
                  queries.projectedStatuses({
                    workspaceId: viewer.workspaceId,
                    taskIds: heldTaskIds.map(id => TaskId.make(id))
                  })
                ),
          missionRow:
            missionId === undefined
              ? Effect.undefined
              : db
                  .select({ id: missions.id, name: missions.name })
                  .from(missions)
                  .where(
                    and(
                      eq(missions.workspaceId, viewer.workspaceId),
                      eq(missions.id, missionId),
                      readableMission(missions.id, viewer.reader)
                    )
                  )
                  .limit(1)
                  .pipe(Effect.map(([found]) => found))
        },
        { concurrency: 'unbounded' }
      )

      const titleById = new Map(heldTaskTitles.map(item => [item.id, item]))

      const projectedHeldTasks: DecisionInboxHeldTask[] = held.heldTasks.flatMap(item => {
        const meta = titleById.get(item.id)
        const status = heldStatuses.get(TaskId.make(item.id))

        return meta === undefined || status === undefined
          ? []
          : [{ id: meta.id, key: meta.key, title: meta.title, status }]
      })

      // Owner-only visibility: only the viewer's own pending undoable answer is included.
      const read = readQuestion(
        questionFromRow({ ...questionRow, taskId: questionRow.taskId ?? row.runTaskId }, viewer.userId),
        heldMap
      )

      const prompt = redactCredentials(questionRow.prompt)
      const ask = firstSentence(prompt)
      const kind = questionKindOf(questionRow)
      const handedOn = handedOnOf(questionRow.handedOnJson)
      const agent = attemptRow?.agentId ?? undefined

      return {
        ref: 'question',
        id: read.id,
        title: ownTask?.title ?? ask,
        ask,
        ...(missionRow === undefined ? undefined : { mission: { id: missionRow.id, name: missionRow.name } }),
        ...(kind === undefined ? undefined : { kind }),
        askedAt: read.createdAt,
        askedBy: {
          runId: read.runId,
          loop: row.runLoopId,
          ...(agent === undefined ? undefined : { agent })
        },
        acceptsDrafts: read.acceptsDrafts,
        askerWriting: read.askerWriting,
        ...(handedOn === undefined ? undefined : { handedOn }),
        ...(read.pendingAnswer === undefined ? undefined : { pendingAnswer: read.pendingAnswer }),
        heldCount: held.heldCount,
        heldTasks: projectedHeldTasks,
        question: read,
        messages
      } satisfies DecisionInboxDecision
    }

    const [proposalRow] = yield* db
      .select()
      .from(proposals)
      .where(
        and(
          eq(proposals.id, ref.id),
          eq(proposals.workspaceId, viewer.workspaceId),
          readableMissionProposal(viewer.reader)
        )
      )
      .limit(1)

    if (proposalRow !== undefined) {
      if (proposalRow.targetType !== 'mission' && proposalRow.teamId !== null) {
        yield* Effect.catchIf(
          requireTeamContentAccessForActor(workspaceAccess, actor, {
            workspaceId: viewer.workspaceId,
            teamId: proposalRow.teamId
          }),
          error => error instanceof ForbiddenError,
          () => Effect.fail(new NotFoundError('Decision not found'))
        )
      }

      yield* requireShown(actor, viewer.workspaceId, { kind: 'proposal', id: proposalRow.id })

      const proposalService = yield* ProposalService

      const { decisionView, messages, missionRow, runRow } = yield* Effect.all(
        {
          decisionView: proposalService.decision(actor, proposalRow.id),
          messages: proposalService.messages(proposalRow.id, { limit: messagesLimit }),
          missionRow:
            proposalRow.missionId === null
              ? Effect.undefined
              : db
                  .select({ id: missions.id, name: missions.name })
                  .from(missions)
                  .where(
                    and(
                      eq(missions.workspaceId, viewer.workspaceId),
                      eq(missions.id, proposalRow.missionId),
                      readableMission(missions.id, viewer.reader)
                    )
                  )
                  .limit(1)
                  .pipe(Effect.map(([found]) => found)),
          runRow: !proposalRow.proposedByActorId.startsWith('run:')
            ? Effect.undefined
            : db
                .select({ id: runs.id, loopId: runs.loopId })
                .from(runs)
                .where(
                  and(
                    eq(runs.workspaceId, viewer.workspaceId),
                    eq(runs.id, proposalRow.proposedByActorId.slice('run:'.length))
                  )
                )
                .limit(1)
                .pipe(Effect.map(([found]) => found))
        },
        { concurrency: 'unbounded' }
      )

      const loopsByRunId = runRow === undefined ? new Map<string, string>() : new Map([[runRow.id, runRow.loopId]])

      return {
        ref: 'proposal',
        id: proposalRow.id,
        title: proposalRow.title,
        ask: firstSentence(decisionView.question),
        ...(missionRow === undefined ? undefined : { mission: { id: missionRow.id, name: missionRow.name } }),
        askedAt: proposalRow.createdAt.toISOString(),
        askedBy: proposalAskedBy(proposalRow, loopsByRunId),
        acceptsDrafts: false,
        askerWriting: decisionView.askerWriting,
        heldCount: 0,
        heldTasks: [],
        proposal: decisionView,
        messages
      } satisfies DecisionInboxDecision
    }

    const [draft] = yield* db
      .select({
        id: missionUpdates.id,
        missionId: missionUpdates.missionId,
        missionName: missions.name,
        health: missionUpdates.health,
        note: missionUpdates.note,
        draftedAt: missionUpdates.draftedAt,
        draftedByRunId: missionUpdates.draftedByRunId,
        draftedByUserId: missionUpdates.draftedByUserId,
        draftedByAgent: missionUpdates.draftedByAgent,
        writtenFromJson: missionUpdates.writtenFromJson,
        runLoopId: runs.loopId
      })
      .from(missionUpdates)
      .innerJoin(missions, eq(missions.id, missionUpdates.missionId))
      .leftJoin(runs, eq(runs.id, missionUpdates.draftedByRunId))
      .where(
        and(
          eq(missionUpdates.id, ref.id),
          eq(missionUpdates.workspaceId, viewer.workspaceId),
          eq(missionUpdates.addresseeUserId, viewer.userId),
          isNull(missionUpdates.postedAt),
          readableMission(missionUpdates.missionId, viewer.reader)
        )
      )
      .limit(1)

    if (draft === undefined) return yield* new NotFoundError('Decision not found')

    const decisionView = proposalDecision(
      {
        kind: 'mission_draft',
        draft: {
          id: draft.id,
          projectId: draft.missionId,
          health: draft.health,
          note: draft.note,
          draftedBy:
            draft.draftedByAgent !== null
              ? {
                  kind: 'agent',
                  agent: draft.draftedByAgent,
                  ...(draft.draftedByRunId === null ? undefined : { runId: draft.draftedByRunId })
                }
              : { kind: 'person', userId: draft.draftedByUserId ?? UserId.make(viewer.userId) },
          ...(draft.writtenFromJson === null ? undefined : { writtenFrom: draft.writtenFromJson }),
          ...(draft.draftedAt === null ? undefined : { draftedAt: draft.draftedAt.toISOString() })
        },
        missionName: draft.missionName,
        askerWriting: false
      },
      { userId: viewer.userId, canDecide: true }
    )

    return {
      ref: 'proposal',
      id: draft.id,
      title: `${draft.missionName} update`,
      ask: firstSentence(decisionView.question),
      mission: { id: draft.missionId, name: draft.missionName },
      askedAt: (draft.draftedAt ?? toDate(0)).toISOString(),
      askedBy: {
        ...(draft.draftedByRunId === null ? undefined : { runId: draft.draftedByRunId }),
        ...(draft.runLoopId === null ? undefined : { loop: draft.runLoopId }),
        ...(draft.draftedByAgent === null ? undefined : { agent: draft.draftedByAgent })
      },
      acceptsDrafts: false,
      askerWriting: false,
      heldCount: 0,
      heldTasks: [],
      proposal: decisionView,
      messages: { items: [] }
    } satisfies DecisionInboxDecision
  })
