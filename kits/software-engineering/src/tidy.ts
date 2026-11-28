import {
  agentWork,
  artifact,
  ask,
  call,
  changeRequest,
  ChangeRequestResult,
  defineLoop,
  evidenceGate,
  RunFile,
  rallyStop,
  settleRound,
  syncBase,
  testsNotRunReasons,
  verify
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { changeRequestBody, unsettledItems } from './change-request-body'
import { outOfScopeLines } from './out-of-scope'
import plan from './plan'
import review from './review'
import { OneSentence, ShortStatement } from './text-limits'

const Input = Schema.Struct({
  /**
   * The head of a change to tidy, such as a Build's: Tidy then touches only that change's area and opens at most one
   * ChangeRequest, unasked. Left out, Tidy surveys and asks what next.
   */
  revision: Schema.optional(Schema.String),
  /** The branch the ChangeRequest targets; the repository's default branch when left out. */
  branch: Schema.optional(Schema.String),
  repoBindingId: Schema.optional(Schema.String),
  /** Where to look, in a few words. */
  words: Schema.optional(Schema.String)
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

const Survey = Schema.Struct({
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

const Tidied = Schema.Struct({
  /** Whether it changed anything; false is a good outcome when nothing is worth it. */
  improved: Schema.Boolean,
  hint: Schema.optional(Hint),
  title: Schema.optional(Schema.String),
  summary: OneSentence,
  claims: Schema.Array(ShortStatement)
})

const Output = Schema.Struct({
  status: Schema.Literals(['nothing_worth_it', 'reported', 'planned', 'opened']),
  summary: Schema.String,
  reportArtifactId: Schema.optional(Schema.String),
  changeRequest: Schema.optional(ChangeRequestResult),
  settled: Schema.optional(Schema.Boolean),
  unsettled: Schema.optional(Schema.Array(Schema.String))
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

const next = ['Plan it', 'Tidy the top one now', 'Done'] as const

/**
 * Finds the code-quality improvement worth most and makes it reviewable in one sitting, or says nothing is worth it.
 * Given a change's head, such as from a Build's offer, it tidies that change's area once, verifies base and head,
 * has it reviewed once for preserved behaviour, and opens one ChangeRequest. Otherwise it surveys, asking only what
 * the code cannot tell, reports, and asks whether to plan it, tidy the top one now, or stop.
 */
export default defineLoop({
  id: 'tidy',
  version: '1.1.0',
  title: 'Tidy',
  input: Input,
  output: Output,
  agents: { implementer: 'implementer', surveyor: 'surveyor' },
  checkout: 'write',
  capabilities: ['agent_work', 'ask', 'verify', 'change_request'],
  calls: () => [review, plan],
  run: input =>
    Effect.gen(function* () {
      const start = input.revision ?? `origin/${input.branch ?? 'HEAD'}`

      /** One improvement, verified on base and head and reviewed once, so the reviewed diff is the one that ships. */
      const tidy = (scope: string, words: string | undefined) =>
        Effect.gen(function* () {
          const improvement = yield* agentWork('tidy', {
            agent: 'implementer',
            prompt: tidyPrompt(scope, words),
            output: Tidied
          })

          if (!improvement.improved)
            return { status: 'nothing_worth_it', summary: improvement.summary } satisfies Output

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

          const settled = settleRound({ findings: reviewed.findings, rebuttals: [], verdicts: reviewed.verdicts })
          const decision = rallyStop({ round: 1, maxRounds: 1, settled })
          const verdict = evidenceGate({ outcome: 'refactor', base, head })

          const unsettled = [
            ...(verdict.settled ? [] : verdict.reasons),
            ...(decision.stop ? unsettledItems(settled, decision) : [])
          ]

          const opened = yield* changeRequest('change-request', {
            title: improvement.title ?? 'Tidy',
            body: changeRequestBody({
              summary: improvement.summary,
              head,
              claims: improvement.claims,
              unsettled,
              outOfScope: outOfScopeLines(reviewed.outOfScopeFindings ?? [], reviewed.scope),
              rounds: 1,
              stopped: decision.stop ? decision.reason : 'round_cap'
            })
          })

          return {
            status: 'opened',
            summary: improvement.summary,
            changeRequest: opened,
            settled: unsettled.length === 0,
            unsettled
          } satisfies Output
        })

      if (input.revision !== undefined) return yield* tidy(areaOf(input.revision, input.branch), input.words)

      let survey = yield* agentWork('survey', {
        agent: 'surveyor',
        skill: 'improve-codebase-architecture',
        prompt: surveyPrompt(input.words, []),
        output: Survey
      })

      if (survey.questions.length > 0) {
        const answers = yield* Effect.forEach(survey.questions, (question, index) =>
          Effect.map(
            ask(`question:${index + 1}`, {
              prompt: question.question,
              freeText: true,
              recommended: question.recommended,
              recommendationReason: question.why,
              default: 'No answer; go by the code.',
              timeout: '1 day'
            }),
            answer => `- ${question.question} ${answer}`
          )
        )

        survey = yield* agentWork('survey:answered', {
          agent: 'surveyor',
          skill: 'improve-codebase-architecture',
          prompt: surveyPrompt(input.words, answers),
          output: Survey
        })
      }

      const stored = yield* artifact('report', {
        kind: 'tidy_report',
        title: 'Tidy report',
        text: survey.report,
        ...(survey.htmlReport === undefined ? undefined : { files: [survey.htmlReport] })
      })

      const [top] = survey.candidates

      if (top === undefined)
        return {
          status: 'nothing_worth_it',
          summary: 'Nothing here is worth a reviewer’s time.',
          reportArtifactId: stored.artifactId
        } satisfies Output

      const answer = yield* ask('next', {
        prompt: `Tidy found ${survey.candidates.length} worth doing, top: ${top.title}. ${top.worth}\n\nWhat next?`,
        options: [
          { value: 'Plan it', description: 'Plan plans the candidates for you to review, then files them as Tasks.' },
          { value: 'Tidy the top one now', description: 'An agent makes the top one and opens a ChangeRequest.' },
          { value: 'Done', description: 'Keep the report and stop.' }
        ] satisfies { readonly value: (typeof next)[number]; readonly description: string }[],
        recommended: 'Tidy the top one now',
        recommendationReason: `The top one is worth a reviewer's time on its own: ${top.worth}`,
        default: 'Done',
        timeout: '1 day'
      })

      const reported = { summary: `Top: ${top.title}`, reportArtifactId: stored.artifactId }

      if (answer === 'Done') return { status: 'reported', ...reported } satisfies Output

      if (answer === 'Plan it') {
        yield* call('plan', plan, {
          words: [
            'Plan these code-quality improvements:',
            ...survey.candidates.map(candidate => `- ${candidate.title}: ${candidate.words}`),
            survey.report
          ].join('\n\n'),
          ...(input.repoBindingId === undefined ? undefined : { repoBindingId: input.repoBindingId }),
          ...(input.branch === undefined ? undefined : { branch: input.branch })
        })

        return { status: 'planned', ...reported } satisfies Output
      }

      // The answer can come a day after the survey: tidy on the base as it is now.
      const synced = yield* syncBase('sync', {
        agent: 'implementer',
        ...(input.branch === undefined ? undefined : { target: input.branch })
      })

      if (synced.status === 'conflict')
        return {
          status: 'reported',
          ...reported,
          summary: `Top: ${top.title}. Bringing the branch up to date conflicts on ${synced.files.join(', ')}`
        } satisfies Output

      const tidied = yield* tidy('', `${top.title}: ${top.words}`)

      return { ...tidied, reportArtifactId: stored.artifactId } satisfies Output
    })
})
