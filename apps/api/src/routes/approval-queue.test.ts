import type { ApprovalQueuePage, TeamReference } from '@kitman/core'
import type { CitedSubject } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { hiding } from '../cited-proposals.test-support'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { ApprovalQueueService, type ApprovalQueueListInput } from '../services/approval-queue.service'
import { TeamService } from '../services/team-context.service'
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

const team: TeamReference = { id: 'team-1', workspaceId: 'workspace-1', name: 'Platform', key: 'ONE' }

const page: ApprovalQueuePage = {
  items: [],
  pageInfo: { hasNextPage: false },
  freshness: { state: 'current', asOf: '2026-07-23T12:00:00.000Z' },
  completeness: [
    { source: 'proposal', state: 'complete' },
    { source: 'mcp', state: 'not_authorized', reason: 'Workspace owner or admin authority is required.' }
  ],
  actionableCount: { value: 0, confidence: 'exact' }
}

function app(input: {
  role: 'admin' | 'member' | 'none'
  receive: (input: ApprovalQueueListInput) => void
  hidden?: readonly CitedSubject[]
}) {
  const context = hiding(input.hidden).pipe(
    Context.add(
      ApprovalQueueService,
      ApprovalQueueService.of({
        list: listInput =>
          Effect.sync(() => {
            input.receive(listInput)

            return page
          })
      })
    ),
    Context.add(
      TeamService,
      TeamService.of({
        listDirectory: () => Effect.succeed([]),
        get: () => Effect.succeed(team)
      })
    ),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          input.role === 'none'
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.succeed({ workspaceRole: input.role })
      })
    )
  )

  return createApp({
    context,
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () =>
          Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: team.workspaceId } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('Approval Queue routes', () => {
  it.effect("refuses someone outside the Team's Workspace before reading the queue", () =>
    Effect.gen(function* () {
      let listed = false
      const server = yield* app({ role: 'none', receive: () => (listed = true) })

      const response = yield* Effect.promise(() =>
        server.handle(new Request('http://localhost/v1/teams/team-1/approvals'))
      )

      expect([response.status, listed]).toEqual([403, false])
    })
  )

  it.effect('authorizes team content and forwards bounded server filters', () =>
    Effect.gen(function* () {
      let received: ApprovalQueueListInput | undefined
      const server = yield* app({ role: 'admin', receive: input => (received = input) })

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            'http://localhost/v1/teams/team-1/approvals?type=proposal&status=proposed&riskLevel=high&age=7d&limit=25&cursor=opaque'
          )
        )
      )

      expect(response.status).toBe(200)
      expect(received).toMatchObject({
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        includeMcp: true,
        workspaceRole: 'admin',
        query: {
          type: 'proposal',
          status: 'proposed',
          riskLevel: 'high',
          age: '7d',
          limit: 25,
          cursor: 'opaque'
        }
      })
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(page))
    })
  )

  it.effect('keeps omitted filters absent and forwards all bounded review filters', () =>
    Effect.gen(function* () {
      let received: ApprovalQueueListInput | undefined
      const server = yield* app({ role: 'admin', receive: input => (received = input) })

      const unfiltered = yield* Effect.promise(() =>
        server.handle(new Request('http://localhost/v1/teams/team-1/approvals'))
      )

      expect(unfiltered.status).toBe(200)
      expect(received?.query).toEqual({})

      const filtered = yield* Effect.promise(() =>
        server.handle(
          new Request(
            'http://localhost/v1/teams/team-1/approvals?target=task-1&scope=workspace&proposer=user-1&reviewer=owner&search=rename'
          )
        )
      )

      expect(filtered.status).toBe(200)
      expect(received?.query).toEqual({
        target: 'task-1',
        scope: 'workspace',
        proposer: 'user-1',
        reviewer: 'owner',
        search: 'rename'
      })
    })
  )

  it.effect('leaves out the Proposals citing a Transcript the person may not read', () =>
    Effect.gen(function* () {
      let received: ApprovalQueueListInput | undefined

      const server = yield* app({
        role: 'member',
        receive: input => (received = input),
        hidden: [
          { kind: 'proposal', id: 'proposal-2' },
          { kind: 'memory', id: 'memory-1' }
        ]
      })

      yield* Effect.promise(() => server.handle(new Request('http://localhost/v1/teams/team-1/approvals')))

      expect(received?.hiddenProposalIds).toEqual(['proposal-2'])
    })
  )

  it.effect('excludes workspace-wide MCP requests for team members', () =>
    Effect.gen(function* () {
      let received: ApprovalQueueListInput | undefined
      const server = yield* app({ role: 'member', receive: input => (received = input) })

      const response = yield* Effect.promise(() =>
        server.handle(new Request('http://localhost/v1/teams/team-1/approvals'))
      )

      expect(response.status).toBe(200)
      expect(received?.includeMcp).toBe(false)
    })
  )

  it.effect('rejects unbounded pages and oversized cursors at the HTTP boundary', () =>
    Effect.gen(function* () {
      const server = yield* app({ role: 'admin', receive: () => undefined })

      const oversizedPage = yield* Effect.promise(() =>
        server.handle(new Request('http://localhost/v1/teams/team-1/approvals?limit=101'))
      )

      const oversizedCursor = yield* Effect.promise(() =>
        server.handle(new Request(`http://localhost/v1/teams/team-1/approvals?cursor=${'x'.repeat(4_097)}`))
      )

      expect(oversizedPage.status).toBe(400)
      expect(oversizedCursor.status).toBe(400)
    })
  )
})
