import {
  artifact,
  ask,
  ChangeRequestResult,
  createTasks,
  defineLoop,
  isBlocking,
  measure,
  Measurement,
  MeasurePlan,
  step,
  syncBase,
  testsNotRunReasons,
  verify,
  VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer, investigator } from './agents'
import { taskBased } from './blockers'
import { notVerifiedSection, scopeFindings, withoutOutput } from './change-request-body'
import { decisionTable } from './decision-table'
import { baseOf, TargetBranchField } from './delivery'
import { opened } from './opened'
import { Halted, rallied, type Settled } from './rallied'
import { outOfScopeLines, outOfScopeSection } from './out-of-scope'
import review from './review'
import { FindingDetail, OneSentence } from './text-limits'

const Input = Schema.Struct({
  focus: Schema.optional(Schema.String).annotate({
    description: 'What to make faster, in words; the journeys that matter most when left out.'
  }),
  taskId: Schema.optional(Schema.String).annotate({
    description: 'The Task the Run works for; its words say what to make faster.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to measure and change; the Task's, else the Team's default, when left out."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The base branch; the repository's default branch when left out."
  }),
  ...TargetBranchField,
  cycles: Schema.optional(Schema.Int).annotate({ description: 'Changes tried at most; 5 when left out.' }),
  threshold: Schema.optional(Schema.Finite).annotate({
    description: 'The smallest gain that counts, as a fraction of the base; 0.05 when left out.'
  }),
  tolerance: Schema.optional(Schema.Finite).annotate({
    description: 'How much worse a guardrail may get, as a fraction of the base; 0.02 when left out.'
  })
})

const Opportunity = Schema.Struct({
  title: Schema.String,
  detail: FindingDetail,
  /** measured: a number shows it; telemetry: production data shows it; hypothesis: reading the code suggests it. */
  evidence: Schema.Literals(['measured', 'telemetry', 'hypothesis']),
  /** Only another repository can make it; offered as a Task at the end, never made here. */
  external: Schema.optional(Schema.Boolean)
})

type Opportunity = typeof Opportunity.Type

const Discovery = Schema.Struct({
  stack: Schema.String,
  journeys: Schema.Array(Schema.Struct({ name: Schema.String, objective: Schema.String })),
  telemetry: Schema.Array(
    Schema.Struct({ source: Schema.String, status: Schema.Literals(['used', 'unavailable']), why: Schema.String })
  ),
  /** Ranked, most promising first. */
  opportunities: Schema.Array(Opportunity)
})

type Discovery = typeof Discovery.Type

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

const KeptChange = Schema.Struct({ summary: Schema.String, verdict: Schema.String, reason: Schema.String })

type KeptChange = typeof KeptChange.Type

const Limits = { threshold: Schema.optional(Schema.Finite), tolerance: Schema.optional(Schema.Finite) }

const limitsOf = ({
  threshold,
  tolerance
}: {
  readonly threshold?: number | undefined
  readonly tolerance?: number | undefined
}) => ({
  ...(threshold === undefined ? undefined : { threshold }),
  ...(tolerance === undefined ? undefined : { tolerance })
})

const Output = Schema.Struct({
  status: Schema.Literals(['improved', 'no_gain', 'gain_gone', 'checks_failed', 'too_noisy']).annotate({
    description:
      'improved: a ChangeRequest holds a gain the final measurement proved; otherwise a findings report only.'
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  kept: Schema.Array(KeptChange).annotate({
    description: "Each change tried, with the measurement's verdict and why it was kept or dropped."
  }),
  cycles: Schema.Int.annotate({ description: 'Changes it tried.' }),
  reportArtifactId: Schema.String.annotate({ description: 'The Artifact holding the findings report.' }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({
    description: 'The ChangeRequest holding the gain, when it improved.'
  }),
  external: Schema.Array(Schema.String).annotate({ description: 'Improvements only another repository can make.' }),
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'What the ChangeRequest leaves open.'
  })
})

const discoverPrompt = (focus: string | undefined) =>
  [
    `Find where this repository is slow${focus === undefined ? ', for the journeys that matter most' : `: ${focus}`}. Change nothing.`,
    'Read the stack, the user journeys and the objective each has, the docs and earlier performance work. Read whatever telemetry you can reach, read-only and with bounded queries; list each source as used or unavailable, with why.',
    'Rank the opportunities, most promising first, each marked measured, telemetry or hypothesis. Mark one that only another repository can make as external.'
  ].join('\n\n')

const harnessPrompt = (journeys: Discovery['journeys']) =>
  [
    'Commit a local benchmark for these journeys, and change no product code:',
    ...journeys.map(journey => `- ${journey.name}: ${journey.objective}`),
    'It runs on this Runner alone: never call a service, database or URL outside it. Each run prints one JSON line of numbers by metric name as its last line; wall time is measured for you as wall_ms. Keep it under a minute a run.',
    'Give the measurement plan: the command, any prepare command, and the metrics with one primary and the rest guardrails. Add a low-variance counter (instructions, allocations, queries) where you can, marked lowVariance.'
  ].join('\n\n')

const changePrompt = (
  opportunities: readonly Opportunity[],
  plan: MeasurePlan,
  tried: readonly string[],
  cycle: number
) =>
  [
    `Cycle ${cycle}: make one bounded change that should improve ${plan.metrics.find(metric => metric.role === 'primary')?.name ?? 'the primary metric'} without making a guardrail worse, and commit it. Kitman measures it; do not report numbers of your own.`,
    'Opportunities, most promising first:',
    ...opportunities.flatMap(entry =>
      entry.external === true ? [] : [`- ${entry.title} (${entry.evidence}): ${entry.detail}`]
    ),
    ...(tried.length === 0 ? [] : ['Already tried:', ...tried.map(entry => `- ${entry}`)]),
    'Keep behaviour exactly as it is and run the tests you touch. Answer exhausted when nothing is left worth trying, or unsafe when the gain would cost correctness; either way change nothing.'
  ].join('\n\n')

const revertPrompt = (start: string, cycle: number) =>
  `Cycle ${cycle}'s change did not prove faster. Revert its commits, and only those: run \`git revert --no-edit ${start}..HEAD\`. Touch no commit at or before ${start}, never reset or force-push, and change nothing else.`

const fixGuidance =
  'The review of the climb found these. Fix each, keep behaviour exactly as it is and keep the gain, and commit. Kitman verifies and measures again; a fix that costs the gain ends the climb.'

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

type Climb = {
  /** The head of the last kept cycle, the baseline before one, which the next cycle starts from. */
  readonly start: string
  readonly kept: readonly KeptChange[]
  readonly tried: readonly string[]
  readonly cycles: number
  readonly unkeptInARow: number
  readonly stopped: boolean
}

const atBaseline = (baseline: string): Climb => ({
  start: baseline,
  kept: [],
  tried: [],
  cycles: 0,
  unkeptInARow: 0,
  stopped: false
})

const climbing = (climb: Climb, cycles: number) => !climb.stopped && climb.cycles < cycles && climb.unkeptInARow < 2

const afterCycle = (climb: Climb, ended: Kept | Reverted | RevertUnconfirmed | Exhausted | Unsafe): Climb => {
  const cycle = climb.cycles + 1

  switch (ended._tag) {
    case 'Kept':
      return {
        ...climb,
        start: ended.head,
        kept: [...climb.kept, { summary: ended.summary, verdict: 'gain', reason: ended.reason }],
        tried: [...climb.tried, `Cycle ${cycle}, kept: ${ended.summary} (${ended.reason})`],
        cycles: cycle,
        unkeptInARow: 0
      }
    case 'Reverted':
    case 'RevertUnconfirmed':
      return {
        ...climb,
        tried: [...climb.tried, `Cycle ${cycle}, reverted: ${ended.summary} (${ended.reason})`],
        cycles: cycle,
        unkeptInARow: climb.unkeptInARow + 1
      }
    case 'Exhausted':
    case 'Unsafe':
      return {
        ...climb,
        tried: [...climb.tried, `Cycle ${cycle}: ${ended._tag.toLowerCase()}, ${ended.summary}`],
        stopped: true
      }
  }
}

type Findings = { readonly discovery: Discovery; readonly benchmark: string; readonly climb: Climb }

const report = (
  { discovery, benchmark, climb: { kept, tried } }: Findings,
  reason: string,
  final: Measurement | undefined
) =>
  [
    `# Hillclimb findings\n\n${reason}`,
    `## Stack\n\n${discovery.stack}`,
    `## Telemetry\n\n${discovery.telemetry.map(entry => `- ${entry.source}: ${entry.status}, ${entry.why}`).join('\n') || '- None reached'}`,
    `## Benchmark\n\n${benchmark}`,
    `## Tried\n\n${tried.map(entry => `- ${entry}`).join('\n') || '- Nothing'}`,
    ...(kept.length === 0 ? [] : [`## Kept\n\n${kept.map(entry => `- ${entry.summary}: ${entry.reason}`).join('\n')}`]),
    ...(final === undefined ? [] : [`## Final measurement\n\n${final.reason}\n\n${numbers(final)}`]),
    `## Opportunities\n\n${discovery.opportunities.map(entry => `- ${entry.title} (${entry.evidence}${entry.external === true ? ', external' : ''}): ${entry.detail}`).join('\n')}`
  ].join('\n\n')

const externalTitles = (opportunities: readonly Opportunity[]) =>
  opportunities.flatMap(entry => (entry.external === true ? [entry.title] : []))

/** Stores the findings report, and gives the Output every end of the climb shares. */
const ending = (status: typeof Output.Type.status, reason: string, found: Findings, final?: Measurement) =>
  Effect.gen(function* () {
    const stored = yield* artifact('report', {
      kind: 'hillclimb-report',
      title: 'Hillclimb findings',
      text: report(found, reason, final)
    })

    return {
      status,
      reason,
      kept: found.climb.kept,
      cycles: found.climb.cycles,
      reportArtifactId: stored.artifactId,
      external: externalTitles(found.discovery.opportunities)
    }
  })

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

export class Discovered extends Schema.TaggedClass<Discovered>()('Discovered', Discovery.fields) {}

/** Finds where the repository is slow, changing nothing. */
export const discovered = step('discovered', {
  payload: {
    focus: Schema.optional(Schema.String).annotate({
      description: 'What to make faster; the journeys that matter most when left out.'
    })
  },
  success: Discovered,
  run: ({ focus }) =>
    Effect.map(
      investigator('discover', { prompt: discoverPrompt(focus), output: Discovery }),
      found => new Discovered(found)
    )
})

/** The benchmark is steady enough to judge a change by. */
export class Calibrated extends Schema.TaggedClass<Calibrated>()('Calibrated', {
  summary: Schema.String,
  /** Its primary metric is the low-variance counter when the one asked for is too noisy. */
  plan: MeasurePlan,
  /** The base with the benchmark on it, which every gain is measured over. */
  baseline: Schema.String
}) {}

/** The primary metric is too noisy to judge a change by, and no counter is steadier. */
export class TooNoisy extends Schema.TaggedClass<TooNoisy>()('TooNoisy', {
  summary: Schema.String,
  baseline: Schema.String,
  reason: Schema.String
}) {}

/** Commits a benchmark on the base as the climb found it, and measures the base against itself. */
export const harnessed = step('harnessed', {
  payload: {
    journeys: Discovery.fields.journeys,
    target: Schema.optional(Schema.String).annotate({
      description: 'The branch to merge in first; the default branch when left out.'
    }),
    ...Limits
  },
  success: Schema.Union([Calibrated, TooNoisy]),
  run: ({ journeys, target, ...limits }) =>
    Effect.gen(function* () {
      // The harness sits on the base as the climb found it, so every baseline holds the benchmark.
      yield* syncBase('sync', { agent: 'implementer', ...baseOf({ branch: target }) })

      const { summary, plan } = yield* implementer('harness', { prompt: harnessPrompt(journeys), output: Harness })
      const baseline = (yield* verify('verify', {})).revision

      const calibrated = yield* measure('calibrate', {
        plan,
        base: baseline,
        head: baseline,
        ...limitsOf(limits)
      })

      if (calibrated.verdict !== 'too_noisy') return new Calibrated({ summary, plan, baseline })
      const switched = steadier(plan)

      return switched === undefined
        ? new TooNoisy({
            summary,
            baseline,
            reason: `${calibrated.reason}. ${calibrated.suggestion ?? ''}`.trim()
          })
        : new Calibrated({ summary, plan: switched, baseline })
    })
})

/** The change proved a gain with no guardrail worse; `head` holds it. */
export class Kept extends Schema.TaggedClass<Kept>()('Kept', {
  summary: Schema.String,
  reason: Schema.String,
  head: Schema.String
}) {}

/** The change failed its checks or did not prove a gain, and its commits were reverted. */
export class Reverted extends Schema.TaggedClass<Reverted>()('Reverted', {
  summary: Schema.String,
  reason: Schema.String
}) {}

/** As `Reverted`, but the agent did not confirm the revert, so the branch may still hold the change. */
export class RevertUnconfirmed extends Schema.TaggedClass<RevertUnconfirmed>()('RevertUnconfirmed', {
  summary: Schema.String,
  reason: Schema.String
}) {}

export class Exhausted extends Schema.TaggedClass<Exhausted>()('Exhausted', { summary: Schema.String }) {}

export class Unsafe extends Schema.TaggedClass<Unsafe>()('Unsafe', { summary: Schema.String }) {}

/** One cycle: makes one change, checks and measures it, and reverts it to `start` unless it proves a gain. */
export const climbed = step('climbed', {
  payload: {
    cycle: Schema.Int,
    start: Schema.String.annotate({ description: 'The head the cycle starts from, which the gain is measured over.' }),
    opportunities: Discovery.fields.opportunities,
    tried: Schema.Array(Schema.String).annotate({ description: 'What earlier cycles tried, a line each.' }),
    plan: MeasurePlan,
    ...Limits
  },
  success: Schema.Union([Kept, Reverted, RevertUnconfirmed, Exhausted, Unsafe]),
  run: ({ cycle, start, opportunities, tried, plan, ...limits }) =>
    Effect.gen(function* () {
      const { status, summary } = yield* implementer('change', {
        prompt: changePrompt(opportunities, plan, tried, cycle),
        output: Change
      })

      if (status === 'exhausted') return new Exhausted({ summary })

      if (status === 'unsafe') return new Unsafe({ summary })
      const head = yield* verify('verify', {})

      const measurement = head.passed
        ? yield* measure('measure', { plan, base: start, head: head.revision, ...limitsOf(limits) })
        : undefined

      if (measurement?.verdict === 'gain') return new Kept({ summary, reason: measurement.reason, head: head.revision })

      const reason = measurement?.reason ?? 'its checks failed'

      const { reverted } = yield* implementer('revert', {
        prompt: revertPrompt(start, cycle),
        output: Schema.Struct({ reverted: Schema.Boolean })
      })

      return reverted ? new Reverted({ summary, reason }) : new RevertUnconfirmed({ summary, reason })
    })
})

export class Filed extends Schema.TaggedClass<Filed>()('Filed', {}) {}

export class Unfiled extends Schema.TaggedClass<Unfiled>()('Unfiled', {}) {}

/** Asks whether to file the improvements only another repository can make as Tasks. */
export const external = step('external', {
  payload: { opportunities: Discovery.fields.opportunities },
  success: Schema.Union([Filed, Unfiled]),
  run: ({ opportunities }) =>
    Effect.gen(function* () {
      const externals = opportunities.filter(entry => entry.external === true)

      const file = yield* ask('file', {
        question: `Only other repositories can make these improvements: ${externals.map(entry => entry.title).join('; ')}. File them as Tasks?`,
        body: [
          decisionTable(
            ['Improvement', 'Evidence', 'Detail'],
            externals.map(entry => [entry.title, entry.evidence, entry.detail])
          )
        ],
        options: [
          {
            id: 'file_as_tasks',
            label: 'File as Tasks',
            action: 'File Tasks',
            consequence: 'Creates a Task for each external improvement so it is tracked in the right repository.'
          },
          {
            id: 'leave_them',
            label: 'Leave them',
            consequence: 'Leaves them in the findings report without filing Tasks.'
          }
        ],
        recommendation: {
          option: 'file_as_tasks',
          why: 'Filed as Tasks, the improvements wait in the repositories that can make them instead of being lost.'
        },
        unanswered: { applies: 'leave_them', on: '1 hour' }
      })

      switch (file) {
        case 'leave_them':
          return new Unfiled()
        case 'file_as_tasks':
          break
      }

      yield* createTasks('tasks', {
        tickets: opportunities.flatMap((entry, index) =>
          entry.external === true
            ? [
                {
                  key: `external-${index + 1}`,
                  title: entry.title,
                  body: entry.detail,
                  acceptanceCriteria: [],
                  blockedBy: [],
                  outcome: 'performance' as const,
                  priority: 'none' as const
                }
              ]
            : []
        )
      })

      return new Filed()
    })
})

export class Improved extends Schema.TaggedClass<Improved>()('Improved', {
  /** Less what its checks printed, which its verify Step's entry holds. */
  head: VerifyResult,
  measurement: Measurement,
  /** Whether the target was merged in before it was measured. */
  merged: Schema.Boolean,
  conflicts: Schema.Array(Schema.String)
}) {}

/** No change was kept, so nothing was measured. */
export class NoGain extends Schema.TaggedClass<NoGain>()('NoGain', {}) {}

/** The head no longer proves the gain. */
export class GainGone extends Schema.TaggedClass<GainGone>()('GainGone', { measurement: Measurement }) {}

/** The head fails its checks, so nothing was measured. */
export class ChecksFailed extends Schema.TaggedClass<ChecksFailed>()('ChecksFailed', {
  failing: Schema.Array(Schema.String)
}) {}

/** Checks the head and measures the whole gain over the baseline. */
export const measured = step('measured', {
  payload: {
    kept: Schema.Int.annotate({ description: 'Changes the climb kept; with none, nothing is measured.' }),
    plan: MeasurePlan,
    baseline: Schema.String,
    sync: Schema.optional(Schema.Struct({ target: Schema.optional(Schema.String) })).annotate({
      description: 'Merges the target in first; the default branch when it names none.'
    }),
    revision: Schema.optional(Schema.String).annotate({
      description: "What to check and measure; the branch's head when left out."
    }),
    ...Limits
  },
  success: Schema.Union([Improved, NoGain, GainGone, ChecksFailed]),
  run: ({ kept, plan, baseline, sync, revision, ...limits }) =>
    Effect.gen(function* () {
      if (kept === 0) return new NoGain()

      const synced =
        sync === undefined
          ? undefined
          : yield* syncBase('sync', { agent: 'implementer', ...baseOf({ branch: sync.target }) })

      const head = yield* verify('verify', revision === undefined ? {} : { revision })

      if (!head.passed)
        return new ChecksFailed({
          failing: head.checks.filter(check => check.status === 'failed').map(check => check.name)
        })

      const measurement = yield* measure('measure', {
        plan,
        base: baseline,
        head: head.revision,
        ...limitsOf(limits)
      })

      return measurement.verdict === 'gain'
        ? new Improved({
            head: withoutOutput(head),
            measurement,
            merged: synced?.status === 'merged',
            conflicts:
              synced?.status === 'conflict' ? [`Merging the base in conflicts on ${synced.files.join(', ')}`] : []
          })
        : new GainGone({ measurement })
    })
})

const changeRequestOf = (made: {
  readonly kept: readonly KeptChange[]
  readonly harness: Calibrated
  readonly head: VerifyResult
  readonly measurement: Measurement
  readonly unsettled: readonly string[]
  /** Whether the base moved during the climb. */
  readonly merged: boolean
  readonly rally: Pick<Settled, 'outOfScope' | 'scope'>
}) => {
  const notVerified = notVerifiedSection(made.head)

  const caveats = made.merged
    ? ['The base moved during the climb; the final measurement includes its changes too.']
    : []

  return {
    title: `Faster: ${made.kept.map(entry => entry.summary).join('; ')}`.slice(0, 240),
    body: [
      `${made.measurement.reason}, measured by Kitman against the benchmark on the base.`,
      numbers(made.measurement),
      `## Kept\n\n${made.kept.map(entry => `- ${entry.summary}: ${entry.reason}`).join('\n')}`,
      `## Benchmark\n\n${made.harness.summary}\n\n\`${made.harness.plan.command}\``,
      ...(notVerified === undefined ? [] : [notVerified]),
      ...(made.unsettled.length + caveats.length === 0
        ? []
        : [`## Unsettled\n\n${[...made.unsettled, ...caveats].map(entry => `- ${entry}`).join('\n')}`]),
      ...outOfScopeSection(outOfScopeLines(made.rally.outOfScope, made.rally.scope))
    ].join('\n\n')
  }
}

const claimsOf = (harness: Calibrated, kept: readonly KeptChange[]) => [
  'Behaviour is preserved: every kept change leaves what the code does exactly as it was.',
  `The measurement is valid: ${harness.summary}`,
  ...kept.map(entry => entry.summary)
]

type Measured = typeof measured.successSchema.Type

/** Ends the rally when its fix fails the checks or costs the gain. */
const haltUnlessImproved = (ended: Measured) => {
  switch (ended._tag) {
    case 'Improved':
      return Effect.succeed(ended)
    case 'ChecksFailed':
      return Effect.fail(
        new Halted({
          reason: 'checks_failed',
          message: `The review's fixes fail ${ended.failing.join(', ') || 'the checks'}`
        })
      )
    case 'GainGone':
      return Effect.fail(
        new Halted({
          reason: 'gain_gone',
          message: `The review's fixes cost the gain: ${ended.measurement.reason}`,
          measurement: ended.measurement
        })
      )
    case 'NoGain':
      return Effect.fail(new Halted({ reason: 'gain_gone', message: "The review's fixes cost the gain" }))
  }
}

const unproven = (ended: Exclude<Measured, Improved>, found: Findings) => {
  switch (ended._tag) {
    case 'NoGain':
      return ending('no_gain', 'No change proved faster than the noise allows', found)
    case 'ChecksFailed':
      return ending('checks_failed', `The final tree fails ${ended.failing.join(', ') || 'its checks'}`, found)
    case 'GainGone':
      return ending(
        'gain_gone',
        `The final tree no longer proves the gain: ${ended.measurement.reason}`,
        found,
        ended.measurement
      )
  }
}

const halted = (halt: Halted, found: Findings) => {
  switch (halt.reason) {
    case 'checks_failed':
      return ending('checks_failed', halt.message, found)
    case 'gain_gone':
      return ending('gain_gone', halt.message, found, halt.measurement)
    default:
      return Effect.fail(halt)
  }
}

/** The reviewed head with the measurement of its tree, when it passes its checks and one was made. */
const provenAt = (head: VerifyResult, improvements: readonly Improved[]) => {
  const proven = head.passed ? improvements.findLast(improved => improved.head.tree === head.tree) : undefined

  return proven === undefined
    ? undefined
    : new Improved({ head, measurement: proven.measurement, merged: proven.merged, conflicts: proven.conflicts })
}

/** What the review left blocking and what it found not done, and the base when it could not be merged in. */
const unsettledOf = ({ settled, scope }: Pick<Settled, 'settled' | 'scope'>, conflicts: readonly string[]) => [
  ...[...settled.open, ...settled.standing.map(entry => entry.finding), ...scopeFindings(scope)].flatMap(finding =>
    isBlocking(finding) ? [`${finding.id}: ${finding.detail}`] : []
  ),
  ...conflicts
]

const fixRounds = 2

/**
 * Climbs one measured step at a time and keeps only the steps Kitman's own measurement proves uphill. It reads the
 * repository and what telemetry it can reach, commits a benchmark, measures the noise floor, then tries one change a
 * cycle: kept on a gain with no guardrail worse, else reverted to the cycle's start. Two unkept cycles in a row end
 * the climb. A ChangeRequest opens only when the final tree still proves the gain over the harness on the base; with
 * no gain the Run ends with a findings report.
 */
export default defineLoop({
  id: 'hillclimb',
  version: '2.2.1',
  title: 'Hillclimb',
  intent: 'task',
  description: 'Improves a measured number one verified step at a time, keeping only the steps that prove a gain.',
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
      const limits = limitsOf(input)
      const target = input.branch ?? input.targetBranch

      yield* taskBased(input)

      const discovery = yield* discovered({ focus: input.focus })
      const { opportunities } = discovery
      const harness = yield* harnessed({ journeys: discovery.journeys, target, ...limits })
      let climb = atBaseline(harness.baseline)

      if (harness._tag === 'TooNoisy')
        return yield* ending('too_noisy', harness.reason, { discovery, benchmark: harness.summary, climb })

      const { plan, baseline } = harness

      while (climbing(climb, input.cycles ?? 5)) {
        const { start, tried } = climb

        climb = afterCycle(
          climb,
          yield* climbed({ cycle: climb.cycles + 1, start, opportunities, tried, plan, ...limits })
        )
      }

      if (externalTitles(opportunities).length > 0) yield* external({ opportunities })

      const { kept } = climb
      const findings = { discovery, benchmark: harness.summary, climb }
      const gain = { kept: kept.length, plan, baseline, ...limits }
      const first = yield* measured({ ...gain, sync: { target } })

      if (first._tag !== 'Improved') return yield* unproven(first, findings)
      const improvements = [first]

      const rally = yield* rallied({
        base: baseline,
        verified: first.head,
        outcome: 'performance',
        claims: claimsOf(harness, kept),
        suggested: [],
        maxRounds: fixRounds + 1,
        fixes: 'blocking',
        fixer: 'implementer',
        guidance: fixGuidance,
        afterFix: measured(gain).pipe(
          Effect.flatMap(haltUnlessImproved),
          Effect.map(improved => {
            improvements.push(improved)

            return improved.head
          })
        )
      }).pipe(Effect.catchTag('Halted', halt => Effect.succeed(halt)))

      if (rally._tag === 'Halted') return yield* halted(rally, findings)

      if (rally._tag === 'Unchanged')
        return yield* ending('no_gain', 'The reviewed head is the base, so it changes nothing', findings)

      const shipped =
        provenAt(rally.head, improvements) ?? (yield* measured({ ...gain, revision: rally.head.revision }))

      if (shipped._tag !== 'Improved') return yield* unproven(shipped, findings)

      const { head, measurement } = shipped
      const unsettled = unsettledOf(rally, first.conflicts)

      const { changeRequest } = yield* opened(
        changeRequestOf({ kept, harness, head, measurement, unsettled, merged: first.merged, rally })
      )

      return {
        ...(yield* ending('improved', measurement.reason, findings, measurement)),
        changeRequest,
        unsettled: [...unsettled, ...testsNotRunReasons(head)]
      }
    })
})
