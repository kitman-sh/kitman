import { agent, artifact, defineLoop, LoopOutcome, note, step } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { reviewer } from './agents'
import { ScopedTickets } from './plan-review'
import { OneSentence } from './text-limits'

const researcher = agent('researcher')

export class ResearchQuestionMissing extends Schema.TaggedError<ResearchQuestionMissing>()('ResearchQuestionMissing', {
  message: Schema.String
}) {}

const Input = Schema.Struct({
  taskId: Schema.optional(Schema.String).annotate({ description: 'The Task whose question to research.' }),
  words: Schema.optional(Schema.String).annotate({ description: 'The question, when there is no Task.' }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to read; the Team's default repository when left out."
  })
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
  reportArtifactId: Schema.String.annotate({ description: 'The Artifact holding the research report.' }),
  gaps: Schema.Array(Schema.String).annotate({ description: 'Gaps the reviewer still found after one more pass.' }),
  unreached: Schema.Array(Schema.String).annotate({
    description: 'The sources the report needed and could not reach.'
  }),
  fix: Schema.optionalKey(Fix).annotate({
    description: 'The change the report proposes, with its Outcome, for a Build to start from.'
  }),
  nextStepTasks: Schema.optionalKey(NextSteps).annotate({
    description: 'Next steps worth doing, as tickets File as Tasks can file.'
  })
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

/** The researcher's report; with `gaps`, a second pass that answers what a reviewer found unsupported. */
export const researched = step('researched', {
  payload: {
    words: Schema.optional(Schema.String),
    gaps: Schema.Array(Schema.String).annotate({
      description: 'What the review found unsupported; none on a first pass.'
    })
  },
  success: Report,
  run: ({ words, gaps }) =>
    researcher('research', {
      prompt: gaps.length === 0 ? researchPrompt(words) : againPrompt(words, gaps),
      output: Report
    })
})

/** Whether a report's conclusions follow from the evidence it cites. The Loop that uses it names a `reviewer` agent. */
export const researchReviewed = step('researchReviewed', {
  payload: { report: Report },
  success: Verdict,
  run: ({ report }) => reviewer('review', { prompt: reviewPrompt(report), output: Verdict })
})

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
  version: '3.1.0',
  intent: {
    goal: 'Answer the question it was given from primary sources, in a reviewed report.',
    doneWhen: [
      "The Output's `reportArtifactId` names the report.",
      "The Output's `gaps` and `unreached` list what the reviewer still found missing and the sources it could not reach; each is empty when there is none."
    ]
  },
  title: 'Research',
  description: 'Answers a question from primary sources, with a reviewed report and suggested next steps.',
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
      script: {
        input: { taskId: 'task-1' },
        outputs: { 'researched/research': sample, 'researchReviewed/review': { supported: true, gaps: [] } }
      }
    }
  ],
  run: input =>
    Effect.gen(function* () {
      if (input.taskId === undefined && input.words === undefined)
        return yield* new ResearchQuestionMissing({ message: 'Give the question to research, or a Task' })

      const first = yield* researched({ words: input.words, gaps: [] })
      const firstVerdict = yield* researchReviewed({ report: first })

      const report = firstVerdict.supported ? first : yield* researched({ words: input.words, gaps: firstVerdict.gaps })

      const gaps = firstVerdict.supported
        ? []
        : yield* researchReviewed({ report }).pipe(Effect.map(verdict => (verdict.supported ? [] : verdict.gaps)))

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
