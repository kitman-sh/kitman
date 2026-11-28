import {
  agentWork,
  agentWorkOnce,
  artifact,
  ask,
  call,
  changeRequest,
  ChangeRequestResult,
  createTasks,
  defineLoop,
  isBlocking,
  measure,
  MeasurePlan,
  syncBase,
  testsNotRunReasons,
  verify,
  writeBack,
  type Measurement,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { notVerifiedSection, scopeFindings } from './change-request-body'
import { outOfScopeLines, outOfScopeSection } from './out-of-scope'
import review from './review'
import { FindingDetail, OneSentence } from './text-limits'

const Input = Schema.Struct({
  /** What to make faster, in words; the journeys that matter most when left out. */
  focus: Schema.optional(Schema.String),
  taskId: Schema.optional(Schema.String),
  repoBindingId: Schema.optional(Schema.String),
  /** The base branch; the repository's default branch when left out. */
  branch: Schema.optional(Schema.String),
  /** Changes tried at most; 5 when left out. */
  cycles: Schema.optional(Schema.Int),
  /** The smallest gain that counts, as a fraction of the base; 0.05 when left out. */
  threshold: Schema.optional(Schema.Finite),
  /** How much worse a guardrail may get, as a fraction of the base; 0.02 when left out. */
  tolerance: Schema.optional(Schema.Finite)
})

const Opportunity = Schema.Struct({
  title: Schema.String,
  detail: FindingDetail,
  /** measured: a number shows it; telemetry: production data shows it; hypothesis: reading the code suggests it. */
  evidence: Schema.Literals(['measured', 'telemetry', 'hypothesis']),
  /** Only another repository can make it; offered as a Task at the end, never made here. */
  external: Schema.optional(Schema.Boolean)
})

const Discovery = Schema.Struct({
  stack: Schema.String,
  journeys: Schema.Array(Schema.Struct({ name: Schema.String, objective: Schema.String })),
  telemetry: Schema.Array(
    Schema.Struct({ source: Schema.String, status: Schema.Literals(['used', 'unavailable']), why: Schema.String })
  ),
  /** Ranked, most promising first. */
  opportunities: Schema.Array(Opportunity)
})

const Harness = Schema.Struct({
  /** What the benchmark exercises and why it stands for the journeys. */
  summary: OneSentence,
  plan: MeasurePlan
})

const Change = Schema.Struct({
  /** changed: one change is committed; exhausted: nothing left worth trying; unsafe: the gain would cost correctness. */
  status: Schema.Literals(['changed', 'exhausted', 'unsafe']),
  summary: OneSentence
})

const Kept = Schema.Struct({ summary: Schema.String, verdict: Schema.String, reason: Schema.String })

const Output = Schema.Struct({
  /** improved: a ChangeRequest holds a gain the final measurement proved; otherwise a findings report only. */
  status: Schema.Literals(['improved', 'no_gain', 'gain_gone', 'checks_failed', 'too_noisy']),
  reason: Schema.String,
  kept: Schema.Array(Kept),
  cycles: Schema.Int,
  reportArtifactId: Schema.String,
  changeRequest: Schema.optional(ChangeRequestResult),
  /** Improvements only another repository can make. */
  external: Schema.Array(Schema.String),
  /** What the ChangeRequest leaves open. */
  unsettled: Schema.optional(Schema.Array(Schema.String))
})

const discoverPrompt = (focus: string | undefined) =>
  [
    `Find where this repository is slow${focus === undefined ? ', for the journeys that matter most' : `: ${focus}`}. Change nothing.`,
    'Read the stack, the user journeys and the objective each has, the docs and earlier performance work. Read whatever telemetry you can reach, read-only and with bounded queries; list each source as used or unavailable, with why.',
    'Rank the opportunities, most promising first, each marked measured, telemetry or hypothesis. Mark one that only another repository can make as external.'
  ].join('\n\n')

const harnessPrompt = (discovery: typeof Discovery.Type) =>
  [
    'Commit a local benchmark for these journeys, and change no product code:',
    ...discovery.journeys.map(journey => `- ${journey.name}: ${journey.objective}`),
    'It runs on this Runner alone: never call a service, database or URL outside it. Each run prints one JSON line of numbers by metric name as its last line; wall time is measured for you as wall_ms. Keep it under a minute a run.',
    'Give the measurement plan: the command, any prepare command, and the metrics with one primary and the rest guardrails. Add a low-variance counter (instructions, allocations, queries) where you can, marked lowVariance.'
  ].join('\n\n')

const changePrompt = (discovery: typeof Discovery.Type, plan: MeasurePlan, tried: readonly string[], cycle: number) =>
  [
    `Cycle ${cycle}: make one bounded change that should improve ${plan.metrics.find(metric => metric.role === 'primary')?.name ?? 'the primary metric'} without making a guardrail worse, and commit it. Kitman measures it; do not report numbers of your own.`,
    'Opportunities, most promising first:',
    ...discovery.opportunities.flatMap(entry =>
      entry.external === true ? [] : [`- ${entry.title} (${entry.evidence}): ${entry.detail}`]
    ),
    ...(tried.length === 0 ? [] : ['Already tried:', ...tried.map(entry => `- ${entry}`)]),
    'Keep behaviour exactly as it is and run the tests you touch. Answer exhausted when nothing is left worth trying, or unsafe when the gain would cost correctness; either way change nothing.'
  ].join('\n\n')

const revertPrompt = (start: string, cycle: number) =>
  `Cycle ${cycle}'s change did not prove faster. Revert its commits, and only those: run \`git revert --no-edit ${start}..HEAD\`. Touch no commit at or before ${start}, never reset or force-push, and change nothing else.`

const fixPrompt = (findings: readonly { readonly id: string; readonly detail: string }[]) =>
  [
    'The review of the climb found these. Fix each, keep behaviour exactly as it is and keep the gain, and commit. Kitman verifies and measures again; a fix that costs the gain ends the climb.',
    ...findings.map(finding => `- ${finding.id}: ${finding.detail}`)
  ].join('\n\n')

const percent = (fraction: number) => `${(fraction * 100).toFixed(1)}%`

const numbers = (measured: Measurement) =>
  [
    '| Metric | Role | Base median | Head median | Change | Noise |',
    '|---|---|---|---|---|---|',
    ...measured.metrics.map(
      metric =>
        `| ${metric.name} | ${metric.role} | ${metric.base.median} | ${metric.head.median} | ${percent(metric.change)} | ${percent(metric.noise)} |`
    )
  ].join('\n')

const report = (input: {
  readonly discovery: typeof Discovery.Type
  readonly harness: typeof Harness.Type
  readonly reason: string
  readonly kept: readonly (typeof Kept.Type)[]
  readonly tried: readonly string[]
  readonly final: Measurement | undefined
}) =>
  [
    `# Hillclimb findings\n\n${input.reason}`,
    `## Stack\n\n${input.discovery.stack}`,
    `## Telemetry\n\n${input.discovery.telemetry.map(entry => `- ${entry.source}: ${entry.status}, ${entry.why}`).join('\n') || '- None reached'}`,
    `## Benchmark\n\n${input.harness.summary}`,
    `## Tried\n\n${input.tried.map(entry => `- ${entry}`).join('\n') || '- Nothing'}`,
    ...(input.kept.length === 0
      ? []
      : [`## Kept\n\n${input.kept.map(entry => `- ${entry.summary}: ${entry.reason}`).join('\n')}`]),
    ...(input.final === undefined ? [] : [`## Final measurement\n\n${input.final.reason}\n\n${numbers(input.final)}`]),
    `## Opportunities\n\n${input.discovery.opportunities.map(entry => `- ${entry.title} (${entry.evidence}${entry.external === true ? ', external' : ''}): ${entry.detail}`).join('\n')}`
  ].join('\n\n')

/** Review's `notRun` for a head, left out when verify ran every test. */
const notRunOf = (head: VerifyResult) => {
  const notRun = testsNotRunReasons(head)

  return notRun.length === 0 ? undefined : { notRun }
}

/** Makes the plan's low-variance counter its primary metric, the old primary a guardrail. */
const steadier = (plan: MeasurePlan): MeasurePlan | undefined => {
  const counter = plan.metrics.find(metric => metric.lowVariance === true && metric.role !== 'primary')

  return counter === undefined
    ? undefined
    : {
        ...plan,
        metrics: plan.metrics.map(metric => ({
          ...metric,
          role: metric.name === counter.name ? ('primary' as const) : ('guardrail' as const)
        }))
      }
}

/**
 * Climbs one measured step at a time and keeps only the steps Kitman's own measurement proves uphill. It reads the
 * repository and what telemetry it can reach, commits a benchmark, measures the noise floor, then tries one change a
 * cycle: kept on a gain with no guardrail worse, else reverted to the cycle's start. Two unkept cycles in a row end
 * the climb. A ChangeRequest opens only when the final tree still proves the gain over the harness on the base; with
 * no gain the Run ends with a findings report.
 */
export default defineLoop({
  id: 'hillclimb',
  version: '1.6.0',
  title: 'Hillclimb',
  outcome: 'performance',
  input: Input,
  output: Output,
  agents: { investigator: 'climber', implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify', 'measure', 'change_request', 'write_back', 'ask', 'create_tasks'],
  calls: () => [review],
  offers: [{ id: 'retry', title: 'Climb again', loop: 'hillclimb' }],
  run: input =>
    Effect.gen(function* () {
      const limits = {
        ...(input.threshold === undefined ? undefined : { threshold: input.threshold }),
        ...(input.tolerance === undefined ? undefined : { tolerance: input.tolerance })
      }

      const discovery = yield* agentWork('discover', {
        agent: 'investigator',
        prompt: discoverPrompt(input.focus),
        output: Discovery
      })

      const external = discovery.opportunities.flatMap(entry => (entry.external === true ? [entry.title] : []))

      // The harness sits on the base as the climb found it, so every baseline holds the benchmark.
      yield* syncBase('sync:start', {
        agent: 'implementer',
        ...(input.branch === undefined ? undefined : { target: input.branch })
      })

      const harness = yield* agentWorkOnce('harness', {
        agent: 'implementer',
        prompt: harnessPrompt(discovery),
        output: Harness
      })

      const baseline = (yield* verify('verify:harness', {})).revision
      let plan = harness.plan
      const calibrated = yield* measure('calibrate', { plan, base: baseline, head: baseline, ...limits })
      const kept: (typeof Kept.Type)[] = []
      const tried: string[] = []
      let cycles = 0

      const ending = (status: typeof Output.Type.status, reason: string, final?: Measurement) =>
        Effect.gen(function* () {
          const stored = yield* artifact('report', {
            kind: 'hillclimb-report',
            title: 'Hillclimb findings',
            text: report({ discovery, harness, reason, kept, tried, final })
          })

          return { status, reason, kept, cycles, reportArtifactId: stored.artifactId, external }
        })

      if (calibrated.verdict === 'too_noisy') {
        const switched = steadier(plan)

        if (switched === undefined)
          return yield* ending('too_noisy', `${calibrated.reason}. ${calibrated.suggestion ?? ''}`.trim())

        plan = switched
      }

      let start = baseline
      let unkept = 0

      for (let cycle = 1; cycle <= (input.cycles ?? 5) && unkept < 2; cycle++) {
        const change = yield* agentWorkOnce(`change:${cycle}`, {
          agent: 'implementer',
          prompt: changePrompt(discovery, plan, tried, cycle),
          output: Change
        })

        if (change.status !== 'changed') {
          tried.push(`Cycle ${cycle}: ${change.status}, ${change.summary}`)
          break
        }

        cycles = cycle

        const head = yield* verify(`verify:${cycle}`, {})

        const measured = head.passed
          ? yield* measure(`measure:${cycle}`, { plan, base: start, head: head.revision, ...limits })
          : undefined

        if (measured?.verdict === 'gain') {
          kept.push({ summary: change.summary, verdict: measured.verdict, reason: measured.reason })
          tried.push(`Cycle ${cycle}, kept: ${change.summary} (${measured.reason})`)
          start = head.revision
          unkept = 0
          continue
        }

        tried.push(
          `Cycle ${cycle}, reverted: ${change.summary} (${measured === undefined ? 'its checks failed' : measured.reason})`
        )
        yield* agentWork(`revert:${cycle}`, {
          agent: 'implementer',
          prompt: revertPrompt(start, cycle),
          output: Schema.Struct({ reverted: Schema.Boolean })
        })
        unkept++
      }

      if (external.length > 0) {
        const file = yield* ask('external', {
          prompt: `Only other repositories can make these improvements: ${external.join('; ')}. File them as Tasks?`,
          options: ['File as Tasks', 'Leave them'],
          recommended: 'File as Tasks',
          recommendationReason:
            'Filed as Tasks, the improvements wait in the repositories that can make them instead of being lost.',
          default: 'Leave them',
          timeout: '1 hour'
        })

        if (file === 'File as Tasks')
          yield* createTasks('external-tasks', {
            tickets: discovery.opportunities.flatMap((entry, index) =>
              entry.external === true
                ? [
                    {
                      key: `external-${index + 1}`,
                      title: entry.title,
                      body: entry.detail,
                      acceptanceCriteria: [],
                      blockedBy: [],
                      outcome: 'performance' as const
                    }
                  ]
                : []
            )
          })
      }

      if (kept.length === 0) return yield* ending('no_gain', 'No change proved faster than the noise allows')

      const synced = yield* syncBase('sync:final', {
        agent: 'implementer',
        ...(input.branch === undefined ? undefined : { target: input.branch })
      })

      const checked = yield* verify('verify:final', {})

      if (!checked.passed) {
        const failing = checked.checks.filter(check => check.status === 'failed').map(check => check.name)

        return yield* ending('checks_failed', `The final tree fails ${failing.join(', ') || 'its checks'}`)
      }

      let final = yield* measure('measure:final', { plan, base: baseline, head: checked.revision, ...limits })

      if (final.verdict !== 'gain')
        return yield* ending('gain_gone', `The final tree no longer proves the gain: ${final.reason}`, final)

      const claims = [
        'Behaviour is preserved: every kept change leaves what the code does exactly as it was.',
        `The measurement is valid: ${harness.summary}`,
        ...kept.map(entry => entry.summary)
      ]

      let head = checked

      let reviewed = yield* call('review', review, {
        base: baseline,
        head: checked.revision,
        outcome: 'performance',
        ...notRunOf(checked),
        claims
      })

      for (let round = 1; round <= 2 && reviewed.findings.some(isBlocking); round++) {
        const blocking = reviewed.findings.filter(isBlocking)

        yield* agentWork(`fix:${round}`, {
          agent: 'implementer',
          prompt: fixPrompt(blocking),
          output: Schema.Struct({ summary: OneSentence })
        })

        const fixed = yield* verify(`verify:fix:${round}`, {})

        if (!fixed.passed) {
          const failing = fixed.checks.filter(check => check.status === 'failed').map(check => check.name)

          return yield* ending('checks_failed', `The review's fixes fail ${failing.join(', ') || 'the checks'}`)
        }

        final = yield* measure(`measure:fix:${round}`, { plan, base: baseline, head: fixed.revision, ...limits })

        if (final.verdict !== 'gain')
          return yield* ending('gain_gone', `The review's fixes cost the gain: ${final.reason}`, final)

        const fixedFrom = head.revision

        head = fixed

        reviewed = yield* call(`review:${round + 1}`, review, {
          base: baseline,
          head: fixed.revision,
          outcome: 'performance',
          ...notRunOf(fixed),
          claims,
          earlier: reviewed.findings,
          reviewed: fixedFrom,
          ...(reviewed.outOfScopeFindings === undefined
            ? undefined
            : { outOfScopeFindings: reviewed.outOfScopeFindings }),
          ...(reviewed.scope === undefined ? undefined : { scope: reviewed.scope })
        })
      }

      const notRun = testsNotRunReasons(head)
      const notVerified = notVerifiedSection(head)

      const unsettled = [
        ...[...reviewed.findings, ...scopeFindings(reviewed.scope)].flatMap(finding =>
          isBlocking(finding) ? [`${finding.id}: ${finding.detail}`] : []
        ),
        ...(synced.status === 'conflict' ? [`Merging the base in conflicts on ${synced.files.join(', ')}`] : [])
      ]

      const caveats =
        synced.status === 'merged'
          ? ['The base moved during the climb; the final measurement includes its changes too.']
          : []

      const opened = yield* changeRequest('change-request', {
        title: `Faster: ${kept.map(entry => entry.summary).join('; ')}`.slice(0, 240),
        body: [
          `${final.reason}, measured by Kitman against the benchmark on the base.`,
          numbers(final),
          `## Kept\n\n${kept.map(entry => `- ${entry.summary}: ${entry.reason}`).join('\n')}`,
          `## Benchmark\n\n${harness.summary}\n\n\`${plan.command}\``,
          ...(notVerified === undefined ? [] : [notVerified]),
          ...(unsettled.length + caveats.length === 0
            ? []
            : [`## Unsettled\n\n${[...unsettled, ...caveats].map(entry => `- ${entry}`).join('\n')}`]),
          ...outOfScopeSection(outOfScopeLines(reviewed.outOfScopeFindings ?? [], reviewed.scope))
        ].join('\n\n')
      })

      yield* writeBack('write-back', { milestone: 'change_request_opened', changeRequestUrl: opened.url })

      return {
        ...(yield* ending('improved', final.reason, final)),
        changeRequest: opened,
        unsettled: [...unsettled, ...notRun]
      }
    })
})
