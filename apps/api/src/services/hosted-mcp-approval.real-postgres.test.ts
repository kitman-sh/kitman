import { describe, expect, it } from '@effect/vitest'
import { createId, renderNotification } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { InboxQueries } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { listAuditEvents } from './audit.service'
import { HostedMcpApprovalService, HostedMcpApprovalServiceLive } from './hosted-mcp-approval.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mcp-inbox-${createId()}`

const workspaceId = `${id}-workspace`

const owner = `${id}-owner`

const admin = `${id}-admin`

const member = `${id}-member`

const human = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const requester: ActorContext = {
  actorType: 'delegated_agent',
  actorId: `${id}-agent`,
  delegatedByUserId: owner,
  toolName: 'claude-code',
  activeWorkspaceId: workspaceId
}

const source = 'await kitman.workspaces.rename({ name: "SOURCE-MARKER" })'

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = Layer.merge(DbLive, TasksLive).pipe(Layer.provide(client))

/** Membership as the members table records it, so the decide route and the Inbox read the same roles. */
const access = Layer.effect(
  WorkspaceAccessService,
  Effect.map(Db, db =>
    WorkspaceAccessService.of({
      requireWorkspaceMember: (actor, workspace) =>
        Effect.gen(function* () {
          const userId = Match.value(actor).pipe(
            Match.when({ actorType: 'human' }, human => human.userId),
            Match.when({ actorType: 'delegated_agent' }, agent => agent.delegatedByUserId),
            Match.orElse(() => undefined)
          )

          const [row] =
            userId === undefined
              ? []
              : yield* db
                  .select({ role: members.role })
                  .from(members)
                  .where(and(eq(members.organizationId, workspace), eq(members.userId, userId)))

          if (row === undefined) return yield* new ForbiddenError('Workspace membership required')

          return { workspaceRole: row.role }
        }).pipe(Effect.orDie)
    })
  )
).pipe(Layer.provide(database))

const layer = Layer.mergeAll(
  database,
  HostedMcpApprovalServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access)))
)

const seed = Effect.gen(function* () {
  const db = yield* Db
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })

  for (const [userId, role] of [
    [owner, 'owner'],
    [admin, 'admin'],
    [member, 'member']
  ] as const) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db
      .insert(members)
      .values({ id: `${userId}-membership`, organizationId: workspaceId, userId, role, createdAt: now })
  }
})

/** A Workspace rename paused for approval, created `ago` ms ago and expiring `ttl` ms after that. */
const paused = (ttl = 10 * 60_000, ago = 0) =>
  Effect.gen(function* () {
    const executionId = createId()
    const createdAt = wallClockMillis() - ago

    yield* (yield* HostedMcpApprovalService).create({
      actor: requester,
      executionId,
      workspaceId,
      ownerDigest: `${id}-session`,
      interaction: {
        kind: 'approval',
        message: 'Rename the Workspace to RESULT-MARKER',
        operationName: 'workspaces.rename',
        args: { workspaceId, newName: 'RESULT-MARKER', code: source },
        details: { workspaceId, newName: 'RESULT-MARKER', output: 'RESULT-MARKER' }
      },
      createdAt: toDate(createdAt).toISOString(),
      expiresAt: toDate(createdAt + ttl).toISOString()
    })

    return executionId
  })

const inboxOf = (userId: string) =>
  Effect.flatMap(InboxQueries, queries => queries.items({ workspaceId, userId: UserId.make(userId), filter: 'inbox' }))

const approvalItems = (userId: string, executionId: string) =>
  Effect.map(inboxOf(userId), items =>
    items.filter(item => item.subject.kind === 'mcp_approval' && item.subject.id === executionId)
  )

contract('A hosted MCP approval in the Inbox, against Postgres', () => {
  it.live('reaches the people who may decide it and no one else, naming only the tool and the Workspace', () =>
    Effect.gen(function* () {
      yield* seed
      const executionId = yield* paused()

      for (const decider of [owner, admin]) {
        const [item, ...rest] = yield* approvalItems(decider, executionId)

        expect(rest).toEqual([])
        expect(item).toMatchObject({ action: 'decide', notifications: [{ kind: 'approval_waiting' }] })
        expect(item?.notifications.map(notification => notification.payload)).toEqual([
          { toolName: 'workspaces.rename', workspaceName: 'Acme' }
        ])

        const shown = (item?.notifications ?? [])
          .flatMap(notification => Object.values(renderNotification(notification)))
          .join('\n')

        expect(shown).toContain('workspaces.rename')
        expect(shown).not.toContain('MARKER')
      }

      expect(yield* approvalItems(member, executionId)).toEqual([])
      expect(
        yield* Effect.flip((yield* HostedMcpApprovalService).decide(human(member), executionId, 'accept'))
      ).toBeInstanceOf(ForbiddenError)
    }).pipe(Effect.provide(layer))
  )

  it.live('records the decision for the Audit log and resolves the item for every recipient', () =>
    Effect.gen(function* () {
      const executionId = yield* paused()

      expect(yield* (yield* HostedMcpApprovalService).decide(human(admin), executionId, 'accept')).toMatchObject({
        status: 'decision_recorded',
        replayed: false
      })

      const audit = yield* listAuditEvents(yield* Db, { workspaceId, entityId: executionId })

      expect(audit.items.map(event => [event.action, event.actorId, event.entityType, event.metadata])).toEqual([
        ['mcp_approval_approved', admin, 'mcp_approval', { tool: 'workspaces.rename' }]
      ])

      for (const recipient of [owner, admin]) expect(yield* approvalItems(recipient, executionId)).toEqual([])
    }).pipe(Effect.provide(layer))
  )

  it.live('resolves the item for everyone once the approval expires undecided', () =>
    Effect.gen(function* () {
      const executionId = yield* paused(60_000, 120_000)
      const approvals = yield* HostedMcpApprovalService

      expect(yield* approvalItems(owner, executionId)).toHaveLength(1)

      yield* approvals.expireDue(workspaceId)

      for (const recipient of [owner, admin]) expect(yield* approvalItems(recipient, executionId)).toEqual([])
    }).pipe(Effect.provide(layer))
  )
})
