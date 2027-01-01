import type { Runner, RunnerUpdateDrain } from '@kitman/core'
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

/** The Runs an update waits for, as links, and how many more the reader cannot see. */
function waitedRuns({ waitingFor, othersWaitingFor = 0 }: Pick<RunnerUpdateDrain, 'waitingFor' | 'othersWaitingFor'>) {
  return {
    waitingFor: waitingFor.map(run => ({ runId: run.runId, label: drainWaitRunLabel(run) })),
    ...(othersWaitingFor === 0 ? undefined : { others: `${otherRunsWords(othersWaitingFor)} you cannot see` })
  }
}

/** What an update of the Engine or Egress beside a Runner waits for. */
export function runnerServicesUpdate(runner: Runner, options: KitmanDateOptions & { readonly now: Date }) {
  const update = runner.servicesUpdate

  if (update === undefined) return undefined

  const services = [
    ...(update.engine === undefined ? [] : [`its Engine to ${update.engine}`]),
    ...(update.egress === undefined ? [] : [`its Egress to ${update.egress}`])
  ].join(' and ')

  const waited = waitedRuns(update)

  const when =
    waited.waitingFor.length > 0 || waited.others !== undefined
      ? 'once no Environment of the Runs below runs'
      : 'as soon as no Environment runs'

  const claims =
    options.now.getTime() < Date.parse(update.claimsUntil)
      ? `It keeps taking work until ${kitmanTimestamp(update.claimsUntil, options).label}, then takes none that needs an Environment until it has switched.`
      : 'Until then it takes no work that needs an Environment.'

  return { text: `${runner.name} updates ${services} ${when}. ${claims}`, ...waited }
}

export function runnerUpdateDrain(runner: Runner, options: KitmanDateOptions = {}) {
  const drain = runner.updateDrain

  if (drain === undefined) return undefined

  const until = kitmanTimestamp(drain.until, options).label

  const waited = waitedRuns(drain)

  const ends = runner.container ? 'stops' : 'switches'

  const switches =
    waited.waitingFor.length === 0 && waited.others === undefined
      ? `as soon as its last work stops`
      : `once the Runs below finish`

  return {
    text: `${runner.name} is draining to update to kitman ${drain.version}. It takes no new work, and ${ends} ${switches}. A running Verification finishes first; an agent Step still running at ${until} goes back to the queue.`,
    ...waited,
    switchNow: !runner.container
  }
}
