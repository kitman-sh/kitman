import { action, type ActionSubjectType, type RecordedEvent, retryRun, startRun } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pmAnswerOf, pmAsk } from './pm-ask'
import { conductorLoop, pmConductorPurpose } from './pm-stalled-work'
import { settledWords, standingOf } from './pm-standing'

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

/** How a Run its Runner's host stopped ended: a partial one completed, so it cannot be retried itself. */
type Ended = 'failed' | 'partial'

export type HostFailure = {
  readonly runId: string
  readonly attempt: number
  readonly ended: Ended
  readonly hostCause: string
  readonly cause: string
  readonly missionId?: string
  readonly taskId?: string
  readonly changeRequestId?: string
  readonly runnerId?: string
  readonly runner?: string
  /** Someone who may read the PM's Run may not read this one, so the PM names it nowhere. */
  readonly restricted: boolean
}

/**
 * The failure on its Runner's host that the data of a `run.failed` or `run.partial` reports, if it reports one. A Child
 * Run's is its parent's, which reports it as its own once it ends.
 */
export const hostFailureOf = (data: RecordedEvent['data'], ended: Ended): HostFailure | undefined => {
  const runId = text(data.runId)
  const hostCause = text(data.hostCause) ?? ''
  const cause = causes.get(hostCause)

  if (runId === undefined || cause === undefined || text(data.parentRunId) !== undefined) return undefined

  const missionId = text(data.missionId)
  const taskId = text(data.taskId)
  const changeRequestId = text(data.changeRequestId)
  const runnerId = text(data.runnerId)
  const runner = text(data.runnerName) ?? runnerId

  return {
    runId,
    attempt: integer(data.attempt) ?? 1,
    ended,
    hostCause,
    cause,
    ...(missionId === undefined ? undefined : { missionId }),
    ...(taskId === undefined ? undefined : { taskId }),
    ...(changeRequestId === undefined ? undefined : { changeRequestId }),
    ...(runnerId === undefined ? undefined : { runnerId }),
    ...(runner === undefined ? undefined : { runner }),
    restricted: data.restricted === true
  }
}

const onRunner = (failure: HostFailure) =>
  failure.runner === undefined ? 'on its Runner' : `on Runner ${failure.runner}`

/**
 * Journals that the Run, which its Runner's host stopped, is not retried: a retry fails the same way. A restricted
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
        reason: `Not retried: it ${failure.ended === 'failed' ? 'failed' : 'ended partial'} ${onRunner(failure)}, whose ${failure.cause}, until a person fixes it`
      })

type Stopped = {
  readonly runId: string
  readonly attempt: number
  readonly ended: Ended
  readonly missionId: string
  readonly taskId: string | undefined
  readonly changeRequestId: string | undefined
  readonly at: string
}

/**
 * Runs one Runner's host stopped for one cause, each within the window of the one before. Once asked about, it takes
 * every later one too until its Question settles: the host is not fixed before then.
 */
type Outage = {
  /** Names it: the Event, or the caught-up Run, of its first failure. */
  readonly id: string
  readonly runner: string
  readonly cause: string
  readonly stopped: Map<string, Stopped>
  lastAt: string
  questionId?: string
  settled?: true
}

const listed = (stopped: readonly Stopped[]) =>
  stopped.map(({ runId, ended }) => (ended === 'partial' ? `${runId} (ended partial)` : runId)).join(', ')

const apart = (one: string, other: string) => Math.abs(Date.parse(one) - Date.parse(other))

/**
 * A PM's watch over Runs of its Missions that a Runner's host stopped. Each outage, two or more Runs stopped on one
 * Runner for one cause, each within the window of the one before, is asked about in one human-only Question naming the
 * Runner, the cause and those Runs, however they were read; a Run stopped the same way while it is open joins it. A Run
 * is asked about, and retried, only while `drives` says the PM drives its Mission. When a person says the host is
 * fixed, each failed Run is retried once, only from the attempt that failed, and each partial one's open ChangeRequest
 * gets one new Conductor.
 */
export const hostOutages = (
  subject: { readonly type: ActionSubjectType; readonly id: string },
  drives: (missionId: string) => boolean
) => {
  const outages = new Map<string, Outage[]>()

  /** Takes a failure the PM may name, of a Runner it can tell apart, as `id`; only `ask` asks about it. */
  const failed = (failure: HostFailure, id: string, at: string) =>
    Effect.gen(function* () {
      const { runId, attempt, ended, runnerId, missionId, taskId, changeRequestId } = failure

      if (failure.restricted || runnerId === undefined || missionId === undefined || !drives(missionId)) return

      const key = `${runnerId}:${failure.hostCause}`
      const known = outages.get(key) ?? []

      if (known.some(outage => (outage.stopped.get(runId)?.attempt ?? 0) >= attempt)) return

      const asked = known.find(outage => outage.questionId !== undefined && outage.settled !== true)

      const open =
        asked ??
        known.find(outage => outage.questionId === undefined && apart(at, outage.lastAt) <= hostOutageWindowMillis)

      const outage = open ?? {
        id,
        runner: failure.runner ?? runnerId,
        cause: failure.cause,
        stopped: new Map<string, Stopped>(),
        lastAt: at
      }

      outage.stopped.set(runId, { runId, attempt, ended, missionId, taskId, changeRequestId, at })

      if (Date.parse(at) > Date.parse(outage.lastAt)) outage.lastAt = at

      // A lone failure the window has passed will never be asked about.
      const kept = known.filter(
        other =>
          other === open ||
          other.questionId !== undefined ||
          other.stopped.size > 1 ||
          apart(at, other.lastAt) <= hostOutageWindowMillis
      )

      outages.set(key, open === undefined ? [...kept, outage] : kept)

      if (asked?.questionId !== undefined)
        yield* action(`host_joined:${runId}:${attempt}`, {
          v: 1,
          at,
          kind: 'asked',
          subject: { type: 'question', id: asked.questionId },
          reason: `Its Question about Runner ${asked.runner}, whose ${asked.cause}, now covers Run ${runId} too`
        })
    })

  /** Asks about each outage not yet asked about that stopped two or more Runs in Missions the PM drives. */
  const ask = Effect.gen(function* () {
    for (const [key, known] of outages)
      for (const outage of known) {
        if (outage.questionId !== undefined) continue

        const stopped = [...outage.stopped.values()].filter(({ missionId }) => drives(missionId))

        if (stopped.length < 2) continue

        const step = `${key}:${outage.id}`

        const opened = yield* pmAsk(`host_outage:${step}`, {
          kind: 'person_approval',
          humanOnly: true,
          prompt:
            `Runner ${outage.runner} failed ${stopped.length} Runs on its host: its ${outage.cause}. ` +
            `None was retried, since a retry fails the same way until the host is fixed: ${listed(stopped)}. ` +
            'Answer once the host is fixed: each that is still failed is retried once, and each that ended partial ' +
            'gets a new Conductor on the ChangeRequest it left open. A Run that fails the same way before you answer ' +
            'is taken up with them.',
          options: [
            { value: hostFixed, description: 'Takes up once each of these Runs that still needs it.' },
            { value: leaveFailed, description: 'Leaves them for a person to restart.' }
          ],
          recommendation: hostFixed,
          reason: 'They failed only on their Runner host, so once it is fixed a single retry should pass.',
          subject
        })

        outage.questionId = opened.questionId

        yield* action(`host_asked:${step}`, {
          v: 1,
          at: outage.lastAt,
          kind: 'asked',
          subject: { type: 'question', id: opened.questionId },
          reason: `Asked a person to fix Runner ${outage.runner}, whose ${outage.cause}, failing ${listed(stopped)}`
        })
      }
  })

  /** Takes up, once, each Run of a Mission it still drives that the outage `event` settles stopped, if the host is fixed. */
  const settled = (event: RecordedEvent) =>
    Effect.gen(function* () {
      for (const known of outages.values())
        for (const outage of known) {
          if (outage.questionId === undefined || outage.settled === true) continue

          const answer = Option.getOrUndefined(pmAnswerOf(event, outage.questionId))

          if (answer === undefined) continue
          outage.settled = true

          const fixed = answer.status === 'answered' && answer.by === 'person' && answer.answer === hostFixed
          const stopped = [...outage.stopped.values()].filter(({ missionId }) => drives(missionId))

          if (fixed) yield* takeUp(stopped, outage.runner, event.occurredAt)
          else
            for (const run of stopped)
              yield* notRetried(
                'host_left',
                run,
                event.occurredAt,
                `nobody said Runner ${outage.runner}'s host is fixed`
              )
        }
    })

  return { failed, ask, settled }
}

const runKey = ({ runId, attempt }: Stopped) => `${runId}:${attempt}`

const notRetried = (step: string, stopped: Stopped, at: string, why: string) =>
  action(`${step}:${runKey(stopped)}`, {
    v: 1,
    at,
    kind: 'not_retried',
    subject: { type: 'run', id: stopped.runId },
    reason: `Not retried: ${why}`
  })

/** Retries the failed Runs, then starts a Conductor for each partial one whose ChangeRequest none of them works on. */
const takeUp = (stopped: readonly Stopped[], runner: string, at: string) =>
  Effect.gen(function* () {
    const takenUp = new Set<string>()

    for (const run of stopped.filter(({ ended }) => ended === 'failed')) {
      const { runId, attempt, changeRequestId } = run
      const reason = `Retried once after a person fixed Runner ${runner}'s host`

      const retried = yield* retryRun(`retry:${runKey(run)}`, runId, reason, { attempt }).pipe(
        Effect.as(true),
        Effect.catchTag('StepFailed', refused =>
          Effect.as(notRetried('not_retried_after_fix', run, at, `Kitman refused its retry: ${refused.reason}`), false)
        )
      )

      if (!retried) continue

      if (changeRequestId !== undefined) takenUp.add(changeRequestId)
      yield* action(`retried:${runKey(run)}`, {
        v: 1,
        at,
        kind: 'retried',
        subject: { type: 'run', id: runId },
        reason
      })
    }

    for (const run of stopped.filter(({ ended }) => ended === 'partial')) {
      const { changeRequestId } = run

      if (changeRequestId === undefined) {
        yield* notRetried(
          'not_retried_after_fix',
          run,
          at,
          'it ended partial and left no open ChangeRequest for a Conductor, so a person starts it again'
        )
        continue
      }

      if (takenUp.has(changeRequestId)) {
        yield* notRetried('not_retried_after_fix', run, at, `ChangeRequest ${changeRequestId} is already taken up`)
        continue
      }

      if (yield* landPartial(run, changeRequestId, runner, at)) takenUp.add(changeRequestId)
    }
  })

/** Starts a Conductor on the ChangeRequest a partial Run left open, unless the work needs none any more. */
const landPartial = (run: Stopped, changeRequestId: string, runner: string, at: string) =>
  Effect.gen(function* () {
    const { runId, attempt, taskId, missionId } = run
    const standing = yield* standingOf(`host_standing:${runKey(run)}`, { runId, attempt, failedAt: run.at, missionId })

    if (!standing.needed && standing.why !== 'before_version') {
      yield* notRetried('not_retried_after_fix', run, at, settledWords(standing) ?? 'it needs nothing')

      return false
    }

    const started = yield* startRun(
      `conductor_host:${runKey(run)}`,
      conductorLoop,
      { changeRequestId, ...(taskId === undefined ? undefined : { taskId }) },
      {
        purpose: pmConductorPurpose,
        idempotencyKey: `pm-host:${runKey(run)}`,
        ...(taskId === undefined ? { missionId } : { taskId })
      }
    ).pipe(
      Effect.map(conductor => conductor.runId),
      Effect.catchTag('StepFailed', refused =>
        Effect.as(
          notRetried('not_retried_after_fix', run, at, `Kitman refused its Conductor: ${refused.reason}`),
          undefined
        )
      )
    )

    if (started === undefined) return false

    yield* action(`conductor_started:${runKey(run)}`, {
      v: 1,
      at,
      kind: 'conductor_started',
      subject: { type: 'run', id: runId },
      reason: `Started Conductor ${started} on ChangeRequest ${changeRequestId} after a person fixed Runner ${runner}'s host`
    })

    return true
  })
