import type { Proposal } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate } from '@kitman/core/time'
import { proposalRevisions, proposals, visions } from '@kitman/db'
import { Notifications, TaskCommands } from '@kitman/tasks/application'
import type { ActorContext } from '../auth/actor-context'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { hiding } from '../cited-proposals.test-support'
import type { AppConfigValue } from '../infra/config'
import { Db } from '../infra/db'
import { ForbiddenError } from '../http-error'
import { silentNotifications } from '../notifications.test-support'
import { ProposalService, ProposalServiceLive, type ProposalListOptions } from '../services/proposal.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { testDbValue } from '../test/db-value'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const proposal = (overrides: Partial<Proposal> = {}): Proposal => ({
  id: 'proposal-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  target: { type: 'memory', id: 'memory-1' },
  title: 'Remember the release checklist',
  summary: 'A new Memory.',
  status: 'approved',
  riskLevel: 'medium',
  approvalPolicy: {
    mode: 'require_workspace_owner_or_admin',
    requireDifferentApprover: false,
    autonomousAgentApprovalAllowed: false,
    deniedViolationCodes: []
  },
  proposedByActorType: 'human',
  proposedByActorId: 'user-1',
  createdAt: '2026-07-13T00:00:00.000Z',
  updatedAt: '2026-07-13T00:00:00.000Z',
  ...overrides
})

function approve(approved: Proposal, decisions: unknown[] = []) {
  const context = hiding().pipe(
    Context.add(
      ProposalService,
      // SAFETY: test double; only the members this test exercises are provided.
      ProposalService.of({
        approve: (_actor: ActorContext, _proposalId: string, decision: { readonly teamId?: string }) =>
          Effect.sync(() => (decisions.push(decision), approved))
      } as never)
    )
  )

  return createApp({
    context,
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user-2' }, session: { activeOrganizationId: 'workspace-1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

// All it needs of the app; naming the app's own type makes checking the call instantiate every route's.
function approveRequest(
  app: { readonly handle: (request: Request) => Promise<Response> },
  body: { readonly teamId?: string; readonly revisionId?: string; readonly personsWords?: string } = {},
  headers: { readonly authorization?: string } = {}
) {
  return Effect.promise(() =>
    app.handle(
      new Request('http://localhost/v1/proposals/proposal-1/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: encodeJsonStringSync(body)
      })
    )
  )
}

describe('proposal approval', () => {
  it.live('approves the Proposal and leaves applying it to its own step', () =>
    Effect.gen(function* () {
      const response = yield* approveRequest(yield* approve(proposal()))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ status: 'approved' })
    })
  )

  it.live('hands the Team the approver chose for a Task Proposal to the service', () =>
    Effect.gen(function* () {
      const decisions: unknown[] = []
      const app = yield* approve(proposal({ target: { type: 'task' } }), decisions)

      expect((yield* approveRequest(app, { teamId: 'team-platform' })).status).toBe(200)
      expect(decisions).toEqual([{ teamId: 'team-platform' }])
    })
  )
})

function workspaceProposals(input: { readonly member: boolean; readonly asked: unknown[] }) {
  const { teamId: _team, ...workspaceScoped } = proposal({ target: { type: 'task' } })

  const retrospective = { ...workspaceScoped, id: 'proposal-retro' }

  const hidden = { ...workspaceScoped, id: 'proposal-hidden' }

  const context = hiding([{ kind: 'proposal', id: hidden.id }]).pipe(
    Context.add(
      ProposalService,
      // SAFETY: test double; only the members this test exercises are provided.
      ProposalService.of({
        listForWorkspace: (workspaceId: string, options: ProposalListOptions) =>
          Effect.sync(() => (input.asked.push({ workspaceId, options }), { items: [retrospective, hidden] }))
      } as never)
    ),
    Context.add(
      WorkspaceAccessService,
      // SAFETY: test double; only the members this test exercises are provided.
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          input.member
            ? Effect.succeed({ workspaceRole: 'member' })
            : Effect.fail(new ForbiddenError('Workspace membership required'))
      } as never)
    )
  )

  return createApp({
    context,
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user-2' }, session: { activeOrganizationId: 'workspace-1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('Workspace Proposals', () => {
  it.live('lists the Proposals of no Team to a member, leaving out those citing a Transcript they cannot read', () =>
    Effect.gen(function* () {
      const asked: unknown[] = []
      const app = yield* workspaceProposals({ member: true, asked })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/workspace-1/proposals?status=proposed&limit=20'))
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ items: [{ id: 'proposal-retro' }] })
      expect(asked).toEqual([
        {
          workspaceId: 'workspace-1',
          options: { status: 'proposed', limit: 20, readFor: expect.objectContaining({ userId: 'user-2' }) }
        }
      ])
    })
  )

  it.live('refuses a non-member', () =>
    Effect.gen(function* () {
      const asked: unknown[] = []
      const app = yield* workspaceProposals({ member: false, asked })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/workspace-1/proposals'))
      )

      expect(response.status).toBe(403)
      expect(asked).toEqual([])
    })
  )
})

type FakeTable = typeof proposals | typeof proposalRevisions | typeof visions

type FakeRow =
  | Partial<typeof proposals.$inferSelect>
  | Partial<typeof proposalRevisions.$inferSelect>
  | Partial<typeof visions.$inferSelect>

/** Answers each read with the table's rows, whatever its conditions, and each write with the row it leaves. */
function tablesDb(tables: ReadonlyMap<FakeTable, readonly FakeRow[]>) {
  const read = (rows: readonly FakeRow[]): object =>
    Object.assign(Effect.succeed(rows), {
      innerJoin: () => read(rows),
      leftJoin: () => read(rows),
      where: () => read(rows),
      orderBy: () => read(rows),
      limit: (count: number) => read(rows.slice(0, count))
    })

  const written = (rows: readonly FakeRow[]): object =>
    Object.assign(Effect.succeed(rows), {
      where: () => written(rows),
      onConflictDoNothing: () => written(rows),
      returning: () => Effect.succeed(rows)
    })

  const database = {
    select: () => ({ from: (table: FakeTable) => read(tables.get(table) ?? []) }),
    insert: () => ({ values: (values: FakeRow | readonly FakeRow[]) => written([values].flat()) }),
    update: (table: FakeTable) => ({
      set: (values: FakeRow) => written((tables.get(table) ?? []).map(row => ({ ...row, ...values })))
    }),
    delete: () => written([]),
    execute: () => Effect.succeed([])
  }

  return testDbValue({
    ...database,
    transaction: <A, E, R>(use: (tx: typeof database) => Effect.Effect<A, E, R>) => use(database)
  })
}

/** The API over a proposed mission Proposal for the Vision `user-1` owns, called by the agent `user-1` signed in. */
const ownAgentApp = Effect.gen(function* () {
  const db = tablesDb(
    new Map<FakeTable, readonly FakeRow[]>([
      [
        proposals,
        [
          {
            id: 'proposal-1',
            workspaceId: 'workspace-1',
            teamId: 'team-1',
            taskId: null,
            targetType: 'mission',
            targetId: 'vision-1',
            title: 'Faster triage',
            summary: 'Every new bug is triaged within a day.',
            status: 'proposed',
            riskLevel: 'medium',
            approvalPolicyJson: proposal().approvalPolicy,
            proposedByActorType: 'agent',
            proposedByActorId: 'pm',
            delegatedByUserId: null,
            missionId: null,
            pmVisionId: null,
            askerWriting: false,
            createdAt: toDate(0),
            updatedAt: toDate(0)
          } satisfies typeof proposals.$inferSelect
        ]
      ],
      [proposalRevisions, [{ id: 'revision-1', proposalId: 'proposal-1', revisionNumber: 1 }]],
      [visions, [{ id: 'vision-1', workspaceId: 'workspace-1', ownerId: 'user-1', visibility: 'workspace' }]]
    ])
  )

  const services = Context.empty().pipe(
    Context.add(Db, db),
    Context.add(Notifications, silentNotifications),
    // SAFETY: test double; mission Proposals file no Task.
    Context.add(TaskCommands, TaskCommands.of({} as never)),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' }) })
    )
  )

  const live = yield* Layer.build(ProposalServiceLive.pipe(Layer.provide(Layer.succeedContext(services))))

  return yield* createApp({
    context: hiding().pipe(Context.merge(services), Context.merge(live)),
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve(null),
        getAgentSession: () =>
          Promise.resolve({
            user: { id: 'user-1' },
            agent: {
              id: 'agent-1',
              mode: 'delegated',
              name: 'Claude Code',
              capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
            }
          })
      }
    } as never
  })
})

describe("a decision the person made in their own agent's conversation", () => {
  it.live("accepts a mission Proposal through the person's own agent, given the person's words", () =>
    Effect.gen(function* () {
      const response = yield* approveRequest(
        yield* ownAgentApp,
        { revisionId: 'revision-1', personsWords: 'accept it for me' },
        { authorization: 'Bearer agent-token' }
      )

      expect({ status: response.status, body: yield* Effect.promise(() => response.json()) }).toMatchObject({
        status: 200,
        body: { id: 'proposal-1', status: 'approved' }
      })
    })
  )
})
