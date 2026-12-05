import {
  call,
  defineLoop,
  propose,
  ProposeRequest,
  ProposeResult,
  step,
  TranscriptPoint,
  transcripts,
  TranscriptsResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { investigator } from './agents'
import build from './build'
import { isNothingToDo } from './build-schemas'
import errand from './errand'
import { FindingDetail, OneSentence, Reason } from './text-limits'

const Input = Schema.Struct({
  days: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(31))).annotate({
    description: 'How many days back to read; a week when left out.'
  }),
  teamId: Schema.optional(Schema.String).annotate({
    description: "Reads one Team's Runs; every Team's the Run may read when left out."
  }),
  projectId: Schema.optional(Schema.String).annotate({
    description: "Reads only the Runs of one Project's Tasks; every Project's when left out."
  }),
  fileIntoProjectId: Schema.optional(Schema.String).annotate({
    description: 'The Project its Tasks are filed into once accepted; the Project read, else none, when left out.'
  }),
  improvements: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5))
  ).annotate({ description: 'How many findings to start fixing as Errands or Builds; none when left out.' })
})

const categories = [
  'navigation',
  'checks',
  'standards',
  'instructions',
  'tool_economy',
  'no_ops',
  'information_access',
  'kitman'
] as const

const Category = Schema.Literals(categories)

const Finding = Schema.Struct({
  /** A stable kebab-case name for what goes wrong; the same problem gets the same key every week. */
  key: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), Schema.isMaxLength(80)),
  category: Category,
  /** Memory teaches agents to avoid it; a Task changes what causes it. */
  kind: Schema.Literals(['memory', 'task']),
  /** The Memory's words, or the Task's title. */
  lesson: Schema.String,
  /** The Task's description. */
  detail: Schema.optional(FindingDetail),
  /** How to fix the cause when a Run may start on it: an errand for a small change, a build for a feature. */
  fix: Schema.optional(Schema.Struct({ size: Schema.Literals(['errand', 'build']), words: Schema.String })),
  citations: Schema.Array(TranscriptPoint)
})

type Finding = typeof Finding.Type

const Findings = Schema.Struct({ findings: Schema.Array(Finding) })

const Proposal = Schema.Struct({
  key: Schema.String,
  category: Category,
  kind: Schema.Literals(['memory', 'task']),
  id: Schema.String,
  /** It matched an earlier proposal or open Task, which it added to instead. */
  matched: Schema.Boolean,
  runIds: Schema.Array(Schema.String),
  /** How many top-level Runs it recurred in: a Run and its Child Runs count once. */
  recurrence: Schema.Int
})

const Output = Schema.Struct({
  summary: OneSentence.annotate({ description: 'One line on what the Run found.' }),
  proposals: Schema.Array(Proposal).annotate({ description: 'The Memory and Task proposals filed from the findings.' }),
  leftOut: Schema.Array(Schema.Struct({ key: Schema.String, reason: Reason })).annotate({
    description: 'Findings left out, and why.'
  }),
  improvements: Schema.Array(
    Schema.Struct({ key: Schema.String, loop: Schema.Literals(['errand', 'build']), outcome: Schema.String })
  ).annotate({ description: 'The findings it started fixing, each with the Loop and Run that took it.' }),
  notStarted: Schema.Array(Schema.Struct({ key: Schema.String, reason: Reason })).annotate({
    description: 'Findings with a fix that no Run started on, and why.'
  })
})

type Read = TranscriptsResult

type ReadRun = Read['runs'][number]

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ⏎ ')

const rootOf = (run: ReadRun) => run.rootRunId ?? run.runId

/** The read as a compact digest: one line per Run, per step attempt and per entry. */
const digest = (runs: readonly ReadRun[]) =>
  runs
    .flatMap(run => [
      [
        `Run ${run.runId}`,
        run.loopId,
        run.status ?? 'settled',
        ...(rootOf(run) === run.runId ? [] : [`part of ${rootOf(run)}`]),
        ...(run.teamId === undefined ? [] : [`team ${run.teamId}`]),
        ...(run.retried === true ? ['retried'] : []),
        ...(run.failure === undefined ? [] : [`failure: ${oneLine(run.failure)}`]),
        ...(run.omitted === undefined ? [] : [`${run.omitted} entries left out`])
      ].join(' · '),
      ...run.entries.flatMap((entry, index) => [
        ...(run.entries[index - 1]?.stepAttemptId === entry.stepAttemptId ? [] : [`  attempt ${entry.stepAttemptId}`]),
        `    ${entry.sequence} ${entry.kind}: ${oneLine(entry.text)}`
      ])
    ])
    .join('\n')

const earlier = (findings: NonNullable<Read['findings']>) =>
  findings.length === 0
    ? 'No earlier finding is open.'
    : [
        'Earlier findings still open, by key. When a problem is one of these, give it that key exactly; a new key only for a new problem:',
        ...findings.map(
          found =>
            `- ${found.key}: ${oneLine(found.title)} (${found.taskKey === undefined ? 'proposal waiting for a decision' : `open Task ${found.taskKey}`})`
        )
      ].join('\n')

const prompt = (read: Read, days: number) =>
  [
    `These Runs settled in the last ${days} days, each with its status: a failed one with its failure, one with a retried Step marked retried. Find what keeps going wrong in more than one piece of work: a failure, or in Runs that completed, a wasted step, a wrong turn, a check run again and again, or work redone. Fix the cause, not the symptom.`,
    'A Run "part of" another is one of its Child Runs, such as a Build\'s review, land or fix: a Run and its Child Runs are one piece of work, and count once. Each step attempt is a digest from start to end, its tool output cut short; each entry is "sequence kind: text".',
    '```text',
    digest(read.runs),
    '```',
    earlier(read.findings ?? []),
    `Give each finding a category: ${categories.join(', ')}. Use kitman when Kitman itself misbehaved: a Run that stalled, parked or needed rescue for a reason in Kitman, not in the work.`,
    'Give each a stable kebab-case key naming the problem, not the week: the same problem must get the same key next time.',
    "Propose Memory when agents can avoid it by knowing something, or a Task when something has to change; when the change is clear, say how to fix it as an errand (small) or a build (a feature). Cite every Transcript point (runId, stepAttemptId, sequence) it shows in. Cite what happened: tool calls and results, files and answers. An agent's own messages are not evidence. Leave out anything seen in one piece of work only.",
    "Never quote a person's words into a lesson."
  ].join('\n\n')

const point = (cited: TranscriptPoint) => `${cited.runId}/${cited.stepAttemptId}/${cited.sequence}`

/** The one value every cited Run has, if they share it. */
const shared = (cited: readonly ReadRun[], field: 'teamId') => {
  const values = new Set(cited.map(run => run[field]))
  const [only] = values

  return values.size === 1 ? only : undefined
}

type Judged =
  | { readonly request: ProposeRequest; readonly recurrence: number }
  | { readonly request?: undefined; readonly reason: string }

/**
 * What a finding proposes, citing only evidence that was read (not an agent's own messages), or why it is left out
 * when that evidence falls in fewer than two top-level Runs. A Task goes to the cited Runs' shared Team, else the Team
 * read; Kitman gives one with neither the Run's own. A Task is filed into `projectId` when given.
 */
const proposal = (
  finding: Finding,
  runs: readonly ReadRun[],
  teamId: string | undefined,
  projectId: string | undefined
): Judged => {
  const evidence = new Set(
    runs.flatMap(run =>
      run.entries.flatMap(entry =>
        entry.kind === 'message'
          ? []
          : [point({ runId: run.runId, stepAttemptId: entry.stepAttemptId, sequence: entry.sequence })]
      )
    )
  )

  const roots = new Map(runs.map(run => [run.runId, rootOf(run)]))

  const citations = [
    ...new Map(
      finding.citations.filter(cited => evidence.has(point(cited))).map(cited => [point(cited), cited])
    ).values()
  ]

  const runIds = new Set(citations.map(cited => cited.runId))
  const pieces = new Set(citations.map(cited => roots.get(cited.runId)))
  const [first, ...rest] = citations

  if (first === undefined)
    return { reason: 'It cites no evidence that was read: an agent’s own words or a summary are not evidence' }

  if (pieces.size < 2) return { reason: 'It was seen in one Run only, counting a Run with its Child Runs once' }

  const citedTeam = shared(
    runs.filter(run => runIds.has(run.runId)),
    'teamId'
  )

  if (finding.kind === 'memory' && citedTeam !== undefined)
    return {
      request: { kind: 'memory', teamId: citedTeam, content: finding.lesson, citations: [first, ...rest] },
      recurrence: pieces.size
    }

  const team = citedTeam ?? teamId

  return {
    request: {
      kind: 'task',
      title: finding.lesson,
      description: finding.detail ?? finding.lesson,
      ...(team === undefined ? undefined : { teamId: team }),
      ...(projectId === undefined ? undefined : { projectId }),
      key: finding.key,
      citations: [first, ...rest]
    },
    recurrence: pieces.size
  }
}

/** Why a finding with a fix had no Run started on it. */
const notStartedReason = (
  finding: { readonly kind: 'memory' | 'task'; readonly task?: { readonly active: boolean } | undefined },
  wanted: number
) =>
  finding.kind === 'memory'
    ? 'It became Memory, which has no Task to start on'
    : finding.task === undefined
      ? 'Its Task waits for a person to accept the proposal'
      : finding.task.active
        ? 'A Run is already working on its Task'
        : `Only ${wanted} ${wanted === 1 ? 'improvement was' : 'improvements were'} asked for, and findings that recurred in more top-level Runs went first`

type Kept = { readonly finding: Finding; readonly request: ProposeRequest; readonly recurrence: number }

/** The findings to propose, and those left out with why. */
const sorted = (
  findings: readonly Finding[],
  runs: readonly ReadRun[],
  teamId: string | undefined,
  projectId: string | undefined
) => {
  const judged = findings.map(finding => ({ finding, judged: proposal(finding, runs, teamId, projectId) }))

  return {
    leftOut: judged.flatMap(({ finding, judged }) =>
      judged.request === undefined ? [{ key: finding.key, reason: judged.reason }] : []
    ),
    kept: judged.flatMap(({ finding, judged }): Kept[] =>
      judged.request === undefined ? [] : [{ finding, request: judged.request, recurrence: judged.recurrence }]
    )
  }
}

type Made = Kept & { readonly made: typeof ProposeResult.Type }

const proposalOf = ({ finding, request, recurrence, made }: Made) => ({
  key: finding.key,
  category: finding.category,
  kind: made.kind,
  id: made.id,
  matched: made.matched === true,
  runIds: [...new Set(request.citations.map(cited => cited.runId))],
  recurrence
})

/** The findings to start fixing, those that recurred in the most top-level Runs first, and why each other was not. */
const toStart = (made: readonly Made[], wanted: number) => {
  const fixable = made.flatMap(({ finding, recurrence, made }) =>
    finding.fix === undefined
      ? []
      : [{ key: finding.key, kind: made.kind, fix: finding.fix, recurrence, task: made.task }]
  )

  const startable = fixable
    .flatMap(finding =>
      finding.task === undefined || finding.task.active ? [] : [{ ...finding, taskId: finding.task.id }]
    )
    .toSorted((a, b) => b.recurrence - a.recurrence)

  const chosen = startable.slice(0, wanted)
  const chosenKeys = new Set(chosen.map(finding => finding.key))

  const notStarted =
    wanted === 0
      ? []
      : fixable.flatMap(finding =>
          chosenKeys.has(finding.key) ? [] : [{ key: finding.key, reason: notStartedReason(finding, wanted) }]
        )

  return { chosen, notStarted }
}

const summaryOf = (proposals: readonly { readonly matched: boolean }[], runs: number) => {
  const fresh = proposals.filter(made => !made.matched).length

  return proposals.length === 0
    ? `Nothing recurred with evidence in ${runs} Runs.`
    : `${proposals.length} recurring ${proposals.length === 1 ? 'problem' : 'problems'}: ${fresh} proposed, ${proposals.length - fresh} added to earlier work.`
}

/** What keeps going wrong across the Runs read. The Loop that uses it names an `investigator` agent. */
export const found = step('found', {
  payload: { read: TranscriptsResult, days: Schema.Int },
  success: Findings,
  run: ({ read, days }) => investigator('find', { prompt: prompt(read, days), output: Findings })
})

/** A Memory or a Task for one finding, or the earlier proposal or open Task it adds to. */
export const proposed = step('proposed', {
  payload: { key: Schema.String, request: ProposeRequest },
  success: ProposeResult,
  key: ({ key }) => key,
  run: ({ request }) => propose('propose', request)
})

const Improvement = Schema.Struct({
  key: Schema.String,
  loop: Schema.Literals(['errand', 'build']),
  /** How the Run it started ended. */
  outcome: Schema.String
})

/** Starts fixing one finding on its Task: an Errand for a small change, a Build for a feature. */
export const improved = step('improved', {
  payload: {
    key: Schema.String,
    size: Schema.Literals(['errand', 'build']),
    words: Schema.String,
    taskId: Schema.String
  },
  success: Improvement,
  key: ({ key }) => key,
  run: ({ key, size, words, taskId }) => {
    const on = { words, taskId }

    const started =
      size === 'errand'
        ? Effect.map(call('improve', errand, on), done => done.status)
        : Effect.map(call('improve', build, on), built =>
            isNothingToDo(built)
              ? built.changeRequest === undefined
                ? built.status
                : `${built.status}: close ${built.changeRequest.url}`
              : built.stopped
          )

    return started.pipe(
      Effect.catchTag('ChildFailed', failed => Effect.succeed(`failed: ${failed.reason}`)),
      Effect.map(outcome => ({ key, loop: size, outcome }))
    )
  }
})

/**
 * Reads every Run that settled in the last week (or `days`), of one Team or every Team the person it acts for may
 * read, and of one Project's Tasks when given, completed ones too, as a bounded digest, and proposes Memory and
 * Tasks for what went wrong in at least two top-level Runs, each with a category and a stable key; the investigator
 * sees earlier open findings' keys to reuse. A key that matches an open Task or a waiting proposal adds the new Runs
 * there instead of a duplicate. With `improvements`, that many findings that matched an open Task no Run works on
 * are started on it as Errands or Builds, those that recurred in the most top-level Runs first. Memory belongs to
 * one Team, so a lesson from Runs in several becomes a Task. A Project to read or file into that the person cannot
 * read fails the Run before anything is read.
 */
export default defineLoop({
  id: 'hindsight',
  version: '2.1.0',
  intent: {
    goal: "Read the last week's settled Runs and propose Memory and Tasks for what kept going wrong.",
    doneWhen: [
      "The Output's `summary` says what the Run found, and `proposals` lists what it proposed, which may be nothing.",
      'Every entry of `leftOut` and `notStarted` has a reason.'
    ]
  },
  title: 'Hindsight',
  description: "Reads the last week's settled Runs and proposes Memory and Tasks for what kept going wrong.",
  input: Input,
  output: Output,
  outcome: 'investigation',
  agents: { investigator: 'investigator' },
  checkout: 'none',
  schedule: { rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' },
  capabilities: ['read_transcripts', 'agent_work', 'propose'],
  calls: () => [errand, build],
  run: input =>
    Effect.gen(function* () {
      const days = input.days ?? 7

      const read = yield* transcripts('read', {
        days,
        ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
        ...(input.projectId === undefined ? undefined : { projectId: input.projectId }),
        ...(input.fileIntoProjectId === undefined ? undefined : { fileIntoProjectId: input.fileIntoProjectId })
      })

      const runs = read.runs
      const pieces = new Set(runs.map(rootOf)).size

      if (pieces < 2)
        return {
          summary: `Nothing recurred: ${pieces === 0 ? 'no Run' : 'one Run'} settled in the last ${days} days.`,
          proposals: [],
          leftOut: [],
          improvements: [],
          notStarted: []
        }

      const { findings } = yield* found({ read, days })
      const { leftOut, kept } = sorted(findings, runs, input.teamId, input.fileIntoProjectId ?? input.projectId)

      const made = yield* Effect.forEach(kept, kept =>
        Effect.map(proposed({ key: kept.finding.key, request: kept.request }), made => ({ ...kept, made }))
      )

      const proposals = made.map(proposalOf)
      const { chosen, notStarted } = toStart(made, input.improvements ?? 0)

      const improvements = yield* Effect.forEach(chosen, finding =>
        improved({ key: finding.key, size: finding.fix.size, words: finding.fix.words, taskId: finding.taskId })
      )

      return { summary: summaryOf(proposals, runs.length), proposals, leftOut, improvements, notStarted }
    })
})
