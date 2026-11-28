import type { TeamTask } from '@kitman-sh/sdk/effect'
import { focusAfterLeaving } from './inbox-view'

type State = TeamTask['state']

/** What a triager does to a Task in Triage. */
export type TriageAction =
  | { readonly kind: 'accept'; readonly stateId?: string }
  | { readonly kind: 'decline'; readonly reason?: string }
  | { readonly kind: 'duplicate'; readonly canonicalTaskId: string }
  | { readonly kind: 'snooze'; readonly until: string }

/** What takes an action back. */
export type TriageUndo = { readonly kind: 'restore'; readonly state: State } | { readonly kind: 'unsnooze' }

export type TriageCommand =
  | 'next'
  | 'previous'
  | 'accept'
  | 'decline'
  | 'duplicate'
  | 'snooze'
  | 'move'
  | 'undo'
  | 'help'

/** The Triage queue's shortcuts, each with the visible control that does the same. */
export const triageShortcuts = [
  { key: 'j', label: 'J', command: 'next', does: 'Open the next Task', control: 'Click the next Task in the list' },
  {
    key: 'k',
    label: 'K',
    command: 'previous',
    does: 'Open the Task before',
    control: 'Click the Task before in the list'
  },
  { key: '1', label: '1', command: 'accept', does: 'Accept into a state', control: 'The Accept menu' },
  { key: '2', label: '2', command: 'decline', does: 'Decline with a reason', control: 'The Decline button' },
  {
    key: '3',
    label: '3',
    command: 'duplicate',
    does: 'Mark a duplicate of another Task',
    control: 'The Duplicate search'
  },
  { key: 'h', label: 'H', command: 'snooze', does: 'Snooze until later', control: 'The Snooze menu' },
  { key: 'm', label: 'M', command: 'move', does: 'Move to the Team that should own it', control: 'The Move button' },
  {
    key: 'z',
    label: 'Z',
    command: 'undo',
    does: 'Undo the last accept, decline or snooze',
    control: 'Undo in the notice'
  },
  { key: '?', label: '?', command: 'help', does: 'Show these shortcuts', control: 'The Keyboard shortcuts button' }
] as const satisfies readonly {
  readonly key: string
  readonly label: string
  readonly command: TriageCommand
  readonly does: string
  readonly control: string
}[]

export const triageCommandFor = (key: string): TriageCommand | undefined =>
  triageShortcuts.find(shortcut => shortcut.key === key)?.command

/** Decline and Duplicate move a Task into these. */
const notAccepted = new Set(['triage', 'canceled', 'duplicate'])

/** The states a Task is accepted into: the default first, then the rest in workflow order. */
export const acceptStates = (states: readonly State[], defaultStateId: string) =>
  states
    .filter(state => !notAccepted.has(state.category))
    .toSorted(
      (left, right) =>
        Number(right.id === defaultStateId) - Number(left.id === defaultStateId) || left.position - right.position
    )

export const triageUndoOf = (before: TeamTask, action: TriageAction): TriageUndo | undefined => {
  switch (action.kind) {
    case 'accept':
    case 'decline':
      return { kind: 'restore', state: before.state }
    case 'snooze':
      return { kind: 'unsnooze' }
    case 'duplicate':
      return undefined
  }
}

const reasons: Record<NonNullable<TeamTask['triageReason']>, string> = {
  non_member: 'Made by someone outside the Team',
  event: 'Made by an Event',
  unattended_run: 'Made by a Run no one launched',
  from_triage: 'Made in Triage'
}

const quoted = (names: readonly string[]) =>
  names.length <= 1
    ? `“${names[0] ?? ''}”`
    : `${names
        .slice(0, -1)
        .map(name => `“${name}”`)
        .join(', ')} and “${names.at(-1)}”`

/** Why the Task is in Triage, and the Triage Rules that applied to it there. */
export const whyHere = (task: TeamTask & { readonly appliedRules?: readonly string[] }) => {
  const reason = task.triageReason === undefined ? 'Moved into Triage' : reasons[task.triageReason]
  const rules = task.appliedRules ?? []

  if (rules.length === 0) return reason

  return `${reason}; Triage ${rules.length === 1 ? 'Rule' : 'Rules'} ${quoted(rules)} applied`
}

/** Who is on triage duty for the Task's Team, by name. */
export const onDutyFor = (
  task: Pick<TeamTask, 'team'>,
  onDuty: readonly { readonly teamId: string; readonly userId: string }[],
  name: (userId: string) => string | undefined
) => {
  const userId = onDuty.find(entry => entry.teamId === task.team.id)?.userId

  return userId === undefined ? undefined : name(userId)
}

/**
 * Which Task the pane shows once the list is read again: the next one when the open Task left it, the one before
 * when it was last, none when the list is empty, and the oldest on a wide screen when none was open.
 */
export const triageSelection = (input: {
  readonly before: readonly string[]
  readonly now: readonly string[]
  readonly open: string | undefined
  readonly wide: boolean
}) => {
  const { before, now, open } = input

  if (open === undefined) return input.wide ? now[0] : undefined

  if (!before.includes(open) || now.includes(open)) return open

  return focusAfterLeaving(
    before.filter(key => key === open || now.includes(key)),
    open
  )
}
