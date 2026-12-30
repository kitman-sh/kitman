import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { PushedImage, pushedImagesMax } from './registry-connection'

const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** Work that is sized by its kind; a check is sized by its name instead. */
export const SizedKinds = ['agent', 'setup', 'measure', 'command', 'after_merge', 'program', 'preparation'] as const

export const SizedWork = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('check'), check: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(SizedKinds) })
])

export type SizedWork = (typeof SizedWork)['Type']

/** Names work to a person, at the start of a sentence. */
export const sizedWorkName = (work: SizedWork) =>
  work.kind === 'check' ? `Check "${work.check}"` : `The ${work.kind.replaceAll('_', ' ')}`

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
  cpuMillis: Amount,
  /** Without the time its Environment was paused. */
  durationMillis: Amount,
  /** Some of what it used may be missing. */
  partial: Schema.Boolean,
  /** The memory its Environment had, when the work ran out of it. */
  outOfMemoryMib: Schema.optionalKey(Amount),
  endedAt: Timestamp
})

export type ReportedSize = (typeof ReportedSize)['Type']

/** The most sizes one call reports. */
export const reportedSizesMax = 100

/** The part of a Work Unit that ended because its Environment ran out of memory, and the memory that had. */
export const RanOutOfMemory = Schema.Struct({
  work: SizedWork,
  memoryMib: Amount,
  /** What a `build` had pushed by then. */
  images: Schema.optionalKey(Schema.Array(PushedImage).check(Schema.isMaxLength(pushedImagesMax)))
})

export type RanOutOfMemory = (typeof RanOutOfMemory)['Type']

/** How many times the memory it ran out of work is expected to need. */
const outOfMemoryGrowth = 2

/** `expected`, with room for work that ran out of memory with `ranOutAtMib`. */
export const afterOutOfMemory = <Size extends Pick<WorkSize, 'memoryMib'>>(
  expected: Size,
  ranOutAtMib: number
): Size => ({
  ...expected,
  memoryMib: Math.max(expected.memoryMib, outOfMemoryGrowth * ranOutAtMib)
})

export const WorkSize = Schema.Struct({
  memoryMib: Amount,
  /** Processor time divided by duration. */
  cores: Amount,
  durationMillis: Amount
})

export type WorkSize = (typeof WorkSize)['Type']

const minuteMs = 60_000

const checkDefault: WorkSize = { memoryMib: 6 * 1024, cores: 3, durationMillis: 30 * minuteMs }

/**
 * What work is expected to need where little is learned of it: just above the 90th percentiles measured on one Runner
 * in December 2026.
 */
export const defaultSizes: Readonly<Record<SizedWork['kind'], WorkSize>> = {
  agent: { memoryMib: 8 * 1024, cores: 1, durationMillis: 60 * minuteMs },
  program: { memoryMib: 1024, cores: 0.25, durationMillis: 60 * minuteMs },
  check: checkDefault,
  setup: checkDefault,
  measure: checkDefault,
  command: checkDefault,
  after_merge: checkDefault,
  preparation: checkDefault
}

/** A Verification as far as it is known before it runs. */
export interface VerificationToSize {
  readonly kind: 'verification'
  /** The names of its checks, when they are known before it runs. */
  readonly checks?: readonly string[]
  /** `false` when its repository is known to have none. */
  readonly setup?: boolean
}

/** Work whose `expectedSize` a Runner asks for: a Verification counts with its setup and every check it may run. */
export const WorkToExpect = Schema.Union([SizedWork, Schema.Struct({ kind: Schema.Literal('verification') })])

export type WorkToExpect = (typeof WorkToExpect)['Type']

/** What a Verification needs that runs its setup, if it has one, and its checks in turn. */
export const sizeInTurn = (parts: readonly WorkSize[]): WorkSize => ({
  memoryMib: Math.max(0, ...parts.map(part => part.memoryMib)),
  cores: Math.max(0, ...parts.map(part => part.cores)),
  durationMillis: parts.reduce((sum, part) => sum + part.durationMillis, 0)
})

/** What work is expected to need where nothing is learned of it. */
export const defaultSizeOf = (work: { readonly kind: SizedWork['kind'] } | VerificationToSize): WorkSize =>
  work.kind === 'verification'
    ? sizeInTurn([
        ...(work.setup === false ? [] : [defaultSizes.setup]),
        // It runs some check, even where none is known.
        ...(work.checks ?? ['']).map(() => defaultSizes.check)
      ])
    : defaultSizes[work.kind]

/** The repository work on a Runner is for. */
export const RunnerRepository = Schema.Struct({
  repoBindingId: Id,
  host: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  pathPrefix: Schema.optionalKey(Schema.String)
})

export type RunnerRepository = (typeof RunnerRepository)['Type']

/** What a Runner has learned of one kind of work, or one check, of one repository. */
export const RunnerSize = Schema.Struct({
  /** Absent for work without a repository. */
  repository: Schema.optionalKey(RunnerRepository),
  work: SizedWork,
  /** How many sizes it has, without the partial ones. */
  sizes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  expected: WorkSize,
  highest: WorkSize
})

export type RunnerSize = (typeof RunnerSize)['Type']

export const RunnerSizes = Schema.Struct({ items: Schema.Array(RunnerSize) })

export type RunnerSizes = (typeof RunnerSizes)['Type']
