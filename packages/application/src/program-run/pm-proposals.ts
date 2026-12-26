import type { MissionProposalDiff, ProposalRenderedDiff, ProposalRiskSummary } from '@kitman/core'
import { createId } from '@kitman/core'
import { currentDate, parseDate } from '@kitman/core/time'
import {
  auditEvents,
  members,
  missions,
  proposalComments,
  proposalRevisions,
  proposals,
  teams,
  visionMeasures,
  visionMeasureValues,
  visionMembers,
  visions
} from '@kitman/db'
import { readableMission, readableTeam } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { deliveryOwnerOf } from '../notifications'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

/** A PM Run may revise or withdraw only a Proposal its own Vision's PM filed. */
export class NotYourProposal extends ApplicationError {
  constructor(proposalId: string) {
    super('NotYourProposal', `Proposal ${proposalId} was not filed by this Vision's PM`)
  }
}

export type GroundsMeasure = {
  readonly id: string
  readonly name: string
  readonly unit: string
  readonly direction: 'up' | 'down'
  readonly target: number
  readonly baseline?: number
  readonly values: readonly { readonly value: number; readonly at: string }[]
}

export type ProposalGrounds = {
  readonly vision: { readonly id: string; readonly name: string; readonly status: string }
  readonly measures: readonly GroundsMeasure[]
  readonly missions: readonly {
    readonly id: string
    readonly name: string
    readonly status: string
    readonly promise?: string
  }[]
  readonly proposals: readonly {
    readonly proposalId: string
    readonly revision: number
    readonly status: string
    readonly ours: boolean
    readonly mission: MissionProposalDiff
  }[]
  readonly teams: readonly { readonly id: string; readonly name: string }[]
  readonly since?: string
  readonly at: string
}

export type ProposedMission = { readonly proposalId: string; readonly revision: number; readonly revised: boolean }

export interface PmProposalsStore {
  /**
   * Reads what the Vision's PM shapes from, `at` when it read; `since` is the read of the last shape its PM recorded.
   * Only the Vision's current PM Run may.
   */
  readonly proposalGrounds: (
    lease: ProgramLease,
    read: { readonly visionId: string }
  ) => Effect.Effect<ProposalGrounds, Error>
  /** Records a finished shape of the active Vision, read `at`, as the `since` of its next. */
  readonly recordProposalRound: (
    lease: ProgramLease,
    round: { readonly visionId: string; readonly at: string }
  ) => Effect.Effect<{ readonly recorded: boolean }, Error>
  /** Files a mission Proposal by the Vision's PM, or revises the open one its PM filed with the same name. */
  readonly proposeMission: (
    lease: ProgramLease,
    proposed: { readonly visionId: string; readonly mission: MissionProposalDiff }
  ) => Effect.Effect<ProposedMission, Error>
  /** Revises an open mission Proposal its Vision's PM filed, whichever PM Run filed it; NotYourProposal otherwise. */
  readonly reviseMissionProposal: (
    lease: ProgramLease,
    revised: { readonly visionId: string; readonly proposalId: string; readonly mission: MissionProposalDiff }
  ) => Effect.Effect<ProposedMission, Error>
  /** Withdraws an open mission Proposal its Vision's PM filed, with the reason; NotYourProposal otherwise. */
  readonly withdrawMissionProposal: (
    lease: ProgramLease,
    withdrawn: { readonly visionId: string; readonly proposalId: string; readonly reason: string }
  ) => Effect.Effect<{ readonly proposalId: string; readonly withdrawn: boolean }, Error>
}

const openStatuses = ['proposed', 'in_review'] as const

/** How many of each measure's newest values a shape reads. */
const recentValues = 5

const notThePm = (visionId: string) =>
  new ApplicationError('not_the_pm', `Only the current PM Run of Vision ${visionId} may shape it`)

/** Locks the Vision and checks the leased Run is its current PM Run. */
const requireVisionPm = (tx: Transaction, lease: ProgramLease, visionId: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    const [vision] = yield* tx
      .select({
        id: visions.id,
        name: visions.name,
        status: visions.status,
        pmRunId: visions.pmRunId,
        pmProposedAt: visions.pmProposedAt
      })
      .from(visions)
      .where(and(eq(visions.id, visionId), eq(visions.workspaceId, run.workspaceId)))
      .for('no key update')
      .limit(1)

    if (vision?.pmRunId !== run.id) return yield* notThePm(visionId)

    return { run, vision }
  })

/** As requireVisionPm, but refuses a Run that is another Vision's current PM with NotYourProposal. */
const requirePmOfProposal = (tx: Transaction, lease: ProgramLease, visionId: string, proposalId: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    const [drives] = yield* tx
      .select({ visionId: visions.id })
      .from(visions)
      .where(and(eq(visions.pmRunId, run.id), eq(visions.workspaceId, run.workspaceId)))
      .limit(1)

    if (drives !== undefined && drives.visionId !== visionId) return yield* new NotYourProposal(proposalId)

    return yield* requireVisionPm(tx, lease, visionId)
  })

type PmRun = Effect.Success<ReturnType<typeof requireVisionPm>>['run']

/** Who a PM's Proposal and its revisions are recorded as: its Run, acting for the Run's Delivery Owner. */
const authorOf = (run: PmRun) => ({
  actorType: 'delegated_agent',
  actorId: `run:${run.id}`,
  delegatedByUserId: deliveryOwnerOf(run) ?? null
})

/** Who decides a mission Proposal of the Vision: its owner and the Workspace's admins, of the members who can see it. */
const decidersOf = (tx: Transaction, workspaceId: string, visionId: string) =>
  Effect.gen(function* () {
    const [vision] = yield* tx
      .select({ ownerId: visions.ownerId, visibility: visions.visibility })
      .from(visions)
      .where(eq(visions.id, visionId))
      .limit(1)

    const readers =
      vision?.visibility === 'private'
        ? new Set(
            (yield* tx
              .select({ userId: visionMembers.userId })
              .from(visionMembers)
              .where(eq(visionMembers.visionId, visionId))).map(reader => reader.userId)
          )
        : undefined

    const people = yield* tx
      .select({ userId: members.userId, role: members.role })
      .from(members)
      .where(eq(members.organizationId, workspaceId))

    return people
      .filter(
        person =>
          (readers === undefined || readers.has(person.userId)) &&
          (person.role === 'owner' || person.role === 'admin' || person.userId === vision?.ownerId)
      )
      .map(person => UserId.make(person.userId))
  })

const audited = (
  tx: Transaction,
  run: PmRun,
  action: 'proposal_proposed' | 'proposal_amended' | 'proposal_withdrawn',
  proposalId: string,
  metadata: Readonly<Record<string, string | number>>
) => {
  const author = authorOf(run)

  return tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: run.workspaceId,
    actorType: author.actorType,
    actorId: author.actorId,
    delegatedByUserId: author.delegatedByUserId,
    action,
    entityType: 'proposal',
    entityId: proposalId,
    metadataJson: metadata
  })
}

/** Refuses a Mission whose measures are not the Vision's, or whose Team the Run's Delivery Owner cannot read. */
const requireDiffInVision = (tx: Transaction, run: PmRun, visionId: string, mission: MissionProposalDiff) =>
  Effect.gen(function* () {
    const measures = yield* tx
      .select({ id: visionMeasures.id })
      .from(visionMeasures)
      .where(eq(visionMeasures.visionId, visionId))

    const own = new Set(measures.map(measure => measure.id))

    if (mission.measureIds.length === 0 || mission.measureIds.some(measureId => !own.has(measureId)))
      return yield* new ApplicationError('invalid_mission', "A PM's mission Proposal serves the Vision's own measures")

    const [team] = yield* tx
      .select({ id: teams.id })
      .from(teams)
      .where(
        and(
          eq(teams.id, mission.teamId),
          eq(teams.organizationId, run.workspaceId),
          readableTeam(teams.id, { person: deliveryOwnerOf(run) })
        )
      )
      .limit(1)

    if (team === undefined) return yield* new ApplicationError('invalid_mission', `Team ${mission.teamId} not found`)
  })

const renderedDiffOf = (visionId: string, mission: MissionProposalDiff): ProposalRenderedDiff => ({
  format: 'summary',
  title: mission.name,
  summary: mission.promise,
  sections: [],
  refs: [{ kind: 'vision', id: visionId }]
})

const riskSummary: ProposalRiskSummary = {
  level: 'low',
  summary: 'Proposes a Mission; only a person accepts it.',
  reasons: []
}

const addRevision = (
  tx: Transaction,
  run: PmRun,
  visionId: string,
  proposalId: string,
  revisionNumber: number,
  mission: MissionProposalDiff,
  at: Date,
  id: string = createId()
) => {
  const author = authorOf(run)

  return tx.insert(proposalRevisions).values({
    id,
    proposalId,
    revisionNumber,
    payloadJson: { mission },
    renderedDiffJson: renderedDiffOf(visionId, mission),
    riskSummaryJson: riskSummary,
    createdByActorType: author.actorType,
    createdByActorId: author.actorId,
    createdAt: at
  })
}

/** The open mission Proposals of the Vision, each with its latest revision. */
const openProposals = (tx: Transaction, visionId: string) =>
  tx
    .select({
      proposalId: proposals.id,
      status: proposals.status,
      pmVisionId: proposals.pmVisionId,
      revision: proposalRevisions.revisionNumber,
      payload: proposalRevisions.payloadJson
    })
    .from(proposals)
    .innerJoin(proposalRevisions, eq(proposalRevisions.proposalId, proposals.id))
    .where(
      and(
        eq(proposals.targetType, 'mission'),
        eq(proposals.targetId, visionId),
        inArray(proposals.status, [...openStatuses]),
        sql`${proposalRevisions.revisionNumber} = (SELECT max(r.revision_number) FROM proposal_revisions r WHERE r.proposal_id = ${proposals.id})`
      )
    )
    .orderBy(proposals.createdAt, proposals.id)

/** Revises an open Proposal its Vision's PM filed, refusing any other with NotYourProposal. */
const reviseIn = (tx: Transaction, run: PmRun, visionId: string, proposalId: string, mission: MissionProposalDiff) =>
  Effect.gen(function* () {
    const proposal = yield* ownProposal(tx, run, visionId, proposalId)
    const at = yield* currentDate

    const [latest] = yield* tx
      .select({ revision: sql<number>`max(${proposalRevisions.revisionNumber})`.mapWith(Number) })
      .from(proposalRevisions)
      .where(eq(proposalRevisions.proposalId, proposal.id))

    const revision = (latest?.revision ?? 0) + 1
    const revisionId = createId()

    yield* tx
      .update(proposals)
      .set({
        title: mission.name,
        summary: mission.promise,
        teamId: mission.teamId,
        status: 'in_review',
        updatedAt: at
      })
      .where(eq(proposals.id, proposal.id))
    yield* addRevision(tx, run, visionId, proposal.id, revision, mission, at, revisionId)
    yield* audited(tx, run, 'proposal_amended', proposal.id, { revisionId, revisionNumber: revision })

    return { proposalId: proposal.id, revision, revised: true }
  })

/** Locks an open mission Proposal of the Vision its PM filed; NotYourProposal for any other. */
const ownProposal = (tx: Transaction, run: PmRun, visionId: string, proposalId: string) =>
  Effect.gen(function* () {
    const [proposal] = yield* tx
      .select({ id: proposals.id, status: proposals.status })
      .from(proposals)
      .where(
        and(
          eq(proposals.id, proposalId),
          eq(proposals.workspaceId, run.workspaceId),
          eq(proposals.targetType, 'mission'),
          eq(proposals.targetId, visionId),
          eq(proposals.pmVisionId, visionId)
        )
      )
      .for('update')
      .limit(1)

    if (proposal === undefined) return yield* new NotYourProposal(proposalId)

    if (!openStatuses.some(status => status === proposal.status))
      return yield* new ApplicationError('proposal_not_open', `Proposal ${proposalId} is ${proposal.status}`)

    return proposal
  })

/** The Vision's measures, each with its newest values, newest first. */
export const measuresOf = (tx: Transaction, visionId: string) =>
  Effect.gen(function* () {
    const measureRows = yield* tx
      .select()
      .from(visionMeasures)
      .where(eq(visionMeasures.visionId, visionId))
      .orderBy(visionMeasures.createdAt, visionMeasures.id)

    const measures: GroundsMeasure[] = []

    for (const measure of measureRows) {
      const values = yield* tx
        .select({ value: visionMeasureValues.value, at: visionMeasureValues.at })
        .from(visionMeasureValues)
        .where(eq(visionMeasureValues.measureId, measure.id))
        .orderBy(desc(visionMeasureValues.at), desc(visionMeasureValues.recordedAt), desc(visionMeasureValues.sequence))
        .limit(recentValues)

      measures.push({
        id: measure.id,
        name: measure.name,
        unit: measure.unit,
        direction: measure.direction,
        target: measure.target,
        ...(measure.baseline === null ? undefined : { baseline: measure.baseline }),
        values: values.map(value => ({ value: value.value, at: value.at.toISOString() }))
      })
    }

    return measures
  })

/** The open mission Proposals of the Vision; `ours` when its PM filed one. */
export const openMissionProposals = (tx: Transaction, visionId: string) =>
  Effect.map(openProposals(tx, visionId), open =>
    open.flatMap(row =>
      row.payload.mission === undefined
        ? []
        : [
            {
              proposalId: row.proposalId,
              revision: row.revision,
              status: row.status,
              ours: row.pmVisionId === visionId,
              mission: row.payload.mission
            }
          ]
    )
  )

export const pmProposalsStore = ({ db, noticed }: StoreContext): PmProposalsStore => ({
  proposalGrounds: (lease, { visionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run, vision } = yield* requireVisionPm(tx, lease, visionId)
        const person = deliveryOwnerOf(run)
        const at = yield* currentDate

        const measures = yield* measuresOf(tx, visionId)

        const missionRows = yield* tx
          .select({
            id: missions.id,
            name: missions.name,
            status: missions.status,
            payload: proposalRevisions.payloadJson
          })
          .from(missions)
          .leftJoin(
            proposalRevisions,
            and(
              eq(proposalRevisions.proposalId, missions.proposalId),
              eq(proposalRevisions.revisionNumber, missions.proposalRevision)
            )
          )
          .where(and(eq(missions.visionId, visionId), readableMission(missions.id, { person })))
          .orderBy(missions.createdAt, missions.id)

        const open = yield* openMissionProposals(tx, visionId)

        const readableTeams = yield* tx
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(and(eq(teams.organizationId, run.workspaceId), readableTeam(teams.id, { person })))
          .orderBy(teams.name, teams.id)

        return {
          vision: { id: vision.id, name: vision.name, status: vision.status },
          measures,
          missions: missionRows.map(row => ({
            id: row.id,
            name: row.name,
            status: row.status,
            ...(row.payload?.mission === undefined ? undefined : { promise: row.payload.mission.promise })
          })),
          proposals: open,
          teams: readableTeams,
          ...(vision.pmProposedAt === null ? undefined : { since: vision.pmProposedAt.toISOString() }),
          at: at.toISOString()
        }
      })
    ),
  recordProposalRound: (lease, { visionId, at }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { vision } = yield* requireVisionPm(tx, lease, visionId)
        const read = parseDate(at)

        if (read === undefined || read > (yield* currentDate))
          return yield* new ApplicationError('invalid_round', `${at} is not when a proposal round read its grounds`)

        const recorded = vision.status === 'active' && (vision.pmProposedAt === null || vision.pmProposedAt < read)

        if (recorded) yield* tx.update(visions).set({ pmProposedAt: read }).where(eq(visions.id, visionId))

        return { recorded }
      })
    ),
  proposeMission: (lease, { visionId, mission }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireVisionPm(tx, lease, visionId)

        yield* requireDiffInVision(tx, run, visionId, mission)

        const named = (yield* openProposals(tx, visionId)).find(
          row => row.pmVisionId === visionId && row.payload.mission?.name === mission.name
        )

        if (named !== undefined) return yield* reviseIn(tx, run, visionId, named.proposalId, mission)

        const at = yield* currentDate
        const author = authorOf(run)
        const proposalId = createId()

        yield* tx.insert(proposals).values({
          id: proposalId,
          workspaceId: run.workspaceId,
          teamId: mission.teamId,
          targetType: 'mission',
          targetId: visionId,
          title: mission.name,
          summary: mission.promise,
          status: 'proposed',
          riskLevel: 'low',
          approvalPolicyJson: {
            mode: 'require_workspace_owner_or_admin',
            autonomousAgentApprovalAllowed: false,
            deniedViolationCodes: ['autonomous_self_approval']
          },
          proposedByActorType: author.actorType,
          proposedByActorId: author.actorId,
          delegatedByUserId: author.delegatedByUserId,
          pmVisionId: visionId,
          createdAt: at,
          updatedAt: at
        })
        yield* addRevision(tx, run, visionId, proposalId, 1, mission, at)
        yield* audited(tx, run, 'proposal_proposed', proposalId, { targetType: 'mission', targetId: visionId })

        const deciders = yield* decidersOf(tx, run.workspaceId, visionId)

        yield* noticed(
          Effect.flatMap(Notifications, notifications =>
            notifications.notify({
              workspaceId: run.workspaceId,
              subject: { kind: 'proposal', id: proposalId },
              kind: 'proposal_waiting',
              deciders,
              cause: 'proposed',
              payload: { proposalTitle: mission.name },
              actor: {
                type: 'agent',
                id: author.actorId,
                ...(author.delegatedByUserId === null ? undefined : { onBehalfOf: author.delegatedByUserId })
              }
            })
          )
        )

        return { proposalId, revision: 1, revised: false }
      })
    ),
  reviseMissionProposal: (lease, { visionId, proposalId, mission }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requirePmOfProposal(tx, lease, visionId, proposalId)

        yield* requireDiffInVision(tx, run, visionId, mission)

        return yield* reviseIn(tx, run, visionId, proposalId, mission)
      })
    ),
  withdrawMissionProposal: (lease, { visionId, proposalId, reason }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requirePmOfProposal(tx, lease, visionId, proposalId)
        const proposal = yield* ownProposal(tx, run, visionId, proposalId)
        const at = yield* currentDate
        const author = authorOf(run)

        yield* tx.update(proposals).set({ status: 'canceled', updatedAt: at }).where(eq(proposals.id, proposal.id))
        yield* tx.insert(proposalComments).values({
          id: createId(),
          proposalId: proposal.id,
          body: `Withdrawn: ${reason}`,
          actorType: author.actorType,
          actorId: author.actorId,
          delegatedByUserId: author.delegatedByUserId,
          createdAt: at
        })
        yield* audited(tx, run, 'proposal_withdrawn', proposal.id, { reason })
        yield* noticed(
          Effect.flatMap(Notifications, notifications =>
            notifications.resolve({ subject: { kind: 'proposal', id: proposal.id }, kinds: ['proposal_waiting'] })
          )
        )

        return { proposalId: proposal.id, withdrawn: true }
      })
    )
})
