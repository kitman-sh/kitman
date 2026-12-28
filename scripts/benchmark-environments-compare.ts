import type { CheckEvidence, RunnerSettings, VerificationWorkUnit, WorkUnitOutcome } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { failureLines, printable, sampleProblems, wholeNumber } from './benchmark-runner-measure'

/** The most that checks in `vm` may take of what they take in the sandbox, as ADR-0125 allows. */
export const ratioLimit = 1.3

export const setups = ['sandbox', 'vm'] as const

export type Setup = (typeof setups)[number]

export type BothSetups<A> = Readonly<Record<Setup, A>>

export type ComparedCheck = { readonly repository: string } & VerificationWorkUnit['checks'][number]

export type EnvironmentsFlags = {
  readonly rounds: number
  /** How often each sample may be taken again when it was not valid. */
  readonly retakes: number
  /** How long each sample waits for other work on the machine to end. */
  readonly quietWithinMinutes: number
  readonly computeConcurrency: RunnerSettings['computeConcurrency']
  /** Only the checks of these names; every check by default. */
  readonly checks?: readonly string[]
  /** A JSON file that lists the repositories; Kitman's own by default. */
  readonly repositories?: string
}

const defaultFlags: EnvironmentsFlags = {
  rounds: 3,
  retakes: 3,
  quietWithinMinutes: 30,
  computeConcurrency: 'auto'
}

const wholeNumberFlags = new Map<string, readonly [keyof EnvironmentsFlags, number]>([
  ['--rounds', ['rounds', 3]],
  ['--retakes', ['retakes', 0]],
  ['--quiet-within', ['quietWithinMinutes', 0]],
  ['--compute-concurrency', ['computeConcurrency', 1]]
])

export const environmentsFlags = (argv: readonly string[]): EnvironmentsFlags | { readonly error: string } => {
  const flags = { ...defaultFlags }

  for (let at = 0; at < argv.length; at += 2) {
    const flag = argv[at] ?? ''
    const value = argv[at + 1]
    const whole = wholeNumberFlags.get(flag)

    if (whole === undefined && flag !== '--checks' && flag !== '--repositories')
      return { error: `Unknown flag ${flag}` }

    if (value === undefined) return { error: `${flag} takes a value` }

    if (whole !== undefined) {
      const [key, min] = whole
      const parsed = wholeNumber(value)

      if (key === 'computeConcurrency' && value === 'auto') continue

      if (!Number.isSafeInteger(parsed) || parsed < min) return { error: `${flag} takes a whole number from ${min}` }
      Object.assign(flags, { [key]: parsed })
    } else if (flag === '--checks') {
      const checks = value.split(',').filter(check => check !== '')

      if (checks.length === 0) return { error: '--checks takes at least one check' }
      Object.assign(flags, { checks })
    } else Object.assign(flags, { repositories: value })
  }

  return flags
}

/** A Verification's outcome, and how long all of it took. */
export type TimedOutcome = { readonly outcome: WorkUnitOutcome; readonly wallMs: number }

/** Takes one sample while it watches the machine, and says why the sample is not valid, if it is not. */
export type Watched = <E, R>(
  setup: Setup,
  run: Effect.Effect<TimedOutcome, E, R>,
  work: VerificationWorkUnit
) => Effect.Effect<
  {
    readonly value: TimedOutcome
    readonly problems: readonly string[]
    /** While the check ran, without its setup. */
    readonly peakMemoryMib?: number | undefined
  },
  E,
  R
>

type Sample = {
  readonly status: 'passed' | 'failed'
  readonly exitCode: number | undefined
  readonly failedTests: readonly string[]
  readonly ranTests: number
  readonly ranDigests: readonly string[]
  readonly skipped: number
  readonly skippedTests: readonly string[]
  readonly output: string
  readonly outputTail: string
  readonly checkMs: number
  readonly setupMs: number
  readonly peakMemoryMib: number | undefined
}

type SetupSummary = {
  /** Each result its samples had, in words, once. */
  readonly results: readonly string[]
  /** Medians. */
  readonly checkMs: number
  readonly setupMs: number
  /** The highest of any sample. */
  readonly peakMemoryMib: number | undefined
  readonly ranTests: number
  readonly skippedTests: number
}

export type CheckComparison = {
  readonly repository: string
  readonly name: string
  readonly ratio: number
  readonly agrees: boolean
  /** What a sample said that another with a different result did not; `undefined` when every result agrees. */
  readonly differences: BothSetups<readonly string[]> | undefined
} & BothSetups<SetupSummary>

export type Comparison = {
  readonly verdict: 'pass' | 'fail' | 'invalid'
  /** Of the medians' totals, over the checks that have every sample. */
  readonly ratio: number
  readonly rounds: number
  readonly retaken: number
  readonly problems: readonly string[]
  readonly checks: readonly CheckComparison[]
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const ratioOf = (vmMs: number, sandboxMs: number) => vmMs / Math.max(1, sandboxMs)

const highest = (values: readonly (number | undefined)[]) => {
  const known = values.filter(value => value !== undefined)

  return known.length === 0 ? undefined : Math.max(...known)
}

const terminalSequence = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

const comparable = (line: string) =>
  line
    .replaceAll(/\[?\b\d+(?:\.\d+)?\s?(?:ms|s|m|min)\b\]?/g, '')
    .replaceAll(/\d+/g, '#')
    .replaceAll(/\s+/g, ' ')
    .trim()

const outputLines = (output: string) =>
  output
    .replaceAll(terminalSequence, '')
    .split('\n')
    .map(line => printable(line.trim(), 300))
    .filter(line => line !== '')

/** The first `limit` lines that only one of two outputs has, whatever their order, numbers and times. */
export const firstDifferences = (sandbox: string, vm: string, limit = 8): BothSetups<readonly string[]> => {
  const missingFrom = (other: string) => {
    const said = new Set(outputLines(other).map(comparable))

    return (line: string) => !said.has(comparable(line))
  }

  return {
    sandbox: outputLines(sandbox).filter(missingFrom(vm)).slice(0, limit),
    vm: outputLines(vm).filter(missingFrom(sandbox)).slice(0, limit)
  }
}

const testsKey = ({ ranTests, ranDigests, skipped, skippedTests }: Sample) =>
  JSON.stringify([ranTests, ranDigests, skipped, skippedTests])

const resultKey = (sample: Sample) =>
  JSON.stringify([sample.status, sample.exitCode, sample.failedTests, testsKey(sample)])

const resultText = ({ status, exitCode, failedTests }: Sample) =>
  status === 'passed'
    ? 'passed'
    : `failed (${[
        exitCode === undefined ? 'timed out' : `exit ${exitCode}`,
        ...(failedTests.length === 0 ? [] : [`${failedTests.length} failed tests`])
      ].join(', ')})`

const failedLines = ({ outputTail, failedTests }: Sample) => failureLines({ outputTail, tests: { failedTests } })

const summary = (samples: readonly Sample[]): SetupSummary => ({
  results: [...new Set(samples.map(resultText))],
  checkMs: median(samples.map(({ checkMs }) => checkMs)),
  setupMs: median(samples.map(({ setupMs }) => setupMs)),
  peakMemoryMib: highest(samples.map(({ peakMemoryMib }) => peakMemoryMib)),
  ranTests: median(samples.map(({ ranTests }) => ranTests)),
  skippedTests: median(samples.map(({ skipped }) => skipped))
})

/** Two samples whose results differ, one of each setup where there are such. */
const differing = ({ sandbox, vm }: BothSetups<readonly Sample[]>): BothSetups<Sample> | undefined => {
  for (const before of sandbox)
    for (const after of vm) if (resultKey(before) !== resultKey(after)) return { sandbox: before, vm: after }

  return undefined
}

/** The first of the `tests` that `others` lacks, each told as `what`. */
const onlyIn = (what: string, tests: readonly string[], others: readonly string[], limit = 12) => {
  const known = new Set(others)
  const only = tests.filter(test => !known.has(test))

  return [
    ...only.slice(0, limit).map(test => `${what} test: ${printable(test, 300)}`),
    ...(only.length > limit ? [`and ${only.length - limit} more ${what} tests`] : [])
  ]
}

const testDifferences = (sample: Sample, other: Sample) => {
  if (testsKey(sample) === testsKey(other)) return []
  const ranThere = new Set(other.ranDigests)
  const onlyHere = sample.ranDigests.filter(digest => !ranThere.has(digest)).length

  return [
    `ran ${sample.ranTests} tests, ${onlyHere} of them only here, and skipped ${sample.skipped}`,
    ...onlyIn('skipped', sample.skippedTests, other.skippedTests)
  ]
}

const differencesOf = ({ sandbox, vm }: BothSetups<Sample>): BothSetups<readonly string[]> => {
  const lines = firstDifferences(sandbox.output, vm.output)

  const said = (sample: Sample, other: Sample, differing: readonly string[]) => [
    ...onlyIn('failed', sample.failedTests, other.failedTests),
    ...testDifferences(sample, other),
    ...(differing.length > 0 || sample.status === 'passed' ? differing : failedLines(sample))
  ]

  return { sandbox: said(sandbox, vm, lines.sandbox), vm: said(vm, sandbox, lines.vm) }
}

const compareCheck = ({ repository, name }: ComparedCheck, samples: BothSetups<readonly Sample[]>): CheckComparison => {
  const sandbox = summary(samples.sandbox)
  const vm = summary(samples.vm)
  const differ = differing(samples)

  return {
    repository,
    name,
    sandbox,
    vm,
    ratio: ratioOf(vm.checkMs, sandbox.checkMs),
    agrees: differ === undefined,
    differences: differ === undefined ? undefined : differencesOf(differ)
  }
}

/** All that a check printed. */
type OutputOf = (evidence: CheckEvidence) => string

type Taken = { readonly sample: Sample | undefined; readonly problems: readonly string[] }

const takenFrom = (
  check: ComparedCheck,
  id: string,
  { outcome, wallMs }: TimedOutcome,
  watched: { readonly problems: readonly string[]; readonly peakMemoryMib?: number | undefined },
  outputOf: OutputOf
): Taken => {
  const ran = outcome.status === 'completed' ? (outcome.evidence?.head.checks ?? []) : []
  const evidence = ran.find(({ name }) => name === check.name)

  const problems = [
    ...sampleProblems({
      checks: [check.name],
      verifications: [
        {
          id,
          outcome: {
            status: outcome.status,
            failureSummary: outcome.failureSummary,
            checks: ran.map(({ name }) => name)
          }
        }
      ],
      steps: [],
      windowSeconds: 0
    }),
    ...watched.problems.map(problem => `${id}: ${problem}`)
  ]

  return {
    problems,
    sample:
      evidence === undefined
        ? undefined
        : {
            status: evidence.status,
            exitCode: evidence.exitCode,
            failedTests: [...(evidence.tests?.failedTests ?? [])].sort(),
            ranTests: (evidence.tests?.passed ?? 0) + (evidence.tests?.failed ?? 0),
            ranDigests: [...(evidence.tests?.ranDigests ?? [])].sort(),
            skipped: evidence.tests?.skipped ?? 0,
            skippedTests: [...(evidence.tests?.skippedTests ?? [])].sort(),
            output: outputOf(evidence),
            outputTail: evidence.outputTail,
            checkMs: evidence.durationMs,
            setupMs: Math.max(0, wallMs - evidence.durationMs),
            peakMemoryMib: watched.peakMemoryMib
          }
  }
}

const sampleLines = (id: string, { sample, problems }: Taken) => [
  sample === undefined
    ? `${id}: its check did not run`
    : `${id}: ${resultText(sample)} in ${seconds(sample.checkMs)} s, setup ${seconds(sample.setupMs)} s`,
  ...(sample?.status === 'failed' ? failedLines(sample).map(line => `  ${line}`) : []),
  ...problems.map(problem => `  not valid: ${problem}`)
]

/** What `executor` makes of `work`, and how long it took. */
export const timedOutcome = <E, R>(outcome: Effect.Effect<WorkUnitOutcome, E, R>) =>
  Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis

    return { outcome: yield* outcome, wallMs: (yield* Clock.currentTimeMillis) - from } satisfies TimedOutcome
  })

/**
 * Runs each check in both setups in turn, `rounds` times, each as a Verification of its own so that nothing it left
 * helps the next. A sample that is not valid is taken again, and the comparison ends without a verdict once one still
 * is not after `retakes`.
 */
export const compareSetups = <E, R>(input: {
  readonly checks: readonly ComparedCheck[]
  readonly rounds: number
  readonly retakes: number
  readonly executors: BothSetups<(work: VerificationWorkUnit) => Effect.Effect<WorkUnitOutcome, E, R>>
  readonly workOf: (check: VerificationWorkUnit['checks'][number], id: string) => VerificationWorkUnit
  readonly watched: Watched
  readonly outputOf: OutputOf
  /** Told of each sample as it ends. */
  readonly said: (line: string) => Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const samples = new Map(
      input.checks.map(check => [check, { sandbox: Array.of<Sample>(), vm: Array.of<Sample>() }] as const)
    )

    let retaken = 0

    /** Takes one valid sample, or gives why there is none. */
    const take = (check: ComparedCheck, setup: Setup, round: number) =>
      Effect.gen(function* () {
        const problems: string[] = []
        const { repository, ...selected } = check

        for (let attempt = 0; attempt <= input.retakes; attempt += 1) {
          const id = `${repository}-${check.name}-${setup}-${round + 1}${attempt === 0 ? '' : `-again-${attempt}`}`
          const work = input.workOf(selected, id)
          const watched = yield* input.watched(setup, timedOutcome(input.executors[setup](work)), work)
          const taken = takenFrom(check, id, watched.value, watched, input.outputOf)

          if (attempt > 0) retaken += 1

          yield* input.said(sampleLines(id, taken).join('\n'))

          if (taken.sample !== undefined && taken.problems.length === 0) return { sample: taken.sample }
          problems.push(...taken.problems)
        }

        return { problems }
      })

    const invalid = yield* Effect.gen(function* () {
      for (let round = 0; round < input.rounds; round += 1)
        for (const [check, kept] of samples)
          for (const setup of round % 2 === 0 ? setups : setups.toReversed()) {
            const taken = yield* take(check, setup, round)

            if ('problems' in taken) return taken.problems
            kept[setup].push(taken.sample)
          }

      return []
    })

    return comparisonOf(samples, { rounds: input.rounds, retaken, problems: invalid })
  })

const comparisonOf = (
  samples: ReadonlyMap<ComparedCheck, BothSetups<readonly Sample[]>>,
  taken: Pick<Comparison, 'rounds' | 'retaken' | 'problems'>
): Comparison => {
  const checks = [...samples].flatMap(([check, both]) =>
    both.sandbox.length > 0 && both.vm.length > 0 ? [compareCheck(check, both)] : []
  )

  return combined([{ ...taken, verdict: 'invalid', ratio: 0, checks }])
}

/** One comparison of all the checks of several. */
export const combined = (comparisons: readonly Comparison[]): Comparison => {
  const checks = comparisons.flatMap(comparison => comparison.checks)
  const problems = comparisons.flatMap(comparison => comparison.problems)
  const total = (setup: Setup) => checks.reduce((sum, check) => sum + check[setup].checkMs, 0)
  const ratio = ratioOf(total('vm'), total('sandbox'))

  return {
    checks,
    problems,
    ratio,
    rounds: Math.min(...comparisons.map(({ rounds }) => rounds)),
    retaken: comparisons.reduce((sum, { retaken }) => sum + retaken, 0),
    verdict:
      problems.length > 0 || checks.length === 0
        ? 'invalid'
        : ratio <= ratioLimit && checks.every(({ agrees }) => agrees)
          ? 'pass'
          : 'fail'
  }
}

/**
 * Compares `repositories` one after the other until one gives no valid comparison, or fails, as none after it can change
 * the verdict then. What was compared before stays in the comparison.
 */
export const compareEach = <Repository extends { readonly name: string }, E extends { readonly message: string }, R>(
  repositories: readonly Repository[],
  rounds: number,
  compare: (repository: Repository) => Effect.Effect<Comparison, E, R>
) =>
  Effect.gen(function* () {
    const compared: Comparison[] = []

    const without = (problem: string) =>
      combined([{ verdict: 'invalid', ratio: 0, rounds, retaken: 0, checks: [], problems: [problem] }])

    for (const [at, repository] of repositories.entries()) {
      const comparison = yield* compare(repository).pipe(
        Effect.catch(({ message }) => Effect.succeed(without(`${repository.name}: ${message}`)))
      )

      compared.push(comparison)

      if (comparison.verdict !== 'invalid') continue
      const left = repositories.slice(at + 1).map(({ name }) => name)

      if (left.length > 0) compared.push(without(`Not compared after that: ${left.join(', ')}`))

      break
    }

    return combined(compared)
  })

const seconds = (millis: number) => (millis / 1000).toFixed(1)

const memory = (mib: number | undefined) => (mib === undefined ? 'unknown' : `${Math.round(mib)} MiB`)

const both = ({ sandbox, vm }: CheckComparison, cell: (summary: SetupSummary) => string) =>
  `${cell(sandbox)} / ${cell(vm)}`

/** The report as Markdown, for a terminal and for a results page. */
export const reportLines = (comparison: Comparison): readonly string[] => {
  const { checks, problems, ratio, retaken, rounds, verdict } = comparison
  const total = (setup: Setup) => checks.reduce((sum, check) => sum + check[setup].checkMs, 0)

  return [
    '| Check | Result, sandbox / vm | Time | Ratio | Peak memory | Setup, apart | Tests run (skipped) |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...checks.map(
      check =>
        `| ${[
          `${check.repository} ${check.name}`,
          both(check, ({ results }) => results.join(' or ')),
          both(check, ({ checkMs }) => `${seconds(checkMs)} s`),
          check.ratio.toFixed(2),
          both(check, ({ peakMemoryMib }) => memory(peakMemoryMib)),
          both(check, ({ setupMs }) => `${seconds(setupMs)} s`),
          both(check, ({ ranTests, skippedTests }) => `${ranTests} (${skippedTests})`)
        ].join(' | ')} |`
    ),
    `| All | | ${seconds(total('sandbox'))} s / ${seconds(total('vm'))} s | ${ratio.toFixed(2)} | | | |`,
    ...checks.flatMap(({ repository, name, differences }) =>
      differences === undefined
        ? []
        : [
            '',
            `${repository} ${name} differs. What only one of them did or printed first:`,
            ...setups.flatMap(setup => differences[setup].map(line => `  ${setup}: ${line}`))
          ]
    ),
    ...(problems.length === 0
      ? []
      : ['', 'Not a valid run, so it has no verdict:', ...problems.map(problem => `  ${printable(problem, 400)}`)]),
    '',
    `Verdict: ${verdict}. The total ratio is ${ratio.toFixed(3)} of at most ${ratioLimit}, with ${rounds} samples of each check in each setup and ${retaken} taken again.`
  ]
}

const SetupJson = Schema.Struct({
  results: Schema.Array(Schema.String),
  check_ms: Schema.Finite,
  setup_ms: Schema.Finite,
  peak_memory_mib: Schema.optionalKey(Schema.Finite),
  tests: Schema.Finite,
  skipped_tests: Schema.Finite
})

export const ComparisonJson = Schema.Struct({
  valid: Schema.Literals([0, 1]),
  verdict: Schema.Literals(['pass', 'fail', 'invalid']),
  ratio: Schema.Finite,
  ratio_limit: Schema.Finite,
  rounds: Schema.Finite,
  retaken: Schema.Finite,
  checks: Schema.Array(
    Schema.Struct({
      repository: Schema.String,
      name: Schema.String,
      agrees: Schema.Boolean,
      ratio: Schema.Finite,
      sandbox: SetupJson,
      vm: SetupJson
    })
  )
})

const setupJson = (of: SetupSummary): typeof SetupJson.Type => ({
  results: of.results,
  check_ms: of.checkMs,
  setup_ms: of.setupMs,
  ...(of.peakMemoryMib === undefined ? undefined : { peak_memory_mib: Math.round(of.peakMemoryMib) }),
  tests: of.ranTests,
  skipped_tests: of.skippedTests
})

const thousandths = (value: number) => Math.round(value * 1000) / 1000

export const comparisonJson = (comparison: Comparison): typeof ComparisonJson.Type => ({
  valid: comparison.verdict === 'invalid' ? 0 : 1,
  verdict: comparison.verdict,
  ratio: thousandths(comparison.ratio),
  ratio_limit: ratioLimit,
  rounds: comparison.rounds,
  retaken: comparison.retaken,
  checks: comparison.checks.map(({ repository, name, agrees, ratio, sandbox, vm }) => ({
    repository,
    name,
    agrees,
    ratio: thousandths(ratio),
    sandbox: setupJson(sandbox),
    vm: setupJson(vm)
  }))
})

/** Why the two setups cannot be compared by what `bun --version` said in each, if they cannot. */
export const bunMismatch = (said: BothSetups<string>) => {
  const [sandbox, vm] = [said.sandbox.trim(), said.vm.trim()]

  return sandbox === vm
    ? undefined
    : `Bun is ${printable(sandbox)} in the sandbox and ${printable(vm)} in the VM, so their times cannot be compared. Run this with the Bun of the VM's image first on PATH, or build the image with this machine's.`
}

/** The memory a cgroup's `memory.stat` says its processes hold, without the file cache the kernel can take back. */
export const inUseMemoryMib = (memoryStat: string) => {
  const [anonymous, shared] = ['anon', 'shmem'].map(field => new RegExp(`^${field} (\\d+)$`, 'm').exec(memoryStat)?.[1])

  return anonymous === undefined || shared === undefined ? undefined : (Number(anonymous) + Number(shared)) / 1024 ** 2
}

/** CPU seconds used by every process outside the kernel, and by the benchmark's own among them. */
export type CpuUse = { readonly all: number; readonly own: number }

/** The cores that work other than the benchmark's kept busy on average between two reads. */
export const otherCores = (from: CpuUse, to: CpuUse, elapsedSeconds: number) =>
  elapsedSeconds <= 0 ? 0 : Math.max(0, to.all - from.all - (to.own - from.own)) / elapsedSeconds
