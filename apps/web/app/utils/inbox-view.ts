import type { InboxItem, MyTeamsCard, Question, Runner } from '@kitman/core'
import type { InboxChange } from './inbox-atoms'
import { runStatus } from './run-status'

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
      kind === 'project_update' ||
      kind === 'runner')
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

/** The item's Notifications since it was last read, else its newest one. */
export const whatChanged = (item: InboxItem) => {
  const unread = item.notifications.filter(notification => notification.readAt === undefined)

  return unread.length > 0 ? unread : item.notifications.slice(0, 1)
}

export type InboxSubject =
  | { readonly kind: 'task'; readonly ref: string; readonly runId?: string }
  | { readonly kind: 'run'; readonly runId: string }
  | { readonly kind: 'proposal'; readonly proposalId: string }
  | { readonly kind: 'memory'; readonly memoryId: string }
  | { readonly kind: 'mcp_approval'; readonly executionId: string }
  | { readonly kind: 'project_update'; readonly projectId: string; readonly projectName: string }
  | { readonly kind: 'runner'; readonly runnerId: string }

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
    case 'project_update': {
      const payload = item.notifications.find(notification => notification.payload.projectId)?.payload

      return {
        kind: 'project_update',
        projectId: payload?.projectId ?? '',
        projectName: payload?.projectName ?? 'Project'
      }
    }

    case 'runner':
      return { kind: 'runner', runnerId: item.subject.id }
  }
}

export type InboxRowAction = {
  readonly label: string
  /** The accessible name: the action and what it acts on. */
  readonly name: string
  /** Absent for an action that opens the item. */
  readonly answer?: { readonly questionId: string; readonly stepKey: string; readonly value: string }
  readonly recommended?: true
}

export type InboxRow = {
  readonly key: string
  readonly item: InboxItem
  readonly subject: string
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

const aboutTask = (item: InboxItem) => {
  const payload = item.notifications.find(notification => notification.payload.taskKey !== undefined)?.payload

  return [payload?.taskKey, payload?.taskTitle].filter(part => part !== undefined).join(' ')
}

/**
 * The Inbox's rows: progress alone makes none, and a Question's row carries its options, until its Run has no open
 * Question left that the person has not just answered.
 */
export const inboxRows = (
  items: readonly InboxItem[],
  input: {
    /** A Run's Questions, while they are being read undefined. */
    readonly questionsOf: (runId: string) => readonly Question[] | undefined
    readonly answered: ReadonlySet<string>
  }
): readonly InboxRow[] =>
  items.flatMap(item => {
    if (item.action === undefined && item.notifications.every(notification => notification.kind === 'run_progress'))
      return []

    const label = inboxActionLabel(item)

    const questions =
      item.action === 'answer' && item.subject.kind === 'run'
        ? input
            .questionsOf(item.subject.id)
            ?.filter(question => question.status === 'open' && !input.answered.has(question.id))
        : undefined

    if (questions?.length === 0) return []

    const question = questions?.[0]
    const subject = question?.prompt ?? (aboutTask(item) || inboxHeadline(item))

    const answers =
      question?.options?.map(value => ({
        label: value,
        name: `Answer “${value}”${value === question.recommended ? ' (recommended)' : ''}: ${subject}`,
        answer: { questionId: question.id, stepKey: question.stepKey, value },
        ...(value === question.recommended ? { recommended: true as const } : undefined)
      })) ?? []

    const opens = label !== undefined && (answers.length === 0 || question?.freeText === true)

    return [
      {
        key: subjectKey(item.subject),
        item,
        subject,
        ...(question === undefined ? undefined : { question }),
        actions: [...answers, ...(opens ? [{ label, name: `${label}: ${subject}` }] : [])]
      }
    ]
  })

/** A Run listed on a My Teams card, by its served display, named for the card's Task or else the Run itself. */
export const cardRunStatus = (card: MyTeamsCard, run: MyTeamsCard['runs'][number]) => {
  if (card.task === undefined) return runStatus(run.display.state, `Run ${run.loopId} ${run.id}`)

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
