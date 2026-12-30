import type { Runner } from '@kitman/core'
import { servesTeam } from '@kitman/core/browser'

export type PolicyRunner = Pick<
  Runner,
  'id' | 'name' | 'status' | 'role' | 'ownership' | 'teamGrantIds' | 'capabilities' | 'settings' | 'appliedSettings'
>

/**
 * Whether a Runner has an API key for its current sandbox.
 * Matches `runner-eligibility`: `vm` reads `harnessWaysInVm`, `host` and `srt` read `harnessKeys`, and `docker` uses
 * only each Step's own Secrets. A Runner reporting neither `appliedSettings` nor `settings` counts either key source.
 */
export const runnerHasApiKey = (runner: Pick<PolicyRunner, 'capabilities' | 'settings' | 'appliedSettings'>) => {
  const sandbox = runner.appliedSettings?.sandbox ?? runner.settings?.sandbox
  const hasVmKey = Object.values(runner.capabilities.harnessWaysInVm ?? {}).some(ways => ways.includes('api_key'))
  const hasHostKey = Object.keys(runner.capabilities.harnessKeys ?? {}).length > 0

  if (sandbox === 'vm') return hasVmKey

  if (sandbox === 'docker') return false

  if (sandbox === 'host' || sandbox === 'srt') return hasHostKey

  return hasHostKey || hasVmKey
}

/** Active non-deploy Runners that serve the scope (Workspace when `teamId` is undefined) and have no API key. */
export const runnersWithoutApiKey = (runners: readonly PolicyRunner[], teamId?: string) =>
  runners
    .filter(
      runner =>
        runner.status === 'active' &&
        runner.role !== 'deploy' &&
        (teamId === undefined || servesTeam(runner, teamId)) &&
        !runnerHasApiKey(runner)
    )
    .toSorted((one, other) => one.name.localeCompare(other.name))
