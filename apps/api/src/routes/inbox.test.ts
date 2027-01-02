import { CitedProposalAccess, RunOperations } from '@kitman/application'
import { encodeJsonStringSync } from '@kitman/core/json'
import { InboxList, projectRunnerStatus } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import {
  InboxCommands,
  InboxQueries,
  TaskQueries,
  TeamDirectory,
  type StoredNotification
} from '@kitman/tasks/application'
import { TaskId, TaskNotFound, UserId, type InboxItem } from '@kitman/tasks/domain'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { AgentBindings } from '../auth/agent-actor'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { ForgeContentAccess, ForgeContentAccessLive } from '../services/forge-content-access.service'
import { HostedMcpApprovalService } from '../services/hosted-mcp-approval.service'
import { MemoryService } from '../services/memory.service'
import { RunnerService } from '../services/runner.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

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

const asked: StoredNotification = {
  id: 'notification-1',
  workspaceId: 'ws_1',
  recipientUserId: UserId.make('user_1'),
  kind: 'question_waiting',
  subject: { kind: 'run', id: 'run-1' },
  actorId: UserId.make('user_2'),
  payload: { loopTitle: 'Build', taskKey: 'ENG-1', taskTitle: 'Ship it', cause: 'scope' },
  createdAt: toDate('2026-10-14T10:00:00.000Z')
}

/** How the Run shows now, whatever its notifications told. */
const succeededRun = shownRunStatus('succeeded')

const item: InboxItem<StoredNotification> = {
  subject: asked.subject,
  notifications: [asked],
  unread: 1,
  latestAt: asked.createdAt,
  action: 'answer'
}

const startedTask = shownTaskStatus({ name: 'In Progress', category: 'started' })

const onlineRunner = projectRunnerStatus(
  { problems: [], lastHeartbeatAt: '2026-10-14T10:00:00.000Z' },
  toDate('2026-10-14T10:00:00.000Z')
)

/** An item about another subject, whose Notification names the Run it came from. */
const itemAbout = (subject: StoredNotification['subject']): InboxItem<StoredNotification> => ({
  ...item,
  subject,
  notifications: [{ ...asked, subject, payload: { ...asked.payload, runId: 'run-1' } }]
})

type InboxCommandInput = Parameters<InboxCommands['Service']['markRead' | 'snooze' | 'unsubscribe']>[0]

const unused = () => Effect.die('not used')

/** A proposed Memory citing a Transcript of the `web` Team. */
const citesWeb = CitedProposalAccess.of({
  hidden: ({ readable }) =>
    Effect.map(readable({ teamId: 'web' }), shown => (shown ? [] : [{ kind: 'memory', id: 'memory-1' }]))
})

const proposedMemory = {
  id: 'memory-2',
  workspaceId: 'ws_1',
  scopeType: 'workspace',
  scopeId: 'ws_1',
  content: 'Name versions in full semver.',
  status: 'proposed',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'user_2',
  createdAt: '2026-10-14T09:00:00.000Z',
  updatedAt: '2026-10-14T09:00:00.000Z'
} as const

function testApp(
  options: {
    readonly member?: boolean
    readonly forgeContent?: ForgeContentAccess['Service']
    /** Whether the person may review proposed Memory, as owners and admins may. */
    readonly reviewer?: boolean
    readonly items?: readonly InboxItem<StoredNotification>[]
  } = {}
) {
  const received: unknown[] = []

  const access = WorkspaceAccessService.of({
    requireWorkspaceMember: () =>
      options.member === false
        ? Effect.fail(new ForbiddenError('Workspace membership required'))
        : Effect.succeed({ workspaceRole: options.reviewer === true ? 'admin' : 'member' })
  })

  const forgeContent =
    options.forgeContent ??
    Effect.runSync(
      ForgeContentAccess.pipe(
        Effect.provide(ForgeContentAccessLive.pipe(Layer.provide(Layer.succeed(WorkspaceAccessService, access))))
      )
    )

  const record =
    (name: string) =>
    (input: InboxCommandInput): Effect.Effect<void> =>
      Effect.sync(() => {
        received.push([name, input])
      })

  const context = Context.empty().pipe(
    Context.add(
      HostedMcpApprovalService,
      HostedMcpApprovalService.of({
        create: unused,
        decide: unused,
        resolveDecision: unused,
        settle: unused,
        expireDue: () => Effect.void
      })
    ),
    Context.add(
      InboxQueries,
      InboxQueries.of({
        items: input =>
          Effect.sync(() => {
            received.push(['items', input])

            return options.items ?? [item]
          }),
        counts: input =>
          Effect.sync(() => {
            received.push(['counts', input])

            return { items: 1, unread: 1 }
          })
      })
    ),
    Context.add(
      InboxCommands,
      InboxCommands.of({
        markRead: record('markRead'),
        markUnread: record('markUnread'),
        markDone: record('markDone'),
        markUndone: record('markUndone'),
        snooze: record('snooze'),
        unsnooze: record('unsnooze'),
        unsubscribe: input =>
          input.taskIds.includes(TaskId.make('task-gone'))
            ? Effect.fail(new TaskNotFound({ taskId: 'task-gone' }))
            : record('unsubscribe')(input)
      })
    ),
    Context.add(
      TeamDirectory,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        peopleAmong: (_: string, userIds: readonly string[]) =>
          Effect.succeed(
            [{ id: UserId.make('user_2'), name: 'Bea', email: 'bea@example.com' }].filter(person =>
              userIds.includes(person.id)
            )
          ),
        members: unused,
        create: unused,
        rename: unused,
        addMember: unused,
        removeMember: unused,
        teamsOf: unused
      } as never
    ),
    Context.add(
      RunOperations,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        projectedStatuses: (runIds: readonly string[]) =>
          Effect.succeed(new Map(runIds.map(runId => [runId, succeededRun]))),
        myTeams: (input: { readonly workspaceId: string; readonly userId: string }) =>
          Effect.sync(() => {
            received.push(['myTeams', input])

            return { needsYou: [], waitingOnYou: [], working: [], finished: [] }
          }),
        reviewQueue: (input: Parameters<RunOperations['Service']['reviewQueue']>[0]) =>
          Effect.sync(() => {
            received.push(['reviewQueue', input])

            return { items: [] }
          })
      } as never
    ),
    Context.add(
      TaskQueries,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        projectedStatuses: ({ taskIds }: { readonly taskIds: readonly string[] }) =>
          Effect.succeed(new Map(taskIds.flatMap(id => (id === 'task-gone' ? [] : [[id, startedTask] as const]))))
      } as never
    ),
    Context.add(
      RunnerService,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        projectedStatuses: (_: ActorContext, _workspaceId: string, runnerIds: readonly string[]) =>
          Effect.succeed(new Map(runnerIds.map(id => [id, onlineRunner])))
      } as never
    ),
    Context.add(
      MemoryService,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        proposals: (_: ActorContext, workspaceId: string) =>
          options.reviewer === true
            ? Effect.sync(() => {
                received.push(['memories', workspaceId])

                return [proposedMemory, { ...proposedMemory, id: 'memory-1' }]
              })
            : Effect.fail(new ForbiddenError('Workspace owner or admin required'))
      } as never
    ),
    Context.add(WorkspaceAccessService, access),
    Context.add(ForgeContentAccess, forgeContent),
    Context.add(CitedProposalAccess, citesWeb)
  )

  const app = createApp({
    context: Context.add(
      context,
      AgentBindings,
      AgentBindings.of({ holdsRunner: () => Effect.succeed(true), find: () => Effect.succeed({ workspaceId: 'ws_1' }) })
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: (input: { readonly headers: Headers }) =>
          Promise.resolve(
            input.headers.get('authorization') === null
              ? null
              : { agent: { id: 'agent-1', mode: 'autonomous', name: 'bot' } }
          )
      }
    } as never
  })

  const call = (method: string, path: string, body?: JsonValue, headers: Record<string, string> = {}) =>
    Effect.gen(function* () {
      const handler = yield* app

      const response = yield* Effect.promise(() =>
        handler.handle(
          new Request(`http://localhost/v1/workspaces/ws_1/inbox${path}`, {
            method,
            headers: { ...headers, ...(body === undefined ? undefined : { 'content-type': 'application/json' }) },
            ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
          })
        )
      )

      const json: unknown = yield* Effect.promise(() => response.json())

      return { status: response.status, json }
    })

  return { call, received }
}

const subjects = [{ kind: 'run', id: 'run-1' }]

describe('Inbox routes', () => {
  it.effect('lists the person’s items, rendered, with who acted and what the item asks', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      expect(yield* call('GET', '?filter=unread')).toEqual({
        status: 200,
        json: {
          items: [
            {
              subject: { kind: 'run', id: 'run-1', run: succeededRun },
              action: 'answer',
              unread: 1,
              latestAt: '2026-10-14T10:00:00.000Z',
              notifications: [
                {
                  id: 'notification-1',
                  workspaceId: 'ws_1',
                  recipientUserId: 'user_1',
                  kind: 'question_waiting',
                  subject: { kind: 'run', id: 'run-1' },
                  actorId: 'user_2',
                  actorName: 'Bea',
                  payload: asked.payload,
                  title: 'Build is waiting on your answer',
                  body: 'ENG-1 Ship it: the Question "scope" is open.',
                  link: '/runs/run-1',
                  createdAt: '2026-10-14T10:00:00.000Z'
                }
              ]
            }
          ]
        }
      })
      expect(received).toEqual([['items', { workspaceId: 'ws_1', userId: 'user_1', hidden: [], filter: 'unread' }]])
    })
  )

  it.effect('gives each item the status of its own subject alone, not of a Run its Notification names', () =>
    Effect.gen(function* () {
      const { call } = testApp({
        items: [
          item,
          itemAbout({ kind: 'task', id: 'task-1' }),
          itemAbout({ kind: 'task', id: 'task-gone' }),
          itemAbout({ kind: 'runner', id: 'runner-1' }),
          itemAbout({ kind: 'forge_connection', id: 'connection-1' })
        ]
      })

      const { json } = yield* call('GET', '')

      const { items } = yield* Schema.decodeUnknownEffect(InboxList)(json)

      expect(items.map(({ subject }) => subject)).toEqual([
        { kind: 'run', id: 'run-1', run: succeededRun },
        { kind: 'task', id: 'task-1', task: startedTask },
        { kind: 'task', id: 'task-gone' },
        { kind: 'runner', id: 'runner-1', runner: onlineRunner },
        { kind: 'forge_connection', id: 'connection-1' }
      ])
    })
  )

  it.effect('works items for the person and answers with the Inbox counts', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      expect(yield* call('POST', '/done', { subjects })).toEqual({ status: 200, json: { items: 1, unread: 1 } })
      expect(yield* call('POST', '/undone', { subjects })).toMatchObject({ status: 200 })
      expect(yield* call('POST', '/snooze', { subjects, until: '2026-10-15T09:00:00.000Z' })).toMatchObject({
        status: 200
      })
      expect(yield* call('GET', '/my-teams')).toMatchObject({ status: 200 })
      const recipient = { workspaceId: 'ws_1', userId: 'user_1', hidden: [] }

      expect(received).toEqual([
        ['markDone', { ...recipient, subjects }],
        ['counts', recipient],
        ['markUndone', { ...recipient, subjects }],
        ['counts', recipient],
        ['snooze', { ...recipient, subjects, until: toDate('2026-10-15T09:00:00.000Z') }],
        ['counts', recipient],
        ['myTeams', recipient]
      ])
    })
  )

  it.effect('reads the review queue with every proposed Memory a reviewer may decide, and none for anyone else', () =>
    Effect.gen(function* () {
      const reviewer = testApp({ reviewer: true })

      expect(yield* reviewer.call('GET', '/review-queue')).toEqual({ status: 200, json: { items: [] } })
      expect(reviewer.received).toEqual([
        ['memories', 'ws_1'],
        [
          'reviewQueue',
          {
            workspaceId: 'ws_1',
            userId: 'user_1',
            workspaceAdmin: true,
            memories: [proposedMemory, { ...proposedMemory, id: 'memory-1' }]
          }
        ]
      ])

      const member = testApp()

      expect((yield* member.call('GET', '/review-queue')).status).toBe(200)
      expect(member.received).toEqual([
        ['reviewQueue', { workspaceId: 'ws_1', userId: 'user_1', workspaceAdmin: false, memories: [] }]
      ])
    })
  )

  it.effect('leaves a proposed Memory citing a Transcript the reviewer may not read out of the review queue', () =>
    Effect.gen(function* () {
      const { call, received } = testApp({
        reviewer: true,
        forgeContent: ForgeContentAccess.of({ readable: (_, scope) => Effect.succeed(scope.teamId !== 'web') })
      })

      yield* call('GET', '/review-queue')

      expect(received).toContainEqual([
        'reviewQueue',
        { workspaceId: 'ws_1', userId: 'user_1', workspaceAdmin: true, memories: [proposedMemory] }
      ])
    })
  )

  it.effect('hides a proposal citing a Transcript the person may not read from the items and the counts', () =>
    Effect.gen(function* () {
      const { call, received } = testApp({
        forgeContent: ForgeContentAccess.of({ readable: (_, scope) => Effect.succeed(scope.teamId !== 'web') })
      })

      yield* call('GET', '')
      yield* call('GET', '/counts')

      const hidden = [{ kind: 'memory', id: 'memory-1' }]

      expect(received).toEqual([
        ['items', { workspaceId: 'ws_1', userId: 'user_1', hidden, filter: 'inbox' }],
        ['counts', { workspaceId: 'ws_1', userId: 'user_1', hidden }]
      ])
    })
  )

  it.effect('maps refusals to their statuses', () =>
    Effect.gen(function* () {
      const { call } = testApp()

      expect((yield* call('GET', '?filter=everything')).status).toBe(400)
      expect((yield* call('POST', '/read', { subjects: [] })).status).toBe(400)
      expect((yield* call('POST', '/snooze', { subjects, until: 'tomorrow' })).status).toBe(400)
      expect((yield* call('POST', '/unsubscribe', { taskIds: ['task-gone'] })).status).toBe(404)
      expect((yield* call('GET', '', undefined, { authorization: 'Bearer agent-token' })).status).toBe(403)
      expect((yield* testApp({ member: false }).call('GET', '/counts')).status).toBe(403)
    })
  )
})
