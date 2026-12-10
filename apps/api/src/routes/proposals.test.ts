import type { Proposal } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { ActorContext } from '../auth/actor-context'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { hiding } from '../cited-proposals.test-support'
import type { AppConfigValue } from '../infra/config'
import { ForbiddenError } from '../http-error'
import { ProposalService, type ProposalListOptions } from '../services/proposal.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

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
  body: { readonly teamId?: string } = {}
) {
  return Effect.promise(() =>
    app.handle(
      new Request('http://localhost/v1/proposals/proposal-1/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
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
