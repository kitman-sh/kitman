import { missionCopy } from '~~/shared/types/mission-copy'
import type { InboxItem, MyTeamsCard, Notification, Question, Runner } from '@kitman/core'
import { changeDiscarded } from '@kitman/core/browser'
import { questionChoices } from '@kitman/core/question-choices'
import { pmInterruptionOf } from '@kitman/core/pm-interruption'
import type { InboxChange } from './inbox-atoms'
import { runStatus, type RunStatusRole } from './run-status'

type Action = NonNullable<InboxItem['action']>

const actionLabels: Record<Action, string> = {
  answer: 'Answer',
  review: 'Review',
  decide: 'Decide',
  retry: 'Retry',
  runner_offline: 'Runner offline',
  start: 'Start'
}

/** What a row is headed with: the Task's key, else the newest Notification's title. */
export const inboxHeadline = (item: InboxItem) => {
  const [latest] = item.notifications

  return latest?.payload.taskKey ?? latest?.title ?? ''
}

/** Answered PM interruptions, Questions a PM asked or handed on, that the person rates. */
export const ratablePmQuestions = (questions: readonly Question[], userId: string) =>
  questions.filter(question => question.status === 'answered' && pmInterruptionOf(question)?.raterId === userId)

/** The label of the action an item asks for. */
export const inboxActionLabel = (item: InboxItem) => (item.action === undefined ? undefined : actionLabels[item.action])

const at = (from: Date, days: number, hours: number) =>
  new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, hours, 0)

/** H's choices: three hours from now, tomorrow at nine, and next Monday at nine. */
export const snoozePresets = (now: Date) => [
  { label: 'Later today', until: new Date(now.getTime() + 3 * 60 * 60 * 1000) },
  { label: 'Tomorrow', until: at(now, 1, 9) },
  { label: 'Next week', until: at(now, (8 - now.getDay()) % 7 || 7, 9) }
]

/** The Snooze menu: the presets, then "Pick a date…", which asks for a date and time of one's own. */
export const snoozeMenu = (now: Date, snooze: (until: string) => void, pick: () => void) => [
  [
    ...snoozePresets(now).map(preset => ({ label: preset.label, onSelect: () => snooze(preset.until.toISOString()) })),
    { label: 'Pick a date…', onSelect: pick }
  ]
]

const twoDigits = (value: number) => String(value).padStart(2, '0')

/** The picked snooze shown first, in a `datetime-local` field's format: tomorrow at nine. */
export const snoozePickDefault = (now: Date) => {
  const tomorrow = at(now, 1, 9)

  return `${tomorrow.getFullYear()}-${twoDigits(tomorrow.getMonth() + 1)}-${twoDigits(tomorrow.getDate())}T09:00`
}

/** When a `datetime-local` value snoozes until, in local time, or why it cannot: none given, or no longer to come. */
export const pickedSnooze = (value: string, now: Date): Date | 'missing' | 'gone' => {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value)

  if (parts === null) return 'missing'

  const [year, month, day, hours, minutes] = parts.slice(1).map(Number)
  const until = new Date(year ?? 0, (month ?? 1) - 1, day, hours, minutes)

  if (Number.isNaN(until.getTime())) return 'missing'

  return until.getTime() > now.getTime() ? until : 'gone'
}

export type InboxCommand =
  | 'next'
  | 'previous'
  | 'open'
  | 'close'
  | 'done'
  | 'read'
  | 'snooze'
  | 'undo'
  | 'reply'
  | 'help'

/** The Inbox's shortcuts, each with the visible control that does the same. */
export const inboxShortcuts = [
  { key: 'j', label: 'J', command: 'next', does: 'Focus the next item', control: 'Tab to the next row' },
  {
    key: 'k',
    label: 'K',
    command: 'previous',
    does: 'Focus the previous item',
    control: 'Shift+Tab to the row before'
  },
  { key: 'enter', label: 'Enter', command: 'open', does: 'Open the focused item', control: "Click the item's title" },
  {
    key: 'escape',
    label: 'Esc',
    command: 'close',
    does: 'Close the open item',
    control: 'The close button on the item'
  },
  {
    key: 'e',
    label: 'E',
    command: 'done',
    does: 'Mark the focused or open item done',
    control: 'The Done button on each row and on the open item'
  },
  {
    key: 'u',
    label: 'U',
    command: 'read',
    does: 'Mark the focused item read or unread',
    control: 'The Read or Unread button on each row'
  },
  {
    key: 'h',
    label: 'H',
    command: 'snooze',
    does: 'Snooze the focused or open item',
    control: 'The Snooze menu on each row and on the open item'
  },
  { key: 'z', label: 'Z', command: 'undo', does: 'Undo the last done or snooze', control: 'Undo in the notice' },
  {
    key: 'c',
    label: 'C',
    command: 'reply',
    does: 'Reply on the open Task',
    control: 'The comment box in the Task timeline'
  },
  { key: 's', label: 'S', command: undefined, does: "Change the open Task's state", control: 'The State menu' },
  { key: 'p', label: 'P', command: undefined, does: "Change the open Task's Priority", control: 'The Priority menu' },
  { key: 'a', label: 'A', command: undefined, does: "Change the open Task's assignee", control: 'The Assignee menu' },
  {
    key: 'r',
    label: 'R',
    command: undefined,
    does: 'Start a Run for the open Task',
    control: 'The Start run menu on the Task'
  },
  { key: '?', label: '?', command: 'help', does: 'Show these shortcuts', control: 'The Keyboard shortcuts button' }
] as const satisfies readonly {
  readonly key: string
  readonly label: string
  /** Empty for the open subject's own shortcuts, which its pane handles. */
  readonly command: InboxCommand | undefined
  readonly does: string
  readonly control: string
}[]

export const inboxCommandFor = (key: string): InboxCommand | undefined =>
  inboxShortcuts.find(shortcut => shortcut.key === key)?.command

type Subject = InboxItem['subject']

export const subjectKey = (subject: Subject) => `${subject.kind}:${subject.id}`

export const subjectOfKey = (key: string | undefined): Subject | undefined => {
  const at = key?.indexOf(':') ?? -1
  const kind = key?.slice(0, at)

  return key !== undefined &&
    (kind === 'task' ||
      kind === 'run' ||
      kind === 'proposal' ||
      kind === 'memory' ||
      kind === 'mcp_approval' ||
      kind === 'mission_update' ||
      kind === 'runner' ||
      kind === 'mission' ||
      kind === 'forge_connection' ||
      kind === 'agent_rule')
    ? { kind, id: key.slice(at + 1) }
    : undefined
}

/** The item to focus once `leaving` leaves the list: the next one, else the one before. */
export const focusAfterLeaving = (keys: readonly string[], leaving: string) => {
  const index = keys.indexOf(leaving)

  if (index === -1) return keys[0]

  return keys[index + 1] ?? keys[index - 1]
}

/** The change that takes back a done or a snooze. */
export const undoOf = (change: InboxChange): InboxChange | undefined => {
  switch (change.kind) {
    case 'done':
      return { kind: 'undone' }
    case 'snooze':
      return { kind: 'unsnooze' }
    default:
      return undefined
  }
}

/** The items' Notifications since they were last read, else the newest one, newest first. */
export const whatChanged = (items: readonly InboxItem[]) => {
  const notifications = items
    .flatMap(item => item.notifications)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))

  const unread = notifications.filter(notification => notification.readAt === undefined)

  return unread.length > 0 ? unread : notifications.slice(0, 1)
}

export type InboxSubject =
  | { readonly kind: 'task'; readonly ref: string; readonly runId?: string }
  | { readonly kind: 'run'; readonly runId: string }
  | { readonly kind: 'proposal'; readonly proposalId: string }
  | { readonly kind: 'memory'; readonly memoryId: string }
  | { readonly kind: 'mcp_approval'; readonly executionId: string }
  | { readonly kind: 'mission_update'; readonly projectId: string; readonly projectName: string }
  | { readonly kind: 'runner'; readonly runnerId: string }
  | { readonly kind: 'mission'; readonly projectId: string }
  | { readonly kind: 'forge_connection' }
  | { readonly kind: 'agent_rule' }

/** What the open item shows: a Task, and a Run on a Task, in the Task pane. */
export const inboxSubjectOf = (item: InboxItem): InboxSubject => {
  const taskKey = item.notifications.find(notification => notification.payload.taskKey !== undefined)?.payload.taskKey

  switch (item.subject.kind) {
    case 'task':
      return { kind: 'task', ref: taskKey ?? item.subject.id }
    case 'run':
      return taskKey === undefined
        ? { kind: 'run', runId: item.subject.id }
        : { kind: 'task', ref: taskKey, runId: item.subject.id }
    case 'proposal':
      return { kind: 'proposal', proposalId: item.subject.id }
    case 'memory':
      return { kind: 'memory', memoryId: item.subject.id }
    case 'mcp_approval':
      return { kind: 'mcp_approval', executionId: item.subject.id }
    case 'mission_update': {
      const payload = item.notifications.find(notification => notification.payload.projectId)?.payload

      return {
        kind: 'mission_update',
        projectId: payload?.projectId ?? '',
        projectName: payload?.projectName ?? missionCopy.noun
      }
    }

    case 'runner':
      return { kind: 'runner', runnerId: item.subject.id }
    case 'mission':
      return { kind: 'mission', projectId: item.subject.id }
    case 'forge_connection':
      return { kind: 'forge_connection' }
    case 'agent_rule':
      return { kind: 'agent_rule' }
  }
}

export type InboxRowAction = {
  readonly label: string
  /** The accessible name: the action and what it acts on. */
  readonly name: string
  /** Absent for an action that opens the item. */
  readonly answer?: {
    readonly questionId: string
    readonly stepKey: string
    readonly value: string
    /** The answer as the person reads it. */
    readonly label: string
  }
  readonly recommended?: true
}

/** A row's outcome at a glance. `update` is news that asks nothing and settles nothing. */
export type InboxOutcome = 'succeeded' | 'failed' | 'needs_you' | 'canceled' | 'update'

export type InboxRow = {
  /** The Task's key, else the one item's subject key: it stays while the row's items come and go. */
  readonly key: string
  /** The item the row opens and answers: the first that asks for an action, else the newest. */
  readonly item: InboxItem
  /** Every item the row stands for, newest first; read, snooze and done act on all of them. */
  readonly items: readonly InboxItem[]
  readonly subject: string
  /** The Task's key, else the newest Notification's title. */
  readonly headline: string
  readonly title?: string
  /** What happened last, without the Task it happened to. */
  readonly event: string
  readonly latest: Notification
  readonly latestAt: string
  readonly count: number
  readonly unread: number
  readonly outcome: InboxOutcome
  readonly question?: Question
  readonly actions: readonly InboxRowAction[]
}

/** The Task an item's notifications name, when they give its title. */
export const inboxTask = (item: InboxItem) => {
  const payload = item.notifications.find(notification => notification.payload.taskTitle !== undefined)?.payload

  return payload?.taskTitle === undefined
    ? undefined
    : { ...(payload.taskKey === undefined ? undefined : { taskKey: payload.taskKey }), title: payload.taskTitle }
}

const taskPayload = (item: InboxItem) =>
  item.notifications.find(notification => notification.payload.taskKey !== undefined)?.payload

const aboutTask = (item: InboxItem) => {
  const payload = taskPayload(item)

  return [payload?.taskKey, payload?.taskTitle].filter(part => part !== undefined).join(' ')
}

const eventOf = (notification: Notification) => {
  const task = [notification.payload.taskKey, notification.payload.taskTitle]
    .filter(part => part !== undefined)
    .join(' ')

  return task !== '' && notification.title !== task ? notification.title : notification.body
}

const outcomeOfNotification = (notification: Notification): InboxOutcome => {
  const { cause, stateCategory } = notification.payload

  switch (notification.kind) {
    case 'run_finished':
      return cause === changeDiscarded ? 'failed' : 'succeeded'
    case 'run_failed':
      return cause === 'canceled' ? 'canceled' : 'failed'
    case 'run_progress':
      if (cause === 'completed') return 'succeeded'

      if (cause === 'canceled') return 'canceled'

      return cause === 'failed' || cause === 'expired' ? 'failed' : 'update'
    case 'change_request_update':
      if (cause === 'merged' || cause === 'approved') return 'succeeded'

      if (cause === 'closed') return 'canceled'

      return cause === 'changes_requested' ? 'needs_you' : 'update'
    case 'state_changed':
      if (stateCategory === 'completed') return 'succeeded'

      return stateCategory === 'canceled' || stateCategory === 'duplicate' ? 'canceled' : 'update'
    case 'drift_unresolved':
    case 'delivery_conflicted':
      return 'failed'
    case 'question_waiting':
    case 'review_ready':
    case 'no_runner':
    case 'proposal_waiting':
    case 'memory_proposed':
    case 'approval_waiting':
    case 'start_blocked':
    case 'update_drafted':
    case 'idea_drafted':
    case 'gate_ready':
    case 'question_rating':
    case 'runner_problem':
    case 'forge_tokens_needed':
    case 'agent_rule_flagged':
    case 'assigned':
    case 'mentioned':
    case 'commented':
      return 'update'
  }
}

/** Needs you while any of the items asks for an action, else what the newest Notification settled. */
export const inboxOutcome = (items: readonly InboxItem[], latest: Notification): InboxOutcome =>
  items.some(item => item.action !== undefined) ? 'needs_you' : outcomeOfNotification(latest)

export const inboxOutcomes = {
  succeeded: { label: 'Succeeded', icon: 'i-lucide-circle-check', role: 'done' },
  failed: { label: 'Failed', icon: 'i-lucide-circle-x', role: 'failed' },
  needs_you: { label: 'Needs you', icon: 'i-lucide-circle-alert', role: 'needs-you' },
  canceled: { label: 'Canceled', icon: 'i-lucide-circle-slash', role: 'neutral' },
  update: { label: 'Update', icon: 'i-lucide-circle-dot', role: 'neutral' }
} as const satisfies Record<
  InboxOutcome,
  { readonly label: string; readonly icon: string; readonly role: RunStatusRole }
>

type ItemRow = Pick<InboxRow, 'key' | 'item' | 'subject' | 'question' | 'actions'>

const itemRow = (
  item: InboxItem,
  input: {
    readonly questionsOf: (runId: string) => readonly Question[] | undefined
    readonly answered: ReadonlySet<string>
  }
): ItemRow | undefined => {
  if (item.action === undefined && item.notifications.every(notification => notification.kind === 'run_progress'))
    return undefined

  const label = inboxActionLabel(item)

  const questions =
    item.action === 'answer' && item.subject.kind === 'run'
      ? input
          .questionsOf(item.subject.id)
          ?.filter(question => question.status === 'open' && !input.answered.has(question.id))
      : undefined

  if (questions?.length === 0) return undefined

  const question = questions?.[0]
  const subject = question?.prompt ?? (aboutTask(item) || inboxHeadline(item))

  const choices = question === undefined ? undefined : questionChoices(question)

  // Not everyone may allow a host at every level, which only the opened Question shows.
  const answers =
    question === undefined || choices === undefined || question.networkHost !== undefined
      ? []
      : choices.options.map(option => ({
          label: `Answer “${option.label}”`,
          name: `Answer “${option.label}”${option === choices.recommended ? ' (recommended)' : ''}: ${subject}`,
          answer: {
            questionId: question.id,
            stepKey: question.stepKey,
            value: option.answer,
            label: option.label
          },
          ...(option === choices.recommended ? { recommended: true as const } : undefined)
        }))

  const opens =
    label !== undefined && (choices === undefined || choices.takesOther || question?.networkHost !== undefined)

  return {
    key: groupKey(item),
    item,
    subject,
    ...(question === undefined ? undefined : { question }),
    actions: [...answers, ...(opens ? [{ label, name: `${label}: ${subject}` }] : [])]
  }
}

const groupKey = (item: InboxItem) => {
  const taskKey = taskPayload(item)?.taskKey

  return taskKey === undefined ? subjectKey(item.subject) : `task-key:${taskKey}`
}

const groupRow = (members: readonly [ItemRow, ...ItemRow[]]): InboxRow => {
  const lead = members.find(member => member.item.action !== undefined) ?? members[0]
  const items = members.map(member => member.item)

  const othersAsking = members.flatMap(member =>
    member === lead ? [] : member.actions.filter(action => action.answer === undefined)
  )

  const actions = [...lead.actions, ...othersAsking].filter(
    (action, index, all) =>
      action.answer !== undefined || all.findIndex(other => other.label === action.label) === index
  )

  const notifications = items.flatMap(item => item.notifications)

  const latest = notifications.reduce((newest, notification) =>
    notification.createdAt > newest.createdAt ? notification : newest
  )

  const task = taskPayload(lead.item)

  return {
    ...lead,
    items,
    actions,
    headline: task?.taskKey ?? latest.title,
    ...(task?.taskTitle === undefined ? undefined : { title: task.taskTitle }),
    event: eventOf(latest),
    latest,
    latestAt: items.reduce((newest, item) => (item.latestAt > newest ? item.latestAt : newest), lead.item.latestAt),
    count: notifications.length,
    unread: items.reduce((sum, item) => sum + item.unread, 0),
    outcome: inboxOutcome(items, latest)
  }
}

/**
 * The Inbox's rows, one per Task: progress alone makes none, and a Question's row carries its options, until its Run
 * has no open Question left that the person has not just answered.
 */
export const inboxRows = (
  items: readonly InboxItem[],
  input: {
    /** A Run's Questions, while they are being read undefined. */
    readonly questionsOf: (runId: string) => readonly Question[] | undefined
    readonly answered: ReadonlySet<string>
  }
): readonly InboxRow[] => {
  const groups = new Map<string, [ItemRow, ...ItemRow[]]>()

  for (const item of items) {
    const row = itemRow(item, input)

    if (row === undefined) continue

    const members = groups.get(row.key)

    if (members === undefined) groups.set(row.key, [row])
    else members.push(row)
  }

  return [...groups.values()].map(groupRow)
}

/**
 * Beside the open item a row has room for one action, which opens the item: Answer, opening the Question, while one of
 * its items asks one, else its first, naming the rest.
 */
export type CompactRowAction = {
  readonly opens: string
  /** The action its label leads with. */
  readonly lead: InboxItem['action']
}

export const compactRowAction = (
  row: Pick<InboxRow, 'key' | 'item' | 'items' | 'actions' | 'subject'>
): (InboxRowAction & CompactRowAction) | undefined => {
  const asking = row.items.find(item => item.action === 'answer')

  const labels = [
    ...new Set([
      ...(asking === undefined ? [] : [actionLabels.answer]),
      ...row.actions.map(action => (action.answer === undefined ? action.label : actionLabels.answer))
    ])
  ]

  const [primary, ...rest] = labels

  if (primary === undefined) return undefined

  return {
    label: rest.length === 0 ? primary : `${primary} +${rest.length}`,
    name: `${labels.join(', ')}: ${row.subject}`,
    opens: asking === undefined ? row.key : subjectKey(asking.subject),
    lead: asking === undefined ? row.item.action : 'answer'
  }
}

/** The row an `?item=` names: by its own key, or by the subject key of any item it holds. */
export const rowFor = (rows: readonly InboxRow[], key: string | undefined) =>
  key === undefined
    ? undefined
    : rows.find(row => row.key === key || row.items.some(member => subjectKey(member.subject) === key))

/** A Run listed on a My Teams card, by its served display, named for the card's Task or else the Run itself. */
export const cardRunStatus = (card: MyTeamsCard, run: MyTeamsCard['runs'][number]) => {
  if (card.task === undefined) return runStatus(run.display.state, `Run of ${run.loopId}`)

  return runStatus(
    run.display.state,
    run === card.runs[0] ? `Latest Run of ${card.task.key}` : `Run ${run.loopId} of ${card.task.key}`
  )
}

/** The Runners whose scope lets them take a Run in `teamId`, or a Run with no Team. */
export const runnersFor = <R extends Pick<Runner, 'ownership' | 'teamGrantIds'>>(
  runners: readonly R[],
  teamId: string | undefined
) =>
  runners.filter(runner => {
    switch (runner.ownership.kind) {
      case 'personal':
        return true
      case 'team':
        return runner.ownership.teamId === teamId
      case 'workspace':
        return runner.ownership.teamAccess === 'all' || (teamId !== undefined && runner.teamGrantIds.includes(teamId))
    }
  })
