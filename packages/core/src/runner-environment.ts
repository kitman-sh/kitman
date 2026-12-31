import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import { Id, Timestamp } from './common'
import { RunnerRepository } from './runner-size'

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

/**
 * What a Runner makes an Environment for without a claim that asks for it: the `after-merge` of an agent Step, or a
 * preparation, which makes a snapshot or an image.
 */
export const UnclaimedEnvironmentKind = Schema.Literals(['after_merge', 'preparation'])

export type UnclaimedEnvironmentKind = (typeof UnclaimedEnvironmentKind)['Type']

const unclaimed = {
  /** Given by the Runner when it first wants the Environment, and sent again with each retry. */
  id: Id,
  kind: UnclaimedEnvironmentKind,
  repoBindingId: Id,
  /** The agent Step's, for `after_merge` alone. */
  workUnitId: Schema.optionalKey(Id),
  /** When it came to this state, by the Runner's clock. */
  at: Timestamp
}

/** The state an Environment without a claim came to, as its Runner reports it. */
export const ReportedUnclaimedEnvironment = Schema.Union([
  Schema.Struct({ ...unclaimed, state: Schema.Literal('wanted') }),
  /** Its Engine's id, which its sizes name too. */
  Schema.Struct({ ...unclaimed, state: Schema.Literal('started'), environment: Schema.String }),
  /** Also of one that was given up before it started. */
  Schema.Struct({ ...unclaimed, state: Schema.Literal('ended') })
])

export type ReportedUnclaimedEnvironment = (typeof ReportedUnclaimedEnvironment)['Type']

export const unclaimedEnvironmentRetentionDays = 30

/** The Environments a Runner wants or runs now that no claim asked for. */
export const UnclaimedEnvironments = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      kind: UnclaimedEnvironmentKind,
      repository: RunnerRepository,
      state: Schema.Literals(['wanted', 'running']),
      since: Timestamp
    })
  ),
  /** How many more there are in repositories the reader may not see. */
  hidden: Count
})

export type UnclaimedEnvironments = (typeof UnclaimedEnvironments)['Type']

export const RunTerminalMode = Schema.Literals(['shell', 'attach'])

export type RunTerminalMode = (typeof RunTerminalMode)['Type']

/** Opens a shell or attaches to the agent's terminal in a Run's Environment on its Runner's machine. */
export const RunTerminalOpenInput = Schema.Struct({
  mode: RunTerminalMode,
  /** Optional Runner on the local machine; verified against the Run's attempts when present. */
  runnerId: Schema.optionalKey(Id)
})

export type RunTerminalOpenInput = (typeof RunTerminalOpenInput)['Type']

export const RunTerminalOpenResult = Schema.Struct({
  runId: Id,
  runnerId: Id,
  stepAttemptId: Schema.optionalKey(Id),
  mode: RunTerminalMode
})

export type RunTerminalOpenResult = (typeof RunTerminalOpenResult)['Type']

export const RunPortAction = Schema.Literals(['list', 'open', 'close'])

export type RunPortAction = (typeof RunPortAction)['Type']

export const TcpPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))

export type TcpPort = (typeof TcpPort)['Type']

/** Authorizes and audits listing, opening, or closing a forwarded TCP port in a Run's Environment on its Runner's machine. */
export const RunPortsInput = Schema.Struct({
  action: RunPortAction,
  /** The TCP port inside the Environment; required for `open` and `close`. */
  port: Schema.optionalKey(TcpPort),
  /** Optional Runner on the local machine; verified against the Run's attempts when present. */
  runnerId: Schema.optionalKey(Id)
})

export type RunPortsInput = (typeof RunPortsInput)['Type']

export const RunPortsResult = Schema.Struct({
  runId: Id,
  runnerId: Id,
  stepAttemptId: Schema.optionalKey(Id),
  action: RunPortAction,
  port: Schema.optionalKey(TcpPort)
})

export type RunPortsResult = (typeof RunPortsResult)['Type']
