import { toDate } from '@kitman/core/time'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { createId } from '@kitman/core'
import {
  auditEvents,
  members,
  notifications,
  organizations,
  projectMembers,
  projects,
  proposalApplications,
  proposalRevisions,
  proposals,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { NotificationsPgLive } from '@kitman/tasks/infrastructure'
import { TaskCommands } from '@kitman/tasks/application'
import { TeamNotFound } from '@kitman/tasks/domain'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db, DbLive } from '../infra/db'
import { programProposals } from './program-proposals'
import { ProposalService, ProposalServiceLive } from './proposal.service'
import { WorkspaceAccessService } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `proposal-race-${process.pid}-${createId()}`

const revisionId = `${id}-revision`

const workspaceId = `${id}-workspace`

const actor: ActorContext = { actorType: 'human', actorId: `${id}-reviewer`, userId: `${id}-reviewer` }

const client = kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })

const database = DbLive.pipe(Layer.provide(client))

const access = Layer.succeed(
  WorkspaceAccessService,
  WorkspaceAccessService.of({
    requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' })
  })
)

const service = ProposalServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      database,
      access,
      NotificationsPgLive.pipe(Layer.provide(client)),
      // SAFETY: test double; these Proposals target no Task, so nothing files one.
      Layer.succeed(TaskCommands, TaskCommands.of({} as never))
    )
  )
)

const runtime = ManagedRuntime.make(Layer.merge(database, service))

const cleanup = Effect.gen(function* () {
  const db = yield* Db
  yield* db.delete(auditEvents).where(eq(auditEvents.entityId, id))
  yield* db.delete(proposalApplications).where(eq(proposalApplications.proposalId, id))
  yield* db.delete(proposalRevisions).where(eq(proposalRevisions.proposalId, id))
  yield* db.delete(proposals).where(eq(proposals.id, id))
})

contract('ProposalService real PostgreSQL compare-and-set lifecycle', () => {
  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.promise(() => runtime.runPromise(cleanup))
        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* Db
              const now = toDate('2026-07-24T12:00:00.000Z')
              yield* db.insert(proposals).values({
                id,
                workspaceId,
                teamId: null,
                taskId: null,
                targetType: 'decision',
                targetId: `${id}-target`,
                title: 'Concurrent Proposal',
                summary: 'Only one terminal decision may win.',
                status: 'proposed',
                riskLevel: 'medium',
                approvalPolicyJson: {
                  mode: 'require_workspace_owner_or_admin',
                  autonomousAgentApprovalAllowed: false,
                  deniedViolationCodes: []
                },
                proposedByActorType: 'human',
                proposedByActorId: actor.userId,
                delegatedByUserId: null,
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(proposalRevisions).values({
                id: revisionId,
                proposalId: id,
                revisionNumber: 1,
                payloadJson: {},
                renderedDiffJson: {
                  format: 'field_diff',
                  title: 'Concurrent',
                  summary: 'Concurrent',
                  sections: [],
                  refs: []
                },
                riskSummaryJson: { level: 'medium', summary: 'Concurrent', reasons: [] },
                createdByActorType: 'human',
                createdByActorId: actor.userId,
                createdAt: now
              })
            })
          )
        )
      })
    )
  )

  it.effect('allows exactly one concurrent approve or reject transition', () =>
    Effect.gen(function* () {
      const proposalService = yield* Effect.promise(() => runtime.runPromise(ProposalService))

      const outcomes = yield* Effect.promise(() =>
        Promise.allSettled([
          runtime.runPromise(proposalService.approve(actor, id)),
          runtime.runPromise(proposalService.reject(actor, id, { revisionId }))
        ])
      )

      expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1)

      const persisted = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db.select().from(proposals).where(eq(proposals.id, id))
          })
        )
      )

      expect(['approved', 'rejected']).toContain(persisted[0]?.status)
    })
  )

  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        if (postgresUrl !== undefined) yield* Effect.promise(() => runtime.runPromise(cleanup))
        yield* Effect.promise(() => runtime.dispose())
      })
    )
  )
})

contract('ProposalService Notifications on PostgreSQL', () => {
  const workspace = `${id}-decisions`
  const owner = `${workspace}-owner`
  const author = `${workspace}-author`
  const member = `${workspace}-member`

  const decisions = ManagedRuntime.make(Layer.merge(database, service))

  afterAll(() => decisions.dispose())

  const as = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

  const noticesOf = (proposalId: string) =>
    Effect.promise(() =>
      decisions.runPromise(
        Effect.flatMap(Db, db =>
          db
            .select({ recipient: notifications.recipientUserId, resolvedAt: notifications.resolvedAt })
            .from(notifications)
            .where(eq(notifications.subjectId, proposalId))
            .orderBy(asc(notifications.recipientUserId))
        )
      )
    ).pipe(Effect.map(rows => rows.map(row => [row.recipient, row.resolvedAt !== null])))

  beforeAll(() =>
    decisions.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = toDate('2026-10-14T12:00:00.000Z')

        yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })

        for (const [userId, role] of [
          [owner, 'owner'],
          [author, 'member'],
          [member, 'member']
        ] as const) {
          yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
          yield* db
            .insert(members)
            .values({ id: `${userId}-member`, organizationId: workspace, userId, role, createdAt: now })
        }

        yield* db.insert(teams).values({
          id: `${workspace}-team`,
          name: 'Platform',
          organizationId: workspace,
          memberCount: 0,
          createdAt: now
        })
      })
    )
  )

  const propose = (mode: 'require_workspace_owner_or_admin' | 'require_other_team_member') =>
    Effect.promise(() =>
      decisions.runPromise(
        Effect.flatMap(ProposalService, proposals =>
          proposals.propose(as(author), {
            workspaceId: workspace,
            target: { type: 'decision', id: `${workspace}-${mode}` },
            title: 'Adopt the Inbox',
            summary: 'Give each person an Inbox.',
            riskLevel: 'low',
            approvalPolicy: { mode, autonomousAgentApprovalAllowed: false, deniedViolationCodes: [] },
            payload: {},
            renderedDiff: { format: 'summary', title: 'Inbox', summary: 'Inbox', sections: [], refs: [] },
            riskSummary: { level: 'low', summary: 'Low', reasons: [] }
          })
        )
      )
    )

  const filing = { fails: true, teams: new Array<string>() }

  const filingRuntime = ManagedRuntime.make(
    ProposalServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          database,
          access,
          NotificationsPgLive.pipe(Layer.provide(client)),
          // SAFETY: test double; only `create` is exercised.
          Layer.succeed(
            TaskCommands,
            TaskCommands.of({
              create: (input: Parameters<typeof TaskCommands.Service.create>[0]) =>
                filing.fails
                  ? Effect.fail(new TeamNotFound({ teamId: input.teamId }))
                  : // No Task row exists here, so the proposal keeps no Task.
                    Effect.sync(() => (filing.teams.push(input.teamId), { id: null }))
            } as never)
          )
        )
      )
    )
  )

  afterAll(() => filingRuntime.dispose())

  it.effect("keeps a Task Proposal waiting when its Task can't be filed, so approving it again files it", () =>
    Effect.gen(function* () {
      const decide = <A, E>(use: (proposals: ProposalService['Service']) => Effect.Effect<A, E>) =>
        Effect.promise(() => filingRuntime.runPromise(Effect.flatMap(ProposalService, use)))

      const proposal = yield* decide(proposals =>
        proposals.propose(as(author), {
          workspaceId: workspace,
          target: { type: 'task', id: workspace },
          title: 'Start Postgres with the suite',
          summary: 'Two Builds failed because Postgres was down.',
          riskLevel: 'low',
          approvalPolicy: {
            mode: 'require_workspace_owner_or_admin',
            autonomousAgentApprovalAllowed: false,
            deniedViolationCodes: []
          },
          payload: {},
          renderedDiff: { format: 'summary', title: 'Task', summary: 'Task', sections: [], refs: [] },
          riskSummary: { level: 'low', summary: 'Low', reasons: [] }
        })
      )

      expect((yield* decide(proposals => proposals.listForWorkspace(workspace))).items.map(item => item.id)).toContain(
        proposal.id
      )

      const failed = yield* decide(proposals =>
        Effect.flip(proposals.approve(as(owner), proposal.id, { teamId: `${workspace}-team` }))
      )

      expect(failed.message).toBe('Team not found')
      expect((yield* decide(proposals => proposals.get(proposal.id))).proposal.status).toBe('proposed')
      expect(yield* noticesOf(proposal.id)).toEqual([[owner, false]])

      filing.fails = false

      const approved = yield* decide(proposals =>
        proposals.approve(as(owner), proposal.id, { teamId: `${workspace}-team` })
      )

      expect(approved.status).toBe('approved')
      expect(filing.teams).toEqual([`${workspace}-team`])
      expect(yield* noticesOf(proposal.id)).toEqual([[owner, true]])
    })
  )

  it.effect('tells the people who may decide a new Proposal, and resolves it once decided', () =>
    Effect.gen(function* () {
      const ownersOnly = yield* propose('require_workspace_owner_or_admin')
      const anyoneElse = yield* propose('require_other_team_member')

      expect(yield* noticesOf(ownersOnly.id)).toEqual([[owner, false]])
      expect(yield* noticesOf(anyoneElse.id)).toEqual([
        [member, false],
        [owner, false]
      ])

      yield* Effect.promise(() =>
        decisions.runPromise(Effect.flatMap(ProposalService, proposals => proposals.approve(as(owner), ownersOnly.id)))
      )

      expect(yield* noticesOf(ownersOnly.id)).toEqual([[owner, true]])
    })
  )
})

contract('ProposalService on PostgreSQL in a Team of one', () => {
  const workspace = `${id}-alone`
  const starter = `${workspace}-starter`
  const team = `${workspace}-team`
  const release = `${workspace}-release`
  const dropped = `${workspace}-dropped`
  const hidden = `${workspace}-hidden`
  const hiddenTeam = `${workspace}-hidden-team`
  const busy = `${id}-busy`
  const busyStarter = `${busy}-starter`
  const colleague = `${busy}-colleague`
  const busyTeam = `${busy}-team`
  const busyPrivate = `${busy}-private`
  const busyPrivateTeam = `${busy}-private-team`
  const filed = new Array<string>()
  const filedInto = new Array<string | undefined>()

  const alone = ManagedRuntime.make(
    Layer.merge(
      database,
      ProposalServiceLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            database,
            access,
            NotificationsPgLive.pipe(Layer.provide(client)),
            // SAFETY: test double; only `create` is exercised.
            Layer.succeed(
              TaskCommands,
              TaskCommands.of({
                create: (input: Parameters<typeof TaskCommands.Service.create>[0]) =>
                  Effect.sync(() => (filed.push(input.teamId), filedInto.push(input.projectId), { id: null }))
              } as never)
            )
          )
        )
      )
    )
  )

  const decide = <A, E>(use: (proposals: ProposalService['Service']) => Effect.Effect<A, E>) =>
    Effect.flatten(Effect.promise(() => alone.runPromise(Effect.exit(Effect.flatMap(ProposalService, use)))))

  const human = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

  const proposeFromRun = (
    run: { readonly id: string; readonly workspaceId: string; readonly teamId: string; readonly actsFor: string },
    projectId?: string
  ) =>
    decide(proposals =>
      programProposals({
        // SAFETY: test double; a Task proposal reads neither forge content nor Memories.
        forgeContent: {} as never,
        // SAFETY: as above.
        memories: {} as never,
        proposals
      }).make({
        kind: 'task',
        title: 'Steady the Bun tests',
        description: 'They fail one run in three.',
        ...(projectId === undefined ? undefined : { projectId }),
        citations: []
      })(run, () => Effect.void)
    )

  const runAlone = (name: string) => ({
    id: `${workspace}-${name}`,
    workspaceId: workspace,
    teamId: team,
    actsFor: starter
  })

  afterAll(() => alone.dispose())

  beforeAll(() =>
    alone.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = toDate('2026-11-16T12:00:00.000Z')

        yield* db.insert(organizations).values([
          { id: workspace, name: workspace, slug: workspace, createdAt: now },
          { id: busy, name: busy, slug: busy, createdAt: now }
        ])
        yield* db
          .insert(users)
          .values(
            [starter, busyStarter, colleague].map(user => ({ id: user, name: user, email: `${user}@example.com` }))
          )
        yield* db.insert(members).values([
          { id: `${starter}-member`, organizationId: workspace, userId: starter, role: 'owner', createdAt: now },
          { id: `${busyStarter}-member`, organizationId: busy, userId: busyStarter, role: 'owner', createdAt: now },
          { id: `${colleague}-member`, organizationId: busy, userId: colleague, role: 'member', createdAt: now }
        ])
        yield* db.insert(teams).values([
          { id: team, name: 'Kitman', organizationId: workspace, memberCount: 1, createdAt: now },
          {
            id: hiddenTeam,
            name: 'Hidden',
            organizationId: workspace,
            memberCount: 0,
            visibility: 'private',
            createdAt: now
          },
          { id: busyTeam, name: 'Kitman', organizationId: busy, memberCount: 1, createdAt: now },
          {
            id: busyPrivateTeam,
            name: 'Solo',
            organizationId: busy,
            memberCount: 1,
            visibility: 'private',
            createdAt: now
          }
        ])
        yield* db.insert(teamMembers).values([
          { id: `${team}-${starter}`, teamId: team, userId: starter, createdAt: now },
          { id: `${busyTeam}-${busyStarter}`, teamId: busyTeam, userId: busyStarter, createdAt: now },
          { id: `${busyPrivateTeam}-${busyStarter}`, teamId: busyPrivateTeam, userId: busyStarter, createdAt: now }
        ])
        yield* db.insert(projects).values([
          { id: release, workspaceId: workspace, name: '0.11.0 - Loop stability', status: 'active' },
          { id: dropped, workspaceId: workspace, name: 'Dropped', status: 'active' },
          { id: hidden, workspaceId: workspace, name: 'Hidden', status: 'active', visibility: 'private' },
          { id: busyPrivate, workspaceId: busy, name: 'Private', status: 'active', visibility: 'private' }
        ])
        yield* db.insert(projectMembers).values({ projectId: busyPrivate, userId: busyStarter })
      })
    )
  )

  it.effect('lets the person who started a Run accept its Task proposal when nobody else can approve it', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun(runAlone('run'))

      filed.length = 0

      const approved = yield* decide(proposals => proposals.approve(human(starter), made.id, { teamId: team }))

      expect(approved.status).toBe('approved')
      expect(filed).toEqual([team])
    })
  )

  it.effect('refuses the starter while anyone else in the Workspace may approve, though not in the Team', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun({
        id: `${busy}-run`,
        workspaceId: busy,
        teamId: busyTeam,
        actsFor: busyStarter
      })

      const refused = yield* Effect.flip(
        decide(proposals => proposals.approve(human(busyStarter), made.id, { teamId: busyTeam }))
      )

      expect(refused.message).toBe('A different human approver is required.')

      const approved = yield* decide(proposals => proposals.approve(human(colleague), made.id, { teamId: busyTeam }))

      expect(approved.status).toBe('approved')
    })
  )

  it.effect('lets the starter accept in a private Team nobody else in the Workspace can read', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun({
        id: `${busy}-run-private`,
        workspaceId: busy,
        teamId: busyPrivateTeam,
        actsFor: busyStarter
      })

      const approved = yield* decide(proposals =>
        proposals.approve(human(busyStarter), made.id, { teamId: busyPrivateTeam })
      )

      expect(approved.status).toBe('approved')
    })
  )

  it.effect('refuses the starter filing a Task proposed for their lone Team into a Team a colleague reads', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun({
        id: `${busy}-run-private-elsewhere`,
        workspaceId: busy,
        teamId: busyPrivateTeam,
        actsFor: busyStarter
      })

      const refused = yield* Effect.flip(
        decide(proposals => proposals.approve(human(busyStarter), made.id, { teamId: busyTeam }))
      )

      expect(refused.message).toBe('A different human approver is required.')
    })
  )

  it.effect('refuses to file an approved Task into a Team of another Workspace', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun(runAlone('run-elsewhere'))

      const refused = yield* Effect.flip(
        decide(proposals => proposals.approve(human(starter), made.id, { teamId: busyTeam }))
      )

      expect(refused.message).toBe('Team not found')
    })
  )

  it.effect('files an approved Task into the Project its proposal names', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun(runAlone('run-release'), release)

      filedInto.length = 0

      yield* decide(proposals => proposals.approve(human(starter), made.id, { teamId: team }))

      expect(filedInto).toEqual([release])
    })
  )

  it.effect('refuses a Task proposal naming a Project the Workspace does not have', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(proposeFromRun(runAlone('run-mistyped'), `${workspace}-mistyped`))

      expect(refused.message).toBe("The proposed Task's Project is not in the Workspace")
    })
  )

  it.effect('files an approved Task without its Project once the Project is deleted', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun(runAlone('run-dropped'), dropped)

      yield* Effect.promise(() =>
        alone.runPromise(Effect.flatMap(Db, db => db.delete(projects).where(eq(projects.id, dropped))))
      )
      filedInto.length = 0

      const approved = yield* decide(proposals => proposals.approve(human(starter), made.id, { teamId: team }))

      expect(approved.status).toBe('approved')
      expect(filedInto).toEqual([undefined])
    })
  )

  it.effect('refuses a Task proposal naming a private Project the Run acts for someone outside of', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(proposeFromRun(runAlone('run-hidden'), hidden))

      expect(refused.message).toBe("The proposed Task's Project is not in the Workspace")
    })
  )

  it.effect(
    'refuses a Task proposal naming a private Team the Run acts for someone outside of, as if it did not exist',
    () =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(proposeFromRun({ ...runAlone('run-hidden-team'), teamId: hiddenTeam }))

        expect(refused.message).toBe('Team not found')
      })
  )

  it.effect('files an approved Task without its Project when the approver cannot see the private Project', () =>
    Effect.gen(function* () {
      const made = yield* proposeFromRun(
        { id: `${busy}-run-private`, workspaceId: busy, teamId: busyTeam, actsFor: busyStarter },
        busyPrivate
      )

      filedInto.length = 0

      const approved = yield* decide(proposals => proposals.approve(human(colleague), made.id, { teamId: busyTeam }))

      expect(approved.status).toBe('approved')
      expect(filedInto).toEqual([undefined])
    })
  )
})
