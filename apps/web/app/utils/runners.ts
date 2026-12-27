import type { PairingStatus, Runner, RunnerActivity, RunnerActivityList } from '@kitman/core'
import { runnerStateLabel, runnerStateTone } from '~~/shared/types/runner-operations'

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`

function unseenFor(ms: number) {
  const minutes = Math.floor(ms / 60_000)

  if (minutes < 60) return plural(minutes, 'minute')

  const hours = Math.floor(minutes / 60)

  return hours < 48 ? plural(hours, 'hour') : plural(Math.floor(hours / 24), 'day')
}

/** A Runner's health in words, so it never rests on colour alone. */
export function runnerHealthWords(runner: Runner, now = new Date()) {
  const tone = runnerStateTone(runner)

  if (runner.status === 'disabled') return { label: 'Disabled', tone }

  if (runner.state.kind === 'online') return { label: runnerStateLabel(runner), tone }

  if (runner.state.kind === 'needs_attention') return { label: runnerStateLabel(runner), tone }

  if (runner.lastHeartbeatAt === undefined) return { label: 'Not seen yet', tone }

  return { label: `Not seen for ${unseenFor(now.getTime() - Date.parse(runner.lastHeartbeatAt))}`, tone }
}

function healthRank(runner: Runner) {
  if (runner.status === 'disabled') return 3

  return { online: 0, needs_attention: 1, offline: 2 }[runner.state.kind]
}

/** Personal Runners first, then shared ones; within each, online first. */
export function orderedRunners(runners: readonly Runner[]) {
  const rank = (runner: Runner) => [runner.ownership.kind === 'personal' ? 0 : 1, healthRank(runner)] as const

  return runners.toSorted((left, right) => {
    const [leftGroup, leftHealth] = rank(left)
    const [rightGroup, rightHealth] = rank(right)

    return leftGroup - rightGroup || leftHealth - rightHealth || left.name.localeCompare(right.name)
  })
}

export function runnerLoad(activity: RunnerActivity | undefined) {
  const busy = activity?.working.filter(work => work.besideSlots !== true).length ?? 0
  const capacity = activity?.capacitySlots

  return capacity === undefined
    ? { busy, label: `${busy} running` }
    : {
        busy,
        filled: Math.min(busy, capacity),
        capacity,
        label: `${busy} of ${plural(capacity, 'slot')}`,
        tone: busy >= capacity ? ('warning' as const) : ('success' as const)
      }
}

export function runnerWork(activity: RunnerActivity | undefined) {
  const runs = new Map<string, { task: string; steps: string[] }>()

  for (const work of activity?.working ?? []) {
    const run = runs.get(work.runId) ?? {
      task: work.task === undefined ? 'A Run without a Task' : `${work.task.taskKey} ${work.task.title}`,
      steps: []
    }

    if (work.stepKey !== undefined)
      run.steps.push(work.agentChecks === true ? `checks of ${work.stepKey}` : work.stepKey)
    runs.set(work.runId, run)
  }

  return [...runs.values()].map(run => [run.task, ...run.steps].join(' · '))
}

/** `list` is undefined until the activity read answers; a Runner it then leaves out holds no work. */
export function runnerActivityView(list: RunnerActivityList | undefined, runnerId: string) {
  if (list === undefined) return { load: { label: 'Load unknown' }, work: [], summary: 'Unknown' }

  const activity = list.items.find(item => item.runnerId === runnerId)
  const work = runnerWork(activity)

  return { load: runnerLoad(activity), work, summary: work.join('; ') || 'Idle' }
}

export type PairingView =
  | { readonly state: 'waiting'; readonly signedIn: boolean }
  | { readonly state: 'expired' }
  | { readonly state: 'paired'; readonly runner: Runner }

/** Paired once the code's Runner, or without one a personal Runner of `me`, checks in after the code was redeemed. */
export function pairingView(input: {
  readonly status: PairingStatus
  readonly expiresAt: string
  readonly runners: readonly Runner[]
  readonly me: string | undefined
  readonly runnerId?: string | undefined
  readonly now: Date
}): PairingView {
  const { status } = input

  if (status.state !== 'redeemed')
    return status.state === 'expired' || input.now.getTime() >= Date.parse(input.expiresAt)
      ? { state: 'expired' }
      : { state: 'waiting', signedIn: false }

  const redeemedAt = Date.parse(status.redeemedAt)

  const runner = input.runners
    .filter(
      candidate =>
        candidate.status === 'active' &&
        (input.runnerId === undefined
          ? candidate.ownership.kind === 'personal' && candidate.ownership.ownerUserId === input.me
          : candidate.id === input.runnerId) &&
        candidate.lastHeartbeatAt !== undefined &&
        Date.parse(candidate.lastHeartbeatAt) >= redeemedAt
    )
    .toSorted((left, right) => (right.lastHeartbeatAt ?? '').localeCompare(left.lastHeartbeatAt ?? ''))
    .at(0)

  return runner === undefined ? { state: 'waiting', signedIn: true } : { state: 'paired', runner }
}
