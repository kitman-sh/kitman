import * as Schema from 'effect/Schema'
import type { Actor } from './actor'
import { UserId } from './ids'

export const NotificationKind = Schema.Literals([
  'question_waiting',
  'run_failed',
  'review_ready',
  'no_runner',
  'proposal_waiting',
  'memory_proposed',
  'approval_waiting',
  'assigned',
  'mentioned',
  'commented',
  'state_changed',
  'run_finished',
  'drift_unresolved',
  'run_progress',
  'change_request_update',
  'start_blocked',
  'update_drafted',
  'runner_problem',
  'delivery_conflicted',
  'idea_drafted',
  'gate_ready',
  'forge_tokens_needed',
  'question_rating',
  'agent_rule_flagged',
  'experiment_vetoed'
])

export type NotificationKind = typeof NotificationKind.Type

export const NotificationSubject = Schema.Struct({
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

export type NotificationSubject = typeof NotificationSubject.Type

/** What an item asks its recipient to do, while the Notification asking it is unresolved. */
export type InboxAction = 'answer' | 'review' | 'decide' | 'retry' | 'runner_offline' | 'start'

const actions: Partial<Record<NotificationKind, InboxAction>> = {
  question_waiting: 'answer',
  review_ready: 'review',
  proposal_waiting: 'decide',
  memory_proposed: 'decide',
  approval_waiting: 'decide',
  run_failed: 'retry',
  no_runner: 'runner_offline',
  start_blocked: 'start',
  update_drafted: 'review'
}

/** The kinds that ask for an action, and resolve when it is taken. */
export const actionKinds = NotificationKind.literals.filter(kind => actions[kind] !== undefined)

/** The kinds a Task's subscribers hear. */
export type TaskNews = 'commented' | 'state_changed' | 'run_progress' | 'change_request_update'

type RunOutcome = 'run_failed' | 'review_ready' | 'run_finished' | 'drift_unresolved' | 'start_blocked' | 'idea_drafted'

/** A cause of Notifications, with the people it concerns. */
export type NotificationCause = { readonly actor?: Actor } & (
  | { readonly kind: 'question_waiting'; readonly deliveryOwner?: UserId; readonly assignee?: UserId }
  | { readonly kind: RunOutcome; readonly deliveryOwner?: UserId }
  /** `recipients` in place of the Delivery Owner, when others can bring a Runner online. */
  | { readonly kind: 'no_runner'; readonly deliveryOwner?: UserId; readonly recipients?: readonly UserId[] }
  | { readonly kind: 'proposal_waiting' | 'memory_proposed' | 'approval_waiting'; readonly deciders: readonly UserId[] }
  | { readonly kind: 'assigned'; readonly assignee: UserId }
  | { readonly kind: 'mentioned'; readonly mentioned: readonly UserId[] }
  | { readonly kind: TaskNews; readonly subscribers: readonly UserId[] }
  | { readonly kind: 'update_drafted' | 'gate_ready'; readonly owner: UserId }
  | {
      readonly kind: 'runner_problem' | 'forge_tokens_needed' | 'agent_rule_flagged' | 'experiment_vetoed'
      readonly recipients: readonly UserId[]
    }
  | { readonly kind: 'delivery_conflicted'; readonly lead: UserId }
  | { readonly kind: 'question_rating'; readonly rater: UserId }
)

const people = (cause: NotificationCause): readonly (UserId | undefined)[] => {
  switch (cause.kind) {
    case 'question_waiting':
      return [cause.deliveryOwner, cause.assignee]
    case 'proposal_waiting':
    case 'memory_proposed':
    case 'approval_waiting':
      return cause.deciders
    case 'assigned':
      return [cause.assignee]
    case 'update_drafted':
    case 'gate_ready':
      return [cause.owner]
    case 'mentioned':
      return cause.mentioned
    case 'commented':
    case 'state_changed':
    case 'run_progress':
    case 'change_request_update':
      return cause.subscribers
    case 'runner_problem':
    case 'forge_tokens_needed':
    case 'agent_rule_flagged':
    case 'experiment_vetoed':
      return cause.recipients
    case 'no_runner':
      return cause.recipients ?? [cause.deliveryOwner]
    case 'delivery_conflicted':
      return [cause.lead]
    case 'question_rating':
      return [cause.rater]
    default:
      return [cause.deliveryOwner]
  }
}

/** Who a cause notifies, once each; nobody is told of their own action. */
export const notificationRecipients = (cause: NotificationCause): readonly UserId[] => {
  const actor = cause.actor?.type === 'human' ? cause.actor.id : undefined

  return [...new Set(people(cause))].filter((person): person is UserId => person !== undefined && person !== actor)
}

/** A Task's subscribers: its assignee, creator, commenters, people mentioned in it and followers, minus unsubscribers. */
export const taskSubscribers = (input: {
  readonly assignee?: UserId
  readonly creator?: UserId
  readonly commenters: readonly UserId[]
  readonly mentioned: readonly UserId[]
  readonly followers: readonly UserId[]
  readonly unsubscribed: readonly UserId[]
}): readonly UserId[] => {
  const unsubscribed = new Set(input.unsubscribed)

  return [
    ...new Set([input.assignee, input.creator, ...input.commenters, ...input.mentioned, ...input.followers])
  ].filter((person): person is UserId => person !== undefined && !unsubscribed.has(person))
}

/** A mention is the editor's shortcode naming a person by id, such as `[@ id="user-1" label="Ada"]`. */
const mention = /\[@\s[^\]]*?\bid="([^"]+)"[^\]]*\]/g

export const mentionsIn = (markdown: string | undefined): readonly UserId[] => [
  ...new Set(
    [...(markdown ?? '').matchAll(mention)].flatMap(match => (match[1] === undefined ? [] : [UserId.make(match[1])]))
  )
]

/** The people `after` mentions that `before` did not. */
export const newMentions = (before: string | undefined, after: string | undefined): readonly UserId[] => {
  const known = new Set(mentionsIn(before))

  return mentionsIn(after).filter(person => !known.has(person))
}

/** A recipient's Notification as the Inbox groups it. */
export type InboxNotification = {
  readonly id: string
  readonly kind: NotificationKind
  readonly subject: NotificationSubject
  readonly createdAt: Date
  readonly readAt?: Date
  readonly doneAt?: Date
  readonly snoozedUntil?: Date
  readonly resolvedAt?: Date
}

export const InboxFilter = Schema.Literals(['inbox', 'unread', 'snoozed', 'done'])

export type InboxFilter = typeof InboxFilter.Type

export type InboxItem<N extends InboxNotification = InboxNotification> = {
  readonly subject: NotificationSubject
  /** Newest first. */
  readonly notifications: readonly N[]
  readonly unread: number
  readonly latestAt: Date
  readonly action?: InboxAction
  readonly doneAt?: Date
  readonly snoozedUntil?: Date
}

const subjectKey = (subject: NotificationSubject) => `${subject.kind}:${subject.id}`

const itemOf = <N extends InboxNotification>(newest: readonly [N, ...N[]], now: Date): InboxItem<N> => {
  const [latest] = newest
  const open = newest.filter(entry => entry.doneAt === undefined)
  const asking = newest.find(entry => actions[entry.kind] !== undefined)
  const action = asking === undefined ? undefined : actions[asking.kind]
  const latestDone = newest.find(entry => entry.doneAt !== undefined)?.doneAt

  const snoozes = open.flatMap(entry =>
    entry.snoozedUntil !== undefined && entry.snoozedUntil > now ? [entry.snoozedUntil] : []
  )

  // A Notification without a snooze, such as a new one, brings the item back.
  const snoozedUntil =
    open.length > 0 && snoozes.length === open.length
      ? new Date(Math.max(...snoozes.map(until => until.getTime())))
      : undefined

  return {
    subject: latest.subject,
    notifications: newest,
    unread: newest.filter(entry => entry.readAt === undefined).length,
    latestAt: latest.createdAt,
    ...(action === undefined ? undefined : { action }),
    ...(open.length === 0 && latestDone !== undefined ? { doneAt: latestDone } : undefined),
    ...(snoozedUntil === undefined ? undefined : { snoozedUntil })
  }
}

const shows = (item: InboxItem, filter: InboxFilter) => {
  const done = item.doneAt !== undefined
  const snoozed = item.snoozedUntil !== undefined

  switch (filter) {
    case 'inbox':
      return !done && !snoozed
    case 'unread':
      return !done && !snoozed && item.unread > 0
    case 'snoozed':
      return snoozed
    case 'done':
      return done
  }
}

/** A recipient's items under `filter`, newest first; resolved Notifications have left the Inbox. */
export const inboxItems = <N extends InboxNotification>(
  notifications: readonly N[],
  options: { readonly now: Date; readonly filter: InboxFilter }
): readonly InboxItem<N>[] => {
  const bySubject = new Map<string, N[]>()

  for (const entry of notifications) {
    if (entry.resolvedAt !== undefined) continue
    const key = subjectKey(entry.subject)
    const entries = bySubject.get(key)

    if (entries === undefined) bySubject.set(key, [entry])
    else entries.push(entry)
  }

  return [...bySubject.values()]
    .flatMap(entries => {
      const [first, ...rest] = [...entries].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())

      return first === undefined ? [] : [itemOf([first, ...rest], options.now)]
    })
    .filter(item => shows(item, options.filter))
    .sort((left, right) => right.latestAt.getTime() - left.latestAt.getTime())
}
