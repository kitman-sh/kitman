import { Atom } from '@effect/atom-vue'
import type { DeployStatus, DeployTargetView, DeployTargetsView, RunStart, WaitingRelease } from '@kitman/core'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { releasesKey } from './releases'

export const deployLoop = 'deploy'

/** A repository's Deploy Targets with what waits to reach each, keyed `<workspace>/<repository>`. */
export const deployTargetsViewAtom = Atom.family((key: `${string}/${string}`) => {
  const [workspaceId = '', repoBindingId = ''] = key.split('/')

  return kitmanRuntime
    .atom(withApi(api => api.getDeployTargetsView(workspaceId, repoBindingId)))
    .pipe(Atom.withReactivity([releasesKey(workspaceId)]))
})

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
