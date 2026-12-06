import type { Runner, Me, RepoBinding } from '@kitman/core'

export type SettingsTone = 'neutral' | 'primary' | 'success' | 'warning' | 'error'

export function isWorkspaceAdmin(me?: Me) {
  const role = me?.workspaceRole?.toLowerCase()

  return role === 'admin' || role === 'owner'
}

export function canSetAgentFeedback(me?: Me) {
  return me?.actorType === 'human' && isWorkspaceAdmin(me)
}

export function settingsRoleLabel(me?: Me) {
  if (!me) return 'Unknown'

  if (isWorkspaceAdmin(me)) return `${me.workspaceRole ?? 'admin'} access`

  return `${me.workspaceRole ?? 'member'} access`
}

export function credentialRefLabel(binding: Pick<RepoBinding, 'credentialRefs'>) {
  if (binding.credentialRefs.length === 0) return 'No credentials configured'

  return binding.credentialRefs
    .map(ref => {
      if (ref.kind === 'none') return 'No credential'

      if (ref.kind === 'local_env') return 'Environment variable configured'

      if (ref.kind === 'runner_secret') return `Runner secret configured (${ref.providerType})`

      if (ref.kind === 'ssh_agent') return 'SSH agent'

      return 'Credential reference'
    })
    .join(', ')
}

export function repoBindingSummary(binding: RepoBinding) {
  return {
    title: `${binding.host}/${binding.owner}/${binding.name}`,
    branch: binding.expectedBranch ?? binding.defaultTargetBranch,
    statusTone: binding.status === 'active' ? ('success' as const) : ('warning' as const),
    credentialSummary: credentialRefLabel(binding),
    safe: true
  }
}

export function settingsMetrics(input: {
  readonly workspaces: readonly { readonly id: string }[]
  readonly teams: readonly { readonly id: string }[]
  readonly repoBindings: readonly RepoBinding[]
  readonly runners: readonly Runner[]
}) {
  return {
    workspaces: input.workspaces.length,
    teams: input.teams.length,
    repoBindings: input.repoBindings.length,
    runners: input.runners.length
  }
}
