import { createId, type MissionProposalDiff } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import {
  events,
  members,
  missionMembers,
  missions,
  organizations,
  proposals,
  teams,
  users,
  visionMeasures,
  visionMembers,
  visions
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, VisionCommands, VisionMeasures } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { ProposalService, ProposalServiceLive } from './proposal.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = DbLive.pipe(Layer.provide(client))

/** The actor's Workspace role, read from `members` as the real access service does. */
const access = Layer.effect(
  WorkspaceAccessService,
  Effect.map(Db, db =>
    WorkspaceAccessService.of({
      requireWorkspaceMember: (actor, workspaceId) =>
        Effect.gen(function* () {
          if (actor.actorType === 'agent') return {}
          const userId = actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId

          const [member] = yield* db
            .select({ role: members.role })
            .from(members)
            .where(and(eq(members.organizationId, workspaceId), eq(members.userId, userId)))
            .limit(1)

          if (!member) return yield* new ForbiddenError('Not a Workspace member')

          return { workspaceRole: member.role }
        }).pipe(Effect.orDie)
    })
  )
).pipe(Layer.provide(database))

const service = ProposalServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      database,
      access,
      NotificationsPgLive.pipe(Layer.provide(client)),
      // SAFETY: test double; mission Proposals file no Task.
      Layer.succeed(TaskCommands, TaskCommands.of({} as never))
    )
  )
)

const runtime = ManagedRuntime.make(Layer.mergeAll(database, service, TasksLive.pipe(Layer.provide(client))))

const run = <A, E>(effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>) =>
  Effect.promise(() => runtime.runPromise(effect))

const person = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

/** A Workspace with a Vision owned by a member, an admin, another member, a Team and one Vision measure. */
const workspace = (visibility: 'workspace' | 'private' = 'workspace') =>
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceId = `mission-proposals-${createId()}`
    const now = toDate('2026-12-10T12:00:00.000Z')
    const owner = `${workspaceId}-owner`
    const admin = `${workspaceId}-admin`
    const member = `${workspaceId}-member`
    const teamId = `${workspaceId}-team`
    const visionId = `${workspaceId}-vision`
    const measureId = `${workspaceId}-measure`

    yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
    yield* db.insert(users).values([owner, admin, member].map(id => ({ id, name: id, email: `${id}@example.com` })))
    yield* db.insert(members).values([
      { id: `${owner}-m`, organizationId: workspaceId, userId: owner, role: 'member', createdAt: now },
      { id: `${admin}-m`, organizationId: workspaceId, userId: admin, role: 'admin', createdAt: now },
      { id: `${member}-m`, organizationId: workspaceId, userId: member, role: 'member', createdAt: now }
    ])
    yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now })
    yield* db
      .insert(visions)
      .values({ id: visionId, workspaceId, name: 'Growth', ownerId: owner, status: 'active', visibility })

    if (visibility === 'private')
      yield* db.insert(visionMembers).values([
        { visionId, userId: owner },
        { visionId, userId: admin }
      ])

    yield* db.insert(visionMeasures).values({
      id: measureId,
      visionId,
      name: 'Open bugs',
      unit: 'bugs',
      direction: 'down',
      target: 3,
      source: 'recorded'
    })

    const diff: MissionProposalDiff = {
      name: 'Faster triage',
      promise: 'Every new bug is triaged within a day.',
      scope: { in: ['Triage rules', 'Inbox ordering'], out: ['Support tooling'] },
      rationale: 'Open bugs falls when triage is quick.',
      measureIds: [measureId],
      rank: 1,
      teamId,
      targetDate: '2027-01-31'
    }

    return { workspaceId, owner, admin, member, teamId, visionId, measureId, diff }
  })

const latestRevisionId = (proposalId: string) =>
  Effect.gen(function* () {
    const detail = yield* (yield* ProposalService).get(proposalId)

    return detail.revisions[0]?.id ?? ''
  })

const missionsOf = (proposalId: string) =>
  Effect.gen(function* () {
    return yield* (yield* Db).select().from(missions).where(eq(missions.proposalId, proposalId))
  })

const acceptedEventsOf = (workspaceId: string) =>
  Effect.gen(function* () {
    return yield* (yield* Db)
      .select({ payload: events.payloadJson, subject: events.subjectJson, correlation: events.correlationJson })
      .from(events)
      .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, 'vision.mission_accepted')))
  })

contract('mission Proposals on PostgreSQL', () => {
  it.live('applies an accepted mission Proposal into one planned Mission under the Vision, recording the Event', () =>
    run(
      Effect.gen(function* () {
        const { workspaceId, owner, member, visionId, teamId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)
        yield* proposalService.approve(person(owner), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
        const revisionId = yield* latestRevisionId(proposal.id)
        const applied = yield* proposalService.apply(person(owner), proposal.id, { revisionId })

        const created = yield* missionsOf(proposal.id)
        expect(created).toHaveLength(1)
        expect(created[0]).toMatchObject({
          id: applied.missionId,
          workspaceId,
          visionId,
          name: diff.name,
          promise: diff.promise,
          description: null,
          status: 'planned',
          leadId: owner,
          targetDate: diff.targetDate,
          visibility: 'workspace',
          proposalId: proposal.id,
          proposalRevision: 1
        })

        const after = yield* proposalService.get(proposal.id)
        expect(after.proposal).toMatchObject({ status: 'applied', missionId: applied.missionId })

        expect(yield* acceptedEventsOf(workspaceId)).toEqual([
          {
            payload: { visionId, missionId: applied.missionId, proposalId: proposal.id, revision: 1, teamId },
            subject: { kind: 'vision', id: visionId },
            correlation: { visionId, missionId: applied.missionId }
          }
        ])
      })
    )
  )

  it.live('records open_bugs and released_tasks when a mission Proposal is accepted into an empty active Vision', () =>
    run(
      Effect.gen(function* () {
        const { workspaceId, owner, member, diff } = yield* workspace()
        const visions = yield* VisionCommands
        const measures = yield* VisionMeasures
        const proposalService = yield* ProposalService
        const actor = { type: 'human', id: UserId.make(owner) } as const
        const vision = yield* visions.create({ workspaceId, name: 'Quality', actor })
        const inVision = { workspaceId, visionId: vision.id }

        const added = yield* Effect.forEach(['open_bugs', 'released_tasks'] as const, source =>
          measures.add({ ...inVision, actor, name: source, target: 1, source })
        )

        yield* visions.update({ ...inVision, actor, status: 'active' })

        const proposal = yield* proposalService.proposeMission(person(member), vision.id, {
          ...diff,
          measureIds: added.map(measure => measure.id)
        })

        const revisionId = yield* latestRevisionId(proposal.id)

        yield* proposalService.approve(person(owner), proposal.id, { revisionId })
        yield* proposalService.applyMission(person(owner), proposal.id, { revisionId })

        const { items } = yield* measures.list(inVision)

        expect(
          Object.fromEntries(items.map(measure => [measure.source, measure.values.map(({ value }) => value)]))
        ).toEqual({ open_bugs: [0], released_tasks: [0] })
      })
    )
  )

  it.live("reads the applied Mission's scope, rationale and Team from the accepted revision exactly as proposed", () =>
    run(
      Effect.gen(function* () {
        const { owner, member, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService
        const agent: ActorContext = { actorType: 'agent', actorId: 'pm', agentId: 'pm' }

        const proposal = yield* proposalService.proposeMission(agent, visionId, { ...diff, rank: 2 })
        const amended = { ...diff, scope: { in: ['Triage rules'], out: ['Support tooling', 'Billing'] } }
        yield* proposalService.amend(person(member), proposal.id, {
          payload: { mission: amended },
          renderedDiff: { format: 'summary', title: diff.name, summary: diff.promise, sections: [], refs: [] },
          riskSummary: { level: 'medium', summary: 'Creates a Mission.', reasons: [] }
        })
        yield* proposalService.approve(person(owner), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })

        const applied = yield* proposalService.apply(person(owner), proposal.id, {
          revisionId: yield* latestRevisionId(proposal.id)
        })

        const [mission] = yield* missionsOf(proposal.id)

        expect(mission).toMatchObject({ id: applied.missionId, description: null, proposalRevision: 2 })

        const read = yield* proposalService.get(proposal.id, { revision: mission?.proposalRevision ?? 0 })
        expect(read.revisions).toHaveLength(1)
        const accepted = read.revisions[0]?.payload.mission
        expect(accepted?.scope).toEqual({ in: ['Triage rules'], out: ['Support tooling', 'Billing'] })
        expect(accepted?.rationale).toBe(diff.rationale)
        expect(accepted?.teamId).toBe(diff.teamId)
        expect(accepted?.measureIds).toEqual(diff.measureIds)
      })
    )
  )

  it.live('returns the recorded Mission when the apply is replayed, creating and recording nothing more', () =>
    run(
      Effect.gen(function* () {
        const { workspaceId, admin, member, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)
        yield* proposalService.approve(person(admin), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
        const revisionId = yield* latestRevisionId(proposal.id)

        const [first, second] = yield* Effect.all(
          [
            proposalService.apply(person(admin), proposal.id, { revisionId }),
            proposalService.apply(person(admin), proposal.id, { revisionId })
          ],
          { concurrency: 2 }
        )

        const third = yield* proposalService.apply(person(admin), proposal.id, { revisionId })

        expect(second.missionId).toBe(first.missionId)
        expect(third.missionId).toBe(first.missionId)
        expect(third.id).toBe(first.id)
        expect(yield* missionsOf(proposal.id)).toHaveLength(1)
        expect(yield* acceptedEventsOf(workspaceId)).toHaveLength(1)
      })
    )
  )

  it.live('makes the person who approved the lead when a Workspace admin applies it', () =>
    run(
      Effect.gen(function* () {
        const { owner, admin, member, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)
        yield* proposalService.approve(person(owner), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
        const revisionId = yield* latestRevisionId(proposal.id)

        yield* proposalService.applyMission(person(admin), proposal.id, { revisionId })

        const [mission] = yield* missionsOf(proposal.id)
        expect(mission?.leadId).toBe(owner)
      })
    )
  )

  it.live('refuses at propose time a target date that is not in the calendar', () =>
    run(
      Effect.gen(function* () {
        const { member, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        yield* Effect.flip(
          proposalService.proposeMission(person(member), visionId, { ...diff, targetDate: '2027-13-45' })
        )
      })
    )
  )

  it.live('refuses through the apply route a Proposal that is not for a Mission', () =>
    run(
      Effect.gen(function* () {
        const { workspaceId, admin, teamId } = yield* workspace()
        const proposalId = `${workspaceId}-memory-proposal`
        const now = toDate('2026-12-10T12:00:00.000Z')

        yield* (yield* Db).insert(proposals).values({
          id: proposalId,
          workspaceId,
          teamId,
          targetType: 'memory',
          title: 'Remember',
          summary: 'Remember this.',
          status: 'approved',
          riskLevel: 'low',
          approvalPolicyJson: {
            mode: 'require_workspace_owner_or_admin',
            autonomousAgentApprovalAllowed: false,
            deniedViolationCodes: []
          },
          proposedByActorType: 'human',
          proposedByActorId: admin,
          createdAt: now,
          updatedAt: now
        })

        const refused = yield* Effect.flip(
          (yield* ProposalService).applyMission(person(admin), proposalId, { revisionId: 'unused' })
        )

        expect(refused.message).toBe('Only a mission Proposal is applied through this route')
      })
    )
  )

  it.live('refuses acceptance by an agent, by a member who neither owns the Vision nor administers', () =>
    run(
      Effect.gen(function* () {
        const { owner, member, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService
        const agent: ActorContext = { actorType: 'agent', actorId: 'pm', agentId: 'pm' }

        const delegated: ActorContext = {
          actorType: 'delegated_agent',
          actorId: 'run:pm',
          delegatedByUserId: owner,
          toolName: 'loop'
        }

        const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)

        for (const actor of [agent, delegated, person(member)])
          expect(
            (yield* Effect.flip(
              proposalService.approve(actor, proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
            )).message
          ).toMatch(/Only a person|owner or a Workspace admin/)

        yield* proposalService.approve(person(owner), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
        const revisionId = yield* latestRevisionId(proposal.id)

        for (const actor of [delegated, person(member)])
          yield* Effect.flip(proposalService.apply(actor, proposal.id, { revisionId }))

        expect(yield* missionsOf(proposal.id)).toHaveLength(0)
      })
    )
  )

  it.live('ignores an auto-approval policy a mission Proposal asks for, so nobody but its deciders accepts it', () =>
    run(
      Effect.gen(function* () {
        const { workspaceId, member, visionId, teamId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        const proposal = yield* proposalService.propose(person(member), {
          workspaceId,
          teamId,
          target: { type: 'mission', id: visionId },
          title: diff.name,
          summary: diff.promise,
          riskLevel: 'low',
          approvalPolicy: {
            mode: 'auto_approve_low_risk',
            autonomousAgentApprovalAllowed: false,
            deniedViolationCodes: []
          },
          payload: { mission: diff },
          renderedDiff: { format: 'summary', title: diff.name, summary: diff.promise, sections: [], refs: [] },
          riskSummary: { level: 'low', summary: 'Creates a Mission.', reasons: [] }
        })

        expect(proposal.status).toBe('proposed')
        expect(proposal.approvalPolicy.mode).toBe('require_workspace_owner_or_admin')
        yield* Effect.flip(
          proposalService.approve(person(member), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
        )
        expect((yield* proposalService.get(proposal.id)).proposal.status).toBe('proposed')
        expect(yield* missionsOf(proposal.id)).toHaveLength(0)
      })
    )
  )

  it.live('creates nothing when the owner rejects a mission Proposal', () =>
    run(
      Effect.gen(function* () {
        const { workspaceId, owner, member, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)
        yield* proposalService.reject(person(owner), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })

        expect((yield* proposalService.get(proposal.id)).proposal.status).toBe('rejected')
        expect(yield* missionsOf(proposal.id)).toHaveLength(0)
        expect(yield* acceptedEventsOf(workspaceId)).toHaveLength(0)
        expect((yield* proposalService.listForVision(person(owner), visionId)).items).toHaveLength(0)
      })
    )
  )

  it.live(
    'revises an open mission Proposal for its Vision as its next revision, and finds none under another Vision',
    () =>
      run(
        Effect.gen(function* () {
          const { member, visionId, diff } = yield* workspace()
          const other = yield* workspace()
          const proposalService = yield* ProposalService

          const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)
          const revised = { ...diff, promise: 'Every new bug is triaged within an hour.', rank: 2 }

          const revision = yield* proposalService.reviseMission(person(member), visionId, proposal.id, revised)

          expect(revision).toMatchObject({ proposalId: proposal.id, revisionNumber: 2 })
          expect(revision.payload.mission).toEqual(revised)
          expect((yield* proposalService.get(proposal.id)).proposal).toMatchObject({
            status: 'in_review',
            title: revised.name,
            summary: revised.promise
          })

          const elsewhere = yield* Effect.flip(
            proposalService.reviseMission(person(other.member), other.visionId, proposal.id, other.diff)
          )

          expect(elsewhere.message).toBe('Proposal not found')
        })
      )
  )

  it.live(
    'decides a mission Proposal only on the revision its decider reviewed, refusing one a newer revision replaced',
    () =>
      run(
        Effect.gen(function* () {
          const { member, owner, visionId, diff } = yield* workspace()
          const proposalService = yield* ProposalService

          const proposal = yield* proposalService.proposeMission(person(member), visionId, diff)
          const reviewed = yield* latestRevisionId(proposal.id)
          yield* proposalService.reviseMission(person(member), visionId, proposal.id, { ...diff, name: 'Renamed' })

          const unnamed = yield* Effect.flip(proposalService.approve(person(owner), proposal.id))

          const staleApproval = yield* Effect.flip(
            proposalService.approve(person(owner), proposal.id, { revisionId: reviewed })
          )

          const staleRejection = yield* Effect.flip(
            proposalService.reject(person(owner), proposal.id, { revisionId: reviewed })
          )

          expect(unnamed.message).toBe('Name the revision of the mission Proposal you reviewed')
          expect(staleApproval.message).toBe(
            'A newer revision of this Proposal was recorded; review it before deciding'
          )
          expect(staleRejection.message).toBe(staleApproval.message)
          expect((yield* proposalService.get(proposal.id)).proposal.status).toBe('in_review')

          const approved = yield* proposalService.approve(person(owner), proposal.id, {
            revisionId: yield* latestRevisionId(proposal.id)
          })

          expect(approved.status).toBe('approved')
        })
      )
  )

  it.live('lists open mission Proposals by rank to anyone who can see the Vision', () =>
    run(
      Effect.gen(function* () {
        const { member, owner, visionId, diff } = yield* workspace()
        const proposalService = yield* ProposalService

        const third = yield* proposalService.proposeMission(person(member), visionId, { ...diff, name: 'C', rank: 3 })
        const first = yield* proposalService.proposeMission(person(member), visionId, { ...diff, name: 'A', rank: 1 })
        const second = yield* proposalService.proposeMission(person(owner), visionId, { ...diff, name: 'B', rank: 2 })

        const { items } = yield* proposalService.listForVision(person(member), visionId)
        expect(items.map(item => item.proposal.id)).toEqual([first.id, second.id, third.id])
      })
    )
  )

  it.live(
    "hides a private Vision's mission Proposals from a non-member and makes its Mission private to the Vision's members",
    () =>
      run(
        Effect.gen(function* () {
          const { owner, admin, member, visionId, teamId, diff } = yield* workspace('private')
          const proposalService = yield* ProposalService

          const refused = yield* Effect.flip(proposalService.proposeMission(person(member), visionId, diff))
          expect(refused.message).toBe('Vision not found')

          const proposal = yield* proposalService.proposeMission(person(owner), visionId, diff)

          expect((yield* Effect.flip(proposalService.listForVision(person(member), visionId))).message).toBe(
            'Vision not found'
          )
          expect(
            (yield* Effect.flip(
              proposalService.approve(person(member), proposal.id, { revisionId: yield* latestRevisionId(proposal.id) })
            )).message
          ).toBe('Vision not found')
          expect(
            (yield* proposalService.list(teamId, { targetType: 'mission', readFor: person(member) })).items
          ).toHaveLength(0)
          expect(
            (yield* proposalService.list(teamId, { targetType: 'mission', readFor: person(owner) })).items
          ).toHaveLength(1)
          const detail = yield* proposalService.get(proposal.id)
          expect(
            (yield* Effect.flip(proposalService.requireMissionProposalVisible(person(member), detail.proposal))).message
          ).toBe('Vision not found')

          yield* proposalService.approve(person(admin), proposal.id, {
            revisionId: yield* latestRevisionId(proposal.id)
          })

          const applied = yield* proposalService.apply(person(admin), proposal.id, {
            revisionId: yield* latestRevisionId(proposal.id)
          })

          const db = yield* Db
          const [mission] = yield* missionsOf(proposal.id)
          expect(mission).toMatchObject({ visibility: 'private', leadId: admin })

          const memberRows = yield* db
            .select({ userId: missionMembers.userId })
            .from(missionMembers)
            .where(eq(missionMembers.missionId, applied.missionId ?? ''))

          expect(memberRows.map(row => row.userId).toSorted()).toEqual([admin, owner].toSorted())
        })
      )
  )
})
