import {
  agent,
  Answer,
  artifact,
  ask,
  call,
  ChangeRequestResult,
  defineLoop,
  evidenceGate,
  RunFile,
  rallyStop,
  settleRound,
  step,
  syncBase,
  testsNotRunReasons,
  verify,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { changeRequestBody, unsettledItems } from './change-request-body'
import { clipDecisionText, decisionTable } from './decision-table'
import { opened } from './opened'
import { outOfScopeLines } from './out-of-scope'
import plan from './plan'
import review, { type ReviewOutput } from './review'
import { OneSentence, ShortStatement } from './text-limits'
import { baseOf, TargetBranchField } from './delivery'

const surveyor = agent('surveyor')

const Input = Schema.Struct({
  revision: Schema.optional(Schema.String).annotate({
    description:
      "The head of a change to tidy, such as a Build's: Tidy then touches only that change's area and opens at most one ChangeRequest, unasked. Left out, Tidy surveys and asks what next."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The branch the ChangeRequest targets; the repository's default branch when left out."
  }),
  ...TargetBranchField,
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to tidy; the Team's default repository when left out."
  }),
  words: Schema.optional(Schema.String).annotate({ description: 'Where to look, in a few words.' })
})

const Hint = Schema.Literals(['architecture', 'simplification'])

const Candidate = Schema.Struct({
  title: Schema.String,
  /** What to change, in words a tidy or a plan starts from. */
  words: Schema.String,
  hint: Hint,
  /** Why it is worth a reviewer's time. */
  worth: Schema.String
})

const SurveyAnswer = Schema.Struct({
  /** The report, as Markdown. */
  report: Schema.String,
  /** The skill's HTML report, attached to the Run. */
  htmlReport: Schema.optional(RunFile),
  /** The improvements worth making, most valuable first; none when nothing is worth it. */
  candidates: Schema.Array(Candidate),
  /** Only what the code cannot tell, such as intent or plans; at most three. */
  questions: Schema.Array(
    Schema.Struct({
      question: Schema.String,
      /** The answer the surveyor would assume. */
      recommended: Schema.String,
      /** Why, in one or two sentences. */
      why: Schema.String
    })
  ).check(Schema.isMaxLength(3))
})

const TidyAnswer = Schema.Struct({
  /** Whether it changed anything; false is a good outcome when nothing is worth it. */
  improved: Schema.Boolean,
  hint: Schema.optional(Hint),
  title: Schema.optional(Schema.String),
  summary: OneSentence,
  claims: Schema.Array(ShortStatement)
})

const Output = Schema.Struct({
  status: Schema.Literals(['nothing_worth_it', 'reported', 'planned', 'opened']).annotate({
    description: 'nothing worth it, reported, planned as Tasks, or opened a ChangeRequest.'
  }),
  summary: Schema.String.annotate({ description: 'What Tidy found or did, in a line.' }),
  reportArtifactId: Schema.optional(Schema.String).annotate({
    description: 'The Artifact holding the report, when it wrote one.'
  }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({
    description: 'The ChangeRequest it opened, when it opened one.'
  }),
  settled: Schema.optional(Schema.Boolean).annotate({
    description: "Whether the ChangeRequest's review rally ended with nothing left standing."
  }),
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'What still stands on the ChangeRequest, one line each.'
  })
})

type Output = typeof Output.Type

const hints = [
  'Hints, not a sequence; pick what is worth most:',
  '- architecture: deepen a shallow module, close a seam that leaks, or move behaviour to the data it uses; apply the deletion test (would deleting it make things simpler?).',
  '- simplification: duplication, dead code, needless indirection or abstraction.'
].join('\n')

const surveyPrompt = (words: string | undefined, answers: readonly string[]) =>
  [
    `Survey ${words === undefined ? 'the repository' : `this area: ${words}`} for the code-quality improvements worth a reviewer's time.`,
    'You run the improve-codebase-architecture skill as a Kitman Step. Write its HTML report, then keep it on the Run with attach_file and cite it as htmlReport instead of opening it. Stop after the report: Kitman asks the person which candidate to take, so do not grill here.',
    hints,
    'List the candidates most valuable first, and none when nothing is worth it; a small or cosmetic change is not worth it.',
    answers.length === 0
      ? 'Ask only what the code cannot tell you, such as intent or plans, and at most three questions. Keep each to the context and the question, and give the answer you would assume and why in one or two sentences.'
      : `Your questions were answered:\n${answers.join('\n')}\nAsk nothing more.`,
    'Change nothing. Return a report in Markdown.'
  ].join('\n\n')

const tidyPrompt = (scope: string, words: string | undefined) =>
  [
    `Make the one code-quality improvement worth most ${scope}.`,
    ...(words === undefined ? [] : [`Look at: ${words}`]),
    hints,
    'Keep behaviour exactly as it is, and keep the change small enough to review in one sitting. If nothing is worth changing, change nothing and set improved to false: that is a good outcome.',
    'Commit nothing yourself: Kitman pushes what you leave in the workspace. Give the ChangeRequest a title and a summary, and list as claims what you believe but Kitman has not checked.'
  ].join('\n\n')

/** A Build's area: what its change touched, and the files that change with them. */
const areaOf = (revision: string, branch: string | undefined) =>
  `in the area of the change at ${revision}: only the files that \`git diff $(git merge-base origin/${branch ?? 'HEAD'} ${revision}) ${revision}\` touches, and the files that change with them`

/** The report, with the improvements worth making, most valuable first; none when nothing is worth it. */
export class Surveyed extends Schema.TaggedClass<Surveyed>()('Surveyed', {
  report: Schema.String,
  htmlReport: Schema.optional(RunFile),
  candidates: Schema.Array(Candidate)
}) {}

const QuestionAnswer = Answer.describe(
  Answer.struct({ answer: Answer.string({ minLength: 1, maxLength: 4000 }) }),
  'Your answer to the surveyor’s question.'
)

const SurveyQuestionOptions = [
  {
    id: 'use_assumed',
    label: 'Use assumed answer',
    action: 'Use assumed',
    consequence: 'Answers with the surveyor’s assumed answer.'
  },
  {
    id: 'go_by_code',
    label: 'Go by the code',
    consequence: 'Answers nothing and lets the surveyor rely on the code alone.'
  }
] as const

/**
 * Surveys the repository for the improvements worth making, and again with the answers when the code could not tell it
 * something. The Loop that uses it names a `surveyor` agent.
 */
export const surveyed = step('surveyed', {
  payload: { words: Schema.optional(Schema.String).annotate({ description: 'Where to look, in a few words.' }) },
  success: Surveyed,
  run: ({ words }) =>
    Effect.gen(function* () {
      const survey = yield* surveyor('survey', {
        skill: 'improve-codebase-architecture',
        prompt: surveyPrompt(words, []),
        output: SurveyAnswer
      })

      if (survey.questions.length === 0)
        return new Surveyed({ report: survey.report, htmlReport: survey.htmlReport, candidates: survey.candidates })

      const answers = yield* Effect.forEach(survey.questions, (question, index) =>
        Effect.map(
          ask(`question:${index + 1}`, {
            question: question.question,
            options: [
              {
                ...SurveyQuestionOptions[0],
                consequence: clipDecisionText(
                  question.recommended.trim() || 'Uses the surveyor’s assumed answer.',
                  4000
                )
              },
              SurveyQuestionOptions[1]
            ],
            answer: QuestionAnswer,
            recommendation: {
              option: 'use_assumed',
              why: clipDecisionText(question.why.trim() || 'The surveyor assumed this answer.', 4000)
            },
            unanswered: { applies: 'go_by_code', on: '1 day' }
          }),
          answer => {
            switch (answer) {
              case 'use_assumed':
                return `- ${question.question} ${question.recommended}`
              case 'go_by_code':
                return `- ${question.question} No answer; go by the code.`
              default:
                return `- ${question.question} ${answer.answer}`
            }
          }
        )
      )

      const { report, htmlReport, candidates } = yield* surveyor('survey:answered', {
        skill: 'improve-codebase-architecture',
        prompt: surveyPrompt(words, answers),
        output: SurveyAnswer
      })

      return new Surveyed({ report, htmlReport, candidates })
    })
})

export class Tidied extends Schema.TaggedClass<Tidied>()('Tidied', {
  title: Schema.optional(Schema.String),
  summary: Schema.String,
  claims: Schema.Array(Schema.String)
}) {}

/** Nothing was worth changing, as `summary` says why, so it changed nothing. */
export class NothingWorthIt extends Schema.TaggedClass<NothingWorthIt>()('NothingWorthIt', {
  summary: Schema.String
}) {}

/** Makes the one improvement worth most. The Loop that uses it names an `implementer` agent. */
export const tidied = step('tidied', {
  payload: {
    revision: Schema.optional(Schema.String).annotate({
      description: 'The head of the change whose area to tidy; the whole repository when left out.'
    }),
    branch: Schema.optional(Schema.String).annotate({
      description: 'The branch that change is against; the default branch when left out.'
    }),
    words: Schema.optional(Schema.String).annotate({ description: 'Where to look, or what to change.' })
  },
  success: Schema.Union([Tidied, NothingWorthIt]),
  run: ({ revision, branch, words }) =>
    Effect.gen(function* () {
      const { improved, title, summary, claims } = yield* implementer('tidy', {
        prompt: tidyPrompt(revision === undefined ? '' : areaOf(revision, branch), words),
        output: TidyAnswer
      })

      return improved ? new Tidied({ title, summary, claims }) : new NothingWorthIt({ summary })
    })
})

const chosen = (survey: Surveyed, top: typeof Candidate.Type) =>
  ask('chosen', {
    question: `Tidy found ${survey.candidates.length} worth doing, top: ${top.title}. ${top.worth}\n\nWhat next?`,
    body: [
      decisionTable(
        ['#', 'Candidate', 'Hint', 'Worth'],
        survey.candidates.map((candidate, index) => [
          String(index + 1),
          candidate.title,
          candidate.hint,
          candidate.worth
        ])
      )
    ],
    options: [
      {
        id: 'plan_it',
        label: 'Plan it',
        action: 'Plan it',
        consequence: 'Plan plans the candidates for you to review, then files them as Tasks.'
      },
      {
        id: 'tidy_top_now',
        label: 'Tidy the top one now',
        action: 'Tidy top one',
        consequence: 'An agent makes the top one and opens a ChangeRequest.'
      },
      {
        id: 'done',
        label: 'Done',
        consequence: 'Keep the report and stop.'
      }
    ],
    recommendation: {
      option: 'tidy_top_now',
      why: `The top one is worth a reviewer's time on its own: ${top.worth}`
    },
    unanswered: { applies: 'done', on: '1 day' }
  })

const planWords = (survey: Surveyed) =>
  [
    'Plan these code-quality improvements:',
    ...survey.candidates.map(candidate => `- ${candidate.title}: ${candidate.words}`),
    survey.report
  ].join('\n\n')

/** What the one Review and the evidence gate leave unsettled, and the ChangeRequest's description saying so. */
const gated = ({
  improvement,
  base,
  head,
  reviewed
}: {
  readonly improvement: Tidied
  readonly base: VerifyResult
  readonly head: VerifyResult
  readonly reviewed: typeof ReviewOutput.Type
}) => {
  const settled = settleRound({ findings: reviewed.findings, rebuttals: [], verdicts: reviewed.verdicts })
  const decision = rallyStop({ round: 1, maxRounds: 1, settled })
  const verdict = evidenceGate({ outcome: 'refactor', base, head })
  const unsettled = [...(verdict.settled ? [] : verdict.reasons), ...unsettledItems(settled)]

  return {
    unsettled,
    body: changeRequestBody({
      summary: improvement.summary,
      head,
      claims: improvement.claims,
      unsettled,
      outOfScope: outOfScopeLines(reviewed.outOfScopeFindings ?? [], reviewed.scope),
      rounds: 1,
      stopped: decision.stop ? decision.reason : 'round_cap'
    })
  }
}

/**
 * Finds the code-quality improvement worth most and makes it reviewable in one sitting, or says nothing is worth it.
 * Given a change's head, such as from a Build's offer, it tidies that change's area once, verifies base and head,
 * has it reviewed once for preserved behaviour, and opens one ChangeRequest. Otherwise it surveys, asking only what
 * the code cannot tell, reports, and asks whether to plan it, tidy the top one now, or stop.
 */
export default defineLoop({
  id: 'tidy',
  version: '2.2.0',
  intent: {
    goal: 'Find the code-quality improvement worth most and open it as one reviewable ChangeRequest, or say nothing is worth it.',
    doneWhen: [
      "The Output's `status` is one of `nothing_worth_it`, `reported`, `planned` and `opened`, and its `summary` says what Tidy found and did."
    ]
  },
  title: 'Tidy',
  description: 'Finds the code-quality improvement worth most and opens it as one reviewable ChangeRequest.',
  input: Input,
  output: Output,
  agents: { implementer: 'implementer', surveyor: 'surveyor' },
  checkout: 'write',
  capabilities: ['agent_work', 'ask', 'verify', 'change_request', 'write_back'],
  calls: () => [review, plan],
  run: input =>
    Effect.gen(function* () {
      let words = input.words
      let report: Pick<Output, 'reportArtifactId'> = {}

      if (input.revision === undefined) {
        const survey = yield* surveyed({ words })

        const stored = yield* artifact('report', {
          kind: 'tidy_report',
          title: 'Tidy report',
          text: survey.report,
          ...(survey.htmlReport === undefined ? undefined : { files: [survey.htmlReport] })
        })

        const [top] = survey.candidates

        report = { reportArtifactId: stored.artifactId }

        if (top === undefined)
          return {
            ...report,
            status: 'nothing_worth_it',
            summary: 'Nothing here is worth a reviewer’s time.'
          } satisfies Output

        const choice = yield* chosen(survey, top)

        switch (choice) {
          case 'done':
            return { ...report, status: 'reported', summary: `Top: ${top.title}` } satisfies Output
          case 'plan_it': {
            yield* call('plan', plan, {
              words: planWords(survey),
              ...(input.repoBindingId === undefined ? undefined : { repoBindingId: input.repoBindingId }),
              ...(input.branch === undefined ? undefined : { branch: input.branch })
            })

            return { ...report, status: 'planned', summary: `Top: ${top.title}` } satisfies Output
          }

          case 'tidy_top_now':
            break
        }

        // The answer can come a day after the survey: tidy on the base as it is now.
        const synced = yield* syncBase('sync', { agent: 'implementer', ...baseOf(input) })

        if (synced.status === 'conflict')
          return {
            ...report,
            status: 'reported',
            summary: `Top: ${top.title}. Bringing the branch up to date conflicts on ${synced.files.join(', ')}`
          } satisfies Output

        words = `${top.title}: ${top.words}`
      }

      const improvement = yield* tidied({ revision: input.revision, branch: input.branch, words })

      if (improvement._tag === 'NothingWorthIt')
        return { ...report, status: 'nothing_worth_it', summary: improvement.summary } satisfies Output

      // Verified on base and head and reviewed once, so the reviewed diff is the one that ships.
      const start = input.revision ?? `origin/${input.branch ?? input.targetBranch ?? 'HEAD'}`
      const base = yield* verify('verify:base', { revision: start })
      const head = yield* verify('verify', {})
      const notRun = testsNotRunReasons(head)

      const reviewed = yield* call('review', review, {
        base: start,
        head: head.revision,
        outcome: 'refactor',
        ...(notRun.length === 0 ? undefined : { notRun }),
        claims: improvement.claims
      })

      const { unsettled, body } = gated({ improvement, base, head, reviewed })
      const { changeRequest } = yield* opened({ title: improvement.title ?? 'Tidy', body })

      return {
        ...report,
        status: 'opened',
        summary: improvement.summary,
        changeRequest,
        settled: unsettled.length === 0,
        unsettled
      } satisfies Output
    })
})
