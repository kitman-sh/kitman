import { currentDate, parseDate } from '@kitman/core/time'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  AgentRuleProposalDiff,
  auditedThroughAgent,
  ClassifierProposalDiff,
  createId,
  findForbiddenProposalPayloadPath,
  isKitMarketplaceProposalTargetType,
  MissionProposalDiff,
  ModelProfileProposalDiff,
  proposalDecision,
  type ActorType,
  type DecisionThroughAgent,
  type PersonsDecision,
  type Proposal,
  type ProposalApplicationAction,
  type ProposalApprovalPolicy,
  type ProposalCheck,
  type ProposalCheckKind,
  type ProposalCheckStatus,
  type ProposalComment,
  type ProposalCommentAnchor,
  type ProposalDecisionInput,
  type ProposalDecisionResult,
  type ProposalDecisionView,
  type ProposalMessage,
  type ProposalMessageAuthor,
  type ProposalMessagePage,
  type ProposalPayload,
  type ProposalRenderedDiff,
  type ProposalReplyCreate,
  type ProposalRevision,
  type ProposalRiskLevel,
  type ProposalRiskSummary,
  type ProposalSafeMetadata,
  type ProposalTargetRef,
  type ProposalTargetType
} from '@kitman/core'
import {
  auditEvents,
  members,
  memories,
  missionMembers,
  proposalApplications,
  proposalChecks,
  proposalComments,
  proposalRevisions,
  missions,
  proposals,
  runs,
  teams,
  visionMeasures,
  visionMembers,
  visions
} from '@kitman/db'
import {
  announceDecisionMessageIn,
  applyAgentRuleProposalIn,
  applyClassifierProposalIn,
  applyModelProfileProposalIn,
  catalogMeasuresIn,
  proposalRepliedIn,
  recordMissionAcceptedIn,
  revertAgentRuleProposalIn,
  revertClassifierProposalIn,
  revertModelProfileProposalIn
} from '@kitman/application'
import { readableMission, readableTeam, readableVision } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { Notifications, TaskCommands } from '@kitman/tasks/application'
import { announceSettings } from '@kitman/tasks/infrastructure'
import { allCatalogMeasures, MissionId, TeamId, UserId } from '@kitman/tasks/domain'
import { taskActor, teamReaderOf, type ActorContext } from '../auth/actor-context'
import { personDeciding } from '../auth/person-deciding'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { recordAuditEvent, type AuditAction } from './audit.service'
import { MemoryService } from './memory.service'
import {
  missionDecidedByPerson,
  modelChoiceDecidedByPerson,
  proposalActionAuthority
} from './proposal-action-authority'
import { nobodyElseCanApprove } from './proposal-sole-approver'
import { readableMissionProposal } from './mission-proposal-visibility'
import { requireTeamContentAccessForActor, WorkspaceAccessService, teamContent } from './workspace-access.service'

type Transaction = Parameters<Parameters<DbValue['transaction']>[0]>[0]

/** Where a Task payload files its Task. */
const ProposedTaskPlace = Schema.Struct({
  teamId: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String)
})

export interface ProposalCreateInput {
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly target: ProposalTargetRef
  readonly title: string
  readonly summary: string
  readonly riskLevel: ProposalRiskLevel
  readonly approvalPolicy: ProposalApprovalPolicy
  readonly payload: ProposalPayload
  readonly renderedDiff: ProposalRenderedDiff
  readonly riskSummary: ProposalRiskSummary
}

interface ProposalAmendInput {
  readonly payload: ProposalPayload
  readonly renderedDiff: ProposalRenderedDiff
  readonly riskSummary: ProposalRiskSummary
}

interface ProposalCommentInput {
  readonly revisionId?: string
  readonly body: string
  readonly anchor?: ProposalCommentAnchor
}

interface ProposalCheckInput {
  readonly revisionId?: string
  readonly kind: ProposalCheckKind
  readonly status: ProposalCheckStatus
  readonly summary: string
  readonly details?: ProposalSafeMetadata
}

/** `personsWords` is read for a mission Proposal only: what the person said to their own agent that decided it. */
export interface ProposalApplicationInput extends PersonsDecision {
  readonly revisionId: string
  readonly targetVersionBefore?: string
  readonly targetVersionAfter?: string
  readonly revertOfApplicationId?: string
  readonly reason?: string
}

export interface ProposalApplicationValue {
  readonly id: string
  readonly proposalId: string
  readonly revisionId: string
  readonly action: ProposalApplicationAction
  readonly target: ProposalTargetRef
  readonly appliedByActorType: ActorType
  readonly appliedByActorId: string
  readonly targetVersionBefore?: string
  readonly targetVersionAfter?: string
  readonly revertOfApplicationId?: string
  readonly reason?: string
  /** The Mission an applied mission Proposal created. */
  readonly missionId?: string
  readonly appliedAt: string
}

export interface ProposalListOptions {
  readonly status?: Proposal['status']
  readonly targetType?: ProposalTargetType
  readonly limit?: number
  readonly offset?: number
  /** Leaves out mission Proposals for Visions this actor cannot see. */
  readonly readFor?: ActorContext
}

/** An open mission Proposal for a Vision, with its latest revision. */
export interface MissionProposalItem {
  readonly proposal: Proposal
  readonly revision: ProposalRevision
}

export interface ProposalDetail {
  readonly proposal: Proposal
  readonly revisions: readonly ProposalRevision[]
  readonly comments: readonly ProposalComment[]
  readonly checks: readonly ProposalCheck[]
}

export interface ProposalServiceValue {
  readonly list: (
    teamId: string,
    options?: ProposalListOptions
  ) => Effect.Effect<{ readonly items: readonly Proposal[] }, Error>
  /** The Workspace's Proposals of no Team, such as a Retrospective's Task Proposals. */
  readonly listForWorkspace: (
    workspaceId: string,
    options?: ProposalListOptions
  ) => Effect.Effect<{ readonly items: readonly Proposal[] }, Error>
  /** With `revision`, only that revision; NotFound when it has none. */
  readonly get: (proposalId: string, options?: { readonly revision?: number }) => Effect.Effect<ProposalDetail, Error>
  /** Refuses an actor who cannot see what a mission Proposal is for; other Proposals are checked by their caller. */
  readonly requireMissionProposalVisible: (actor: ActorContext, proposal: Proposal) => Effect.Effect<void, Error>
  /** The Vision's open mission Proposals, by rank; NotFound to an actor who cannot see the Vision. */
  readonly listForVision: (
    actor: ActorContext,
    visionId: string
  ) => Effect.Effect<{ readonly items: readonly MissionProposalItem[] }, Error>
  readonly proposeMission: (
    actor: ActorContext,
    visionId: string,
    diff: MissionProposalDiff
  ) => Effect.Effect<Proposal, Error>
  /** Records `diff` as the next revision of an open mission Proposal for the Vision; NotFound for one of another Vision. */
  readonly reviseMission: (
    actor: ActorContext,
    visionId: string,
    proposalId: string,
    diff: MissionProposalDiff
  ) => Effect.Effect<ProposalRevision, Error>
  /** `within` runs in the transaction that inserts the Proposal. */
  readonly propose: (
    actor: ActorContext,
    input: ProposalCreateInput,
    within?: (tx: Transaction, proposal: { readonly id: string }) => Effect.Effect<void, Error>
  ) => Effect.Effect<Proposal, Error>
  readonly amend: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalAmendInput
  ) => Effect.Effect<ProposalRevision, Error>
  readonly comment: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalCommentInput
  ) => Effect.Effect<ProposalComment, Error>
  readonly recordCheck: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalCheckInput
  ) => Effect.Effect<ProposalCheck, Error>
  /**
   * Approving a Task Proposal files its Task in `teamId`. `revisionId` names the revision the person reviewed, refused
   * once a newer one exists; a mission Proposal requires it. `personsWords` is what the person said to their own agent
   * that decided a mission Proposal.
   */
  readonly approve: (
    actor: ActorContext,
    proposalId: string,
    decision?: PersonsDecision & { readonly teamId?: string; readonly revisionId?: string }
  ) => Effect.Effect<Proposal, Error>
  readonly reject: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalApplicationInput
  ) => Effect.Effect<ProposalApplicationValue, Error>
  readonly apply: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalApplicationInput
  ) => Effect.Effect<ProposalApplicationValue, Error>
  /** Applies a mission Proposal; refuses every other target type, whose application changes nothing here. */
  readonly applyMission: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalApplicationInput
  ) => Effect.Effect<ProposalApplicationValue, Error>
  readonly revert: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalApplicationInput
  ) => Effect.Effect<ProposalApplicationValue, Error>
  /** Reads a Proposal waiting on a person as a decision schema. */
  readonly decision: (actor: ActorContext, proposalId: string) => Effect.Effect<ProposalDecisionView, Error>
  /** Accepts (approves and applies) or rejects a Proposal through the existing Proposal operations and authority rules. */
  readonly decide: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalDecisionInput
  ) => Effect.Effect<ProposalDecisionResult, Error>
  /** A Proposal's comments as conversation messages, oldest first, paged by cursor. */
  readonly messages: (
    proposalId: string,
    page?: { readonly cursor?: string; readonly limit?: number }
  ) => Effect.Effect<ProposalMessagePage, Error>
  /** Adds a person's reply comment on an open Proposal, announces it on the Proposal's decision live scope, and records `proposal.replied` when authored by a PM Run. */
  readonly reply: (
    actor: ActorContext,
    proposalId: string,
    input: ProposalReplyCreate
  ) => Effect.Effect<ProposalMessage, Error>
}

export class ProposalService extends Context.Service<ProposalService, ProposalServiceValue>()('ProposalService') {}

type ProposalRow = typeof proposals.$inferSelect

type ProposalRevisionRow = typeof proposalRevisions.$inferSelect

type ProposalCommentRow = typeof proposalComments.$inferSelect

type ProposalCheckRow = typeof proposalChecks.$inferSelect

type ProposalApplicationRow = typeof proposalApplications.$inferSelect

function delegatedByUserId(actor: ActorContext) {
  return actor.actorType === 'delegated_agent' ? actor.delegatedByUserId : null
}

function actorType(value: string): ActorType {
  if (value === 'human' || value === 'delegated_agent' || value === 'agent') return value

  return 'agent'
}

function proposalStatus(value: ProposalRow['status']): Proposal['status'] {
  return value
}

function proposalTarget(row: Pick<ProposalRow, 'targetId' | 'targetType'>): ProposalTargetRef {
  return {
    type: row.targetType,
    ...(row.targetId === null ? undefined : { id: row.targetId })
  }
}

function toProposal(row: ProposalRow): Proposal {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.taskId === null ? undefined : { taskId: row.taskId }),
    target: proposalTarget(row),
    title: row.title,
    summary: row.summary,
    status: proposalStatus(row.status),
    riskLevel: row.riskLevel,
    approvalPolicy: row.approvalPolicyJson,
    proposedByActorType: actorType(row.proposedByActorType),
    proposedByActorId: row.proposedByActorId,
    ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId }),
    ...(row.missionId === null ? undefined : { missionId: row.missionId }),
    ...(row.pmVisionId === null ? undefined : { author: { kind: 'pm' as const, visionId: row.pmVisionId } }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function toRevision(row: ProposalRevisionRow): ProposalRevision {
  return {
    id: row.id,
    proposalId: row.proposalId,
    revisionNumber: row.revisionNumber,
    payload: row.payloadJson,
    renderedDiff: row.renderedDiffJson,
    riskSummary: row.riskSummaryJson,
    createdByActorType: actorType(row.createdByActorType),
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt.toISOString()
  }
}

function toComment(row: ProposalCommentRow): ProposalComment {
  return {
    id: row.id,
    proposalId: row.proposalId,
    ...(row.revisionId === null ? undefined : { revisionId: row.revisionId }),
    body: row.body,
    ...(row.anchorJson === null ? undefined : { anchor: row.anchorJson }),
    actorType: actorType(row.actorType),
    actorId: row.actorId,
    ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId }),
    createdAt: row.createdAt.toISOString()
  }
}

function toCheck(row: ProposalCheckRow): ProposalCheck {
  return {
    id: row.id,
    proposalId: row.proposalId,
    ...(row.revisionId === null ? undefined : { revisionId: row.revisionId }),
    kind: row.kind,
    status: row.status,
    summary: row.summary,
    details: row.detailsJson,
    createdAt: row.createdAt.toISOString()
  }
}

function toApplication(row: ProposalApplicationRow): ProposalApplicationValue {
  return {
    id: row.id,
    proposalId: row.proposalId,
    revisionId: row.revisionId,
    action: row.action,
    target: proposalTarget(row),
    appliedByActorType: actorType(row.actorType),
    appliedByActorId: row.actorId,
    ...(row.targetVersionBefore === null ? undefined : { targetVersionBefore: row.targetVersionBefore }),
    ...(row.targetVersionAfter === null ? undefined : { targetVersionAfter: row.targetVersionAfter }),
    ...(row.revertOfApplicationId === null ? undefined : { revertOfApplicationId: row.revertOfApplicationId }),
    ...(row.reason === null ? undefined : { reason: row.reason }),
    appliedAt: row.createdAt.toISOString()
  }
}

function assertSafeProposalPayload(input: {
  readonly payload?: unknown
  readonly renderedDiff?: unknown
  readonly riskSummary?: unknown
}) {
  const forbiddenPath = findForbiddenProposalPayloadPath(input)

  if (forbiddenPath !== undefined)
    throw new BadRequestError(
      `Proposal must not contain raw provider, code, log, transcript, diff, asset URL, or secret payloads: ${forbiddenPath.join('.')}`
    )
}

function auditActionForApplication(action: ProposalApplicationAction): AuditAction {
  if (action === 'applied') return 'proposal_applied'

  if (action === 'reverted') return 'proposal_reverted'

  return 'proposal_rejected'
}

function expectedStatusForApplication(action: ProposalApplicationAction): Proposal['status'] | undefined {
  if (action === 'applied') return 'approved'

  if (action === 'reverted') return 'applied'

  return undefined
}

function authorityActionForApplication(action: ProposalApplicationAction): 'apply' | 'revert' | 'reject' {
  if (action === 'applied') return 'apply'

  if (action === 'reverted') return 'revert'

  return 'reject'
}

/** Who the audit log says acted on a Proposal: the actor, or the person through their own agent. */
const auditedDecision = (actor: ActorContext, proposal: ProposalRow, through: DecisionThroughAgent | undefined) => {
  if (through === undefined) return { actor, metadata: {} }

  const { metadata, ...agent } = auditedThroughAgent(through, {
    title: proposal.title,
    ...(proposal.targetId === null ? undefined : { visionId: proposal.targetId })
  })

  return { actor: agent, metadata }
}

/** What a mission Proposal records as its policy; no auto-approval or Team rule decides one. */
const missionApprovalPolicy: ProposalApprovalPolicy = {
  mode: 'require_workspace_owner_or_admin',
  autonomousAgentApprovalAllowed: false,
  deniedViolationCodes: ['autonomous_self_approval']
}

type ProposalMessageCursor = { readonly createdAt: string; readonly id: string }

const commentCreatedAtMillis = sql<Date>`date_trunc('milliseconds', ${proposalComments.createdAt})`

const encodeProposalMessageCursor = (cursor: ProposalMessageCursor) =>
  Buffer.from(encodeJsonStringSync(cursor)).toString('base64url')

const decodeProposalMessageCursor = (cursor: string) => {
  const decoded = Option.getOrUndefined(decodeJsonStringOption(Buffer.from(cursor, 'base64url').toString('utf8')))
  const createdAt = RuntimeType.isJsonObject(decoded) ? decoded.createdAt : undefined
  const id = RuntimeType.isJsonObject(decoded) ? decoded.id : undefined
  const createdAtDate = RuntimeType.isString(createdAt) ? parseDate(createdAt) : undefined

  return createdAtDate !== undefined && RuntimeType.isString(id) ? { createdAt: createdAtDate, id } : undefined
}

const messageAuthorOf = (proposal: ProposalRow, row: ProposalCommentRow): ProposalMessageAuthor => {
  if (row.actorType === 'human') return { kind: 'person', userId: row.actorId }

  if (proposal.pmVisionId !== null && row.actorId.startsWith('run:')) {
    return { kind: 'asker', runId: row.actorId.slice('run:'.length), visionId: proposal.pmVisionId }
  }

  return { kind: 'actor', actorType: actorType(row.actorType), actorId: row.actorId }
}

const toMessage = (proposal: ProposalRow, row: ProposalCommentRow): ProposalMessage => ({
  id: row.id,
  proposalId: row.proposalId,
  ...(row.revisionId === null ? undefined : { revisionId: row.revisionId }),
  author: messageAuthorOf(proposal, row),
  words: row.body,
  createdAt: row.createdAt.toISOString()
})

const defaultMessagePageSize = 50

export const ProposalServiceLive = Layer.effect(
  ProposalService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const notifications = yield* Notifications
    const taskCommands = yield* TaskCommands
    const memoryServiceOption = yield* Effect.serviceOption(MemoryService)

    /** Tells the Workspace members who may approve a new Proposal that it waits on them. */
    const notifyDeciders = (database: Pick<DbValue, 'select'>, actor: ActorContext, proposal: ProposalRow) =>
      Effect.gen(function* () {
        const people = yield* database
          .select({ userId: members.userId, role: members.role })
          .from(members)
          .where(eq(members.organizationId, proposal.workspaceId))

        const alone = yield* nobodyElseCanApprove(database, proposal)
        const vision = proposal.targetType === 'mission' ? yield* visionDeciding(database, proposal) : undefined

        const deciders = people.filter(
          person =>
            (vision?.readers === undefined || vision.readers.has(person.userId)) &&
            proposalActionAuthority({
              actor: { actorType: 'human', actorId: person.userId, userId: person.userId },
              workspaceRole: person.role,
              action: 'approve',
              status: proposal.status,
              policyMode: proposal.approvalPolicyJson.mode,
              proposedByActorType: proposal.proposedByActorType,
              proposedByActorId: proposal.proposedByActorId,
              delegatedByUserId: proposal.delegatedByUserId,
              targetType: proposal.targetType,
              nobodyElseCanApprove: alone,
              visionOwnerId: vision?.ownerId ?? null
            }).available
        )

        yield* notifications.notify({
          workspaceId: proposal.workspaceId,
          subject: { kind: 'proposal', id: proposal.id },
          kind: 'proposal_waiting',
          deciders: deciders.map(person => UserId.make(person.userId)),
          cause: 'proposed',
          payload: { proposalTitle: proposal.title },
          actor: taskActor(actor)
        })
      })

    /** The owner of the Vision a mission Proposal is for, and, when the Vision is private, the only people who see it. */
    const visionDeciding = (database: Pick<DbValue, 'select'>, proposal: ProposalRow) =>
      Effect.gen(function* () {
        const [vision] = yield* database
          .select({ ownerId: visions.ownerId, visibility: visions.visibility })
          .from(visions)
          .where(eq(visions.id, proposal.targetId ?? ''))
          .limit(1)

        if (vision === undefined) return { ownerId: null, readers: new Set<string>() }

        if (vision.visibility !== 'private') return { ownerId: vision.ownerId, readers: undefined }

        const readers = yield* database
          .select({ userId: visionMembers.userId })
          .from(visionMembers)
          .where(eq(visionMembers.visionId, proposal.targetId ?? ''))

        return { ownerId: vision.ownerId, readers: new Set(readers.map(reader => reader.userId)) }
      })

    /** The Vision `visionId` names, and the actor's Workspace access, when the actor may see it; NotFound otherwise. */
    const visibleVision = (actor: ActorContext, visionId: string) =>
      Effect.gen(function* () {
        const [vision] = yield* db
          .select({
            id: visions.id,
            workspaceId: visions.workspaceId,
            ownerId: visions.ownerId,
            visibility: visions.visibility
          })
          .from(visions)
          .where(and(eq(visions.id, visionId), readableVision(visions.id, teamReaderOf(actor))))
          .limit(1)

        if (!vision) return yield* new NotFoundError('Vision not found')

        const access = yield* workspaceAccess.requireWorkspaceMember(actor, vision.workspaceId).pipe(
          Effect.catchIf(
            error => error instanceof ForbiddenError,
            () => Effect.fail(new NotFoundError('Vision not found'))
          )
        )

        return { vision, access }
      })

    const decodeMissionDiff = (value: ProposalPayload['mission']) =>
      Schema.decodeUnknownEffect(MissionProposalDiff)(value).pipe(
        Effect.mapError(() => new BadRequestError('A mission Proposal needs a valid mission diff'))
      )

    /** Refuses a mission diff whose Team the actor cannot read in the Workspace, or whose measures are not the Vision's. */
    const requireMissionDiffInVision = (
      actor: ActorContext,
      vision: { readonly id: string; readonly workspaceId: string },
      payload: ProposalPayload
    ) =>
      Effect.gen(function* () {
        const diff = yield* decodeMissionDiff(payload.mission)
        yield* requireTeamInWorkspace(actor, vision.workspaceId, diff.teamId)

        if (diff.measureIds.length > 0) {
          const found = yield* db
            .select({ id: visionMeasures.id })
            .from(visionMeasures)
            .where(and(eq(visionMeasures.visionId, vision.id), inArray(visionMeasures.id, [...diff.measureIds])))

          if (found.length !== new Set(diff.measureIds).size)
            return yield* new BadRequestError("A mission Proposal's measures must be the Vision's")
        }

        return diff
      })

    /** The Project `projectId` names in the Workspace, when the actor may read it. */
    const readableProjectIn = (
      database: Pick<DbValue, 'select'>,
      actor: ActorContext,
      workspaceId: string,
      projectId: string
    ) =>
      Effect.map(
        database
          .select({ id: missions.id })
          .from(missions)
          .where(
            and(
              eq(missions.id, projectId),
              eq(missions.workspaceId, workspaceId),
              readableMission(missions.id, teamReaderOf(actor))
            )
          )
          .limit(1),
        ([project]) => project?.id
      )

    /**
     * The Project a Task Proposal's latest revision files its Task into, if the approver can still read it there; a
     * Task whose Project was deleted, or is private to people the approver is not among, is filed without one.
     */
    const proposedProjectId = (database: Pick<DbValue, 'select'>, approver: ActorContext, proposal: ProposalRow) =>
      Effect.gen(function* () {
        const [revision] = yield* database
          .select({ projectId: sql<string | null>`${proposalRevisions.payloadJson} -> 'task' ->> 'projectId'` })
          .from(proposalRevisions)
          .where(eq(proposalRevisions.proposalId, proposal.id))
          .orderBy(desc(proposalRevisions.revisionNumber))
          .limit(1)

        if (revision?.projectId == null) return undefined

        return yield* readableProjectIn(database, approver, proposal.workspaceId, revision.projectId)
      })

    /** Refuses a Team the Workspace does not have, or one private to people the actor is not among. */
    const requireTeamInWorkspace = (actor: ActorContext, workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const [team] = yield* db
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.id, teamId),
              eq(teams.organizationId, workspaceId),
              readableTeam(teams.id, teamReaderOf(actor))
            )
          )
          .limit(1)

        if (!team) return yield* new NotFoundError('Team not found')
      })

    /** Refuses a Task payload naming a Team or a Project the actor cannot read in the Workspace. */
    const requireProposedTaskInWorkspace = (actor: ActorContext, workspaceId: string, payload: ProposalPayload) =>
      Effect.gen(function* () {
        const { teamId, projectId } = yield* Schema.decodeEffect(ProposedTaskPlace)(payload.task ?? {}).pipe(
          Effect.mapError(() => new BadRequestError("The proposed Task's Team and Project must be ids"))
        )

        if (teamId !== undefined) yield* requireTeamInWorkspace(actor, workspaceId, teamId)

        if (projectId === undefined) return

        if ((yield* readableProjectIn(db, actor, workspaceId, projectId)) === undefined)
          return yield* new BadRequestError("The proposed Task's Project is not in the Workspace")
      })

    /**
     * Files an approved Task Proposal's Task, titled and described as the Proposal, as if made from the Team's
     * Triage, in the Project it names.
     */
    const fileTask = (actor: ActorContext, proposal: ProposalRow, teamId: string, projectId: string | undefined) =>
      taskCommands
        .create({
          workspaceId: proposal.workspaceId,
          teamId: TeamId.make(teamId),
          ...(projectId === undefined ? undefined : { projectId: MissionId.make(projectId) }),
          title: proposal.title,
          description: proposal.summary,
          origin: { kind: 'manual' },
          actor: taskActor(actor),
          fromTriage: true
        })
        .pipe(
          Effect.mapError(error => {
            if (Predicate.isTagged(error, 'TeamNotFound')) return new NotFoundError('Team not found')

            if (Predicate.isTagged(error, 'TaskScopeMissing')) return error

            return new BadRequestError(`The Task was not filed: ${error._tag}`)
          })
        )

    const resolveDecision = (proposalId: string) =>
      notifications.resolve({ subject: { kind: 'proposal', id: proposalId }, kinds: ['proposal_waiting'] })

    const findProposal = (proposalId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(proposals).where(eq(proposals.id, proposalId)).limit(1)

        if (!row) return yield* new NotFoundError('Proposal not found')

        return row
      })

    const findRevision = (proposalId: string, revisionId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(proposalRevisions)
          .where(and(eq(proposalRevisions.id, revisionId), eq(proposalRevisions.proposalId, proposalId)))
          .limit(1)

        if (!row) return yield* new NotFoundError('ProposalRevision not found')

        return row
      })

    const listWhere = (scope: SQL | undefined, options: ProposalListOptions) =>
      Effect.gen(function* () {
        const filters = [scope]

        if (options.status !== undefined) filters.push(eq(proposals.status, options.status))

        if (options.targetType !== undefined) filters.push(eq(proposals.targetType, options.targetType))

        if (options.readFor !== undefined) filters.push(readableMissionProposal(teamReaderOf(options.readFor)))
        const limit = options.limit ?? 50
        const offset = options.offset ?? 0

        const rows = yield* db
          .select()
          .from(proposals)
          .where(and(...filters))
          .orderBy(desc(proposals.createdAt), desc(proposals.id))
          .limit(limit)
          .offset(offset)

        return { items: rows.map(toProposal) }
      })

    const listForTeam = (teamId: string, options: ProposalListOptions = {}) =>
      listWhere(eq(proposals.teamId, teamId), options)

    const requireProposalAccess = (actor: ActorContext, row: ProposalRow) =>
      Effect.gen(function* () {
        if (row.targetType === 'mission') return (yield* visibleVision(actor, row.targetId ?? '')).access

        if (row.teamId === null) {
          return yield* workspaceAccess.requireWorkspaceMember(actor, row.workspaceId)
        }

        const [team] = yield* db
          .select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name })
          .from(teams)
          .where(eq(teams.id, row.teamId))
          .limit(1)

        if (!team) return yield* new NotFoundError('Team not found')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))

        return yield* workspaceAccess.requireWorkspaceMember(actor, row.workspaceId)
      })

    /** Refuses an actor who may not act on the Proposal; answers with the agent a person decided it through, if any. */
    const assertActorMayAct = (
      actor: ActorContext,
      row: ProposalRow,
      action: 'approve' | 'reject' | 'apply' | 'revert',
      decision: PersonsDecision & { readonly teamId?: string }
    ) =>
      Effect.gen(function* () {
        const access = yield* requireProposalAccess(actor, row)

        const deciding =
          row.targetType === 'mission' && action !== 'revert'
            ? yield* personDeciding(actor, decision.personsWords, new BadRequestError(missionDecidedByPerson))
            : row.targetType === 'model_profile' || row.targetType === 'agent_rule' || row.targetType === 'classifier'
              ? yield* personDeciding(
                  actor,
                  decision.personsWords,
                  new BadRequestError(
                    actor.actorType === 'agent'
                      ? 'Autonomous agents cannot decide or apply durable Proposals.'
                      : modelChoiceDecidedByPerson
                  )
                )
              : undefined

        const authority = proposalActionAuthority({
          actor:
            deciding === undefined
              ? actor
              : { actorType: 'human', actorId: deciding.personId, userId: deciding.personId },
          ...(access.workspaceRole === undefined ? undefined : { workspaceRole: access.workspaceRole }),
          action,
          status: row.status,
          policyMode: row.approvalPolicyJson.mode,
          proposedByActorType: row.proposedByActorType,
          proposedByActorId: row.proposedByActorId,
          delegatedByUserId: row.delegatedByUserId,
          targetType: row.targetType,
          nobodyElseCanApprove: yield* nobodyElseCanApprove(
            db,
            row,
            row.targetType === 'task' ? decision.teamId : undefined
          ),
          visionOwnerId: row.targetType === 'mission' ? (yield* visionDeciding(db, row)).ownerId : null
        })

        if (!authority.available) return yield* new BadRequestError(authority.reason)

        return deciding?.through
      })

    const requireCreateAccess = (actor: ActorContext, input: ProposalCreateInput) =>
      Effect.gen(function* () {
        if (input.teamId === undefined) {
          yield* workspaceAccess.requireWorkspaceMember(actor, input.workspaceId)

          return
        }

        const [team] = yield* db
          .select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name })
          .from(teams)
          .where(eq(teams.id, input.teamId))
          .limit(1)

        if (!team) return yield* new NotFoundError('Team not found')

        if (team.workspaceId !== input.workspaceId)
          return yield* new BadRequestError('Proposal Team must belong to Workspace')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))
      })

    const latestRevisionNumber = (database: Pick<DbValue, 'select'>, proposalId: string) =>
      Effect.gen(function* () {
        const rows = yield* database
          .select()
          .from(proposalRevisions)
          .where(eq(proposalRevisions.proposalId, proposalId))
          .orderBy(desc(proposalRevisions.revisionNumber))
          .limit(1)

        return rows[0]?.revisionNumber ?? 0
      })

    const insertRevision = (
      database: Pick<DbValue, 'insert' | 'select'>,
      actor: ActorContext,
      proposalId: string,
      input: ProposalAmendInput,
      now: Date
    ) =>
      Effect.gen(function* () {
        assertSafeProposalPayload(input)
        const revisionNumber = (yield* latestRevisionNumber(database, proposalId)) + 1

        const [revision] = yield* database
          .insert(proposalRevisions)
          .values({
            id: createId(),
            proposalId,
            revisionNumber,
            payloadJson: input.payload,
            renderedDiffJson: input.renderedDiff,
            riskSummaryJson: input.riskSummary,
            createdByActorType: actor.actorType,
            createdByActorId: actor.actorId,
            createdAt: now
          })
          .returning()

        if (!revision) return yield* Effect.die(new Error('ProposalRevision insert did not return a row'))

        return revision
      })

    const recordApplication = (
      database: Pick<DbValue, 'insert' | 'update'>,
      actor: ActorContext,
      proposal: ProposalRow,
      action: ProposalApplicationAction,
      input: ProposalApplicationInput,
      now: Date,
      through: DecisionThroughAgent | undefined,
      overrides?: {
        readonly targetId?: string | null
        readonly proposalTargetId?: string
        readonly targetVersionBefore?: string | null
        readonly targetVersionAfter?: string | null
      }
    ) =>
      Effect.gen(function* () {
        const expectedStatus = expectedStatusForApplication(action)

        const [updated] = yield* database
          .update(proposals)
          .set({
            status: action,
            updatedAt: now,
            ...(overrides?.proposalTargetId === undefined ? undefined : { targetId: overrides.proposalTargetId })
          })
          .where(
            and(
              eq(proposals.id, proposal.id),
              eq(proposals.updatedAt, proposal.updatedAt),
              expectedStatus === undefined
                ? inArray(proposals.status, ['proposed', 'in_review'])
                : eq(proposals.status, expectedStatus)
            )
          )
          .returning()

        if (!updated) return yield* new ConflictError('Proposal state changed before the action was recorded')

        if (action === 'rejected') yield* resolveDecision(proposal.id)

        const [application] = yield* database
          .insert(proposalApplications)
          .values({
            id: createId(),
            proposalId: proposal.id,
            revisionId: input.revisionId,
            action,
            targetType: proposal.targetType,
            targetId: overrides?.targetId === undefined ? proposal.targetId : overrides.targetId,
            targetVersionBefore:
              overrides?.targetVersionBefore === undefined
                ? (input.targetVersionBefore ?? null)
                : overrides.targetVersionBefore,
            targetVersionAfter:
              overrides?.targetVersionAfter === undefined
                ? (input.targetVersionAfter ?? null)
                : overrides.targetVersionAfter,
            revertOfApplicationId: input.revertOfApplicationId ?? null,
            reason: action === 'rejected' ? (input.reason ?? null) : null,
            actorType: actor.actorType,
            actorId: actor.actorId,
            createdAt: now
          })
          .returning()

        if (!application) return yield* Effect.die(new Error('ProposalApplication insert did not return a row'))
        const audited = auditedDecision(actor, proposal, through)

        yield* recordAuditEvent(database, {
          actor: audited.actor,
          workspaceId: proposal.workspaceId,
          action: auditActionForApplication(action),
          entityType: 'proposal',
          entityId: proposal.id,
          metadata: {
            ...audited.metadata,
            revisionId: input.revisionId,
            applicationId: application.id,
            ...(action === 'rejected' && input.reason !== undefined ? { reason: input.reason } : undefined)
          }
        })

        return application
      })

    const missionProposalRevision = (visionId: string, diff: MissionProposalDiff): ProposalAmendInput => ({
      payload: { mission: diff },
      renderedDiff: {
        format: 'summary',
        title: diff.name,
        summary: diff.promise,
        sections: [{ title: 'New Mission', afterSummary: diff.name, risk: 'medium' }],
        refs: [{ kind: 'vision', id: visionId }]
      },
      riskSummary: {
        level: 'medium',
        summary: 'Creates one planned Mission under the Vision.',
        reasons: ["Only the Vision's owner or a Workspace admin accepts it."]
      }
    })

    /**
     * A mission Proposal as the Vision's reader proposes it: filed under the Team it plans in, and decided only as
     * `missionAuthority` allows, whatever approval policy it asked for.
     */
    const missionProposalInput = (actor: ActorContext, input: ProposalCreateInput) =>
      Effect.gen(function* () {
        const { vision } = yield* visibleVision(actor, input.target.id ?? '')

        if (vision.workspaceId !== input.workspaceId) return yield* new NotFoundError('Vision not found')
        const diff = yield* requireMissionDiffInVision(actor, vision, input.payload)
        const target: ProposalTargetRef = { type: 'mission', id: vision.id }

        return {
          ...input,
          teamId: diff.teamId,
          target,
          approvalPolicy: missionApprovalPolicy
        } satisfies ProposalCreateInput
      })

    /** The applied application of a mission Proposal and the Mission it created, as a replayed apply returns them. */
    const recordedMissionApplication = (proposal: ProposalRow) =>
      Effect.gen(function* () {
        const [application] = yield* db
          .select()
          .from(proposalApplications)
          .where(and(eq(proposalApplications.proposalId, proposal.id), eq(proposalApplications.action, 'applied')))
          .orderBy(desc(proposalApplications.createdAt))
          .limit(1)

        if (!application || proposal.missionId === null)
          return yield* new ConflictError('The mission Proposal was applied without a Mission')

        return { ...toApplication(application), missionId: proposal.missionId }
      })

    /** The person who approved a mission Proposal, themselves or through their own agent; they lead its Mission. */
    const missionApprover = (proposal: ProposalRow) =>
      Effect.gen(function* () {
        const [approval] = yield* db
          .select({ actorId: auditEvents.actorId, delegatedByUserId: auditEvents.delegatedByUserId })
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.entityType, 'proposal'),
              eq(auditEvents.entityId, proposal.id),
              eq(auditEvents.action, 'proposal_approved'),
              inArray(auditEvents.actorType, ['human', 'delegated_agent'])
            )
          )
          .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
          .limit(1)

        if (!approval) return yield* new ConflictError('The mission Proposal has no recorded approver')

        return approval.delegatedByUserId ?? approval.actorId
      })

    /**
     * Creates the accepted Mission under the Vision, records it on the Proposal and records `vision.mission_accepted`,
     * in one transaction; applying it again returns that Mission and records nothing.
     */
    const applyMission = (actor: ActorContext, proposal: ProposalRow, input: ProposalApplicationInput) =>
      Effect.gen(function* () {
        if (proposal.status === 'applied') {
          yield* assertActorMayAct(actor, { ...proposal, status: 'approved' }, 'apply', input)

          return yield* recordedMissionApplication(proposal)
        }

        const through = yield* assertActorMayAct(actor, proposal, 'apply', input)
        const revision = yield* findRevision(proposal.id, input.revisionId)

        if (revision.revisionNumber !== (yield* latestRevisionNumber(db, proposal.id)))
          return yield* new ConflictError("Apply the mission Proposal's latest revision")
        const diff = yield* decodeMissionDiff(revision.payloadJson.mission)
        const { vision } = yield* visibleVision(actor, proposal.targetId ?? '')
        const leadId = yield* missionApprover(proposal)
        const now = yield* currentDate

        return yield* db
          .transaction(tx =>
            Effect.gen(function* () {
              const application = yield* recordApplication(tx, actor, proposal, 'applied', input, now, through)
              const missionId = createId()

              yield* tx.insert(missions).values({
                id: missionId,
                workspaceId: proposal.workspaceId,
                name: diff.name,
                promise: diff.promise,
                leadId,
                status: 'planned',
                statusSince: now,
                workSince: now,
                targetDate: diff.targetDate ?? null,
                visibility: vision.visibility,
                visionId: vision.id,
                proposalId: proposal.id,
                proposalRevision: revision.revisionNumber,
                createdAt: now,
                updatedAt: now
              })

              if (vision.visibility === 'private') {
                const readers = yield* tx
                  .select({ userId: visionMembers.userId })
                  .from(visionMembers)
                  .where(eq(visionMembers.visionId, vision.id))

                if (readers.length > 0)
                  yield* tx
                    .insert(missionMembers)
                    .values(readers.map(reader => ({ missionId, userId: reader.userId, createdAt: now })))
              }

              yield* catalogMeasuresIn(tx, catalog =>
                catalog.recompute([{ kind: 'mission', missionId, visionId: vision.id }], {
                  key: `mission:${missionId}:accepted`,
                  at: now,
                  measures: allCatalogMeasures
                })
              ).pipe(Effect.provideService(Notifications, notifications), Effect.orDie)

              yield* tx.update(proposals).set({ missionId }).where(eq(proposals.id, proposal.id))
              yield* announceSettings(tx, {
                workspaceId: proposal.workspaceId,
                resource: 'projects',
                keys: [
                  `workspace:${proposal.workspaceId}:projects`,
                  `workspace:${proposal.workspaceId}:visions`,
                  `workspace:${proposal.workspaceId}`
                ]
              })
              yield* resolveDecision(proposal.id)
              yield* recordMissionAcceptedIn(tx, {
                workspaceId: proposal.workspaceId,
                visionId: vision.id,
                missionId,
                proposalId: proposal.id,
                revision: revision.revisionNumber,
                teamId: diff.teamId,
                at: now
              }).pipe(Effect.provideService(Notifications, notifications), Effect.orDie)

              return { ...toApplication(application), missionId }
            })
          )
          .pipe(
            Effect.catchIf(
              error => error instanceof ConflictError,
              conflict =>
                Effect.flatMap(findProposal(proposal.id), current =>
                  current.status === 'applied' && current.missionId !== null
                    ? recordedMissionApplication(current)
                    : Effect.fail(conflict)
                )
            )
          )
      })

    const decodeModelProfileDiff = (value: ProposalPayload['model_profile']) =>
      Schema.decodeUnknownEffect(ModelProfileProposalDiff)(value).pipe(
        Effect.mapError(() => new BadRequestError('A model_profile Proposal needs a valid model_profile diff'))
      )

    const decodeAgentRuleDiff = (value: ProposalPayload['agent_rule']) =>
      Schema.decodeUnknownEffect(AgentRuleProposalDiff)(value).pipe(
        Effect.mapError(() => new BadRequestError('An agent_rule Proposal needs a valid agent_rule diff'))
      )

    const decodeClassifierDiff = (value: ProposalPayload['classifier']) =>
      Schema.decodeUnknownEffect(ClassifierProposalDiff)(value).pipe(
        Effect.mapError(() => new BadRequestError('A classifier Proposal needs a valid classifier diff'))
      )

    const assertModelChoiceProposalOwnerAndTarget = (
      proposal: {
        readonly workspaceId: string
        readonly teamId: string | null
        readonly targetId: string | null
      },
      entry:
        | { readonly kind: 'model_profile'; readonly diff: ModelProfileProposalDiff }
        | { readonly kind: 'agent_rule'; readonly diff: AgentRuleProposalDiff }
        | { readonly kind: 'classifier'; readonly diff: ClassifierProposalDiff },
      phase: 'propose' | 'amend' | 'apply' | 'revert',
      options?: {
        readonly explicitTargetId?: string
        readonly revertedCreatedRuleId?: string
      }
    ) =>
      Effect.gen(function* () {
        const owner = entry.diff.owner

        if (owner.workspaceId !== proposal.workspaceId) {
          return yield* new BadRequestError('Proposal diff owner Workspace must match the Proposal Workspace')
        }

        if ((owner.teamId ?? null) !== proposal.teamId) {
          return yield* new BadRequestError('Proposal diff owner Team must match the Proposal Team')
        }

        if (entry.kind === 'model_profile') {
          if (proposal.targetId === null || entry.diff.profileId !== proposal.targetId) {
            return yield* new BadRequestError('Proposal diff profileId must match the Proposal targetId')
          }

          return
        }

        if (entry.kind === 'classifier') {
          if (proposal.targetId === null || entry.diff.classifierId !== proposal.targetId) {
            return yield* new BadRequestError('Proposal diff classifierId must match the Proposal targetId')
          }

          return
        }

        if (entry.diff.ruleId !== undefined) {
          if (proposal.targetId === null || entry.diff.ruleId !== proposal.targetId) {
            return yield* new BadRequestError('Proposal diff ruleId must match the Proposal targetId')
          }

          return
        }

        if (entry.diff.baseRevision !== 0) {
          return yield* new BadRequestError('A new agent_rule Proposal diff without ruleId must pin baseRevision 0')
        }

        if (phase === 'propose' && options?.explicitTargetId !== undefined) {
          return yield* new BadRequestError('A new agent_rule Proposal without ruleId must not specify target.id')
        }

        if (phase === 'revert') {
          if (
            options?.revertedCreatedRuleId !== undefined &&
            proposal.targetId !== null &&
            proposal.targetId !== options.revertedCreatedRuleId
          ) {
            return yield* new BadRequestError('Proposal targetId does not match the created Agent Rule being reverted')
          }

          return
        }

        const createScopeId = owner.teamId ?? owner.workspaceId

        if (proposal.targetId !== null && proposal.targetId !== createScopeId) {
          return yield* new BadRequestError(
            'A new agent_rule Proposal targetId must be unset or match the Proposal owner scope'
          )
        }
      })

    const actingUserId = (actor: ActorContext): string => {
      switch (actor.actorType) {
        case 'human':
          return actor.userId
        case 'delegated_agent':
          return actor.delegatedByUserId
        case 'agent':
          return actor.actorId
      }
    }

    const findAppliedApplication = (proposalId: string, revertOfApplicationId: string | undefined) =>
      Effect.gen(function* () {
        if (revertOfApplicationId === undefined)
          return yield* new BadRequestError('Proposal revert requires revertOfApplicationId')

        const [applied] = yield* db
          .select()
          .from(proposalApplications)
          .where(
            and(
              eq(proposalApplications.id, revertOfApplicationId),
              eq(proposalApplications.proposalId, proposalId),
              eq(proposalApplications.action, 'applied')
            )
          )
          .limit(1)

        if (!applied) return yield* new NotFoundError('Applied ProposalApplication not found')

        return applied
      })

    const applyModelChoiceProposal = (actor: ActorContext, proposal: ProposalRow, input: ProposalApplicationInput) =>
      Effect.gen(function* () {
        const through = yield* assertActorMayAct(actor, proposal, 'apply', input)
        yield* requireCurrentRevision(proposal.id, input.revisionId)
        const revision = yield* findRevision(proposal.id, input.revisionId)
        const now = yield* currentDate
        const userId = actingUserId(actor)

        if (proposal.targetType === 'model_profile') {
          const diff = yield* decodeModelProfileDiff(revision.payloadJson.model_profile)

          yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'model_profile', diff }, 'apply')

          const application = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const applied = yield* applyModelProfileProposalIn(tx, diff, userId, now)

              return yield* recordApplication(tx, actor, proposal, 'applied', input, now, through, {
                targetId: applied.targetId,
                targetVersionBefore: applied.versionBefore,
                targetVersionAfter: applied.versionAfter
              })
            })
          )

          return toApplication(application)
        }

        if (proposal.targetType === 'classifier') {
          const diff = yield* decodeClassifierDiff(revision.payloadJson.classifier)

          yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'classifier', diff }, 'apply')

          const application = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const applied = yield* applyClassifierProposalIn(tx, diff, userId, now)

              return yield* recordApplication(tx, actor, proposal, 'applied', input, now, through, {
                targetId: applied.targetId,
                targetVersionBefore: applied.versionBefore,
                targetVersionAfter: applied.versionAfter
              })
            })
          )

          return toApplication(application)
        }

        const diff = yield* decodeAgentRuleDiff(revision.payloadJson.agent_rule)

        yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'agent_rule', diff }, 'apply')

        const application = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const applied = yield* applyAgentRuleProposalIn(tx, diff, userId, now)

            return yield* recordApplication(tx, actor, proposal, 'applied', input, now, through, {
              targetId: applied.targetId,
              ...(diff.ruleId === undefined ? { proposalTargetId: applied.targetId } : undefined),
              targetVersionBefore: applied.versionBefore,
              targetVersionAfter: applied.versionAfter
            })
          })
        )

        return toApplication(application)
      })

    const revertModelChoiceProposal = (actor: ActorContext, proposal: ProposalRow, input: ProposalApplicationInput) =>
      Effect.gen(function* () {
        const through = yield* assertActorMayAct(actor, proposal, 'revert', input)
        const appliedRow = yield* findAppliedApplication(proposal.id, input.revertOfApplicationId)
        const revision = yield* findRevision(proposal.id, appliedRow.revisionId)
        const now = yield* currentDate
        const userId = actingUserId(actor)

        if (proposal.targetType === 'model_profile') {
          const diff = yield* decodeModelProfileDiff(revision.payloadJson.model_profile)

          yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'model_profile', diff }, 'revert')

          const application = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const reverted = yield* revertModelProfileProposalIn(tx, diff, appliedRow.targetVersionAfter, userId, now)

              return yield* recordApplication(tx, actor, proposal, 'reverted', input, now, through, {
                targetId: reverted.targetId,
                targetVersionBefore: reverted.versionBefore,
                targetVersionAfter: reverted.versionAfter
              })
            })
          )

          return toApplication(application)
        }

        if (proposal.targetType === 'classifier') {
          const diff = yield* decodeClassifierDiff(revision.payloadJson.classifier)

          yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'classifier', diff }, 'revert')

          const application = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const reverted = yield* revertClassifierProposalIn(tx, diff, appliedRow.targetVersionAfter, userId, now)

              return yield* recordApplication(tx, actor, proposal, 'reverted', input, now, through, {
                targetId: reverted.targetId,
                targetVersionBefore: reverted.versionBefore,
                targetVersionAfter: reverted.versionAfter
              })
            })
          )

          return toApplication(application)
        }

        const diff = yield* decodeAgentRuleDiff(revision.payloadJson.agent_rule)

        yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'agent_rule', diff }, 'revert', {
          ...(appliedRow.targetId === null ? undefined : { revertedCreatedRuleId: appliedRow.targetId })
        })

        const application = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const reverted = yield* revertAgentRuleProposalIn(
              tx,
              diff,
              appliedRow.targetId,
              appliedRow.targetVersionAfter,
              userId,
              now
            )

            return yield* recordApplication(tx, actor, proposal, 'reverted', input, now, through, {
              targetId: reverted.targetId,
              targetVersionBefore: reverted.versionBefore,
              targetVersionAfter: reverted.versionAfter
            })
          })
        )

        return toApplication(application)
      })

    const requireCurrentRevision = (proposalId: string, revisionId: string) =>
      Effect.gen(function* () {
        const revision = yield* findRevision(proposalId, revisionId)

        if (revision.revisionNumber !== (yield* latestRevisionNumber(db, proposalId)))
          return yield* new ConflictError('A newer revision of this Proposal was recorded; review it before deciding')
      })

    const applyApplicationAction = (
      actor: ActorContext,
      proposalId: string,
      action: ProposalApplicationAction,
      input: ProposalApplicationInput
    ) =>
      Effect.gen(function* () {
        const proposal = yield* findProposal(proposalId)
        const authorityAction = authorityActionForApplication(action)
        const through = yield* assertActorMayAct(actor, proposal, authorityAction, input)

        if (action === 'rejected') yield* requireCurrentRevision(proposalId, input.revisionId)
        else yield* findRevision(proposalId, input.revisionId)

        if (action === 'reverted' && input.revertOfApplicationId === undefined)
          return yield* new BadRequestError('Proposal revert requires revertOfApplicationId')
        const now = yield* currentDate

        const application = yield* db.transaction(tx =>
          recordApplication(tx, actor, proposal, action, input, now, through)
        )

        return toApplication(application)
      })

    const service: ProposalServiceValue = ProposalService.of({
      list: (teamId, options = {}) => listForTeam(teamId, options),
      listForWorkspace: (workspaceId, options = {}) =>
        listWhere(and(eq(proposals.workspaceId, workspaceId), isNull(proposals.teamId)), options),
      get: (proposalId, options = {}) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)

          const revisionRows = yield* db
            .select()
            .from(proposalRevisions)
            .where(
              and(
                eq(proposalRevisions.proposalId, proposalId),
                options.revision === undefined ? undefined : eq(proposalRevisions.revisionNumber, options.revision)
              )
            )
            .orderBy(desc(proposalRevisions.revisionNumber), desc(proposalRevisions.id))

          if (options.revision !== undefined && revisionRows.length === 0)
            return yield* new NotFoundError('ProposalRevision not found')

          const commentRows = yield* db
            .select()
            .from(proposalComments)
            .where(eq(proposalComments.proposalId, proposalId))
            .orderBy(desc(proposalComments.createdAt), desc(proposalComments.id))

          const checkRows = yield* db
            .select()
            .from(proposalChecks)
            .where(eq(proposalChecks.proposalId, proposalId))
            .orderBy(desc(proposalChecks.createdAt), desc(proposalChecks.id))

          return {
            proposal: toProposal(proposal),
            revisions: revisionRows.map(toRevision),
            comments: commentRows.map(toComment),
            checks: checkRows.map(toCheck)
          }
        }),
      propose: (actor, proposed, within) =>
        Effect.gen(function* () {
          const input = proposed.target.type === 'mission' ? yield* missionProposalInput(actor, proposed) : proposed

          if (input.target.type !== 'mission') {
            yield* requireCreateAccess(actor, input)
            yield* requireProposedTaskInWorkspace(actor, input.workspaceId, input.payload)
          }

          const targetId = input.target.id ?? input.target.scopeId ?? null

          if (input.target.type === 'model_profile') {
            const diff = yield* decodeModelProfileDiff(input.payload.model_profile)

            yield* assertModelChoiceProposalOwnerAndTarget(
              { workspaceId: input.workspaceId, teamId: input.teamId ?? null, targetId },
              { kind: 'model_profile', diff },
              'propose'
            )
          }

          if (input.target.type === 'agent_rule') {
            const diff = yield* decodeAgentRuleDiff(input.payload.agent_rule)

            yield* assertModelChoiceProposalOwnerAndTarget(
              { workspaceId: input.workspaceId, teamId: input.teamId ?? null, targetId },
              { kind: 'agent_rule', diff },
              'propose',
              { ...(input.target.id === undefined ? undefined : { explicitTargetId: input.target.id }) }
            )
          }

          if (input.target.type === 'classifier') {
            const diff = yield* decodeClassifierDiff(input.payload.classifier)

            yield* assertModelChoiceProposalOwnerAndTarget(
              { workspaceId: input.workspaceId, teamId: input.teamId ?? null, targetId },
              { kind: 'classifier', diff },
              'propose'
            )
          }

          if (input.target.type === 'kit' || isKitMarketplaceProposalTargetType(input.target.type))
            return yield* new BadRequestError("Kits are no longer edited in Kitman; change the Kit's source")

          const now = yield* currentDate

          const inserted = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [proposal] = yield* tx
                .insert(proposals)
                .values({
                  id: createId(),
                  workspaceId: input.workspaceId,
                  teamId: input.teamId ?? null,
                  taskId: input.taskId ?? null,
                  targetType: input.target.type,
                  targetId: input.target.id ?? input.target.scopeId ?? null,
                  title: input.title,
                  summary: input.summary,
                  status: 'proposed',
                  riskLevel: input.riskLevel,
                  approvalPolicyJson: input.approvalPolicy,
                  proposedByActorType: actor.actorType,
                  proposedByActorId: actor.actorId,
                  delegatedByUserId: delegatedByUserId(actor),
                  createdAt: now,
                  updatedAt: now
                })
                .returning()

              if (!proposal) return yield* Effect.die(new Error('Proposal insert did not return a row'))

              yield* insertRevision(tx, actor, proposal.id, input, now)

              if (within !== undefined) yield* within(tx, proposal)
              yield* notifyDeciders(tx, actor, proposal)

              yield* recordAuditEvent(tx, {
                actor,
                workspaceId: proposal.workspaceId,
                action: 'proposal_proposed',
                entityType: 'proposal',
                entityId: proposal.id,
                metadata: { targetType: proposal.targetType, targetId: proposal.targetId }
              })

              return proposal
            })
          )

          return toProposal(inserted)
        }),
      amend: (actor, proposalId, input) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)
          yield* requireProposalAccess(actor, proposal)
          yield* requireProposedTaskInWorkspace(actor, proposal.workspaceId, input.payload)

          const missionTeamId =
            proposal.targetType === 'mission'
              ? (yield* requireMissionDiffInVision(
                  actor,
                  { id: proposal.targetId ?? '', workspaceId: proposal.workspaceId },
                  input.payload
                )).teamId
              : undefined

          if (proposal.targetType === 'model_profile') {
            const diff = yield* decodeModelProfileDiff(input.payload.model_profile)

            yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'model_profile', diff }, 'amend')
          }

          if (proposal.targetType === 'agent_rule') {
            const diff = yield* decodeAgentRuleDiff(input.payload.agent_rule)

            yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'agent_rule', diff }, 'amend')
          }

          if (proposal.targetType === 'classifier') {
            const diff = yield* decodeClassifierDiff(input.payload.classifier)

            yield* assertModelChoiceProposalOwnerAndTarget(proposal, { kind: 'classifier', diff }, 'amend')
          }

          const now = yield* currentDate

          const revision = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [updated] = yield* tx
                .update(proposals)
                .set({
                  status: 'in_review',
                  updatedAt: now,
                  ...(missionTeamId === undefined ? undefined : { teamId: missionTeamId }),
                  ...(input.payload.mission === undefined
                    ? undefined
                    : { title: input.payload.mission.name, summary: input.payload.mission.promise })
                })
                .where(
                  and(
                    eq(proposals.id, proposal.id),
                    eq(proposals.updatedAt, proposal.updatedAt),
                    inArray(proposals.status, ['proposed', 'in_review'])
                  )
                )
                .returning()

              if (!updated) return yield* new ConflictError('Proposal state changed before the amendment was recorded')
              const revision = yield* insertRevision(tx, actor, proposal.id, input, now)
              yield* recordAuditEvent(tx, {
                actor,
                workspaceId: proposal.workspaceId,
                action: 'proposal_amended',
                entityType: 'proposal',
                entityId: proposal.id,
                metadata: { revisionId: revision.id, revisionNumber: revision.revisionNumber }
              })

              return revision
            })
          )

          return toRevision(revision)
        }),
      comment: (actor, proposalId, input) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)
          yield* requireProposalAccess(actor, proposal)

          if (input.revisionId !== undefined) yield* findRevision(proposalId, input.revisionId)
          const now = yield* currentDate

          const comment = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [comment] = yield* tx
                .insert(proposalComments)
                .values({
                  id: createId(),
                  proposalId,
                  revisionId: input.revisionId ?? null,
                  body: input.body,
                  anchorJson: input.anchor ?? null,
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  delegatedByUserId: delegatedByUserId(actor),
                  createdAt: now
                })
                .returning()

              if (!comment) return yield* Effect.die(new Error('ProposalComment insert did not return a row'))
              yield* recordAuditEvent(tx, {
                actor,
                workspaceId: proposal.workspaceId,
                action: 'proposal_commented',
                entityType: 'proposal',
                entityId: proposal.id,
                metadata: {
                  commentId: comment.id,
                  ...(input.revisionId === undefined ? undefined : { revisionId: input.revisionId })
                }
              })

              return comment
            })
          )

          return toComment(comment)
        }),
      recordCheck: (actor, proposalId, input) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)
          yield* requireProposalAccess(actor, proposal)

          if (input.revisionId !== undefined) yield* findRevision(proposalId, input.revisionId)
          const now = yield* currentDate

          const check = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [check] = yield* tx
                .insert(proposalChecks)
                .values({
                  id: createId(),
                  proposalId,
                  revisionId: input.revisionId ?? null,
                  kind: input.kind,
                  status: input.status,
                  summary: input.summary,
                  detailsJson: input.details ?? {},
                  createdAt: now
                })
                .returning()

              if (!check) return yield* Effect.die(new Error('ProposalCheck insert did not return a row'))
              yield* recordAuditEvent(tx, {
                actor,
                workspaceId: proposal.workspaceId,
                action: 'proposal_check_recorded',
                entityType: 'proposal',
                entityId: proposal.id,
                metadata: { checkId: check.id, kind: check.kind, status: check.status }
              })

              return check
            })
          )

          return toCheck(check)
        }),
      approve: (actor, proposalId, decision = {}) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)
          const through = yield* assertActorMayAct(actor, proposal, 'approve', decision)

          if (proposal.targetType === 'task' && decision.teamId === undefined)
            return yield* new BadRequestError('Choose the Team the Task goes to')

          if (proposal.targetType === 'task' && decision.teamId !== undefined)
            yield* requireTeamInWorkspace(actor, proposal.workspaceId, decision.teamId)

          if (proposal.targetType === 'mission' && decision.revisionId === undefined)
            return yield* new BadRequestError('Name the revision of the mission Proposal you reviewed')

          if (decision.revisionId !== undefined) yield* requireCurrentRevision(proposal.id, decision.revisionId)
          const now = yield* currentDate

          const approved = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [approved] = yield* tx
                .update(proposals)
                .set({ status: 'approved', updatedAt: now })
                .where(
                  and(
                    eq(proposals.id, proposal.id),
                    eq(proposals.updatedAt, proposal.updatedAt),
                    inArray(proposals.status, ['proposed', 'in_review'])
                  )
                )
                .returning()

              if (!approved) return yield* new ConflictError('Proposal state changed before approval was recorded')

              // The filed Task is kept on the proposal, so a later proposal with its key comments there instead.
              if (proposal.targetType === 'task' && decision.teamId !== undefined) {
                const filed = yield* fileTask(
                  actor,
                  approved,
                  decision.teamId,
                  yield* proposedProjectId(tx, actor, proposal)
                )

                yield* tx.update(proposals).set({ taskId: filed.id }).where(eq(proposals.id, proposal.id))
              }

              yield* resolveDecision(proposal.id)
              yield* recordAuditEvent(tx, {
                ...auditedDecision(actor, proposal, through),
                workspaceId: proposal.workspaceId,
                action: 'proposal_approved',
                entityType: 'proposal',
                entityId: proposal.id
              })

              return approved
            })
          )

          return toProposal(approved)
        }),
      reject: (actor, proposalId, input) => applyApplicationAction(actor, proposalId, 'rejected', input),
      apply: (actor, proposalId, input) =>
        Effect.flatMap(findProposal(proposalId), proposal =>
          proposal.targetType === 'mission'
            ? applyMission(actor, proposal, input)
            : proposal.targetType === 'model_profile' ||
                proposal.targetType === 'agent_rule' ||
                proposal.targetType === 'classifier'
              ? applyModelChoiceProposal(actor, proposal, input)
              : applyApplicationAction(actor, proposalId, 'applied', input)
        ),
      applyMission: (actor, proposalId, input) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)

          if (proposal.targetType !== 'mission') {
            yield* requireProposalAccess(actor, proposal)

            return yield* new BadRequestError('Only a mission Proposal is applied through this route')
          }

          return yield* applyMission(actor, proposal, input)
        }),
      requireMissionProposalVisible: (actor, proposal) =>
        proposal.target.type === 'mission'
          ? Effect.asVoid(visibleVision(actor, proposal.target.id ?? ''))
          : Effect.void,
      listForVision: (actor, visionId) =>
        Effect.gen(function* () {
          yield* visibleVision(actor, visionId)

          const rows = yield* db
            .select()
            .from(proposals)
            .where(
              and(
                eq(proposals.targetType, 'mission'),
                eq(proposals.targetId, visionId),
                inArray(proposals.status, ['proposed', 'in_review', 'approved'])
              )
            )
            .orderBy(asc(proposals.createdAt), asc(proposals.id))

          const revisions =
            rows.length === 0
              ? []
              : yield* db
                  .select()
                  .from(proposalRevisions)
                  .where(
                    inArray(
                      proposalRevisions.proposalId,
                      rows.map(row => row.id)
                    )
                  )
                  .orderBy(asc(proposalRevisions.revisionNumber))

          // Ascending, so each Proposal's latest revision is set last.
          const latest = new Map(revisions.map(revision => [revision.proposalId, revision]))

          const items = rows.flatMap(row => {
            const revision = latest.get(row.id)

            return revision === undefined ? [] : [{ proposal: toProposal(row), revision: toRevision(revision) }]
          })

          const rank = (item: MissionProposalItem) => item.revision.payload.mission?.rank ?? Number.MAX_SAFE_INTEGER

          return { items: items.toSorted((left, right) => rank(left) - rank(right)) }
        }),
      proposeMission: (actor, visionId, diff) =>
        Effect.gen(function* () {
          const { vision } = yield* visibleVision(actor, visionId)

          return yield* service.propose(actor, {
            workspaceId: vision.workspaceId,
            teamId: diff.teamId,
            target: { type: 'mission', id: vision.id },
            title: diff.name,
            summary: diff.promise,
            riskLevel: 'medium',
            approvalPolicy: missionApprovalPolicy,
            ...missionProposalRevision(vision.id, diff)
          })
        }),
      reviseMission: (actor, visionId, proposalId, diff) =>
        Effect.gen(function* () {
          const { vision } = yield* visibleVision(actor, visionId)
          const proposal = yield* findProposal(proposalId)

          if (proposal.targetType !== 'mission' || proposal.targetId !== vision.id)
            return yield* new NotFoundError('Proposal not found')

          return yield* service.amend(actor, proposal.id, missionProposalRevision(vision.id, diff))
        }),
      revert: (actor, proposalId, input) =>
        Effect.flatMap(findProposal(proposalId), proposal =>
          proposal.targetType === 'model_profile' ||
          proposal.targetType === 'agent_rule' ||
          proposal.targetType === 'classifier'
            ? revertModelChoiceProposal(actor, proposal, input)
            : applyApplicationAction(actor, proposalId, 'reverted', input)
        ),
      decision: (actor, proposalId) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)

          const [latestRevision] = yield* db
            .select()
            .from(proposalRevisions)
            .where(eq(proposalRevisions.proposalId, proposalId))
            .orderBy(desc(proposalRevisions.revisionNumber), desc(proposalRevisions.id))
            .limit(1)

          let visionName: string | undefined
          let measureNames: Record<string, string> | undefined
          let visionOwnerId: string | null = null

          if (proposal.targetType === 'mission' && proposal.targetId !== null) {
            const [vision] = yield* db
              .select({ name: visions.name, ownerId: visions.ownerId })
              .from(visions)
              .where(eq(visions.id, proposal.targetId))
              .limit(1)

            if (vision !== undefined) {
              visionName = vision.name
              visionOwnerId = vision.ownerId
            }

            const measureIds = latestRevision?.payloadJson.mission?.measureIds ?? []

            if (measureIds.length > 0) {
              const rows = yield* db
                .select({ id: visionMeasures.id, name: visionMeasures.name })
                .from(visionMeasures)
                .where(and(eq(visionMeasures.visionId, proposal.targetId), inArray(visionMeasures.id, [...measureIds])))

              measureNames = Object.fromEntries(rows.map(row => [row.id, row.name]))
            }
          }

          const access = yield* workspaceAccess.requireWorkspaceMember(actor, proposal.workspaceId).pipe(
            Effect.catchIf(
              error => error instanceof ForbiddenError,
              () => Effect.succeed({ workspaceRole: undefined })
            )
          )

          const canDecide = proposalActionAuthority({
            actor,
            ...(access.workspaceRole === undefined ? undefined : { workspaceRole: access.workspaceRole }),
            action: 'approve',
            status: proposal.status,
            policyMode: proposal.approvalPolicyJson.mode,
            proposedByActorType: proposal.proposedByActorType,
            proposedByActorId: proposal.proposedByActorId,
            delegatedByUserId: proposal.delegatedByUserId,
            targetType: proposal.targetType,
            nobodyElseCanApprove: yield* nobodyElseCanApprove(db, proposal),
            visionOwnerId
          }).available

          return proposalDecision(
            {
              kind: 'proposal',
              proposal: toProposal(proposal),
              ...(latestRevision === undefined ? undefined : { revision: toRevision(latestRevision) }),
              ...(visionName === undefined ? undefined : { visionName }),
              ...(measureNames === undefined ? undefined : { measureNames }),
              askerWriting: proposal.askerWriting
            },
            {
              ...(actor.actorType === 'human' ? { userId: actor.userId } : undefined),
              canDecide
            }
          )
        }),
      decide: (actor, proposalId, input) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)

          const revisionId =
            input.revisionId ??
            (yield* db
              .select({ id: proposalRevisions.id })
              .from(proposalRevisions)
              .where(eq(proposalRevisions.proposalId, proposalId))
              .orderBy(desc(proposalRevisions.revisionNumber), desc(proposalRevisions.id))
              .limit(1)
              .pipe(Effect.map(([row]) => row?.id)))

          if (revisionId === undefined) return yield* new BadRequestError('This Proposal has no revision to decide')

          const personsDecision: PersonsDecision =
            input.personsWords === undefined ? {} : { personsWords: input.personsWords }

          const proposedMemoryTarget =
            proposal.targetType === 'memory' && proposal.targetId !== null
              ? yield* db
                  .select({ id: memories.id, status: memories.status })
                  .from(memories)
                  .where(and(eq(memories.id, proposal.targetId), eq(memories.workspaceId, proposal.workspaceId)))
                  .limit(1)
                  .pipe(Effect.map(([row]) => (row?.status === 'proposed' ? row.id : undefined)))
              : undefined

          if (input.decision === 'reject') {
            if (proposedMemoryTarget !== undefined) {
              if (Option.isNone(memoryServiceOption)) {
                return yield* new BadRequestError('MemoryService is required to reject a proposed Memory')
              }

              const through = yield* assertActorMayAct(actor, proposal, 'reject', personsDecision)
              yield* requireCurrentRevision(proposalId, revisionId)
              const now = yield* currentDate
              let rejectedApp: ProposalApplicationRow | undefined
              let updatedProposal: ProposalRow | undefined

              yield* memoryServiceOption.value.reject(actor, proposedMemoryTarget, tx =>
                Effect.gen(function* () {
                  const [locked] = yield* tx
                    .select()
                    .from(proposals)
                    .where(eq(proposals.id, proposalId))
                    .for('update')
                    .limit(1)

                  if (!locked) return yield* new NotFoundError('Proposal not found')

                  if (locked.status !== 'proposed' && locked.status !== 'in_review')
                    return yield* new ConflictError('Proposal state changed before the rejection was recorded')

                  rejectedApp = yield* recordApplication(
                    tx,
                    actor,
                    locked,
                    'rejected',
                    {
                      ...personsDecision,
                      revisionId,
                      ...(input.reason === undefined ? undefined : { reason: input.reason })
                    },
                    now,
                    through
                  )

                  const [after] = yield* tx.select().from(proposals).where(eq(proposals.id, proposalId)).limit(1)

                  updatedProposal = after
                })
              )

              if (rejectedApp === undefined || updatedProposal === undefined)
                return yield* new ConflictError('Proposal state changed before the rejection was recorded')

              return {
                proposal: toProposal(updatedProposal),
                decision: 'reject' as const,
                revisionId,
                applicationId: rejectedApp.id,
                ...(rejectedApp.reason === null ? undefined : { reason: rejectedApp.reason })
              }
            }

            const application = yield* service.reject(actor, proposalId, {
              ...personsDecision,
              revisionId,
              ...(input.reason === undefined ? undefined : { reason: input.reason })
            })

            const updated = yield* findProposal(proposalId)

            return {
              proposal: toProposal(updated),
              decision: 'reject' as const,
              revisionId,
              applicationId: application.id,
              ...(application.reason === undefined ? undefined : { reason: application.reason })
            }
          }

          if (proposal.targetType === 'mission') {
            if (proposal.status === 'proposed' || proposal.status === 'in_review') {
              yield* service.approve(actor, proposalId, { ...personsDecision, revisionId })
            }

            const applied = yield* service.applyMission(actor, proposalId, { ...personsDecision, revisionId })
            const updated = yield* findProposal(proposalId)

            return {
              proposal: toProposal(updated),
              decision: 'accept' as const,
              revisionId,
              applicationId: applied.id,
              ...(applied.missionId === undefined ? undefined : { missionId: applied.missionId })
            }
          }

          if (proposal.targetType === 'task') {
            const approved = yield* service.approve(actor, proposalId, {
              ...personsDecision,
              revisionId,
              ...(input.teamId === undefined ? undefined : { teamId: input.teamId })
            })

            return { proposal: approved, decision: 'accept' as const, revisionId }
          }

          if (proposedMemoryTarget !== undefined) {
            if (Option.isNone(memoryServiceOption)) {
              return yield* new BadRequestError('MemoryService is required to accept a proposed Memory')
            }

            const through = yield* assertActorMayAct(
              actor,
              proposal,
              proposal.status === 'approved' ? 'apply' : 'approve',
              personsDecision
            )

            yield* requireCurrentRevision(proposalId, revisionId)
            const now = yield* currentDate
            let appliedApp: ProposalApplicationRow | undefined
            let updatedProposal: ProposalRow | undefined

            yield* memoryServiceOption.value.approve(actor, proposedMemoryTarget, tx =>
              Effect.gen(function* () {
                const [locked] = yield* tx
                  .select()
                  .from(proposals)
                  .where(eq(proposals.id, proposalId))
                  .for('update')
                  .limit(1)

                if (!locked) return yield* new NotFoundError('Proposal not found')

                if (locked.status !== 'proposed' && locked.status !== 'in_review' && locked.status !== 'approved')
                  return yield* new ConflictError('Proposal state changed before acceptance was recorded')

                let ready = locked

                if (locked.status === 'proposed' || locked.status === 'in_review') {
                  const [approved] = yield* tx
                    .update(proposals)
                    .set({ status: 'approved', updatedAt: now })
                    .where(
                      and(
                        eq(proposals.id, locked.id),
                        eq(proposals.updatedAt, locked.updatedAt),
                        inArray(proposals.status, ['proposed', 'in_review'])
                      )
                    )
                    .returning()

                  if (!approved) return yield* new ConflictError('Proposal state changed before approval was recorded')

                  yield* resolveDecision(locked.id)
                  yield* recordAuditEvent(tx, {
                    ...auditedDecision(actor, locked, through),
                    workspaceId: locked.workspaceId,
                    action: 'proposal_approved',
                    entityType: 'proposal',
                    entityId: locked.id
                  })

                  ready = approved
                }

                appliedApp = yield* recordApplication(
                  tx,
                  actor,
                  ready,
                  'applied',
                  { ...personsDecision, revisionId },
                  now,
                  through
                )

                const [after] = yield* tx.select().from(proposals).where(eq(proposals.id, proposalId)).limit(1)

                updatedProposal = after
              })
            )

            if (appliedApp === undefined || updatedProposal === undefined)
              return yield* new ConflictError('Proposal state changed before acceptance was recorded')

            return {
              proposal: toProposal(updatedProposal),
              decision: 'accept' as const,
              revisionId,
              applicationId: appliedApp.id
            }
          }

          if (proposal.status === 'proposed' || proposal.status === 'in_review') {
            yield* service.approve(actor, proposalId, { ...personsDecision, revisionId })
          }

          const applied = yield* service.apply(actor, proposalId, { ...personsDecision, revisionId })
          const updated = yield* findProposal(proposalId)

          return {
            proposal: toProposal(updated),
            decision: 'accept' as const,
            revisionId,
            applicationId: applied.id
          }
        }),
      messages: (proposalId, page = {}) =>
        Effect.gen(function* () {
          const proposal = yield* findProposal(proposalId)
          const limit = page.limit ?? defaultMessagePageSize
          const after = page.cursor === undefined ? undefined : decodeProposalMessageCursor(page.cursor)

          if (page.cursor !== undefined && after === undefined)
            return yield* new BadRequestError('The cursor is not one a page of messages returned')

          const rows = yield* db
            .select()
            .from(proposalComments)
            .where(
              and(
                eq(proposalComments.proposalId, proposalId),
                after === undefined
                  ? undefined
                  : sql`(${commentCreatedAtMillis}, ${proposalComments.id}) > (${after.createdAt}, ${after.id})`
              )
            )
            .orderBy(asc(commentCreatedAtMillis), asc(proposalComments.id))
            .limit(limit + 1)

          const items = rows.slice(0, limit)
          const last = rows.length > limit ? items.at(-1) : undefined

          return {
            items: items.map(row => toMessage(proposal, row)),
            ...(last === undefined
              ? undefined
              : { nextCursor: encodeProposalMessageCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) })
          }
        }),
      reply: (actor, proposalId, input) =>
        Effect.gen(function* () {
          if (actor.actorType !== 'human')
            return yield* new ForbiddenError("Only a person may reply in a Proposal's conversation")

          const proposal = yield* findProposal(proposalId)
          yield* requireProposalAccess(actor, proposal)

          if (proposal.status !== 'proposed' && proposal.status !== 'in_review')
            return yield* new ConflictError('The Proposal is decided, so its conversation is closed')

          yield* assertActorMayAct(actor, proposal, 'approve', {})

          if (input.revisionId !== undefined) yield* findRevision(proposalId, input.revisionId)
          const now = yield* currentDate

          const result = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [locked] = yield* tx
                .select()
                .from(proposals)
                .where(eq(proposals.id, proposalId))
                .for('update')
                .limit(1)

              if (!locked) return yield* new NotFoundError('Proposal not found')

              if (locked.status !== 'proposed' && locked.status !== 'in_review')
                return yield* new ConflictError('The Proposal is decided, so its conversation is closed')

              const [inserted] = yield* tx
                .insert(proposalComments)
                .values({
                  id: createId(),
                  proposalId,
                  revisionId: input.revisionId ?? null,
                  body: input.words,
                  anchorJson: null,
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  delegatedByUserId: delegatedByUserId(actor),
                  createdAt: now
                })
                .returning()

              if (!inserted) return yield* Effect.die(new Error('ProposalComment insert did not return a row'))

              yield* recordAuditEvent(tx, {
                actor,
                workspaceId: locked.workspaceId,
                action: 'proposal_commented',
                entityType: 'proposal',
                entityId: locked.id,
                metadata: {
                  commentId: inserted.id,
                  ...(input.revisionId === undefined ? undefined : { revisionId: input.revisionId })
                }
              })

              yield* announceDecisionMessageIn(
                tx,
                { ref: 'proposal', id: locked.id },
                { workspaceId: locked.workspaceId, teamId: locked.teamId },
                inserted.id
              )

              if (locked.pmVisionId !== null && locked.proposedByActorId.startsWith('run:')) {
                const authorRunId = locked.proposedByActorId.slice('run:'.length)

                const [authorRun] = yield* tx
                  .select()
                  .from(runs)
                  .where(and(eq(runs.id, authorRunId), eq(runs.workspaceId, locked.workspaceId)))
                  .limit(1)

                if (authorRun !== undefined) {
                  yield* proposalRepliedIn(
                    tx,
                    authorRun,
                    { id: locked.id, title: locked.title, visionId: locked.pmVisionId, at: now },
                    { commentId: inserted.id, words: input.words, userId: actor.userId }
                  ).pipe(Effect.provideService(Notifications, notifications))
                }
              }

              return { proposal: locked, comment: inserted }
            })
          )

          return toMessage(result.proposal, result.comment)
        })
    })

    return service
  })
)
