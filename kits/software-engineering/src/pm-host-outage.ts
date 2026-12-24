import { action, type ActionSubjectType, type RecordedEvent, retryRun } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pmAnswerOf, pmAsk } from './pm-ask'

/** A Step or program of a Run failed for a cause on its Runner's own host, as that Runner reported it. */
export const runHostFailedEvent = 'run.host_failed'

/** What each host cause a Runner reports is, as a person reads it after "its". */
const causes: ReadonlyMap<string, string> = new Map([
  ['disk_full', 'disk is full'],
  ['docker', 'docker daemon is unavailable'],
  ['sandbox', 'sandbox is unavailable'],
  ['credentials', 'Harness login was refused']
])

/** How close together host failures of one Runner and cause fall to be asked about as one outage. */
export const hostOutageWindowMillis = 30 * 60 * 1000

export const hostFixed = 'The host is fixed: retry them'

export const leaveFailed = 'Leave them failed'

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

const integer = flow(Schema.decodeUnknownOption(Schema.Int), Option.getOrUndefined)

export type HostFailure = {
  readonly runId: string
  readonly attempt: number
  readonly hostCause: string
  readonly cause: string
  readonly missionId?: string
  readonly runnerId?: string
  readonly runner?: string
  /** Some Workspace member may not read the Run, so a PM, whose Runs the Workspace reads, names it nowhere. */
  readonly restricted: boolean
}

/** The failure on its Runner's host a `run.failed` or `run.host_failed` Event reports, if it reports one. */
export const hostFailureOf = (event: RecordedEvent): HostFailure | undefined => {
  const data = event.data
  const runId = text(data.runId)
  const hostCause = text(data.hostCause) ?? ''
  const cause = causes.get(hostCause)

  if (runId === undefined || cause === undefined) return undefined

  const missionId = text(data.missionId)
  const runnerId = text(data.runnerId)
  const runner = text(data.runnerName) ?? runnerId

  return {
    runId,
    attempt: integer(data.attempt) ?? 1,
    hostCause,
    cause,
    ...(missionId === undefined ? undefined : { missionId }),
    ...(runnerId === undefined ? undefined : { runnerId }),
    ...(runner === undefined ? undefined : { runner }),
    restricted: data.restricted === true
  }
}

const onRunner = (failure: HostFailure) =>
  failure.runner === undefined ? 'on its Runner' : `on Runner ${failure.runner}`

/**
 * Journals that the Run, which failed on its Runner's host, is not retried: a retry fails the same way. A restricted
 * Run is not retried either, and named nowhere.
 */
export const recordHostFailure = (failure: HostFailure, at: string) =>
  failure.restricted
    ? Effect.void
    : action(`not_retried:${failure.runId}:${failure.attempt}`, {
        v: 1,
        at,
        kind: 'not_retried',
        subject: { type: 'run', id: failure.runId },
        reason: `Not retried: it failed ${onRunner(failure)}, whose ${failure.cause}, until a person fixes it`
      })

type Failed = { readonly runId: string; readonly attempt: number; readonly missionId: string }

/**
 * Host failures of one Runner and cause, each within the window of the one before: an outage. Once asked about, it
 * takes no more failures; a later one starts the next outage.
 */
type Outage = {
  /** The sequence of the Event of its first failure, which names it. */
  readonly id: string
  readonly runner: string
  readonly cause: string
  readonly failed: Map<string, Failed>
  lastAt: number
  asked?: { readonly questionId: string; readonly failed: readonly Failed[] }
  settled?: true
}

const listed = (failed: readonly Failed[]) => failed.map(({ runId }) => runId).join(', ')

/**
 * A PM's watch over Runs of its Missions that failed on a Runner's host. Each outage, two or more Runs that failed on
 * one Runner for one cause, each within the window of the one before, is asked about in one human-only Question naming
 * the Runner, the cause and those Runs, however its Events were read. A Run is asked about, and retried, only while
 * `drives` says the PM drives its Mission. When a person says the host is fixed, each Run it named is retried once, and
 * only from the attempt that failed.
 */
export const hostOutages = (
  subject: { readonly type: ActionSubjectType; readonly id: string },
  drives: (missionId: string) => boolean
) => {
  const outages = new Map<string, Outage[]>()

  /** Takes a failure the PM may name, of a Runner it can tell apart, from `event`; only `ask` asks about it. */
  const failed = (failure: HostFailure, event: RecordedEvent) => {
    const { runId, attempt, runnerId, missionId } = failure

    if (failure.restricted || runnerId === undefined || missionId === undefined || !drives(missionId)) return

    const key = `${runnerId}:${failure.hostCause}`
    const known = outages.get(key) ?? []

    if (known.some(outage => outage.failed.get(runId)?.attempt === attempt)) return

    const at = Date.parse(event.occurredAt)

    const open = known.find(
      outage => outage.asked === undefined && Math.abs(at - outage.lastAt) <= hostOutageWindowMillis
    )

    const outage = open ?? {
      id: String(event.sequence),
      runner: failure.runner ?? runnerId,
      cause: failure.cause,
      failed: new Map<string, Failed>(),
      lastAt: at
    }

    outage.failed.set(runId, { runId, attempt, missionId })
    outage.lastAt = Math.max(outage.lastAt, at)

    // A lone failure the window has passed will never be asked about.
    const kept = known.filter(
      other => other.asked !== undefined || other.failed.size > 1 || at - other.lastAt <= hostOutageWindowMillis
    )

    outages.set(key, open === undefined ? [...kept, outage] : kept)
  }

  /** Asks about each outage not yet asked about whose failures in Missions the PM drives are two or more. */
  const ask = (at: string) =>
    Effect.gen(function* () {
      for (const [key, known] of outages)
        for (const outage of known) {
          if (outage.asked !== undefined) continue

          const failed = [...outage.failed.values()].filter(({ missionId }) => drives(missionId))

          if (failed.length < 2) continue

          const step = `${key}:${outage.id}`

          const opened = yield* pmAsk(`host_outage:${step}`, {
            kind: 'person_approval',
            humanOnly: true,
            prompt:
              `Runner ${outage.runner} failed ${failed.length} Runs on its host: its ${outage.cause}. ` +
              `None was retried, since a retry fails the same way until the host is fixed: ${listed(failed)}. ` +
              'Answer once the host is fixed, and each that is still failed is retried once.',
            options: [
              { value: hostFixed, description: 'Retries once each of these Runs that is still failed.' },
              { value: leaveFailed, description: 'Leaves them failed for a person to restart.' }
            ],
            recommendation: hostFixed,
            reason: 'They failed only on their Runner host, so once it is fixed a single retry should pass.',
            subject
          })

          outage.asked = { questionId: opened.questionId, failed }

          yield* action(`host_asked:${step}`, {
            v: 1,
            at,
            kind: 'asked',
            subject: { type: 'question', id: opened.questionId },
            reason: `Asked a person to fix Runner ${outage.runner}, whose ${outage.cause}, failing ${listed(failed)}`
          })
        }
    })

  /** Retries, once, each Run of a Mission it still drives that the Question `event` settles named, if the host is fixed. */
  const settled = (event: RecordedEvent) =>
    Effect.gen(function* () {
      const at = event.occurredAt

      for (const known of outages.values())
        for (const outage of known) {
          const asked = outage.settled === true ? undefined : outage.asked
          const answer = asked === undefined ? undefined : Option.getOrUndefined(pmAnswerOf(event, asked.questionId))

          if (asked === undefined || answer === undefined) continue
          outage.settled = true

          const fixed = answer.status === 'answered' && answer.by === 'person' && answer.answer === hostFixed

          for (const { runId, attempt, missionId } of asked.failed) {
            if (!drives(missionId)) continue

            const run = { type: 'run' as const, id: runId }

            if (!fixed) {
              yield* action(`host_left:${runId}:${attempt}`, {
                v: 1,
                at,
                kind: 'not_retried',
                subject: run,
                reason: `Not retried: nobody said Runner ${outage.runner}'s host is fixed`
              })

              continue
            }

            const reason = `Retried once after a person fixed Runner ${outage.runner}'s host`

            const retried = yield* retryRun(`retry:${runId}:${attempt}`, runId, reason, { attempt }).pipe(
              Effect.as(true),
              Effect.catchTag('StepFailed', refused =>
                action(`not_retried_after_fix:${runId}:${attempt}`, {
                  v: 1,
                  at,
                  kind: 'not_retried',
                  subject: run,
                  reason: `Not retried: Kitman refused its retry: ${refused.reason}`
                }).pipe(Effect.as(false))
              )
            )

            if (retried)
              yield* action(`retried:${runId}:${attempt}`, { v: 1, at, kind: 'retried', subject: run, reason })
          }
        }
    })

  return { failed, ask, settled }
}
