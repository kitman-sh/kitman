import * as Schema from 'effect/Schema'

export const RunnerExecutionBackendKinds = ['host', 'srt', 'docker', 'vm'] as const

/** What a Runner runs an agent or a check in. */
export const RunnerExecutionBackend = Schema.Literals(RunnerExecutionBackendKinds)

export type RunnerExecutionBackend = (typeof RunnerExecutionBackend)['Type']
