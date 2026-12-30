import * as Schema from 'effect/Schema'

export const RunnerExecutionBackendKinds = ['host', 'srt', 'docker', 'vm'] as const

/** What a Runner runs an agent or a check in. */
export const RunnerExecutionBackend = Schema.Literals(RunnerExecutionBackendKinds)

export type RunnerExecutionBackend = (typeof RunnerExecutionBackend)['Type']

/**
 * The owner's Claude subscription token, from `claude setup-token`. Anthropic's terms let nobody but Claude Code use it,
 * so only a Claude Code Step gets it, unchanged; Kitman never swaps, copies or renews it, so no Step on it is in `vm`.
 */
export const claudeSubscriptionVariable = 'CLAUDE_CODE_OAUTH_TOKEN'
