import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { RunOperations, type CitedProposalAccess } from '@kitman/application'
import {
  InboxCounts,
  InboxFilters,
  InboxList,
  InboxSnooze,
  InboxSubjects,
  InboxUnsubscribe,
  MyTeams,
  ReviewQueue,
  renderNotification,
  type InboxItem,
  type RowSubject
} from '@kitman/core'
import {
  InboxCommands,
  InboxQueries,
  TaskQueries,
  TeamDirectory,
  type Hidden,
  type StoredNotification
} from '@kitman/tasks/application'
import { TaskId, UserId, type InboxItem as DomainInboxItem } from '@kitman/tasks/domain'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { hiddenFrom } from '../services/cited-proposal-visibility'
import type { ForgeContentAccess } from '../services/forge-content-access.service'
import { HostedMcpApprovalService } from '../services/hosted-mcp-approval.service'
import { MemoryService } from '../services/memory.service'
import { RunnerService } from '../services/runner.service'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type InboxServices =
  | InboxQueries
  | InboxCommands
  | TeamDirectory
  | TaskQueries
  | RunOperations
  | RunnerService
  | WorkspaceAccessService
  | CitedProposalAccess
  | ForgeContentAccess
  | HostedMcpApprovalService
  | MemoryService

type InboxRouteContext = { readonly actor: ActorContext; readonly run: RunEffect<InboxServices> }

const parseContext = createAuthenticatedRouteContextParser<InboxRouteContext>()

type Recipient = { readonly workspaceId: string; readonly userId: UserId; readonly hidden: Hidden }

/** Runs `effect` for the person whose Inbox it is: a delegated agent works its person's; an autonomous agent has none. */
const forRecipient = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  workspaceId: string,
  effect: (recipient: Recipient, actor: ActorContext) => Effect.Effect<A, E, InboxServices>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return run(
    Effect.gen(function* () {
      if (actor.actorType === 'agent') return yield* new ForbiddenError('Autonomous agents have no Inbox')
      yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)
      yield* (yield* HostedMcpApprovalService).expireDue(workspaceId)

      const userId = UserId.make(actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId)

      return yield* effect({ workspaceId, userId, hidden: yield* hiddenFrom(actor, workspaceId) }, actor)
    })
  )
}

const counts = (recipient: Recipient) => Effect.flatMap(InboxQueries, queries => queries.counts(recipient))

const notificationOf = (notification: StoredNotification, names: ReadonlyMap<string, string>) => {
  const actorName = notification.actorId === undefined ? undefined : names.get(notification.actorId)

  return {
    id: notification.id,
    workspaceId: notification.workspaceId,
    recipientUserId: notification.recipientUserId,
    kind: notification.kind,
    subject: notification.subject,
    ...(notification.actorId === undefined ? undefined : { actorId: notification.actorId }),
    ...(actorName === undefined ? undefined : { actorName }),
    payload: notification.payload,
    ...renderNotification(notification),
    createdAt: notification.createdAt.toISOString(),
    ...(notification.readAt === undefined ? undefined : { readAt: notification.readAt.toISOString() })
  }
}

type Subject = DomainInboxItem<StoredNotification>['subject']

/** Reads the projected statuses of the Runs, Tasks and Runners among `subjects`, to give each subject its own. */
const statusesOf = (actor: ActorContext, workspaceId: string, subjects: readonly Subject[]) =>
  Effect.gen(function* () {
    const idsOf = (kind: Subject['kind']) => subjects.flatMap(subject => (subject.kind === kind ? [subject.id] : []))

    const statuses = yield* Effect.all(
      {
        run: Effect.flatMap(RunOperations, operations => operations.projectedStatuses(idsOf('run'))),
        task: Effect.flatMap(TaskQueries, queries =>
          queries.projectedStatuses({ workspaceId, taskIds: idsOf('task').map(id => TaskId.make(id)) })
        ),
        runner: Effect.flatMap(RunnerService, service => service.projectedStatuses(actor, workspaceId, idsOf('runner')))
      },
      { concurrency: 'unbounded' }
    )

    return ({ kind, id }: Subject): RowSubject => {
      if (kind !== 'run' && kind !== 'task' && kind !== 'runner') return {}

      const status = statuses[kind].get(id)

      return status === undefined ? {} : { [kind]: status }
    }
  })

const itemOf = (
  item: DomainInboxItem<StoredNotification>,
  names: ReadonlyMap<string, string>,
  statuses: RowSubject
): InboxItem => ({
  subject: { ...item.subject, ...statuses },
  ...(item.action === undefined ? undefined : { action: item.action }),
  unread: item.unread,
  latestAt: item.latestAt.toISOString(),
  ...(item.doneAt === undefined ? undefined : { doneAt: item.doneAt.toISOString() }),
  ...(item.snoozedUntil === undefined ? undefined : { snoozedUntil: item.snoozedUntil.toISOString() }),
  notifications: item.notifications.map(notification => notificationOf(notification, names))
})

const mark =
  (command: 'markRead' | 'markUnread' | 'markDone' | 'markUndone' | 'unsnooze') =>
  ({ params, body, ...context }: { params: { workspaceId: string }; body: InboxSubjects }) =>
    forRecipient(context, params.workspaceId, recipient =>
      Effect.gen(function* () {
        yield* (yield* InboxCommands)[command]({ ...recipient, subjects: body.subjects })

        return yield* counts(recipient)
      })
    )

const marking = {
  params: standard(Schema.Struct({ workspaceId: Schema.String })),
  body: standard(InboxSubjects),
  response: { 200: standardResponse(InboxCounts) }
}

export const InboxRoutes = new Elysia({ tags: ['Inbox'] })
  .get(
    '/workspaces/:workspaceId/inbox',
    ({ params, query, ...context }) =>
      forRecipient(context, params.workspaceId, (recipient, actor) =>
        Effect.gen(function* () {
          const items = yield* (yield* InboxQueries).items({ ...recipient, filter: query.filter ?? 'inbox' })

          // Only the people who caused the items are named.
          const actorIds = new Set(
            items.flatMap(item => item.notifications.flatMap(notification => notification.actorId ?? []))
          )

          const people = yield* (yield* TeamDirectory).peopleAmong(recipient.workspaceId, [...actorIds])
          const names = new Map<string, string>(people.map(person => [person.id, person.name]))

          const statusOf = yield* statusesOf(
            actor,
            recipient.workspaceId,
            items.map(item => item.subject)
          )

          return { items: items.map(item => itemOf(item, names, statusOf(item.subject))) }
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(Schema.Struct({ filter: Schema.optionalKey(Schema.Literals(InboxFilters)) })),
      response: { 200: standardResponse(InboxList) },
      detail: { description: 'Your Inbox in the Workspace: one item per subject, the newest first.' }
    }
  )
  .get(
    '/workspaces/:workspaceId/inbox/counts',
    ({ params, ...context }) => forRecipient(context, params.workspaceId, counts),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(InboxCounts) },
      detail: { description: 'How many items your Inbox shows, and how many have something unread.' }
    }
  )
  .get(
    '/workspaces/:workspaceId/inbox/my-teams',
    ({ params, query, ...context }) =>
      forRecipient(context, params.workspaceId, recipient =>
        // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
        Effect.map(
          Effect.flatMap(RunOperations, operations =>
            operations.myTeams({
              ...recipient,
              ...(query.teamId === undefined ? undefined : { teamId: query.teamId })
            })
          ),
          view => view as never
        )
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(Schema.Struct({ teamId: Schema.optionalKey(Schema.String) })),
      response: { 200: standardResponse(MyTeams) },
      detail: { description: 'The Runs on Tasks of your Teams, and Runs with no Task, by what they need.' }
    }
  )
  .get(
    '/workspaces/:workspaceId/inbox/review-queue',
    ({ params, ...context }) =>
      forRecipient(context, params.workspaceId, (recipient, actor) =>
        Effect.gen(function* () {
          const membership = yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, recipient.workspaceId)
          const hidden = new Set(recipient.hidden.flatMap(subject => (subject.kind === 'memory' ? [subject.id] : [])))

          const proposed = yield* (yield* MemoryService).proposals(actor, recipient.workspaceId).pipe(
            Effect.catchIf(
              error => error instanceof ForbiddenError,
              () => Effect.succeed([])
            )
          )

          const queue = yield* (yield* RunOperations).reviewQueue({
            workspaceId: recipient.workspaceId,
            userId: recipient.userId,
            workspaceAdmin: canManageWorkspace(membership),
            memories: proposed.filter(memory => !hidden.has(memory.id))
          })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return queue as never
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(ReviewQueue) },
      detail: {
        description:
          "Everything waiting on you, oldest first: ChangeRequests awaiting a person's review, plans to review, open Run Questions you may answer and proposed Memory."
      }
    }
  )
  .post('/workspaces/:workspaceId/inbox/read', mark('markRead'), marking)
  .post('/workspaces/:workspaceId/inbox/unread', mark('markUnread'), marking)
  .post('/workspaces/:workspaceId/inbox/done', mark('markDone'), marking)
  .post('/workspaces/:workspaceId/inbox/undone', mark('markUndone'), marking)
  .post('/workspaces/:workspaceId/inbox/unsnooze', mark('unsnooze'), marking)
  .post(
    '/workspaces/:workspaceId/inbox/snooze',
    ({ params, body, ...context }) =>
      forRecipient(context, params.workspaceId, recipient =>
        Effect.gen(function* () {
          yield* (yield* InboxCommands).snooze({ ...recipient, subjects: body.subjects, until: toDate(body.until) })

          return yield* counts(recipient)
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      body: standard(InboxSnooze),
      response: { 200: standardResponse(InboxCounts) }
    }
  )
  .post(
    '/workspaces/:workspaceId/inbox/unsubscribe',
    ({ params, body, ...context }) =>
      forRecipient(context, params.workspaceId, recipient =>
        Effect.gen(function* () {
          yield* (yield* InboxCommands).unsubscribe({ ...recipient, taskIds: body.taskIds.map(id => TaskId.make(id)) })

          return yield* counts(recipient)
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      body: standard(InboxUnsubscribe),
      response: { 200: standardResponse(InboxCounts) },
      detail: { description: 'Stop the Tasks’ comments and state changes reaching your Inbox.' }
    }
  )
