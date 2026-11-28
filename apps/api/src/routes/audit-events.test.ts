import { TestFailure } from '@kitman/core/test-failure'
import type { AuditEventList, TeamReference, Task } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import type { AppConfigValue } from '../infra/config'
import { AuditService } from '../services/audit.service'
import { TeamService } from '../services/team-context.service'
import { TaskService } from '../services/task.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { taskFixture } from '../test/task-fixtures'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

function createTestApp<R>(context: Context.Context<R>) {
  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('AuditEvent routes', () => {
  it.effect('lists task audit events after checking Workspace membership', () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly method: string
        readonly actor?: ActorContext
        readonly workspaceId?: string
        readonly entityId?: string
        readonly teamId?: string
      }> = []

      const task: Task = taskFixture({
        id: 'task-1',
        taskKey: 'KIT-1',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        title: 'Task One',
        acceptanceCriteria: [],
        labels: [],
        createdAt: '2026-06-25T10:00:00.000Z',
        updatedAt: '2026-06-25T10:00:00.000Z'
      })

      const team: TeamReference = { id: 'team-1', workspaceId: 'ws_1', name: 'Team One', key: 'ONE' }

      const payload: AuditEventList = {
        items: [
          {
            id: 'audit-1',
            workspaceId: 'ws_1',
            actorType: 'human',
            actorId: 'user-1',
            delegatedByUserId: null,
            action: 'task_updated',
            entityType: 'task',
            entityId: 'task-1',
            metadata: {},
            createdAt: '2026-06-25T10:00:00.000Z'
          }
        ],
        pageInfo: { limit: 10, hasNextPage: false }
      }

      const context = Context.empty().pipe(
        Context.add(
          AuditService,
          AuditService.of({
            record: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordMany: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: input =>
              Effect.sync(() => {
                calls.push({
                  method: 'list',
                  workspaceId: input.workspaceId,
                  ...(input.entityId === undefined ? undefined : { entityId: input.entityId })
                })

                return payload
              })
          })
        ),
        Context.add(
          TaskService,
          // SAFETY: test double; only the members this test exercises are provided.
          TaskService.of({
            get: (taskId: string) =>
              Effect.sync(() => {
                calls.push({ method: 'getTask', entityId: taskId })

                return task
              })
          } as never)
        ),
        Context.add(
          TeamService,
          // SAFETY: test double; only the members this test exercises are provided.
          TeamService.of({
            get: (teamId: string) =>
              Effect.sync(() => {
                calls.push({ method: 'getTeam', teamId })

                return team
              })
          } as never)
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: (actor, workspaceId) =>
              Effect.sync(() => {
                calls.push({ method: 'requireWorkspaceMember', actor, workspaceId })

                return { workspaceRole: 'member' }
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/audit-events?entityType=task&entityId=task-1&limit=10')
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(payload))
      expect(calls.map(call => call.method)).toEqual([
        'requireWorkspaceMember',
        'getTask',
        'requireWorkspaceMember',
        'list'
      ])
      expect(calls[0]?.actor).toMatchObject({ actorType: 'human', userId: 'user_1' })
      expect(calls[0]?.workspaceId).toBe('ws_1')
      expect(calls.at(-1)).toMatchObject({ workspaceId: 'ws_1', entityId: 'task-1' })
    })
  )

  it.effect('lists workspace audit events with action and actor filters', () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly method: string
        readonly workspaceId?: string
        readonly action?: string
        readonly actorType?: string
        readonly actorId?: string
        readonly search?: string
        readonly target?: string
        readonly team?: string
        readonly task?: string
        readonly loop?: string
        readonly proposal?: string
        readonly risk?: string
        readonly createdAfter?: string
        readonly cursor?: string
      }> = []

      const payload: AuditEventList = {
        items: [
          {
            id: 'audit-2',
            workspaceId: 'ws_1',
            actorType: 'delegated_agent',
            actorId: 'agent-1',
            delegatedByUserId: 'user-1',
            action: 'proposal_applied',
            entityType: 'proposal',
            entityId: 'proposal-1',
            metadata: { teamId: 'team-1', riskLevel: 'high' },
            createdAt: '2026-06-25T11:00:00.000Z'
          }
        ],
        pageInfo: { limit: 10, hasNextPage: true, nextCursor: 'v1.opaque' }
      }

      const context = Context.empty().pipe(
        Context.add(
          AuditService,
          AuditService.of({
            record: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordMany: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: input =>
              Effect.sync(() => {
                calls.push({
                  method: 'list',
                  workspaceId: input.workspaceId,
                  ...(input.action === undefined ? undefined : { action: input.action }),
                  ...(input.actorType === undefined ? undefined : { actorType: input.actorType }),
                  ...(input.actorId === undefined ? undefined : { actorId: input.actorId }),
                  ...(input.search === undefined ? undefined : { search: input.search }),
                  ...(input.target === undefined ? undefined : { target: input.target }),
                  ...(input.team === undefined ? undefined : { team: input.team }),
                  ...(input.task === undefined ? undefined : { task: input.task }),
                  ...(input.loop === undefined ? undefined : { loop: input.loop }),
                  ...(input.proposal === undefined ? undefined : { proposal: input.proposal }),
                  ...(input.risk === undefined ? undefined : { risk: input.risk }),
                  ...(input.createdAfter === undefined ? undefined : { createdAfter: input.createdAfter }),
                  ...(input.cursor === undefined ? undefined : { cursor: input.cursor })
                })

                return payload
              })
          })
        ),
        Context.add(
          TaskService,
          // SAFETY: test double; only the members this test exercises are provided.
          TaskService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          } as never)
        ),
        Context.add(
          TeamService,
          // SAFETY: test double; only the members this test exercises are provided.
          TeamService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          } as never)
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: (actor, workspaceId) =>
              Effect.sync(() => {
                calls.push({ method: 'requireWorkspaceMember', workspaceId })

                return { workspaceRole: 'admin' }
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(
            'http://localhost/v1/workspaces/ws_1/audit-events?action=proposal_applied&actorType=delegated_agent&actorId=agent-1&search=release&target=proposal&team=team-1&task=task-1&loop=loop-1&proposal=proposal-1&risk=high&createdAfter=2026-06-01T00%3A00%3A00.000Z&cursor=v1.opaque&limit=10'
          )
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(payload))
      expect(calls).toEqual([
        { method: 'requireWorkspaceMember', workspaceId: 'ws_1' },
        {
          method: 'list',
          workspaceId: 'ws_1',
          action: 'proposal_applied',
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          search: 'release',
          target: 'proposal',
          team: 'team-1',
          task: 'task-1',
          loop: 'loop-1',
          proposal: 'proposal-1',
          risk: 'high',
          createdAfter: '2026-06-01T00:00:00.000Z',
          cursor: 'v1.opaque'
        }
      ])
    })
  )

  it.effect('rejects workspace-wide audit search for non-admin members', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          AuditService,
          AuditService.of({
            record: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordMany: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          TaskService,
          // SAFETY: test double; only the members this test exercises are provided.
          TaskService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          } as never)
        ),
        Context.add(
          TeamService,
          // SAFETY: test double; only the members this test exercises are provided.
          TeamService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' }))
          } as never)
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/audit-events?action=proposal_applied&limit=10'))
      )

      expect(response.status).toBe(403)
    })
  )
})
