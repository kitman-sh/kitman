import { GateProof, SkippedCheck, VerificationEnvironment } from '@kitman/core/work-unit'
import * as Schema from 'effect/Schema'
import type { LoopOutcome } from './define'
import type { Measurement } from './measure'
import type { ScopeJudgement } from './review'

/** One approved verification's result at a tree, as a Runner recorded it. */
export const EvidenceCheck = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  status: Schema.Literals(['passed', 'failed']),
  /** It also fails on the head of the baseline, so the Run did not cause it. */
  preExisting: Schema.Boolean,
  /** Its recorded result at the baseline tree; left out when none is recorded. */
  baseline: Schema.optionalKey(Schema.Literals(['passed', 'failed'])),
  durationMs: Schema.Finite,
  evidenceId: Schema.String,
  /** The end of what a failed check printed. */
  outputTail: Schema.optionalKey(Schema.String),
  /** The failed tests a failed check's reports and output name, the first 50; left out when they name none. */
  failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
  /** An agent suggested it because the repository has none approved; a person should check it. */
  suggested: Schema.optionalKey(Schema.Boolean),
  /** An agent named it and it ran no test on this tree: its command could not start, or its runner found no test. */
  notStarted: Schema.optionalKey(Schema.Boolean),
  /** An agent named it and the program it runs is missing from the checkout, so it needs a setup, not another test. */
  couldNotStart: Schema.optionalKey(Schema.Boolean),
  /** Tests its JUnit reports show ran on the baseline and were skipped on this tree. */
  skippedSinceBaseline: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Tests new on this tree that its JUnit reports show skipped, so they never ran. */
  newNotRun: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Its first run's failure, which a run again on a fresh service showed was the environment's, not the change's. */
  environmentFailure: Schema.optionalKey(
    Schema.Struct({
      failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
      exitCode: Schema.optionalKey(Schema.Int),
      outputTail: Schema.optionalKey(Schema.String),
      /** Failed only on the fresh service, having passed on the first run, so not charged to the change. */
      retryFailedTests: Schema.optionalKey(Schema.Array(Schema.String))
    })
  )
})

export type EvidenceCheck = typeof EvidenceCheck.Type

/** Evidence for a revision; `tree` is its git tree id, and the evidence holds for any revision with that tree. */
export const VerifyResult = Schema.Struct({
  revision: Schema.String,
  tree: Schema.String,
  /** Every check passed or already failed on the baseline. */
  passed: Schema.Boolean,
  /** The tree is the baseline's, so no baseline ran: a failure here is the baseline's, though not `preExisting`. */
  unchanged: Schema.optionalKey(Schema.Boolean),
  checks: Schema.Array(EvidenceCheck),
  /** The pipeline that passed on this tree already, and the checks it covers, which did not run and `checks` leaves out. */
  proof: Schema.optionalKey(GateProof),
  /** The Runner's load and other work while the checks ran; absent from older Runners. */
  environment: Schema.optionalKey(VerificationEnvironment),
  /** The checks a change-scoped verify did not run, with why: `paths`, their globs matched no file it changed. */
  skipped: Schema.optionalKey(Schema.Array(SkippedCheck)),
  /** The repository's approved checks, when a check an agent named did not start: what it can run instead. */
  runnable: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        command: Schema.String,
        workingDirectory: Schema.optionalKey(Schema.String)
      })
    )
  )
})

export type VerifyResult = typeof VerifyResult.Type

/** What closes a Run, by its Outcome; `none` is a Run with no Outcome. */
export const OutcomeTable = {
  feature: 'Approved verifications pass on the head tree, and review says the scope was met',
  bug: 'A reproducing check fails on the base and passes on the head',
  refactor: 'Approved verifications pass on both base and head',
  investigation: 'A conclusion Output with its sources; no patch needed',
  docs: 'The documented commands run',
  migration: 'A rollback check passes',
  performance:
    'A kept final measurement against the merge base shows a gain, and approved verifications pass on the head',
  none: 'Only the approved verifications'
} as const satisfies { readonly [Outcome in LoopOutcome | 'none']: string }

export type EvidenceGateInput = {
  readonly outcome?: LoopOutcome
  readonly head?: VerifyResult
  readonly base?: VerifyResult
  /** The reviewer's scope judgement; absent when no reviewer judged it, which never reads as met. */
  readonly review?: ScopeJudgement
  /** The check that reproduces a bug. */
  readonly reproducing?: string
  readonly conclusion?: { readonly text: string; readonly sources: readonly string[] }
  /** The checks that run the documented commands. */
  readonly documented?: readonly string[]
  /** The check that rolls a migration back. */
  readonly rollback?: string
  /** The final measurement of the head against its merge base, which the Run kept. */
  readonly measurement?: Measurement
}

export type EvidenceVerdict =
  | { readonly settled: true }
  | { readonly settled: false; readonly reasons: readonly string[] }

const verdict = (reasons: readonly string[]): EvidenceVerdict =>
  reasons.length === 0 ? { settled: true } : { settled: false, reasons }

const missing = (side: 'base' | 'head') => `No verification evidence for the ${side}`

const shownTests = 10

const testList = (tests: readonly string[]) =>
  [...tests.slice(0, shownTests), ...(tests.length > shownTests ? [`and ${tests.length - shownTests} more`] : [])].join(
    '; '
  )

/** A name a check printed, kept from rendering as Markdown or HTML. */
const codeSpan = (name: string) => {
  const line = name.replaceAll(/\s+/gu, ' ')
  const longestRun = Math.max(0, ...[...line.matchAll(/`+/gu)].map(([run]) => run.length))
  const fence = '`'.repeat(longestRun + 1)

  return longestRun === 0 ? `${fence}${line}${fence}` : `${fence} ${line} ${fence}`
}

export const failsOn = (
  side: 'base' | 'head',
  check: Pick<EvidenceCheck, 'name' | 'failedTests'>,
  tree: string | undefined
) =>
  `${check.name} fails on the ${side} tree ${tree}${check.failedTests === undefined || check.failedTests.length === 0 ? '' : `: ${testList(check.failedTests.map(codeSpan))}`}`

/**
 * Each check's tests that verify never ran on the tree, which a passing check does not vouch for: new tests it skipped,
 * and tests the baseline ran that it skipped.
 */
export const testsNotRunReasons = (result: VerifyResult) =>
  result.checks.flatMap(check => [
    ...(check.newNotRun === undefined || check.newNotRun.length === 0
      ? []
      : [
          `${check.name} skipped ${check.newNotRun.length} new test${check.newNotRun.length === 1 ? '' : 's'} on the tree ${result.tree}, so verify never ran them: ${testList(check.newNotRun)}`
        ]),
    ...(check.skippedSinceBaseline === undefined || check.skippedSinceBaseline.length === 0
      ? []
      : [
          `${check.name} skipped ${check.skippedSinceBaseline.length} test${check.skippedSinceBaseline.length === 1 ? '' : 's'} on the tree ${result.tree} that ran on the baseline: ${testList(check.skippedSinceBaseline)}`
        ])
  ])

/** Those of `notRun` that `accepted` does not hold, naming the same tests on whatever tree. */
export const notRunBeyond = (notRun: readonly string[], accepted: readonly string[]) => {
  const onAnyTree = (reason: string) => reason.replace(/ on the tree [^\s,]+/u, '')
  const known = new Set(accepted.map(onAnyTree))

  return notRun.filter(reason => !known.has(onAnyTree(reason)))
}

const allPass = (side: 'base' | 'head', result: VerifyResult | undefined) => {
  if (result === undefined) return [missing(side)]

  if (result.checks.length === 0 && (result.skipped ?? []).length === 0)
    return [`No approved verification ran on the ${side} tree ${result.tree}`]

  return result.checks
    .filter(check => check.status === 'failed' && !check.preExisting)
    .map(check => failsOn(side, check, result.tree))
}

const checkOn = (side: 'base' | 'head', result: VerifyResult | undefined, name: string | undefined) => {
  if (result === undefined) return { reason: missing(side) }

  if (name === undefined) return { reason: `No check was named for the ${side}` }
  const found = result.checks.find(check => check.name === name)

  return found === undefined ? { reason: `No evidence for ${name} on the ${side} tree ${result.tree}` } : { found }
}

const passesOnHead = (head: VerifyResult | undefined, name: string | undefined) => {
  const { found, reason } = checkOn('head', head, name)

  if (found === undefined) return [reason]

  return found.status === 'passed' ? [] : [failsOn('head', found, head?.tree)]
}

const bugReasons = (input: EvidenceGateInput) => {
  const base = checkOn('base', input.base, input.reproducing)
  const head = checkOn('head', input.head, input.reproducing)

  return [
    ...(base.found === undefined
      ? [base.reason]
      : base.found.notStarted === true
        ? [`${base.found.name} did not run a test on the base tree ${input.base?.tree}, so the bug is not reproduced`]
        : base.found.status === 'failed'
          ? []
          : [`${base.found.name} does not fail on the base tree ${input.base?.tree}, so the bug is not reproduced`]),
    ...(head.found === undefined
      ? [head.reason]
      : head.found.notStarted === true
        ? [`${head.found.name} did not run a test on the head tree ${input.head?.tree}, so the fix is not shown`]
        : head.found.status === 'passed'
          ? []
          : [failsOn('head', head.found, input.head?.tree)])
  ]
}

const conclusionReasons = (conclusion: EvidenceGateInput['conclusion']) => {
  if (conclusion === undefined || conclusion.text.trim() === '') return ['No conclusion was given']

  return conclusion.sources.length === 0 ? ['The conclusion names no sources'] : []
}

const scopeReasons = (scope: ScopeJudgement | undefined) => {
  if (scope === undefined) return ['Review has not judged the scope']

  if (scope.met) return []

  return scope.unmet.length === 0
    ? ['Review found the scope unmet']
    : scope.unmet.map(item => `Review found the scope unmet: ${item}`)
}

/**
 * Whether the Run's evidence closes its Outcome, per `OutcomeTable`; claims in Outputs never count, and neither do tests
 * the head's checks skipped where the baseline ran them or did not have them.
 */
export const evidenceGate = (input: EvidenceGateInput): EvidenceVerdict => {
  const gated = outcomeGate(input)

  const notRun = input.outcome === 'investigation' || input.head === undefined ? [] : testsNotRunReasons(input.head)

  return verdict([...(gated.settled ? [] : gated.reasons), ...notRun])
}

const outcomeGate = (input: EvidenceGateInput): EvidenceVerdict => {
  switch (input.outcome) {
    case 'feature':
      return verdict([...allPass('head', input.head), ...scopeReasons(input.review)])
    case 'bug':
      return verdict(bugReasons(input))
    case 'refactor':
      return verdict([...allPass('base', input.base), ...allPass('head', input.head)])
    case 'investigation':
      return verdict(conclusionReasons(input.conclusion))
    case 'docs':
      return verdict(
        (input.documented ?? []).length === 0
          ? ['No documented command was named']
          : (input.documented ?? []).flatMap(name => passesOnHead(input.head, name))
      )
    case 'migration':
      return verdict(passesOnHead(input.head, input.rollback))
    case 'performance':
      return verdict([
        ...(input.measurement === undefined
          ? ['No final measurement against the merge base was kept']
          : input.measurement.verdict === 'gain'
            ? []
            : [`The final measurement is ${input.measurement.verdict}: ${input.measurement.reason}`]),
        ...allPass('head', input.head)
      ])
    default:
      return verdict(allPass('head', input.head))
  }
}
