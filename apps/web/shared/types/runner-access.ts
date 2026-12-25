import type { Runner, RunnerSandboxUnavailable } from '@kitman/core'

/** Whether the Runner takes work in the team. */
export function runnerReaches(runner: Runner, teamId: string) {
  const { ownership } = runner

  if (ownership.kind === 'team') return ownership.teamId === teamId

  return ownership.teamAccess === 'all' || runner.teamGrantIds.includes(teamId)
}

/** The Team-linked repositories a Runner can clone and push to: those of every Team it works on. */
export function runnerRepositories<Binding extends { readonly teamId?: string | undefined }>(
  runner: Runner,
  bindings: readonly Binding[]
) {
  return bindings.filter(binding => binding.teamId !== undefined && runnerReaches(runner, binding.teamId))
}

/** A personal Runner's owner or a Workspace admin manages it; only an admin manages any other. */
export function runnerCanManage(runner: Runner, viewer: { readonly me: string | undefined; readonly admin: boolean }) {
  return viewer.admin || (runner.ownership.kind === 'personal' && runner.ownership.ownerUserId === viewer.me)
}

/** A Workspace admin pairs shared Runners; a personal Runner is paired again only by its owner, any other by an admin. */
export function pairingOffers(viewer: { readonly me: string | undefined; readonly admin: boolean }) {
  return {
    shared: viewer.admin,
    again: (runner: Runner) =>
      runner.ownership.kind === 'personal' ? runner.ownership.ownerUserId === viewer.me : viewer.admin
  }
}

/** One sentence saying which teams the Runner works on. */
export function runnerReach(
  runner: Runner,
  context: {
    readonly workspaceName: string
    readonly teamNames: ReadonlyMap<string, string>
    readonly me?: string | undefined
  }
) {
  const { ownership } = runner

  if (ownership.kind === 'team')
    return `Works only on ${context.teamNames.get(ownership.teamId) ?? 'one team'}, the team it belongs to.`

  if (ownership.teamAccess === 'all') {
    if (ownership.kind === 'workspace') return `Works on every team in ${context.workspaceName}.`

    return `Works on every team ${ownership.ownerUserId === context.me ? 'you' : 'its owner'} can access in ${context.workspaceName}.`
  }

  if (runner.teamGrantIds.length === 0) return 'Works on no teams yet. Choose the teams it may work on.'

  const named = runner.teamGrantIds.flatMap(id => context.teamNames.get(id) ?? [])
  const unnamed = runner.teamGrantIds.length - named.length
  const listed = unnamed === 0 ? named : [...named, `${unnamed} more team${unnamed === 1 ? '' : 's'}`]

  return `Works only on ${listed.length === 1 ? listed[0] : `${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}`} in ${context.workspaceName}.`
}

const harnessNames = new Map([
  ['pi', 'Pi'],
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['antigravity', 'Antigravity']
])

const sandboxNames = new Map([
  ['docker', 'Docker'],
  ['vm', 'Virtual machine'],
  ['host', 'Host']
])

const executionMeanings = new Map([
  ['host', 'Agents run directly on the machine, as the user who runs the Runner.'],
  ['srt', "Agents run inside srt, Anthropic's sandbox runtime, on the machine."],
  ['docker', 'Agents run in Docker containers on the machine.']
])

const sandboxMeanings = new Map([
  ['srt', "srt (Anthropic's sandbox runtime) limits which files and network hosts an Agent's commands can reach."],
  ['docker', "Docker runs an Agent's commands in a container, apart from the machine."]
])

const sandboxFixes = new Map([
  [
    'docker',
    'Install and start Docker on the machine, and set a Docker image pinned by digest (name@sha256:…) in Settings below. The Runner picks it up when it restarts.'
  ],
  [
    'srt',
    'Install bubblewrap, socat and ripgrep on Linux, or ripgrep on macOS, then restart the Runner. Running kitman runner doctor on the machine lists what is missing.'
  ],
  [
    'vm',
    'Follow the fix of its no_kvm Problem if it has one, install an Engine with kitman runner engine install, and update kitman on the machine. Until then its work runs in another sandbox.'
  ]
])

/** A sandbox the Runner reported it cannot offer, as a warning: what, why and how to fix it. */
export function sandboxUnavailableWarning(entry: RunnerSandboxUnavailable) {
  return {
    title: `${sandboxName(entry.backend)} is unavailable`,
    reason: `${entry.missing.join('; ')}.`,
    fix:
      sandboxFixes.get(entry.backend) ??
      'Run kitman runner doctor on the machine to see what is missing, then restart the Runner.'
  }
}

export function harnessName(harness: string) {
  return harnessNames.get(harness) ?? harness
}

export function sandboxName(backend: string) {
  return sandboxNames.get(backend) ?? backend
}

export function executionMeaning(backend: string) {
  return executionMeanings.get(backend) ?? `Agents run through ${backend}.`
}

export function sandboxMeaning(backend: string) {
  return sandboxMeanings.get(backend) ?? `${backend} isolates agent commands.`
}
