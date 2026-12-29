import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import { Id, Timestamp } from './common'

/** Why work lost its Environment, as far as its Runner can tell. */
export const EnvironmentLosses = ['engine', 'vm_exited', 'out_of_memory', 'machine_restarted', 'unknown'] as const

/**
 * `engine`: the Engine did not answer or refused. `vm_exited`: its VM ended unasked. `out_of_memory`: the machine's
 * kernel ended its VM for memory. `machine_restarted`: its VM was gone after a restart of the machine. `unknown`: any
 * other, such as its Docker or its Egress failing.
 */
export const EnvironmentLoss = Schema.Literals(EnvironmentLosses)

export type EnvironmentLoss = (typeof EnvironmentLoss)['Type']

const reported = {
  environment: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  workUnitId: Id,
  /** The SandboxBackend it ran in. */
  backend: Schema.Literal('vm'),
  /** An attempt carried on in it after another had left it: how it ended then replaces what was reported before. */
  carriedOn: Schema.optionalKey(Schema.Literal(true))
}

/** How one Environment ended, as its Runner reports it with the Work Unit it served. */
export const ReportedEnvironmentEnd = Schema.Union([
  Schema.Struct({ ...reported, end: Schema.Literal('ended') }),
  Schema.Struct({ ...reported, end: Schema.Literal('lost'), loss: EnvironmentLoss })
])

export type ReportedEnvironmentEnd = (typeof ReportedEnvironmentEnd)['Type']

/** The most ends one call reports. */
export const reportedEnvironmentEndsMax = 100

/** How many of a Runner's latest Runs that used `vm` are counted when no time is given. */
export const countedEnvironmentRuns = 200

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const LossCounts = Schema.Struct({
  engine: Count,
  vm_exited: Count,
  out_of_memory: Count,
  machine_restarted: Count,
  unknown: Count
})

/** The Environments of a Runner's latest Runs that used `vm`, or of all that began after `since`. */
export const RunnerEnvironments = Schema.Struct({
  since: Schema.optionalKey(Timestamp),
  runs: Count,
  environments: Count,
  lost: Count,
  /** `lost` by reason. */
  losses: LossCounts
})

export type RunnerEnvironments = (typeof RunnerEnvironments)['Type']

export const RunnerEnvironmentsQuery = Schema.Struct(Struct.pick(RunnerEnvironments.fields, ['since']))

export type RunnerEnvironmentsQuery = (typeof RunnerEnvironmentsQuery)['Type']
