import {
  agentWorkOnce,
  ask,
  call,
  changeRequest,
  ChangeRequestResult,
  defineLoop,
  testsNotRunReasons,
  verify,
  writeBack
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import build, { implementAdaptation, SuggestedCheck } from './build'
import { evidenceTable } from './change-request-body'
import { ChangeRequestSummary } from './text-limits'

const Input = Schema.Struct({
  /** What to just do. */
  words: Schema.String,
  taskId: Schema.optional(Schema.String),
  repoBindingId: Schema.optional(Schema.String),
  /** The base branch; the repository's default branch when left out. */
  branch: Schema.optional(Schema.String)
})

const Done = Schema.Struct({
  /** done: finished; blocked: something stopped it; too_big: it is a feature, not an errand, and nothing changed. */
  status: Schema.Literals(['done', 'blocked', 'too_big']),
  /** What it did or found, or what stopped it, for the person who asked. */
  summary: ChangeRequestSummary,
  /** Whether it changed any file. */
  changed: Schema.Boolean,
  /** The ChangeRequest's title, when it changed files. */
  title: Schema.optional(Schema.String),
  /** Checks to run when the repository has none approved. */
  checks: Schema.optional(Schema.Array(SuggestedCheck))
})

/** How long an errand may take before it is a feature. */
const budget = '1 hour'

const choices = ['Open a ChangeRequest', 'Hand to Build for a full review', 'Discard'] as const

const Output = Schema.Struct({
  status: Schema.Literals(['done', 'blocked', 'too_big', 'opened', 'handed_to_build', 'discarded']),
  summary: Schema.String,
  changeRequest: Schema.optional(ChangeRequestResult)
})

const prompt = (words: string) =>
  [
    `Just do this: ${words}`,
    implementAdaptation,
    'It is an errand: a rename, a bump, regenerated fixtures, an answer to a question. Do it directly, run the tests of what you touch, and commit nothing you were not asked for.',
    'If it turns out to be a feature (several parts, design choices, or more than an hour of work), change nothing and answer too_big with why: a Build will do it with a full review. If something stops you, answer blocked with what.',
    'Answer with a summary for the person who asked, whether you changed files, a ChangeRequest title if you did, and checks to run if the repository has none approved.'
  ].join('\n\n')

/**
 * An errand: one agent just does a small thing with the words, with no review rally. A change is verified and then,
 * by answer or by default, opened as a ChangeRequest marked unreviewed, handed to Build for a full review, or
 * discarded. A Run that changed nothing ends with the agent's summary; an errand that is really a feature ends by
 * offering Build with the same words.
 */
export default defineLoop({
  id: 'errand',
  version: '1.0.0',
  title: 'Errand',
  input: Input,
  output: Output,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  offers: [{ id: 'build', title: 'Build it with a full review', loop: 'build' }],
  capabilities: ['agent_work', 'verify', 'change_request', 'write_back', 'ask'],
  calls: () => [build],
  run: input =>
    Effect.gen(function* () {
      const done = yield* agentWorkOnce('errand', {
        agent: 'implementer',
        skill: 'implement',
        prompt: prompt(input.words),
        output: Done,
        timeout: budget
      }).pipe(
        // Kitman fails a Step that runs past its time budget with this reason.
        Effect.catchIf(
          error => error._tag === 'StepFailed' && error.reason.includes('time budget'),
          () =>
            Effect.succeed({
              status: 'too_big' as const,
              summary: `It took longer than an errand's ${budget}, so it is a feature: Build can do it with a full review.`,
              changed: false
            })
        )
      )

      if (done.status !== 'done' || !done.changed) return { status: done.status, summary: done.summary }

      const head = yield* verify('verify', { suggested: done.checks ?? [] })

      const notRun = testsNotRunReasons(head)
      const trusted = head.passed && notRun.length === 0

      const checksSay = !head.passed
        ? 'The checks fail.'
        : notRun.length === 0
          ? 'The checks pass.'
          : `The checks pass, but verify never ran some tests:\n${notRun.map(item => `- ${item}`).join('\n')}`

      const answer = yield* ask('next', {
        prompt: `${done.summary}\n\n${checksSay}\n\nWhat next?`,
        options: [
          { value: 'Open a ChangeRequest', description: 'Deliver it as it is, unreviewed.' },
          { value: 'Hand to Build for a full review', description: 'Build reviews and verifies it before delivering.' },
          { value: 'Discard', description: 'Drop the change.' }
        ] satisfies { readonly value: (typeof choices)[number]; readonly description: string }[],
        recommended: trusted ? 'Open a ChangeRequest' : 'Hand to Build for a full review',
        recommendationReason: trusted
          ? 'The checks pass, and an errand is small enough to review on the ChangeRequest.'
          : head.passed
            ? 'Verify skipped tests it should have run, so it needs the review a Build gives before anyone merges it.'
            : 'The checks fail, so it needs the fixes and review a Build gives before anyone merges it.',
        default: 'Open a ChangeRequest',
        timeout: '1 hour'
      })

      if (answer === 'Discard') return { status: 'discarded' as const, summary: done.summary }

      if (answer === 'Hand to Build for a full review') {
        const built = yield* call('build', build, {
          words: input.words,
          revision: head.revision,
          ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
          ...(input.branch === undefined ? undefined : { branch: input.branch })
        })

        return { status: 'handed_to_build' as const, summary: done.summary, changeRequest: built.changeRequest }
      }

      const opened = yield* changeRequest('change-request', {
        title: done.title ?? input.words.slice(0, 120),
        body: [
          done.summary,
          '> **Unreviewed errand.** One agent did this with no review; ask for a Build or a Review if it needs one.',
          '## Evidence',
          evidenceTable(head)
        ].join('\n\n')
      })

      yield* writeBack('write-back', { milestone: 'change_request_opened', changeRequestUrl: opened.url })

      return { status: 'opened' as const, summary: done.summary, changeRequest: opened }
    })
})
