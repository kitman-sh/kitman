import * as Schema from 'effect/Schema'

export const RunnerExecutionBackendKinds = ['host', 'srt', 'docker', 'vm'] as const

/** What a Runner runs an agent or a check in. */
export const RunnerExecutionBackend = Schema.Literals(RunnerExecutionBackendKinds)

export type RunnerExecutionBackend = (typeof RunnerExecutionBackend)['Type']

export const RunSandboxes = ['vm', 'current'] as const

/**
 * Where a person has one Run's agents and checks run, whatever its Runner's settings say: in `vm`, or in the Runner's
 * other backend, its `current` one.
 */
export const RunSandbox = Schema.Literals(RunSandboxes)

export type RunSandbox = (typeof RunSandbox)['Type']

/** The choice as a person reads it on their Run. */
export const runSandboxLabels: Record<RunSandbox, string> = {
  vm: 'vm',
  current: "current, the Runner's sandbox other than vm"
}

export const HarnessWayInKinds = ['api_key', 'subscription'] as const

/** What signs a Harness in: a maker's API key, or the subscription login of its Runner's owner. */
export const HarnessWayIn = Schema.Literals(HarnessWayInKinds)

export type HarnessWayIn = (typeof HarnessWayIn)['Type']

/** Share of a rate-limit window at or above which a Harness counts as having no usage left. */
export const HarnessUsageExhaustedPercent = 95

/** One rate-limit window reported by a Harness: only its used share, duration, and reset time. */
export const HarnessUsageWindow = Schema.Struct({
  /** Share of the window used, as a percentage from 0 (unused) to 100 (exhausted) or more. */
  usedPercent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1000)),
  /** Window duration in minutes (e.g. 300 for 5 hours, 10080 for 7 days). */
  windowMinutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(525_600)),
  /** When this window resets, as an ISO timestamp. */
  resetsAt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)))
})

export type HarnessUsageWindow = (typeof HarnessUsageWindow)['Type']

/** A usage reading sent by a Runner for the Harness and model a Step ran: only shares, windows, and times. */
export const HarnessUsageReading = Schema.Struct({
  windows: Schema.Array(HarnessUsageWindow).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  /** When the Harness reported these windows, as an ISO timestamp. */
  readAt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))
})

export type HarnessUsageReading = (typeof HarnessUsageReading)['Type']

/** A Runner's latest live usage reading for a `(harness, model, wayIn)` tuple. */
export const RunnerHarnessUsageEntry = Schema.Struct({
  harness: Schema.String,
  /** Empty for the Harness's own default model. */
  model: Schema.String,
  wayIn: HarnessWayIn,
  windows: Schema.Array(HarnessUsageWindow),
  readAt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))
})

export type RunnerHarnessUsageEntry = (typeof RunnerHarnessUsageEntry)['Type']

/**
 * The owner's Claude subscription token, from `claude setup-token`. Anthropic's terms let nobody but Claude Code use it,
 * so only a Claude Code Step gets it, unchanged; Kitman never swaps, copies or renews it, so no Step on it is in `vm`.
 */
export const claudeSubscriptionVariable = 'CLAUDE_CODE_OAUTH_TOKEN'

/** Pi's name for the provider each of its key variables signs in to. */
export const PiKeyProviders: ReadonlyMap<string, string> = new Map([
  ['ANTHROPIC_API_KEY', 'anthropic'],
  ['OPENAI_API_KEY', 'openai'],
  ['GEMINI_API_KEY', 'google'],
  ['OPENROUTER_API_KEY', 'openrouter']
])

/** The names of the Secrets that are an API key to a Harness. */
export const HarnessKeyVariables: ReadonlyMap<string, readonly string[]> = new Map([
  ['claude', ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']],
  ['pi', [...PiKeyProviders.keys()]]
])

/** The same in `docker`, where Codex has no stored login that goes before its key. */
export const HarnessKeyVariablesInDocker: ReadonlyMap<string, readonly string[]> = new Map([
  ...HarnessKeyVariables,
  ['codex', ['OPENAI_API_KEY']]
])
