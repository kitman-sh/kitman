import type { Runner } from '@kitman/core'
import { DefaultReleaseChannel, runnerUpdate } from '@kitman/core/browser'
import { drainWaitRunLabel, otherRunsWords } from '@kitman/core/run-queue'
import { kitmanTimestamp, type KitmanDateOptions } from './date-format'

export type RunnerTone = 'primary' | 'success' | 'warning' | 'error' | 'neutral'

export function runnerStateTone(runner: Runner): RunnerTone {
  if (runner.status === 'disabled') return 'neutral'

  switch (runner.state.kind) {
    case 'online':
      return runner.updateDrain === undefined ? 'success' : 'warning'
    case 'offline':
      return 'warning'
    case 'needs_attention':
      return 'error'
  }
}

export function runnerStateLabel(runner: Runner, options: KitmanDateOptions = {}) {
  switch (runner.state.kind) {
    case 'online':
      return runner.updateDrain === undefined ? 'Online' : 'Draining to update'
    case 'offline':
      return runner.state.since === undefined
        ? 'Offline'
        : `Went offline ${kitmanTimestamp(runner.state.since, options).label}`
    case 'needs_attention':
      return runner.state.problems.some(problem => problem.code === 'disk_low') ? 'Paused: low disk' : 'Needs attention'
  }
}

/** The exact time behind a Runner's state label, for its tooltip. */
export function runnerStateExactTime(runner: Runner) {
  return runner.state.kind === 'offline' ? kitmanTimestamp(runner.state.since).exact : undefined
}

const credentialWords = { active: 'active', revoked: 'revoked', never_provisioned: 'never provisioned' } as const

export function runnerCredentialLabel(runner: Runner) {
  return `Credential ${credentialWords[runner.credentialStatus]}`
}

/** The release channel a Runner follows, its Workspace's, and what it updates itself to on it. */
export function runnerReleaseChannel(runner: Runner) {
  const channel = runner.releaseChannel ?? DefaultReleaseChannel

  return {
    channel,
    meaning:
      channel === 'next' ? 'Updates to stable releases and release candidates.' : 'Updates to stable releases only.'
  }
}

/** What the Runner panel says about a Runner behind the release its channel follows, and whether to offer "Update now". */
export function runnerUpdateOffer(runner: Runner) {
  const update = runnerUpdate(runner)

  if (update === undefined || runner.updateDrain !== undefined) return undefined

  switch (update.how) {
    case 'container':
      return {
        text: `${runner.name} runs in a container, which does not update itself. Run it from an image with kitman ${update.version}, the version this control plane serves.`,
        updateNow: false
      }
    case 'manual':
      return {
        text: `Update available: ${runner.name} runs kitman ${update.from}, and this control plane serves ${update.version}.`,
        updateNow: true
      }
    case 'automatic':
      return {
        text: `${runner.name} keeps taking work and updates from kitman ${update.from} to ${update.version} at a moment when no Step runs on it. While queued Runs keep it busy, that moment can take long to come.`,
        updateNow: false,
        switchNow: true
      }
  }
}

export function runnerUpdateDrain(runner: Runner, options: KitmanDateOptions = {}) {
  const drain = runner.updateDrain

  if (drain === undefined) return undefined

  const until = kitmanTimestamp(drain.until, options).label

  const others = drain.othersWaitingFor ?? 0

  const switches =
    drain.waitingFor.length + others === 0 ? 'as soon as its last work stops' : 'once the Runs below finish'

  return {
    text: `${runner.name} is draining to update to kitman ${drain.version}. It takes no new work, and switches ${switches}. A running Verification finishes first; an agent Step still running at ${until} goes back to the queue.`,
    waitingFor: drain.waitingFor.map(run => ({ runId: run.runId, label: drainWaitRunLabel(run) })),
    ...(others === 0 ? undefined : { others: `${otherRunsWords(others)} you cannot see` }),
    switchNow: !runner.container
  }
}
