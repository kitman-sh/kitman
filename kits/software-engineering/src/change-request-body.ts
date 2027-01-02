import {
  findingId,
  isBlocking,
  pipelineStatus,
  testsNotRunReasons,
  type MergedFinding,
  type ScopeJudgement,
  type SettledRound,
  type VerifyResult,
  type VerifyTier
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Struct from 'effect/Struct'
import { type Conclusion, conclusionSection } from './conclusion'
import { lookSection, type SurfaceLook } from './look'
import { outOfScopeSection } from './out-of-scope'
import { verifyPastOverload } from './runner-stopped'

/** Each part of the Task the reviewer found not done, as a blocker the implementer fixes or rebuts like any other. */
export const scopeFindings = (scope: ScopeJudgement | undefined): readonly MergedFinding[] =>
  (scope?.unmet ?? []).map(item => ({
    id: `scope: ${item}`,
    severity: 'blocker',
    file: '',
    line: 0,
    detail: 'The reviewer found this part of the Task not done.',
    basis: 'criterion',
    cites: item,
    seats: ['code-review']
  }))

/** A head less what its checks printed, which its verify Step's entry holds: a journal entry is at most 256 KiB. */
export const withoutOutput = (head: VerifyResult): VerifyResult => ({
  ...head,
  checks: head.checks.map(entry => Struct.omit(entry, ['outputTail']))
})

/** What fails on the head and not on the base, so the change broke it. */
export const brokenChecks = (head: VerifyResult) =>
  head.unchanged === true ? [] : head.checks.filter(check => check.status === 'failed' && !check.preExisting)

/** Kitman's refusals of a verify that has no check of its own to run, such as one whose kitman.config.ts declares none. */
const nothingToVerify = (reason: string) =>
  reason.includes('has no kitman.config.ts and no conventional checks') ||
  reason.includes('declares no checks; add some to its checks')

/**
 * The tier a landing verifies with, by a read that asked for `forgeChecksRequired`: `landing` where the forge must pass
 * its own checks, which run the whole suite, before the merge. None, for every check whole, where it need not or Kitman
 * cannot tell.
 */
export const landingTierOf = ({ forgeChecksRequired }: { readonly forgeChecksRequired?: boolean | undefined }) =>
  forgeChecksRequired === true ? ('landing' as const) : undefined

/** Reads the tier a landing of a ChangeRequest verifies with, as `landingTierOf` gives it. */
export const landingTier = (name: string, changeRequestId: string) =>
  pipelineStatus(name, { changeRequestId, forgeChecksRequired: true }).pipe(
    Effect.map(landingTierOf),
    Effect.catchTag('StepFailed', () => Effect.undefined)
  )

/**
 * Verify at a ChangeRequest's head: the checks it broke and the tests it never ran. A repository with nothing for verify
 * to run has no skips to compare; a head Kitman otherwise could not verify ran none.
 */
export const verifyHead = (name: string, revision: string, tier?: VerifyTier) =>
  verifyPastOverload(name, { revision, ...(tier === undefined ? undefined : { tier }) }).pipe(
    Effect.map(head => ({ failing: brokenChecks(head).map(check => check.name), notRun: testsNotRunReasons(head) })),
    Effect.catchTag('StepFailed', failed =>
      Effect.succeed({
        failing: [],
        notRun: nothingToVerify(failed.reason)
          ? []
          : [`Kitman could not verify the head, so none of its tests count as run: ${failed.reason}`]
      })
    )
  )

export const isCheckFinding = (id: string) => id.startsWith('check: ')

/** A part of the Task no acceptance criterion states, which Review reports as a minor each time. */
export const isGapFinding = (id: string) => id.startsWith('gap: ')

const failedTestLines = (tests: readonly string[] = []) =>
  tests.length === 0 ? [] : ['Failing tests:', ...tests.map(test => `- ${test}`)]

/** What the evidence says of a check that fails on the head: a regression only where it passed on the base. */
const baseLine = (check: VerifyResult['checks'][number]) =>
  check.baseline === 'passed'
    ? `\`${check.command}\` fails on the head and passed on the base.`
    : check.baseline === undefined
      ? `\`${check.command}\` fails on the head, and no result on the base shows it passed there, so Kitman cannot say the change broke it.`
      : `\`${check.command}\` fails on the head and did not start on the base, so Kitman cannot say the change broke it.`

/** Each check that fails on the head and is not known to fail on the base, as a blocker only the check passing closes. */
export const checkFindings = (head: VerifyResult): readonly MergedFinding[] =>
  brokenChecks(head).map(check => ({
    id: `check: ${check.name}`,
    severity: 'blocker',
    file: '',
    line: 0,
    ...(check.baseline === 'passed' ? { basis: 'regression' as const, cites: baseLine(check) } : undefined),
    detail: [
      baseLine(check),
      ...failedTestLines(check.failedTests),
      ...(check.outputTail === undefined ? [] : ['It printed:', '```', check.outputTail, '```'])
    ].join('\n'),
    seats: ['verify']
  }))

/** The review's findings still open or disputed, less the scope's and the checks', which each round finds again. */
export const codeFindings = (settled: SettledRound): readonly MergedFinding[] =>
  [...settled.open, ...settled.standing.map(entry => entry.finding)].filter(
    finding => !finding.id.startsWith('scope: ') && !isGapFinding(finding.id) && !isCheckFinding(finding.id)
  )

/** A finding that does not block, left for later, with the implementer's rebuttal the reviewers did not accept. */
export interface Minor {
  readonly finding: MergedFinding
  readonly rebuttal?: string
}

/**
 * The last review's minors, open or disputed, each once, less the scope's and the checks' and those kept apart as out
 * of scope.
 */
export const minorsOf = (settled: SettledRound, outOfScope: readonly { readonly id: string }[]): readonly Minor[] => {
  const apart = new Set(outOfScope.map(finding => finding.id))
  const seen = new Set<string>()

  return [
    ...settled.open.map(finding => ({ finding })),
    ...settled.standing.map(entry => ({ finding: entry.finding, rebuttal: entry.rebuttal.reason }))
  ].filter(({ finding }) => {
    const { id } = finding

    const kept =
      !isBlocking(finding) && !id.startsWith('scope: ') && !isCheckFinding(id) && !apart.has(id) && !seen.has(id)

    seen.add(id)

    return kept
  })
}

const rebuttedNote = (minor: Minor) =>
  minor.rebuttal === undefined ? '' : ` (rebutted: ${minor.rebuttal}; the reviewers did not accept it)`

/** A minor as "Left for later" lists it. */
export const laterLine = (minor: Minor) => `${minor.finding.id}: ${minor.finding.detail}${rebuttedNote(minor)}`

/** Where a finding is: its file and line, or its place on a Surface; nothing for one of the whole change. */
const placeOf = (finding: MergedFinding) => (finding.file === '' ? '' : `${findingId(finding)}: `)

/** A minor as the follow-up Task's acceptance criterion: its place and detail. */
export const minorCriterion = ({ finding, ...minor }: Minor) =>
  `${placeOf(finding)}${finding.detail}${rebuttedNote({ finding, ...minor })}`

/** The findings that still block, open or disputed. */
export const unsettledIds = (settled: SettledRound): readonly string[] =>
  [...settled.open, ...settled.standing.map(entry => entry.finding)].flatMap(finding =>
    isBlocking(finding) ? [finding.id] : []
  )

/** Why each item the rally could not settle is still open; a failing check is the evidence's to report. */
export const unsettledItems = (settled: SettledRound) =>
  unsettledIds(settled)
    .filter(id => !isCheckFinding(id))
    .map(id => {
      const standing = settled.standing.find(entry => entry.finding.id === id)

      if (standing !== undefined)
        return `Dispute stands on ${id}: ${standing.finding.detail} (rebutted: ${standing.rebuttal.reason})`

      return `Unresolved ${settled.open.find(finding => finding.id === id)?.severity ?? 'blocker'} at ${id}: ${settled.open.find(finding => finding.id === id)?.detail ?? ''}`
    })

/** The tests the checks skipped on the head where the baseline ran them or did not have them. */
export const notVerifiedSection = (head: VerifyResult) => {
  const listed = head.checks.flatMap(entry => {
    const rerunSkipped = new Set(entry.skippedRerun?.skippedTests ?? [])
    const rerunCouldNotRun = entry.skippedRerun?.rerunFailed === true

    return [
      ...(entry.newNotRun ?? []).map(test => `- ${entry.name}: \`${test}\` is new and was skipped`),
      ...(entry.skippedSinceBaseline ?? []).map(
        test =>
          `- ${entry.name}: \`${test}\` was skipped, and ran on the base branch${rerunSkipped.has(test) ? ' (the rerun still skipped it)' : rerunCouldNotRun ? ' (the rerun could not run it)' : ''}`
      ),
      ...(entry.skippedRerun?.failedTests ?? []).map(
        test => `- ${entry.name}: \`${test}\` was skipped on the first run and failed on the rerun`
      )
    ]
  })

  return listed.length === 0
    ? undefined
    : [
        '**Not verified.** Verify never ran these tests, so their checks passing says nothing about them. Run them where they can run before trusting them:',
        '',
        ...listed
      ].join('\n')
}

const unsettledLines = (unsettled: readonly string[], head: VerifyResult) => {
  const listed = new Set(testsNotRunReasons(head))
  const left = unsettled.filter(item => !listed.has(item))

  if (left.length > 0) return left.map(item => `- ${item}`)

  return [
    left.length === unsettled.length
      ? 'Nothing is unsettled.'
      : 'Only the tests verify never ran, listed under Evidence.'
  ]
}

/** The checks that failed on their first run and passed on recheck at the same tree, with the flaky test names. */
export const flakySection = (head: VerifyResult) => {
  const listed = head.checks.flatMap(entry => {
    if (entry.status !== 'passed' || entry.environmentFailure === undefined) return []

    const tests = [
      ...(entry.environmentFailure.failedTests ?? []).map(test => `- ${entry.name}: \`${test}\``),
      ...(entry.environmentFailure.retryFailedTests ?? []).map(
        test => `- ${entry.name}: \`${test}\` (failed only on recheck)`
      )
    ]

    return tests.length === 0 ? [`- ${entry.name}: failed on the first run and passed on recheck`] : tests
  })

  return listed.length === 0
    ? undefined
    : ['**Flaky.** These checks failed on the first run and passed on recheck at the same tree:', '', ...listed].join(
        '\n'
      )
}

/** The checks a change-scoped verify skipped, so they do not read as checks the repository lacks. */
const skippedSection = ({ skipped = [] }: VerifyResult) =>
  skipped.length === 0
    ? undefined
    : `Not run, as the change touches none of their paths: ${skipped.map(check => `\`${check.name}\``).join(', ')}.`

export const evidenceTable = (head: VerifyResult) => {
  const skipped = skippedSection(head)
  const flaky = flakySection(head)
  const notVerified = notVerifiedSection(head)

  return [
    `Collected by a Runner for revision \`${head.revision}\`, tree \`${head.tree}\`; it holds for any revision with this tree.`,
    ...(head.checks.length === 0 && skipped !== undefined
      ? []
      : ['', '| Check | Command | Result |', '| --- | --- | --- |']),
    ...head.checks.map(
      entry =>
        `| ${entry.name}${entry.suggested === true ? ' (suggested by the agent)' : ''} | \`${entry.command}\` | ${entry.status}${entry.status === 'failed' && (entry.preExisting || head.unchanged === true) ? ' (also fails where the branch began)' : entry.status === 'passed' && entry.environmentFailure !== undefined ? ' (flaky, passed on recheck)' : ''} |`
    ),
    ...(skipped === undefined ? [] : ['', skipped]),
    ...(flaky === undefined ? [] : ['', flaky]),
    ...(notVerified === undefined ? [] : ['', notVerified]),
    ...(head.checks.some(entry => entry.suggested === true)
      ? [
          '',
          "The repository has no checks, so these are the agent's suggestions; check them, and add the ones to keep to its kitman.config.ts."
        ]
      : [])
  ].join('\n')
}

/**
 * A ChangeRequest's description: the summary, the head's evidence, the claims and what was left unsettled, less the
 * tests verify never ran, which the evidence lists.
 */
export const changeRequestBody = (build: {
  readonly summary: string
  /** What an investigation found. */
  readonly conclusion?: Conclusion
  readonly head: VerifyResult
  readonly claims: readonly string[]
  readonly unsettled: readonly string[]
  /** The implementer's answers to the Task's acceptance criteria. */
  readonly criteria?: readonly string[]
  /** Minor findings left for later; they never cost a round. */
  readonly later?: readonly string[]
  /** Where the minors are filed, or why they are not, above them. */
  readonly laterNote?: string
  /** The findings in cases the Task lists as Out of scope; they never hold the change. */
  readonly outOfScope?: readonly string[]
  /** What the last review round saw of each Surface the change touches. */
  readonly look?: readonly SurfaceLook[] | undefined
  readonly rounds: number
  readonly stopped: string
}) =>
  [
    build.summary,
    ...conclusionSection(build.conclusion),
    '## Evidence',
    evidenceTable(build.head),
    ...lookSection(build.look),
    ...(build.criteria === undefined || build.criteria.length === 0
      ? []
      : ['## Acceptance criteria', ...build.criteria.map(answer => `- ${answer}`)]),
    '## Claims',
    'What the agent says and Kitman has not checked.',
    ...(build.claims.length === 0 ? ['None.'] : build.claims.map(claim => `- ${claim}`)),
    '## Unsettled',
    ...unsettledLines(build.unsettled, build.head),
    ...((build.later ?? []).length === 0 && build.laterNote === undefined
      ? []
      : [
          '## Left for later',
          ...(build.laterNote === undefined ? [] : [build.laterNote]),
          ...(build.later ?? []).map(item => `- ${item}`)
        ]),
    ...outOfScopeSection(build.outOfScope ?? []),
    '## Review',
    `${build.rounds} review round${build.rounds === 1 ? '' : 's'}; the rally stopped: ${build.stopped.replaceAll('_', ' ')}.`
  ].join('\n\n')
