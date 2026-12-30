import * as Schema from 'effect/Schema'

export const RunnerExecutionBackendKinds = ['host', 'srt', 'docker', 'vm'] as const

/** What a Runner runs an agent or a check in. */
export const RunnerExecutionBackend = Schema.Literals(RunnerExecutionBackendKinds)

export type RunnerExecutionBackend = (typeof RunnerExecutionBackend)['Type']

export const HarnessWayInKinds = ['api_key', 'subscription'] as const

/** What signs a Harness in: a maker's API key, or the subscription login of its Runner's owner. */
export const HarnessWayIn = Schema.Literals(HarnessWayInKinds)

export type HarnessWayIn = (typeof HarnessWayIn)['Type']

/**
 * The owner's Claude subscription token, from `claude setup-token`. Anthropic's terms let nobody but Claude Code use it,
 * so only a Claude Code Step gets it, unchanged; Kitman never swaps, copies or renews it, so no Step on it is in `vm`.
 */
export const claudeSubscriptionVariable = 'CLAUDE_CODE_OAUTH_TOKEN'

/** The names of the Secrets that are an API key to a Harness. */
export const HarnessKeyVariables: ReadonlyMap<string, readonly string[]> = new Map([
  ['claude', ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']],
  ['pi', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY']]
])
