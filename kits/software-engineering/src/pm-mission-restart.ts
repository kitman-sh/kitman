import { type RecordedEvent, type RunResult, type StepFailed } from '@kitman-sh/sdk/loop'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import { decisionTable } from './decision-table'
import { action } from './pm-action'
import { pmAsk } from './pm-ask'
import { clipped } from './pm-reason'

/** How long the PM waits between looks for a newer version of a Loop that keeps failing. */
const newerVersionCheckMillis = 30 * 60 * 1000

export const startAgain = 'start_again'

export const waitForVersion = 'wait_for_version'

/** An active Mission's Child Run that failed, with no other started in its place. */
export type FailedDriver = {
  readonly runId: string
  /** The Event sequence a new Child Run reads on from. */
  readonly after: number
  readonly cause: string
  /** The ways it, and those before it that read on from the same Event, failed. */
  readonly ways: readonly string[]
}

/** How many Child Runs may fail reading on from the same Event, each in another way, before the PM stops. */
const maxWays = 3

/** When, as an ISO time, the PM looks for a newer version again after a look at `at`. */
export const nextVersionCheck = (at: string) => new Date(Date.parse(at) + newerVersionCheckMillis).toISOString()

/** The time as this Step first ran, as ISO 8601. */
export const versionCheckedAt = (turn: string) =>
  Activity.make({
    name: `version_checked_at/${turn}`,
    success: Schema.String,
    execute: Effect.map(DateTime.now, DateTime.formatIso)
  })

const newerVersionStart = (missionId: string) => `mission:${missionId}:after:`

/**
 * The Step that starts a Mission's Child Run on a newer version. No Event starts it, so it names the cursor it started
 * after, by which a PM that reads its Events again, moved to a new version itself, finds where it belongs among them.
 */
export const newerVersionStep = (missionId: string, cursor: number, version: string) =>
  `${newerVersionStart(missionId)}${cursor}:${version}`

/** The first of the Steps that started the Mission's Child Run on a newer version from the Event `from` until before `to`. */
export const newerVersionStepBetween = (
  steps: readonly (string | undefined)[],
  missionId: string,
  { from, to }: { readonly from: number; readonly to: number }
) => {
  const prefix = newerVersionStart(missionId)

  return steps
    .flatMap(step => {
      const cursor = step?.startsWith(prefix) === true ? Number.parseInt(step.slice(prefix.length), 10) : Number.NaN

      return step !== undefined && cursor >= from && cursor < to ? [{ step, cursor }] : []
    })
    .toSorted((a, b) => a.cursor - b.cursor)[0]?.step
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
const childFailureCause = (result: RunResult | undefined, settled: RecordedEvent['data']) => {
  const failure =
    result?.failure ??
    Option.getOrUndefined(Schema.decodeOption(Failure)(settled).pipe(Option.map(({ failure }) => failure)))

  const summary = oneLine(failure?.summary ?? '').replace(/\.$/u, '')
  const known = failure?.code === undefined ? undefined : causes.get(failure.code)
  const words = [known, summary === '' ? undefined : summary].filter(part => part !== undefined)

  if (words.length > 0) return clipped(words.join(': '))

  return failure?.code === undefined ? 'Kitman recorded no cause' : `it failed with ${failure.code}`
}

/** The way a Child Run failed, the same for two that differ only in the ids and numbers their summaries carry. */
const failureWay = (result: RunResult | undefined, cause: string) => {
  const code = result?.failure?.code

  return code !== undefined && causes.has(code) ? code : cause.replace(/[\da-f]{8,}(?:-[\da-f]+)*|\d+/giu, '#')
}

/**
 * The failure of a Child Run that read on from `after`, as `ways` before it had. `stuck` once one got no further in the
 * same way as before, or too many did. How far it got is unknown when Kitman refused its `result`.
 */
export const failedDriverOf = (
  child: { readonly runId: string; readonly after: number; readonly ways: readonly string[] },
  result: RunResult | undefined,
  settled: RecordedEvent['data']
) => {
  const cause = childFailureCause(result, settled)
  const way = failureWay(result, cause)
  const after = Math.max(child.after, result?.handledThrough ?? child.after)
  const before = after > child.after ? [] : child.ways
  const repeated = result !== undefined && before.includes(way)
  const ways = repeated ? before : [...before, way]

  const driver: FailedDriver = { runId: child.runId, cause, after, ways }

  return { driver, stuck: repeated || ways.length >= maxWays }
}

/**
 * Tells the Mission's person that its PM is not started again and why, with a Question whose answer starts it, journaling
 * `child_given_up`. `key` names its Steps. Returns when that was, and the Question's id unless Kitman refused it.
 */
export const giveUpOnDriver = (
  missionId: string,
  name: string,
  { runId, cause }: FailedDriver,
  why: string,
  key: string
) =>
  Effect.gen(function* () {
    const subject = { type: 'mission' as const, id: missionId }

    const { at } = yield* action(`child_given_up:${key}`, {
      v: 1,
      kind: 'child_given_up',
      subject,
      fact: { kind: 'child_given_up', missionId, runId, detail: clipped(`${why}: ${cause}`) }
    })

    const refusedAs = (reason: string) =>
      Effect.as(
        action(`not_asked:${key}`, {
          v: 1,
          kind: 'not_asked',
          subject,
          fact: { kind: 'child_not_asked', missionId, detail: clipped(reason) }
        }),
        undefined
      )

    const questionId = yield* pmAsk(`ask_child_failed:${key}`, {
      kind: 'person_approval',
      question:
        `Mission ${name} has no running PM: ${why}. The cause: ${cause}. The PM starts it again by itself once a newer ` +
        "version of its Loop is released. Until then, Questions of the Mission's Runs come to a person, and nobody " +
        'retries its failed Runs. Start it again now, or wait?',
      body: [
        decisionTable(
          ['Field', 'Value'],
          [
            ['Mission', name],
            ['Why', why],
            ['Cause', cause]
          ]
        )
      ],
      options: [
        {
          id: waitForVersion,
          label: 'Wait for a new version',
          consequence: 'Leaves the Mission without a PM until a release that may fix it.'
        },
        {
          id: startAgain,
          label: 'Start it again now',
          action: 'Start PM',
          consequence: 'Helps when you removed the cause; otherwise it fails the same way.'
        }
      ],
      recommendation: {
        option: waitForVersion,
        why: 'It got no further, so starting the same version once more most likely fails too.'
      },
      unanswered: { waits: true },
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
