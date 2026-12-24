import { describe, expect, it } from '@effect/vitest'
import { createId, renderNotification } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { hostedMcpApprovals, members, organizations, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { InboxQueries } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Redacted from 'effect/Redacted'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { createHostedMcpRoutes } from '../routes/hosted-mcp'
import { AgentToolService } from './agent-tool.service'
import { ApprovalQueueService, ApprovalQueueServiceLive } from './approval-queue.service'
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
  ApprovalQueueServiceLive.pipe(Layer.provide(database)),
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
        yield* Effect.flip((yield* HostedMcpApprovalService).decide(human(member), executionId, 'allow'))
      ).toBeInstanceOf(ForbiddenError)
    }).pipe(Effect.provide(layer))
  )

  it.live('records the decision for the Audit log and resolves the item for every recipient', () =>
    Effect.gen(function* () {
      const executionId = yield* paused()

      expect(yield* (yield* HostedMcpApprovalService).decide(human(admin), executionId, 'allow')).toMatchObject({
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

  it.live('reads as a person-only decision naming the tool, and takes only its option ids', () =>
    Effect.gen(function* () {
      const executionId = yield* paused()

      const page = yield* (yield* ApprovalQueueService).list({
        actor: human(admin),
        workspaceRole: 'admin',
        workspaceId,
        teamId: `${id}-team`,
        includeMcp: true,
        query: { type: 'mcp' }
      })

      const decision = page.items.find(item => item.id === executionId)?.decision

      expect(decision).toMatchObject({ kind: 'person_approval', unanswered: { waits: true } })
      expect(decision?.options?.map(option => [option.id, option.action])).toEqual([
        ['allow', 'Allow workspaces.rename'],
        ['deny', 'Deny']
      ])
      expect(decision?.options?.[0]?.consequence).toContain('Runs workspaces.rename once')

      const approvals = yield* HostedMcpApprovalService

      for (const answer of ['Allow', 'approve', 'accept'])
        expect(yield* Effect.flip(approvals.decide(human(admin), executionId, answer))).toMatchObject({
          message: expect.stringContaining('one of the option ids allow, deny')
        })

      expect(yield* approvalItems(admin, executionId)).toHaveLength(1)
    }).pipe(Effect.provide(layer))
  )

  it.live(
    'never runs the tool a person denied, and runs the one they allowed once',
    () =>
      Effect.gen(function* () {
        const ran: string[] = []
        const services = yield* Effect.context<Layer.Success<typeof layer>>()

        const run = Effect.runPromiseWith(
          services.pipe(
            Context.add(
              AgentToolService,
              AgentToolService.of({
                dispatch: (_actor, operation) =>
                  Effect.sync(() => {
                    ran.push(operation)

                    // SAFETY: test double; Code Mode returns whatever the operation gave.
                    return { id: workspaceId } as never
                  })
              })
            )
          )
        )

        const app = new Elysia()
          .derive(() => ({ actor: { ...human(admin), activeWorkspaceId: workspaceId }, run }))
          .group('/v1', routes => routes.use(createHostedMcpRoutes()))

        const send = (path: string, body: JsonValue) =>
          Effect.promise(() =>
            app
              .handle(
                new Request(`http://localhost/v1${path}`, {
                  method: 'POST',
                  headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
                  body: encodeJsonStringSync(body)
                })
              )
              .then(response => response.text().then(text => ({ status: response.status, text })))
          )

        /** The approval a Workspace rename through Code Mode waits on. */
        const called = Effect.gen(function* () {
          const db = yield* Db

          const waiting = db
            .select({ executionId: hostedMcpApprovals.executionId })
            .from(hostedMcpApprovals)
            .where(
              and(
                eq(hostedMcpApprovals.workspaceId, workspaceId),
                eq(hostedMcpApprovals.status, 'waiting_for_interaction'),
                eq(hostedMcpApprovals.approvalActorKey, `human:${admin}`)
              )
            )

          yield* send('/mcp', {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'execute',
              arguments: {
                code: `async ({ kitman }) => await kitman.workspaces.update({ workspaceId: '${workspaceId}', input: { name: 'Renamed' } })`
              }
            }
          })

          const [approval] = yield* waiting

          return approval === undefined ? yield* Effect.die('the call did not wait') : approval.executionId
        })

        const denied = yield* called
        const refusal = yield* send(`/mcp/approvals/${denied}/answer`, { value: 'deny' })

        expect(refusal.status).toBe(200)
        expect(refusal.text).toContain('execution_rejected')
        expect(ran).toEqual([])

        const audit = yield* listAuditEvents(yield* Db, { workspaceId, entityId: denied })

        expect(audit.items.map(event => [event.action, event.metadata])).toEqual([
          ['mcp_approval_rejected', { tool: 'updateWorkspace' }]
        ])

        // A denied call stays denied, whatever is answered after.
        yield* send(`/mcp/approvals/${denied}/answer`, { value: 'allow' })
        expect(ran).toEqual([])

        yield* send(`/mcp/approvals/${yield* called}/answer`, { value: 'allow' })
        expect(ran).toEqual(['updateWorkspace'])
      }).pipe(Effect.provide(layer)),
    60_000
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
