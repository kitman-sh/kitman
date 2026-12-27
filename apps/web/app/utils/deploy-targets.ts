import { Atom } from '@effect/atom-vue'
import type {
  DeployStatus,
  DeployTargetConsent,
  DeployTargetRunner,
  DeployTargetState,
  DeployTargetView,
  DeployTargetsView,
  RunnerRole,
  RunStart,
  WaitingRelease
} from '@kitman/core'
import { acceptDeployCommand } from '@kitman/core/accepted-deploy'
import { LiveEventTypes } from '@kitman/core/browser'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { releasesKey } from './releases'

export const deployLoop = 'deploy'

/** A repository's Deploy Targets with what waits to reach each, keyed `<workspace>/<repository>`. */
export const deployTargetsViewAtom = Atom.family((key: `${string}/${string}`) => {
  const [workspaceId = '', repoBindingId = ''] = key.split('/')

  return kitmanRuntime
    .atom(withApi(api => api.getDeployTargetsView(workspaceId, repoBindingId)))
    .pipe(taggedWith([releasesKey(workspaceId)]))
})

/** What a Runner takes, by the role it is registered with. */
export const runnerRoleWords = (role: RunnerRole | undefined) => (role === 'deploy' ? 'Deploys only' : 'Any work')

/** Whether a Runner's machine accepts the deploys of a target that names it, as the machine last reported. */
export type RunnerConsent =
  | { readonly state: 'accepted' | 'not_accepted' | 'out_of_reach' }
  /** It refuses a deploy that sets one of the names in `missing`. */
  | { readonly state: 'partly_accepted'; readonly missing: readonly string[] }

export const runnerConsent = (runner: DeployTargetRunner, consent: DeployTargetConsent | undefined): RunnerConsent => {
  if (runner.outOfReach === true) return { state: 'out_of_reach' }

  const { accepts } = runner

  if (accepts === undefined) return { state: 'not_accepted' }
  const missing = (consent?.variables ?? []).filter(name => !accepts.includes(name))

  return missing.length === 0 ? { state: 'accepted' } : { state: 'partly_accepted', missing }
}

/** What to run on a machine for it to accept a target's deploys; undefined when none can. */
export const acceptCommandOf = ({ target, consent }: Pick<DeployTargetState, 'target' | 'consent'>) =>
  consent && acceptDeployCommand({ ...consent, target })

const runnerReports: readonly string[] = [
  LiveEventTypes.RunnerHeartbeatRecorded,
  LiveEventTypes.RunnerUpdated,
  LiveEventTypes.RunnerStatusChanged
]

/** Whether a live event can change what a Runner's machine accepts, or whether Kitman has the Runner. */
export const isRunnerReport = (event: { readonly type: string }) => runnerReports.includes(event.type)

const statusWords: Record<DeployStatus, string> = {
  deployed: 'Deployed',
  failed: 'Failed',
  rolled_back: 'Rolled back',
  rollback_failed: 'Rollback failed'
}

export const deployStatusWords = (status: DeployStatus) => statusWords[status]

export const deployStatusColor = (status: DeployStatus) =>
  status === 'deployed' ? 'success' : status === 'rolled_back' ? 'warning' : 'error'

/** What a Deploy Target runs, in words. */
export const runningWords = (target: DeployTargetView, formatTime: (time: string) => string) =>
  target.running === undefined
    ? 'Runs nothing Kitman knows of yet'
    : `Runs ${target.running.tag} since ${formatTime(target.running.since)}`

/** How many Releases wait to reach a Deploy Target, in words. */
export const waitingSummary = (target: DeployTargetView) => {
  const count = target.waiting.length

  if (count === 0) return 'Nothing waits to reach it'

  return `${count}${target.waitingTruncated ? '+' : ''} Release${count === 1 && !target.waitingTruncated ? '' : 's'} waiting`
}

/** What became of a waiting Release's latest Deploy to the target, in words; undefined when it never went there. */
export const latestDeployWords = (release: WaitingRelease, formatTime: (time: string) => string) => {
  const latest = release.latestDeploy

  if (latest === undefined) return undefined

  return latest.status === 'deployed'
    ? `Deployed ${formatTime(latest.deployedAt)}, since replaced`
    : `${deployStatusWords(latest.status)} ${formatTime(latest.deployedAt)}`
}

/** The Deploy Loop's Run for a waiting Release: its tag to the target alone, in the repository and its Team. */
export const deployLaunch = (
  workspaceId: string,
  view: Pick<DeployTargetsView, 'repoBindingId' | 'teamId'>,
  target: string,
  tag: string
): RunStart => ({
  workspaceId,
  loop: deployLoop,
  ...(view.teamId === undefined ? undefined : { teamId: view.teamId }),
  // Explicit so a `promote` Input Default cannot deploy to targets the confirmation does not name.
  input: { tag, target, promote: false, repoBindingId: view.repoBindingId },
  context: { repoBindingId: view.repoBindingId }
})
