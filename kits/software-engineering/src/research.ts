import { agentWork, artifact, defineLoop, LoopOutcome, note } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { ScopedTickets } from './plan-review'
import { OneSentence } from './text-limits'

export class ResearchQuestionMissing extends Schema.TaggedError<ResearchQuestionMissing>()('ResearchQuestionMissing', {
  message: Schema.String
}) {}

const Input = Schema.Struct({
  /** The Task whose question to research. */
  taskId: Schema.optional(Schema.String),
  /** The question, when there is no Task. */
  words: Schema.optional(Schema.String),
  /** The repository to read; the Team's default repository when left out. */
  repoBindingId: Schema.optional(Schema.String)
})

const Sources = Schema.NonEmptyArray(Schema.String)

const Fix = Schema.Struct({
  /** What to build, in words a Build starts from. */
  words: Schema.String,
  outcome: LoopOutcome
})

const NextSteps = Schema.Struct({ tickets: ScopedTickets })

const Report = Schema.Struct({
  /** The Task's title, or a short title for the question. */
  title: Schema.String,
  summary: OneSentence,
  findings: Schema.Array(
    Schema.Struct({
      finding: Schema.String,
      /** observed: you ran it and saw it; read: a source says so; inferred: you concluded it. */
      basis: Schema.Literals(['observed', 'read', 'inferred']),
      sources: Sources
    })
  ),
  /** Every primary source the report cites. */
  sources: Sources,
  /** Each source it needed and could not reach, with what it tried. */
  unreached: Schema.Array(Schema.Struct({ source: Schema.String, tried: Schema.String })),
  openQuestions: Schema.Array(Schema.String),
  nextSteps: Schema.Array(Schema.String),
  /** The change the report proposes, when it proposes one; outcome bug when the question is a bug report. */
  fix: Schema.optionalKey(Fix),
  /** The next steps as tickets someone may file as Tasks. */
  nextStepTasks: Schema.optionalKey(NextSteps)
})

type Report = typeof Report.Type

const Verdict = Schema.Struct({
  /** Whether the conclusion follows from the cited evidence. */
  supported: Schema.Boolean,
  /** What the conclusion claims that its evidence does not show. */
  gaps: Schema.Array(Schema.String)
})

const Output = Schema.Struct({
  reportArtifactId: Schema.String,
  /** Gaps the reviewer still found after one more pass. */
  gaps: Schema.Array(Schema.String),
  /** The sources the report needed and could not reach. */
  unreached: Schema.Array(Schema.String),
  fix: Schema.optionalKey(Fix),
  nextStepTasks: Schema.optionalKey(NextSteps)
})

const researchPrompt = (words: string | undefined) =>
  [
    words === undefined
      ? "Research the question this Task asks, using the `research` skill. The Task's title, description, Acceptance Criteria and comments are in your context."
      : `Research this, using the \`research\` skill: ${words}`,
    'If your context has an earlier research report on this, extend it: keep what still holds, check what may have changed, and answer what it left open. Do not start over.',
    'Cite primary sources for every finding: the code, official documentation, specifications and first-party APIs. You may run things to reproduce behaviour; change nothing in the repository. Mark each finding observed (you ran it and saw it), read (a source says so) or inferred (you concluded it).',
    'List every source you needed and could not reach under `unreached`, with what you tried, and lower your conclusions to what the sources you did reach show.',
    "If the question turns out to be a bug report, say so in the summary and give `fix` with outcome bug. If the report proposes any other change, give `fix` with its outcome. Give next steps worth doing as `nextStepTasks` tickets too, each scoped as skills({ name: 'scope-tasks' }) from the Kitman MCP says: its `promise` is one sentence that says what is true once it is done, and its `outOfScope` lists the cases it does not handle.",
    'Return the report as your Output. Do not write it into the repository.'
  ].join('\n\n')

const reviewPrompt = (report: Report) =>
  [
    'Judge whether this research report is supported: does each conclusion follow from the evidence it cites? Check the cited sources where you can.',
    'Answer supported, and list every gap: a claim its evidence does not show, including one that rests on a source listed as unreached. Do not ask for more scope; judge what it claims.',
    '```json',
    JSON.stringify(report, null, 2),
    '```'
  ].join('\n')

const againPrompt = (words: string | undefined, gaps: readonly string[]) =>
  [
    researchPrompt(words),
    'A reviewer found these claims unsupported by their evidence. Support each with evidence, or drop or weaken the claim:',
    ...gaps.map(gap => `- ${gap}`)
  ].join('\n\n')

const list = (items: readonly string[]) => (items.length === 0 ? ['None.'] : items.map(item => `- ${item}`))

const reportMarkdown = (report: Report, gaps: readonly string[]) =>
  [
    `# ${report.title}`,
    '',
    report.summary,
    '',
    ...(gaps.length === 0 ? [] : ['## Gaps', '', 'A reviewer found these unsupported:', '', ...list(gaps), '']),
    '## Findings',
    '',
    ...report.findings.flatMap(({ finding, basis, sources }) => [
      `- ${finding} (${basis})`,
      ...sources.map(source => `  - ${source}`)
    ]),
    '',
    '## Sources',
    '',
    ...list(report.sources),
    '',
    ...(report.unreached.length === 0
      ? []
      : ['## Out of reach', '', ...report.unreached.map(({ source, tried }) => `- ${source}: ${tried}`), '']),
    '## Open questions',
    '',
    ...list(report.openQuestions),
    '',
    '## Next steps',
    '',
    ...list(report.nextSteps),
    ...(report.fix === undefined ? [] : ['', '## Proposed fix', '', `${report.fix.words} (${report.fix.outcome})`])
  ].join('\n')

const sample = {
  title: 'Does the API cap request bodies?',
  summary: 'It does, at 1 MB.',
  findings: [
    {
      finding: 'The server sets maxRequestBodySize to 1 MB.',
      basis: 'read' as const,
      sources: ['apps/api/src/server.ts:20']
    }
  ],
  sources: ['apps/api/src/server.ts:20'],
  unreached: [],
  openQuestions: [],
  nextSteps: []
}

/**
 * Researches a Task's question or words against primary sources, reproducing what it can. A reviewer checks the
 * conclusion follows from the evidence; an unsupported one goes back once, then ships with its gaps stated. The
 * settled Run offers filing the next steps as Tasks and building a proposed fix. A re-run extends the earlier report.
 */
export default defineLoop({
  id: 'research',
  version: '2.1.0',
  title: 'Research',
  input: Input,
  output: Output,
  outcome: 'investigation',
  agents: { researcher: 'researcher', reviewer: 'reviewer' },
  checkout: 'read',
  capabilities: ['agent_work'],
  offers: [
    { id: 'file-next-steps', title: 'File next steps as Tasks', loop: 'file-tasks', from: 'nextStepTasks' },
    { id: 'build-fix', title: 'Build the fix', loop: 'build', from: 'fix' }
  ],
  checks: [
    {
      name: 'reports',
      script: { input: { taskId: 'task-1' }, outputs: { research: sample, review: { supported: true, gaps: [] } } }
    }
  ],
  run: input =>
    Effect.gen(function* () {
      if (input.taskId === undefined && input.words === undefined)
        return yield* new ResearchQuestionMissing({ message: 'Give the question to research, or a Task' })

      const first = yield* agentWork('research', {
        agent: 'researcher',
        prompt: researchPrompt(input.words),
        output: Report
      })

      const firstVerdict = yield* agentWork('review', {
        agent: 'reviewer',
        prompt: reviewPrompt(first),
        output: Verdict
      })

      const report = firstVerdict.supported
        ? first
        : yield* agentWork('research:again', {
            agent: 'researcher',
            prompt: againPrompt(input.words, firstVerdict.gaps),
            output: Report
          })

      const gaps = firstVerdict.supported
        ? []
        : yield* agentWork('review:again', { agent: 'reviewer', prompt: reviewPrompt(report), output: Verdict }).pipe(
            Effect.map(verdict => (verdict.supported ? [] : verdict.gaps))
          )

      // The tickets are in the Output, where the offer to file them reads them.
      const { nextStepTasks: _, ...data } = report

      const { artifactId } = yield* artifact('report', {
        kind: 'research_report',
        title: report.title,
        text: reportMarkdown(report, gaps),
        data
      })

      // A Run from words alone has no Task thread to post to.
      if (input.taskId !== undefined) yield* note('summary', { text: report.summary, artifactId })

      return {
        reportArtifactId: artifactId,
        gaps,
        unreached: report.unreached.map(({ source }) => source),
        ...(report.fix === undefined ? undefined : { fix: report.fix }),
        ...(report.nextStepTasks === undefined ? undefined : { nextStepTasks: report.nextStepTasks })
      }
    })
})
