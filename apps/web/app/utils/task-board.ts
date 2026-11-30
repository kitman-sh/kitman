import type { TeamTask, TeamTaskBoard } from '@kitman-sh/sdk/effect'
import type { Ordering } from './task-query'

type State = TeamTask['state']

/** A card dropped in a column; without an index it goes to the column's end. */
export type BoardMove = { readonly taskId: string; readonly toStateId: string; readonly toIndex?: number }

/** What a move asks of the server: a new state, and with manual order a place between neighbours. */
export type BoardChange = {
  readonly task: TeamTask
  readonly state?: State
  readonly reorder?: { readonly afterTaskId?: string; readonly beforeTaskId?: string }
}

const columnOf = (board: TeamTaskBoard, taskId: string) =>
  board.columns.find(column => column.items.some(item => item.id === taskId))

/** The Team's states the board's filter hides; a card can still be moved to them. Triage is never a target. */
export const offBoardStates = (board: TeamTaskBoard, teamStates: readonly State[]) =>
  teamStates.filter(state => state.category !== 'triage' && !board.columns.some(column => column.state.id === state.id))

export const boardChange = (
  board: TeamTaskBoard,
  ordering: Ordering,
  move: BoardMove,
  offBoard: readonly State[] = []
): BoardChange | undefined => {
  const from = columnOf(board, move.taskId)
  const to = board.columns.find(column => column.state.id === move.toStateId)
  const task = from?.items.find(item => item.id === move.taskId)

  if (from === undefined || task === undefined) return undefined

  if (to === undefined) {
    const hidden = offBoard.find(state => state.id === move.toStateId)

    return hidden === undefined ? undefined : { task, state: hidden }
  }

  const others = to.items.filter(item => item.id !== task.id)
  const at = move.toIndex === undefined ? undefined : Math.min(Math.max(move.toIndex, 0), others.length)
  const after = at === undefined ? undefined : others[at - 1]
  const before = at === undefined ? undefined : others[at]
  const sameColumn = from === to
  const unmoved = sameColumn && from.items.indexOf(task) === at

  const reorder =
    ordering === 'manual' && at !== undefined && !unmoved && (after !== undefined || before !== undefined)
      ? {
          ...(after === undefined ? undefined : { afterTaskId: after.id }),
          ...(before === undefined ? undefined : { beforeTaskId: before.id })
        }
      : undefined

  if (sameColumn && reorder === undefined) return undefined

  return {
    task,
    ...(sameColumn ? undefined : { state: to.state }),
    ...(reorder === undefined ? undefined : { reorder })
  }
}

/** A lane's heading; dropping a card in a lane marked for agent pickup hands it to agents (ADR-0057). */
export const laneLabel = (state: State) => (state.agentPickup ? 'Ready for agents' : state.name)

const tasks = (count: number) => (count === 0 ? 'no Tasks' : count === 1 ? '1 Task' : `${count} Tasks`)

export const laneName = (column: TeamTaskBoard['columns'][number]) =>
  `${laneLabel(column.state)}, ${tasks(column.items.length)}${column.nextCursor === undefined ? '' : ' shown of more'}`

const target = (state: State) => ({ stateId: state.id, label: laneLabel(state), pickup: state.agentPickup })

/** The lanes "Move to" offers a card: every one but its own, then the states the board hides. */
export const moveTargets = (board: TeamTaskBoard, taskId: string, offBoard: readonly State[] = []) => [
  ...board.columns.filter(column => column !== columnOf(board, taskId)).map(column => target(column.state)),
  ...offBoard.map(state => ({ ...target(state), hidden: true as const }))
]

/** "Move to": the keyboard's way to drop a card at the end of another column. */
export const moveToChange = (
  board: TeamTaskBoard,
  ordering: Ordering,
  taskId: string,
  stateId: string,
  offBoard: readonly State[] = []
) => {
  const change = boardChange(board, ordering, { taskId, toStateId: stateId }, offBoard)

  return change?.state === undefined ? undefined : { task: change.task, state: change.state }
}

/** The board as it will be once the move lands; a card moved to a state the board hides leaves it. */
export const applyBoardMove = (board: TeamTaskBoard, move: BoardMove): TeamTaskBoard => {
  const task = columnOf(board, move.taskId)?.items.find(item => item.id === move.taskId)
  const target = board.columns.find(column => column.state.id === move.toStateId)

  if (task === undefined) return board

  if (target === undefined)
    return { columns: board.columns.map(column => ({ ...column, items: column.items.filter(item => item !== task) })) }

  const moved = { ...task, state: target.state }

  return {
    columns: board.columns.map(column => {
      const rest = column.items.filter(item => item.id !== task.id)

      if (column !== target) return { ...column, items: rest }

      const at = move.toIndex === undefined ? rest.length : Math.min(Math.max(move.toIndex, 0), rest.length)

      return { ...column, items: [...rest.slice(0, at), moved, ...rest.slice(at)] }
    })
  }
}

type Page = { readonly items: readonly TeamTask[]; readonly nextCursor?: string }

/** The board with each column's later pages, read by its state, after the cards it came with. */
export const withLaterCards = (board: TeamTaskBoard, later: ReadonlyMap<string, Page>): TeamTaskBoard => ({
  columns: board.columns.map(column => {
    const more = later.get(column.state.id)

    if (more === undefined) return column

    const { nextCursor: _, ...first } = column

    return {
      ...first,
      items: [...column.items, ...more.items],
      ...(more.nextCursor === undefined ? undefined : { nextCursor: more.nextCursor })
    }
  })
})
