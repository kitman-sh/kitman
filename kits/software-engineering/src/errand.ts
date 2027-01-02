import {
  ask,
  call,
  ChangeRequestResult,
  defineLoop,
  spentWords,
  step,
  type StepFailed,
  testsNotRunReasons,
  verify,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { taskBased } from './blockers'
import build from './build'
import { isNothingToDo } from './build-schemas'
import { evidenceTable } from './change-request-body'
import { decisionTable } from './decision-table'
import { implementAdaptation } from './implemented'
import { opened } from './opened'
import { SuggestedCheck } from './suggested-check'
import { ChangeRequestSummary } from './text-limits'

const Input = Schema.Struct({
  words: Schema.String.annotate({ description: 'What to just do.' }),
  taskId: Schema.optional(Schema.String).annotate({
    description: 'The Task the Errand does; the words say what when left out.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to work in; the Task's, else the Team's default, when left out."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The base branch; the repository's default branch when left out."
  })
})

const Answer = Schema.Struct({
  /** done: finished; blocked: something stopped it; too_big: it is a feature, not an errand, and nothing changed. */
  status: Schema.Literals(['done', 'blocked', 'too_big']),
  /** What it did or found, or what stopped it, for the person who asked. */
  summary: ChangeRequestSummary,
  /** Whether it changed any file. */
  changed: Schema.Boolean,
  /** The ChangeRequest's title, when it changed files. */
  title: Schema.optional(Schema.String),
  /** Checks to run when the repository resolves none. */
  checks: Schema.optional(Schema.Array(SuggestedCheck))
})

/** How long an errand may take before it is a feature. */
const budget = '1 hour'

const budgetMillis = 60 * 60_000

const Output = Schema.Struct({
  status: Schema.Literals(['done', 'blocked', 'too_big', 'opened', 'handed_to_build', 'discarded']).annotate({
    description: 'done, blocked, too big for an Errand, opened a ChangeRequest, handed to Build, or discarded.'
  }),
  summary: Schema.String.annotate({ description: 'What the Errand did, in a line.' }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({
    description: 'The ChangeRequest it opened, or one a Build found nothing left on, for a person to close.'
  })
})

const prompt = (words: string) =>
  [
    `Just do this: ${words}`,
    implementAdaptation,
    'It is an errand: a rename, a bump, regenerated fixtures, an answer to a question. Do it directly, run the tests of what you touch, and commit nothing you were not asked for.',
    'If it turns out to be a feature (several parts, design choices, or more than an hour of work), change nothing and answer too_big with why: a Build will do it with a full review. If something stops you, answer blocked with what.',
    'Answer with a summary for the person who asked, whether you changed files, a ChangeRequest title if you did, and checks to run if the repository declares none, in a kitman.config.ts or as conventional tasks.'
  ].join('\n\n')

export class Done extends Schema.TaggedClass<Done>()('Done', {
  summary: Schema.String,
  changed: Schema.Boolean,
  title: Schema.optional(Schema.String),
  checks: Schema.optional(Schema.Array(SuggestedCheck))
}) {}

/** Something stopped the errand, as `summary` says. */
export class Blocked extends Schema.TaggedClass<Blocked>()('Blocked', { summary: Schema.String }) {}

/** It is a feature, not an errand, as `summary` says why. */
export class TooBig extends Schema.TaggedClass<TooBig>()('TooBig', { summary: Schema.String }) {}

/** One agent just does what the words say. The Loop that uses it names an `implementer` agent. */
export const done = step('done', {
  payload: { words: Schema.String.annotate({ description: 'What to just do.' }) },
  success: Schema.Union([Done, Blocked, TooBig]),
  run: ({ words }) =>
    Effect.gen(function* () {
      const { status, summary, changed, title, checks } = yield* implementer('errand', {
        skill: 'implement',
        prompt: prompt(words),
        output: Answer,
        timeout: budget
      })

      if (status === 'blocked') return new Blocked({ summary })

      if (status === 'too_big') return new TooBig({ summary })

      return new Done({ summary, changed, title, checks })
    }).pipe(
      // Kitman fails a Step that runs past its time budget with this reason.
      Effect.catchIf(
        (error): error is StepFailed => error._tag === 'StepFailed' && error.reason.includes('time budget'),
        ({ time }) =>
          Effect.succeed(
            time !== undefined && time.workedMillis < budgetMillis / 2
              ? new Blocked({
                  summary: `It ran out of an errand's ${budget} after ${spentWords(time)}.`
                })
              : new TooBig({
                  summary: `It took longer than an errand's ${budget}${time === undefined ? '' : `, with ${spentWords(time)}`}, so it is a feature: Build can do it with a full review.`
                })
          )
      )
    )
})

const chosen = (summary: string, head: VerifyResult) => {
  const notRun = testsNotRunReasons(head)
  const trusted = head.passed && notRun.length === 0

  const checksSay = !head.passed
    ? 'The checks fail.'
    : notRun.length === 0
      ? 'The checks pass.'
      : `The checks pass, but verify never ran some tests:\n${notRun.map(item => `- ${item}`).join('\n')}`

  return ask('chosen', {
    question: `${summary}\n\n${checksSay}\n\nWhat next?`,
    body: [
      decisionTable(
        ['Check', 'Status', 'Note'],
        head.checks.length === 0
          ? [['—', head.passed ? 'passed' : 'failed', 'No checks ran']]
          : head.checks.map(check => [
              check.name,
              check.status,
              (check.newNotRun ?? []).join('; ') || (check.preExisting ? 'pre-existing' : '—')
            ])
      )
    ],
    options: [
      {
        id: 'open_cr',
        label: 'Open a ChangeRequest',
        action: 'Open ChangeRequest',
        consequence: 'Deliver it as it is, unreviewed.'
      },
      {
        id: 'hand_to_build',
        label: 'Hand to Build for a full review',
        action: 'Hand to Build',
        consequence: 'Build reviews and verifies it before delivering.'
      },
      {
        id: 'discard',
        label: 'Discard',
        consequence: 'Drop the change.'
      }
    ],
    recommendation: {
      option: trusted ? 'open_cr' : 'hand_to_build',
      why: trusted
        ? 'The checks pass, and an errand is small enough to review on the ChangeRequest.'
        : head.passed
          ? 'Verify skipped tests it should have run, so it needs the review a Build gives before anyone merges it.'
          : 'The checks fail, so it needs the fixes and review a Build gives before anyone merges it.'
    },
    unanswered: { applies: 'open_cr', on: '1 hour' }
  })
}

const unreviewedBody = (summary: string, head: VerifyResult) =>
  [
    summary,
    '> **Unreviewed errand.** One agent did this with no review; ask for a Build or a Review if it needs one.',
    '## Evidence',
    evidenceTable(head)
  ].join('\n\n')

/**
 * An errand: one agent just does a small thing with the words, with no review rally. A change is verified and then,
 * by answer or by default, opened as a ChangeRequest marked unreviewed, handed to Build for a full review, or
 * discarded. A Run that changed nothing ends with the agent's summary; an errand that is really a feature ends by
 * offering Build with the same words.
 */
export default defineLoop({
  id: 'errand',
  version: '2.2.1',
  intent: {
    goal: 'Do the small change it was asked for and report how it ended.',
    doneWhen: [
      "The Output's `status` is one of `done`, `blocked`, `too_big`, `opened`, `handed_to_build` and `discarded`, and its `summary` says what the Errand did.",
      'When `status` is `opened`, the Output has `changeRequest`.'
    ]
  },
  title: 'Errand',
  description: 'One agent does a small change with no review rally, then opens it as an unreviewed ChangeRequest.',
  input: Input,
  output: Output,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  offers: [{ id: 'build', title: 'Build it with a full review', loop: 'build' }],
  capabilities: ['agent_work', 'verify', 'change_request', 'write_back', 'ask'],
  calls: () => [build],
  run: input =>
    Effect.gen(function* () {
      yield* taskBased(input)

      const errand = yield* done({ words: input.words })

      if (errand._tag === 'TooBig') return { status: 'too_big' as const, summary: errand.summary }

      if (errand._tag === 'Blocked') return { status: 'blocked' as const, summary: errand.summary }

      if (!errand.changed) return { status: 'done' as const, summary: errand.summary }

      const head = yield* verify('verify', { suggested: errand.checks ?? [] })
      const choice = yield* chosen(errand.summary, head)

      switch (choice) {
        case 'discard':
          return { status: 'discarded' as const, summary: errand.summary }
        case 'hand_to_build': {
          const built = yield* call('build', build, {
            words: input.words,
            revision: head.revision,
            ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
            ...(input.branch === undefined ? undefined : { branch: input.branch })
          })

          if (isNothingToDo(built))
            return {
              status: 'done' as const,
              summary: built.summary,
              ...(built.changeRequest === undefined ? undefined : { changeRequest: built.changeRequest })
            }

          return { status: 'handed_to_build' as const, summary: errand.summary, changeRequest: built.changeRequest }
        }

        case 'open_cr': {
          const { changeRequest } = yield* opened({
            title: errand.title ?? input.words.slice(0, 120),
            body: unreviewedBody(errand.summary, head)
          })

          return { status: 'opened' as const, summary: errand.summary, changeRequest }
        }
      }
    })
})
