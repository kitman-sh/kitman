import { action, type RecordedEvent, type RunResult, type StepFailed } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pmAsk } from './pm-ask'
import { clipped } from './pm-reason'

/** How long the PM waits, with no Event to wake it, between looks for a newer version of a Loop that keeps failing. */
export const newerVersionCheckMillis = 30 * 60 * 1000

export const startAgain = 'Start it again now'

export const waitForVersion = 'Wait for a new version'

/** An active Mission's Child Run that failed, with no other started in its place. */
export type FailedDriver = {
  readonly runId: string
  /** The Event sequence a new Child Run reads on from. */
  readonly after: number
  readonly cause: string
}

/** What a Child Run ending so says in a sentence, by failure code; its own summary says the rest. */
const causes: ReadonlyMap<string, string> = new Map([
  ['RunnerStopped', 'its Runner stopped responding'],
  ['RunnerUpdated', 'its Runner was updated while it ran']
])

const Failure = Schema.Struct({
  failure: Schema.optionalKey(
    Schema.Struct({ code: Schema.optionalKey(Schema.String), summary: Schema.optionalKey(Schema.String) })
  )
})

const oneLine = (summary: string) => summary.replace(/\s+/gu, ' ').trim()

/** Why the settled Child Run failed, in plain words, from what `runResult` says of it, else from its `run.settled`. */
export const childFailureCause = (result: RunResult | undefined, settled: RecordedEvent['data']) => {
  const failure =
    result?.failure ??
    Option.getOrUndefined(Schema.decodeOption(Failure)(settled).pipe(Option.map(({ failure }) => failure)))

  const summary = oneLine(failure?.summary ?? '').replace(/\.$/u, '')
  const known = failure?.code === undefined ? undefined : causes.get(failure.code)
  const words = [known, summary === '' ? undefined : summary].filter(part => part !== undefined)

  if (words.length > 0) return clipped(words.join(': '))

  return failure?.code === undefined ? 'Kitman recorded no cause' : `it failed with ${failure.code}`
}

/**
 * Tells the Mission's person that its PM is not started again and why, with a Question whose answer starts it, journaling
 * `child_given_up`. Returns when that was, and the Question's id unless Kitman refused it.
 */
export const giveUpOnDriver = (missionId: string, name: string, { runId, cause }: FailedDriver, why: string) =>
  Effect.gen(function* () {
    const subject = { type: 'mission' as const, id: missionId }

    const { at } = yield* action(`child_given_up:${runId}`, {
      v: 1,
      kind: 'child_given_up',
      subject,
      reason: clipped(`Not started again until a newer version of its Loop is released: ${why}: ${cause}`)
    })

    const refusedAs = (reason: string) =>
      Effect.as(
        action(`not_asked:${runId}`, {
          v: 1,
          kind: 'not_asked',
          subject,
          reason: clipped(`Not asked: Kitman refused its Question about Mission ${name} having no PM: ${reason}`)
        }),
        undefined
      )

    const questionId = yield* pmAsk(`ask_child_failed:${runId}`, {
      kind: 'person_approval',
      prompt:
        `Mission ${name} has no running PM: ${why}. The cause: ${cause}. The PM starts it again by itself once a newer ` +
        "version of its Loop is released. Until then, Questions of the Mission's Runs come to a person, and nobody " +
        'retries its failed Runs. Start it again now, or wait?',
      options: [
        { value: waitForVersion, description: 'Leaves the Mission without a PM until a release that may fix it.' },
        { value: startAgain, description: 'Helps when you removed the cause; otherwise it fails the same way.' }
      ],
      recommendation: waitForVersion,
      reason: 'It failed again at the same place, so starting the same version once more most likely fails too.',
      subject
    }).pipe(
      Effect.map(opened => opened.questionId),
      Effect.catchTags({
        StepFailed: ({ reason }: StepFailed) => refusedAs(reason),
        PmQuestionRefused: ({ message }) => refusedAs(message)
      })
    )

    return { at, questionId }
  })
