import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  inboxItems,
  mentionsIn,
  newMentions,
  notificationRecipients,
  taskSubscribers,
  type Actor,
  type InboxFilter,
  type InboxItem,
  type InboxNotification,
  type NotificationCause,
  type NotificationKind,
  type NotificationSubject,
  type Task,
  type TaskEvent,
  type TaskCannotStart,
  type TaskId,
  type WorkflowStateId,
  StateCategory,
  UserId,
  TaskNotFound
} from '../domain'
import { TaskRepository } from './ports'

/** The facts a Notification's fixed templates render; never Outputs, transcripts, source or secrets. */
export const NotificationPayload = Schema.Struct({
  taskKey: Schema.optionalKey(Schema.String),
  taskTitle: Schema.optionalKey(Schema.String),
  loopTitle: Schema.optionalKey(Schema.String),
  proposalTitle: Schema.optionalKey(Schema.String),
  /** The Code Mode operation a hosted MCP approval waits on. */
  toolName: Schema.optionalKey(Schema.String),
  workspaceName: Schema.optionalKey(Schema.String),
  /** The Question's name, the Run's status, the drifted constraint, or why agents could not start a Task's Run. */
  cause: Schema.optionalKey(Schema.String),
  /** The state a Task moved to, and its category. */
  state: Schema.optionalKey(Schema.String),
  stateCategory: Schema.optionalKey(StateCategory),
  changeRequestUrl: Schema.optionalKey(Schema.String),
  /** What a Run needs that Kitman could not choose, such as its Loop or repository. */
  missing: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The ChangeRequests a person can choose between for a missing `changeRequestId`, as links. */
  choices: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
  projectId: Schema.optionalKey(Schema.String),
  projectName: Schema.optionalKey(Schema.String),
  /** What a drafted Project Update was written from. */
  writtenFrom: Schema.optionalKey(
    Schema.Struct({ runs: Schema.Int, taskChanges: Schema.Int, since: Schema.optionalKey(Schema.String) })
  ),
  runnerName: Schema.optionalKey(Schema.String),
  /** A Runner Problem and the one command or action that fixes it. */
  problem: Schema.optionalKey(Schema.String),
  fix: Schema.optionalKey(Schema.String),
  /** A Project's or Milestone's target branch, and the branch it delivers into. */
  branch: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Schema.String),
  /** The files a delivery conflict is on, and how many more it is on than these. */
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  moreFiles: Schema.optionalKey(Schema.Int),
  /** A forge's host, the repositories there that need tokens and how many more, and when Runners stop without them. */
  host: Schema.optionalKey(Schema.String),
  repositories: Schema.optionalKey(Schema.Array(Schema.String)),
  moreRepositories: Schema.optionalKey(Schema.Int),
  endsAt: Schema.optionalKey(Schema.String),
  /** Why a Mission's PM passed a Question on to its person, or which Runners a Run waits for. */
  reason: Schema.optionalKey(Schema.String),
  /** The Run a Notification about another subject came from, for a recipient who may read it. */
  runId: Schema.optionalKey(Schema.String)
})

export type NotificationPayload = typeof NotificationPayload.Type

/** A Notification as stored for its recipient. */
export type StoredNotification = InboxNotification & {
  readonly workspaceId: string
  readonly recipientUserId: UserId
  /** The person who acted; empty when Kitman or an agent did. */
  readonly actorId?: UserId
  readonly payload: NotificationPayload
}

/** What one cause writes: a Notification for each recipient, once per recipient, subject, kind and `cause`. */
export type NotificationDraft = {
  readonly workspaceId: string
  readonly kind: NotificationKind
  readonly subject: NotificationSubject
  /** What makes the Notification distinct from another of its kind about the same subject. */
  readonly cause: string
  readonly actorId?: UserId
  readonly payload: NotificationPayload
  readonly recipients: readonly UserId[]
  readonly at: Date
  /** About a PM's Run or a Run one started, which pushes only its Questions. */
  readonly fromPm?: true
}

/** A subject whose Notifications are resolved, or every subject of a kind. */
type ResolvedSubject = Pick<NotificationSubject, 'kind'> & { readonly id?: string }

type Recipient = { readonly workspaceId: string; readonly userId: UserId }

/** Subjects the recipient may not see, such as a proposal citing a Transcript they cannot read; shown nowhere. */
export type Hidden = readonly NotificationSubject[]

type Viewer = Recipient & { readonly hidden?: Hidden }

/** How a Task's people stand to it, beyond its assignee and creator. */
export type TaskAudience = {
  readonly commenters: readonly UserId[]
  /** People mentioned in its description or comments. */
  readonly mentioned: readonly UserId[]
  readonly followers: readonly UserId[]
  readonly unsubscribed: readonly UserId[]
  /** The name and category of the state `audience` was asked about, when the Task's Team has it. */
  readonly stateName?: string
  readonly stateCategory?: StateCategory
}

/** People's Notifications. Infrastructure failures are defects. */
export class NotificationRepository extends Context.Service<
  NotificationRepository,
  {
    readonly insert: (draft: NotificationDraft) => Effect.Effect<void>
    /**
     * Resolves the subject's unresolved Notifications of these kinds, for everyone, or only those with `cause`; without
     * an `id`, those about any subject of its kind.
     */
    readonly resolve: (input: {
      readonly subject: ResolvedSubject
      readonly kinds: readonly NotificationKind[]
      readonly cause?: string
      readonly at: Date
    }) => Effect.Effect<void>
    /** Every unresolved Notification of the recipient's items that `filter` shows at `now`. */
    readonly inbox: (
      recipient: Viewer & { readonly filter: InboxFilter; readonly now: Date }
    ) => Effect.Effect<readonly StoredNotification[]>
    /** How many items the Inbox shows at `now`, and how many of those have something unread. */
    readonly counts: (recipient: Viewer & { readonly now: Date }) => Effect.Effect<InboxCounts>
    /** Sets these fields on the recipient's unresolved Notifications about the subjects. */
    readonly mark: (
      recipient: Recipient & {
        readonly subjects: readonly NotificationSubject[]
        readonly set: {
          readonly readAt?: Date | null
          readonly doneAt?: Date | null
          readonly snoozedUntil?: Date | null
        }
      }
    ) => Effect.Effect<void>
    readonly audience: (taskId: TaskId, stateId?: WorkflowStateId) => Effect.Effect<TaskAudience>
    readonly unsubscribe: (recipient: Recipient & { readonly taskId: TaskId; readonly at: Date }) => Effect.Effect<void>
    readonly taskInWorkspace: (workspaceId: string, taskId: TaskId) => Effect.Effect<boolean>
    /** What each of the Tasks still needs, from its newest unresolved Start Notification to anyone. */
    readonly cannotStart: (taskIds: readonly TaskId[]) => Effect.Effect<ReadonlyMap<TaskId, TaskCannotStart>>
    /** The Tasks with an unresolved Start Notification: those whose start was refused and is still wanted. */
    readonly refusedStarts: Effect.Effect<readonly TaskId[]>
  }
>()('@kitman/tasks/NotificationRepository') {}

/** A cause in the subject it is about, with what its Notifications show. */
export type NotificationRequest = NotificationCause & {
  readonly workspaceId: string
  readonly subject: NotificationSubject
  readonly cause: string
  readonly payload: NotificationPayload
  /** About a PM's Run or a Run one started, which pushes only its Questions. */
  readonly fromPm?: true
}

/** The port orchestration calls, inside the transaction of the change that causes or resolves Notifications. */
export class Notifications extends Context.Service<
  Notifications,
  {
    readonly notify: (request: NotificationRequest) => Effect.Effect<void>
    /**
     * Resolves the subject's Notifications of these kinds, or only those with `cause`; they leave the Inbox. A subject
     * without an `id` stands for every one of its kind, and takes a `cause`.
     */
    readonly resolve: (
      input: { readonly kinds: readonly NotificationKind[] } & (
        | { readonly subject: NotificationSubject; readonly cause?: string }
        | { readonly subject: ResolvedSubject; readonly cause: string }
      )
    ) => Effect.Effect<void>
    /** Notifies a Task's events: assignment, mentions and state changes. */
    readonly taskEvents: (events: readonly TaskEvent[]) => Effect.Effect<void>
    /** Tells a Task's subscribers about its Runs or ChangeRequests, once per `cause`. */
    readonly aboutTask: (input: {
      readonly taskId: TaskId
      readonly kind: 'run_progress' | 'change_request_update'
      readonly cause: string
      readonly payload: NotificationPayload
      readonly actor?: Actor
    }) => Effect.Effect<void>
    /** Notifies a comment on a Task: its subscribers, and the people it mentions. */
    readonly commented: (input: {
      /** The Task as the comment's transaction has it. */
      readonly task: Task
      readonly commentId: string
      readonly content: string
      readonly actor: Actor
    }) => Effect.Effect<void>
  }
>()('@kitman/tasks/Notifications') {}

const taskPayload = (task: Task) => ({ taskKey: task.key, taskTitle: task.title })

const userOf = (actor: Actor | undefined) => (actor?.type === 'human' ? UserId.make(actor.id) : undefined)

export const NotificationsLive = Layer.effect(
  Notifications,
  Effect.gen(function* () {
    const repository = yield* NotificationRepository
    const tasks = yield* TaskRepository

    const now = currentDate

    const notify = (request: NotificationRequest) =>
      Effect.gen(function* () {
        const recipients = notificationRecipients(request)

        if (recipients.length === 0) return
        const actorId = userOf(request.actor)

        yield* repository.insert({
          workspaceId: request.workspaceId,
          kind: request.kind,
          subject: request.subject,
          cause: request.cause,
          ...(actorId === undefined ? undefined : { actorId }),
          payload: request.payload,
          recipients,
          at: yield* now,
          ...(request.fromPm === true ? { fromPm: true } : undefined)
        })
      })

    const subscribersIn = (task: Task, audience: TaskAudience) => {
      const creator = userOf(task.creator)

      return taskSubscribers({
        ...audience,
        ...(task.assigneeId === undefined ? undefined : { assignee: task.assigneeId }),
        ...(creator === undefined ? undefined : { creator })
      })
    }

    const subscribersOf = (task: Task) =>
      Effect.map(repository.audience(task.id), audience => subscribersIn(task, audience))

    const about = (task: Task) => ({
      workspaceId: task.workspaceId,
      subject: { kind: 'task' as const, id: task.id },
      payload: taskPayload(task)
    })

    const mentioned = (
      task: Task,
      input: { before?: string | undefined; after: string | undefined; cause: string; actor: Actor }
    ) => {
      const people = newMentions(input.before, input.after)

      return people.length === 0
        ? Effect.void
        : notify({ ...about(task), kind: 'mentioned', mentioned: people, cause: input.cause, actor: input.actor })
    }

    const taskEvent = (event: TaskEvent) =>
      Effect.gen(function* () {
        const { task, actor } = event
        const cause = `${event._tag}:${task.revision}`

        switch (event._tag) {
          case 'TaskCreated':
            if (task.assigneeId !== undefined)
              yield* notify({ ...about(task), kind: 'assigned', assignee: task.assigneeId, cause, actor })
            yield* mentioned(task, { after: task.description, cause, actor })

            return
          case 'TaskAssigned':
            return yield* notify({ ...about(task), kind: 'assigned', assignee: event.assigneeId, cause, actor })
          case 'TaskEdited':
            if (event.description === undefined) return

            return yield* mentioned(task, {
              ...(event.previousDescription === undefined ? undefined : { before: event.previousDescription }),
              after: task.description,
              cause,
              actor
            })
          case 'TaskStateChanged': {
            const audience = yield* repository.audience(task.id, task.stateId)
            const { stateName: state, stateCategory } = audience

            return yield* notify({
              ...about(task),
              payload: {
                ...taskPayload(task),
                ...(state === undefined ? undefined : { state }),
                ...(stateCategory === undefined ? undefined : { stateCategory })
              },
              kind: 'state_changed',
              subscribers: subscribersIn(task, audience),
              cause,
              actor
            })
          }

          default:
            return
        }
      })

    return Notifications.of({
      notify,
      resolve: input =>
        Effect.flatMap(now, at =>
          repository.resolve({ ...input, ...(input.cause === undefined ? undefined : { cause: input.cause }), at })
        ),
      taskEvents: events => Effect.forEach(events, taskEvent, { discard: true }),
      aboutTask: input =>
        Effect.gen(function* () {
          const task = Option.getOrUndefined(yield* tasks.find(input.taskId))

          if (task === undefined) return

          yield* notify({
            ...about(task),
            payload: { ...taskPayload(task), ...input.payload },
            kind: input.kind,
            subscribers: yield* subscribersOf(task),
            cause: input.cause,
            ...(input.actor === undefined ? undefined : { actor: input.actor })
          })
        }),
      commented: input =>
        Effect.gen(function* () {
          const { task } = input
          const cause = `comment:${input.commentId}`
          const mentions = new Set(mentionsIn(input.content))

          // Someone the comment mentions hears of it once, as a mention.
          yield* notify({
            ...about(task),
            kind: 'commented',
            subscribers: (yield* subscribersOf(task)).filter(person => !mentions.has(person)),
            cause,
            actor: input.actor
          })
          yield* mentioned(task, { after: input.content, cause, actor: input.actor })
        })
    })
  })
)

export const InboxSubjects = Schema.Array(
  Schema.Struct({
    kind: Schema.Literals([
      'task',
      'run',
      'proposal',
      'memory',
      'mcp_approval',
      'mission_update',
      'runner',
      'mission',
      'forge_connection',
      'agent_rule',
      'experiment'
    ]),
    id: Schema.String
  })
)

export type InboxCounts = { readonly unread: number; readonly items: number }

export class InboxQueries extends Context.Service<
  InboxQueries,
  {
    readonly items: (
      recipient: Viewer & { readonly filter: InboxFilter }
    ) => Effect.Effect<readonly InboxItem<StoredNotification>[]>
    /** How many items the Inbox shows, and how many of those have something unread. */
    readonly counts: (recipient: Viewer) => Effect.Effect<InboxCounts>
  }
>()('@kitman/tasks/InboxQueries') {}

export const InboxQueriesLive = Layer.effect(
  InboxQueries,
  Effect.gen(function* () {
    const repository = yield* NotificationRepository

    const now = currentDate

    return InboxQueries.of({
      items: recipient =>
        Effect.gen(function* () {
          const at = yield* now

          return inboxItems(yield* repository.inbox({ ...recipient, now: at }), { now: at, filter: recipient.filter })
        }),
      counts: recipient => Effect.flatMap(now, at => repository.counts({ ...recipient, now: at }))
    })
  })
)

type Subjects = Recipient & { readonly subjects: readonly NotificationSubject[] }

export class InboxCommands extends Context.Service<
  InboxCommands,
  {
    readonly markRead: (input: Subjects) => Effect.Effect<void>
    readonly markUnread: (input: Subjects) => Effect.Effect<void>
    /** Done until a new Notification about the subject reopens it. */
    readonly markDone: (input: Subjects) => Effect.Effect<void>
    readonly markUndone: (input: Subjects) => Effect.Effect<void>
    /** Hides the items until `until`, or until a new Notification about the subject. */
    readonly snooze: (input: Subjects & { readonly until: Date }) => Effect.Effect<void>
    readonly unsnooze: (input: Subjects) => Effect.Effect<void>
    /** Stops the Tasks' comments and state changes notifying the person. */
    readonly unsubscribe: (
      input: Recipient & { readonly taskIds: readonly TaskId[] }
    ) => Effect.Effect<void, TaskNotFound>
  }
>()('@kitman/tasks/InboxCommands') {}

export const InboxCommandsLive = Layer.effect(
  InboxCommands,
  Effect.gen(function* () {
    const repository = yield* NotificationRepository

    const now = currentDate

    const mark = (input: Subjects, set: (at: Date) => Parameters<typeof repository.mark>[0]['set']) =>
      Effect.flatMap(now, at => repository.mark({ ...input, set: set(at) }))

    return InboxCommands.of({
      markRead: input => mark(input, at => ({ readAt: at })),
      markUnread: input => mark(input, () => ({ readAt: null })),
      markDone: input => mark(input, at => ({ doneAt: at })),
      markUndone: input => mark(input, () => ({ doneAt: null })),
      snooze: input => mark(input, () => ({ snoozedUntil: input.until })),
      unsnooze: input => mark(input, () => ({ snoozedUntil: null })),
      unsubscribe: input =>
        Effect.flatMap(now, at =>
          Effect.forEach(
            input.taskIds,
            taskId =>
              Effect.flatMap(repository.taskInWorkspace(input.workspaceId, taskId), found =>
                found ? repository.unsubscribe({ ...input, taskId, at }) : Effect.fail(new TaskNotFound({ taskId }))
              ),
            { discard: true }
          )
        )
    })
  })
)
