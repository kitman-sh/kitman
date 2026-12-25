import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'

const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** Work that is sized by its kind; a check is sized by its name instead. */
export const SizedKinds = ['agent', 'setup', 'measure', 'command', 'after_merge', 'program', 'preparation'] as const

/** What a size is of. */
export const SizedWork = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('check'), check: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(SizedKinds) })
])

export type SizedWork = (typeof SizedWork)['Type']

/** What one Work Unit used in one Environment, or its setup or one check while it ran, as its Runner reports it. */
export const ReportedSize = Schema.Struct({
  /** Given by the Runner, which sends it again with each retry. */
  id: Id,
  environment: Schema.String,
  /** Absent for work without a repository. */
  repoBindingId: Schema.optionalKey(Schema.String),
  workUnitId: Schema.optionalKey(Schema.String),
  work: SizedWork,
  peakMemoryMib: Amount,
  /** Processor time used. */
  cpuMillis: Amount,
  /** Without the time its Environment was paused. */
  durationMillis: Amount,
  /** Some of what it used may be missing. */
  partial: Schema.Boolean,
  endedAt: Timestamp
})

export type ReportedSize = (typeof ReportedSize)['Type']

/** The most sizes one call reports. */
export const reportedSizesMax = 100

export const WorkSize = Schema.Struct({
  memoryMib: Amount,
  /** Processor time divided by duration. */
  cores: Amount,
  durationMillis: Amount
})

export type WorkSize = (typeof WorkSize)['Type']

/** What a Runner has learned of one kind of work, or one check, of one repository. */
export const RunnerSize = Schema.Struct({
  /** Absent for work without a repository. */
  repository: Schema.optionalKey(
    Schema.Struct({
      repoBindingId: Id,
      host: Schema.String,
      owner: Schema.String,
      name: Schema.String,
      pathPrefix: Schema.optionalKey(Schema.String)
    })
  ),
  work: SizedWork,
  /** How many sizes it has, without the partial ones. */
  sizes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** What the next one is expected to need. */
  expected: WorkSize,
  /** The highest seen of each. */
  highest: WorkSize
})

export type RunnerSize = (typeof RunnerSize)['Type']

export const RunnerSizes = Schema.Struct({ items: Schema.Array(RunnerSize) })

export type RunnerSizes = (typeof RunnerSizes)['Type']
