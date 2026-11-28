export type TaskListCommand =
  | 'next'
  | 'previous'
  | 'open'
  | 'close'
  | 'state'
  | 'priority'
  | 'assignee'
  | 'labels'
  | 'type'
  | 'create'
  | 'run'
  | 'move'
  | 'select'
  | 'help'

/** A Task list's shortcuts, as the cheat sheet shows them, each with the visible control that does the same. */
export const taskListShortcuts = [
  { key: 'j', label: 'J', command: 'next', does: 'Focus the next Task', control: 'Tab to the next row' },
  {
    key: 'k',
    label: 'K',
    command: 'previous',
    does: 'Focus the previous Task',
    control: 'Shift+Tab to the row before'
  },
  { key: 'enter', label: 'Enter', command: 'open', does: 'Open the focused Task', control: "Click the Task's title" },
  {
    key: 'escape',
    label: 'Esc',
    command: 'close',
    does: 'Close the Task pane',
    control: 'The close button on the pane'
  },
  {
    key: 's',
    label: 'S',
    command: 'state',
    does: "Change the focused Task's state",
    control: 'The state menu on each row'
  },
  {
    key: 'p',
    label: 'P',
    command: 'priority',
    does: "Change the focused Task's Priority",
    control: 'The Priority menu on each row'
  },
  {
    key: 'a',
    label: 'A',
    command: 'assignee',
    does: "Change the focused Task's assignee",
    control: 'The assignee menu on each row'
  },
  {
    key: 'l',
    label: 'L',
    command: 'labels',
    does: "Change the focused Task's Labels",
    control: 'The Labels menu on each row'
  },
  {
    key: 't',
    label: 'T',
    command: 'type',
    does: "Change the open or focused Task's Type",
    control: 'The Type menu on each row, or in the Task sidebar'
  },
  { key: 'c', label: 'C', command: 'create', does: 'Make a new Task', control: 'The New task button' },
  {
    key: 'r',
    label: 'R',
    command: 'run',
    does: 'Start a Run for the open or focused Task',
    control: 'The Start run menu on the Task, or the actions menu on each row'
  },
  {
    key: 'm',
    label: 'M',
    command: 'move',
    does: 'Move the focused Task to another Team',
    control: 'Move to Team… in the actions menu on each row'
  },
  {
    key: 'x',
    label: 'X',
    command: 'select',
    does: 'Select the focused Task; with Shift, every Task from the last one selected',
    control: 'The checkbox on each row, Shift-click for a range'
  },
  { key: '?', label: '?', command: 'help', does: 'Show these shortcuts', control: 'The Keyboard shortcuts button' }
] as const satisfies readonly {
  readonly key: string
  readonly label: string
  readonly command: TaskListCommand
  readonly does: string
  readonly control: string
}[]

export const commandFor = (key: string): TaskListCommand | undefined =>
  taskListShortcuts.find(shortcut => shortcut.key === key)?.command

/** The row J or K moves focus to: the first when none has it, and no further than either end. */
export const focusAfter = (command: 'next' | 'previous', focused: number | undefined, count: number) => {
  if (count === 0) return undefined

  if (focused === undefined) return 0

  return Math.min(Math.max(focused + (command === 'next' ? 1 : -1), 0), count - 1)
}

export type RowMenu = Extract<TaskListCommand, 'state' | 'priority' | 'assignee' | 'labels' | 'type' | 'run'>

/** The menu S, P, A, L, T or R asked a row to open. */
export type MenuRequest = { readonly taskId: string; readonly menu: RowMenu }

export type Selection = { readonly ids: ReadonlySet<string>; readonly anchor: string | undefined }

/** Toggles `id`; with `range`, selects every row of `order` from the anchor to it instead. */
export const select = (order: readonly string[], selection: Selection, id: string, range: boolean): Selection => {
  const from = selection.anchor === undefined ? -1 : order.indexOf(selection.anchor)
  const to = order.indexOf(id)

  if (range && from !== -1 && to !== -1)
    return {
      ids: new Set([...selection.ids, ...order.slice(Math.min(from, to), Math.max(from, to) + 1)]),
      anchor: id
    }

  const ids = new Set(selection.ids)

  if (ids.has(id)) ids.delete(id)
  else ids.add(id)

  return { ids, anchor: id }
}
