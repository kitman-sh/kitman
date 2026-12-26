import type { JsonObject } from '@kitman/core/runtime-type'
import type {
  ProgramLoopList,
  Run,
  RunDisplay,
  RunStart,
  RunStarted,
  RunStartPreview,
  TaskAgent,
  TaskRuns
} from '@kitman/core'
import { runStatus } from './run-status'

export type StartRunMain = { readonly kind: 'start'; readonly loop: string } | { readonly kind: 'choose' }

/** "Start run" starts the Task Type's default Loop, or opens the Loop menu when it has none. */
export const startRunMain = (type: { readonly defaultLoop?: string }): StartRunMain =>
  type.defaultLoop === undefined ? { kind: 'choose' } : { kind: 'start', loop: type.defaultLoop }

export type LaunchNext =
  | { readonly kind: 'start' }
  | { readonly kind: 'choose' }
  | { readonly kind: 'ask'; readonly missing: readonly string[] }

/** Whether the Run can start at once, a Loop must be chosen, or the launch dialog asks for what Kitman could not infer. */
export const launchNext = (preview: RunStartPreview): LaunchNext => {
  if (preview.missing.includes('loop')) return { kind: 'choose' }

  return preview.missing.length === 0 ? { kind: 'start' } : { kind: 'ask', missing: preview.missing }
}

/** A launch for the Task; the dialog adds a repository's context and Loop Input. */
export type LaunchFilled = {
  readonly context?: RunStart['context']
  readonly input?: JsonObject
  readonly overrideBlockers?: boolean
  readonly fresh?: boolean
}

/** Without `loop`, the Run starts the Task Type's default Loop. */
export const taskLaunch = (
  workspaceId: string,
  taskId: string,
  loop?: string,
  filled: LaunchFilled = {}
): RunStart & { readonly task: string } => ({
  workspaceId,
  ...(loop === undefined ? undefined : { loop }),
  task: taskId,
  ...filled
})

/** Why a start that reused a Run started no second one. */
export const reusedDescription = (runId: string) => `Run ${runId} was already working on it, so no second Run started.`

/** What a start's toast says: a Run started, or the one already going on the Task, which no second one joined. */
export const startedNotice = (
  loopTitle: string,
  taskKey: string,
  started: { readonly run: Pick<RunStarted['run'], 'id'>; readonly reused?: RunStarted['reused'] }
) =>
  started.reused === true
    ? {
        title: `${loopTitle} is already running on ${taskKey}`,
        description: reusedDescription(started.run.id)
      }
    : { title: `${loopTitle} started for ${taskKey}` }

/** The Loops the menu offers beside the main action, by title. */
export const otherLoops = (loops: ProgramLoopList['items'], mainLoop: string) =>
  loops.filter(loop => loop.id !== mainLoop).toSorted((left, right) => left.title.localeCompare(right.title))

const unfinished: readonly Run['status'][] = ['pending', 'running', 'blocked']

/** The Run a Task's status follows: its newest unfinished one, or else its newest. */
export const currentRun = (items: TaskRuns['items']) =>
  items.find(item => unfinished.includes(item.run.status)) ?? items[0]

/** The newest Run of a Task, by its served display. */
export const latestRunStatus = (taskKey: string, display: RunDisplay) =>
  runStatus(display.state, `Latest Run of ${taskKey}`)

/** The agent working on a Task, named by its Loop, with its Run's state in words. */
export const agentStatus = (taskKey: string, agent: TaskAgent) =>
  runStatus(agent.display.state, `${agent.loop.title} agent on ${taskKey}`)

/** One of a Task's Runs, by its served display; `items` is newest first. */
export const taskRunStatus = (taskKey: string, items: TaskRuns['items'], item: TaskRuns['items'][number]) =>
  item === items[0]
    ? latestRunStatus(taskKey, item.display)
    : runStatus(item.display.state, `Run ${item.loop.title} of ${taskKey}`)
