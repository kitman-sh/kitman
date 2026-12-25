import { action, type ActionSubjectType, type RecordedEvent, retryRun, startRun } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pmAnswerOf, pmAsk } from './pm-ask'
import { conductorLoop, pmConductorPurpose, pmLoops, releaseLoops } from './pm-stalled-work'
import { settledWords, standingOf } from './pm-standing'

/** What each host cause a Runner reports is, as a person reads it after "its". */
const causes: ReadonlyMap<string, string> = new Map([
  ['disk_full', 'disk is full'],
  ['docker', 'docker daemon is unavailable'],
  ['sandbox', 'sandbox is unavailable'],
  ['credentials', 'Harness login was refused']
])

/** How long a lone host failure waits for another of its Runner and cause before a person is asked about it. */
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
 * Run's is its parent's, which reports it as its own; a Release's is asked about once its `release.finished` is read.
 */
export const hostFailureOf = (data: RecordedEvent['data'], ended: Ended): HostFailure | undefined => {
  const runId = text(data.runId)
  const hostCause = text(data.hostCause) ?? ''
  const cause = causes.get(hostCause)

  if (runId === undefined || cause === undefined || text(data.parentRunId) !== undefined) return undefined

  const loop = text(data.loop) ?? ''

  if (releaseLoops.has(loop) || pmLoops.has(loop)) return undefined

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
  /** The Event, or the caught-up Run, it was read from. */
  readonly source: string
  readonly at: string
}

/** One Runner failing Runs for one cause. While its Question is open, the host counts as not fixed. */
type Outage = {
  readonly runner: string
  readonly cause: string
  /** The attempt last taken in of each Run. */
  readonly seen: Map<string, number>
  /** Not named by a Question yet. */
  waiting: readonly Stopped[]
  open?: { readonly questionId: string; readonly stopped: Stopped[] }
}

const listed = (stopped: readonly Stopped[]) =>
  stopped.map(({ runId, ended }) => (ended === 'partial' ? `${runId} (ended partial)` : runId)).join(', ')

const earliest = (stopped: readonly Stopped[]) => Math.min(...stopped.map(({ at }) => Date.parse(at)))

/**
 * A PM's watch over Runs of its Missions that a Runner's host stopped. It asks one human-only Question per Runner and
 * cause: once two Runs stopped, or once the window passed after a lone one. Runs stopped the same way while it is open
 * join it. `standing` says whether the PM drives a Mission: a paused one's Runs wait until it resumes.
 */
export const hostOutages = (
  subject: { readonly type: ActionSubjectType; readonly id: string },
  standing: (missionId: string) => 'driven' | 'paused' | undefined
) => {
  const outages = new Map<string, Outage>()

  const isDriven = ({ missionId }: Stopped) => standing(missionId) === 'driven'

  /** The Runs of `outage` a Question may name now; none while one is open. */
  const askable = (outage: Outage) => (outage.open === undefined ? outage.waiting.filter(isDriven) : [])

  /** Takes in a failure the PM may name, of a Runner it can tell apart; only `ask` asks about it. */
  const failed = (failure: HostFailure, source: string, at: string) =>
    Effect.gen(function* () {
      const { runId, attempt, ended, runnerId, missionId, taskId, changeRequestId } = failure

      if (failure.restricted || runnerId === undefined || missionId === undefined) return

      if (standing(missionId) === undefined) return

      const key = `${runnerId}:${failure.hostCause}`

      const outage = outages.get(key) ?? {
        runner: failure.runner ?? runnerId,
        cause: failure.cause,
        seen: new Map<string, number>(),
        waiting: []
      }

      outages.set(key, outage)

      if ((outage.seen.get(runId) ?? 0) >= attempt) return
      outage.seen.set(runId, attempt)

      const stopped = { runId, attempt, ended, missionId, taskId, changeRequestId, source, at }

      if (outage.open === undefined || !isDriven(stopped)) {
        outage.waiting = [...outage.waiting, stopped]

        return
      }

      outage.open.stopped.push(stopped)

      yield* action(`host_joined:${runId}:${attempt}`, {
        v: 1,
        at,
        kind: 'asked',
        subject: { type: 'question', id: outage.open.questionId },
        reason: `Its Question about Runner ${outage.runner}, whose ${outage.cause}, now covers Run ${runId} too`
      })
    })

  /** When, as an ISO time, the window of the first lone failure passes, so a wait on Events ends to ask about it. */
  const due = () => {
    const ends = [...outages.values()].flatMap(outage => {
      const stopped = askable(outage)

      return stopped.length === 0 ? [] : [earliest(stopped) + hostOutageWindowMillis]
    })

    return ends.length === 0 ? undefined : new Date(Math.min(...ends)).toISOString()
  }

  /** Asks about each outage that is due at the ISO time `now`: without one, only about two Runs or more. */
  const ask = (now?: string) =>
    Effect.gen(function* () {
      for (const [key, outage] of outages) {
        const stopped = askable(outage)
        const [first] = stopped

        if (first === undefined) continue

        const passed = now !== undefined && Date.parse(now) >= earliest(stopped) + hostOutageWindowMillis

        if (stopped.length < 2 && !passed) continue

        const step = `${key}:${first.source}`
        const at = now ?? first.at
        const what = `Runner ${outage.runner}, whose ${outage.cause}, failing ${listed(stopped)}`

        const asked = yield* pmAsk(`host_outage:${step}`, {
          kind: 'person_approval',
          humanOnly: true,
          prompt:
            `Runner ${outage.runner} failed ${stopped.length === 1 ? 'a Run' : `${stopped.length} Runs`} on its host: ` +
            `its ${outage.cause}. A retry fails the same way until the host is fixed, so none was made: ` +
            `${listed(stopped)}. Answer once the host is fixed: each that is still failed is retried once, and each ` +
            'that ended partial gets a new Conductor on the ChangeRequest it left open. A Run that fails the same ' +
            'way before you answer is taken up with them.',
          options: [
            { value: hostFixed, description: 'Takes up once each of these Runs that still needs it.' },
            { value: leaveFailed, description: 'Leaves them for a person to restart.' }
          ],
          recommendation: hostFixed,
          reason: 'They failed only on their Runner host, so once it is fixed a single retry should pass.',
          subject
        }).pipe(
          Effect.map(({ questionId }) => ({ questionId })),
          Effect.catchTags({
            StepFailed: ({ reason }) => Effect.succeed({ refused: reason }),
            PmQuestionRefused: ({ message }) => Effect.succeed({ refused: message })
          })
        )

        outage.waiting = outage.waiting.filter(run => !stopped.includes(run))

        if ('questionId' in asked) outage.open = { questionId: asked.questionId, stopped: [...stopped] }

        yield* action(
          `host_asked:${step}`,
          'questionId' in asked
            ? {
                v: 1,
                at,
                kind: 'asked',
                subject: { type: 'question', id: asked.questionId },
                reason: `Asked a person to fix ${what}`
              }
            : {
                v: 1,
                at,
                kind: 'not_asked',
                subject,
                reason: `Not asked: Kitman refused its Question about ${what}: ${asked.refused}`
              }
        )
      }
    })

  /** Once `event` settles an outage's Question, takes up its Runs if the host is fixed; a paused Mission's wait on. */
  const settled = (event: RecordedEvent) =>
    Effect.gen(function* () {
      for (const outage of outages.values()) {
        const { open } = outage

        if (open === undefined) continue

        const answer = Option.getOrUndefined(pmAnswerOf(event, open.questionId))

        if (answer === undefined) continue

        delete outage.open
        outage.waiting = [...outage.waiting, ...open.stopped.filter(run => standing(run.missionId) === 'paused')]

        const stopped = open.stopped.filter(isDriven)

        if (answer.status === 'answered' && answer.by === 'person' && answer.answer === hostFixed)
          yield* takeUp(stopped, outage.runner, event.occurredAt)
        else
          for (const run of stopped)
            yield* notRetried('host_left', run, event.occurredAt, `nobody said Runner ${outage.runner}'s host is fixed`)
      }
    })

  return { failed, due, ask, settled }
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

/** Why a stopped Run needs nothing any more, such as its Task being Done; undefined while it still needs its PM. */
const settledSince = (run: Stopped) =>
  Effect.map(
    standingOf(`host_standing:${runKey(run)}`, {
      runId: run.runId,
      attempt: run.attempt,
      failedAt: run.at,
      missionId: run.missionId
    }),
    standing =>
      standing.needed || standing.why === 'before_version' ? undefined : (settledWords(standing) ?? 'it needs nothing')
  )

/** Retries the failed Runs, then starts a Conductor for each partial one whose ChangeRequest none of them works on. */
const takeUp = (stopped: readonly Stopped[], runner: string, at: string) =>
  Effect.gen(function* () {
    const takenUp = new Set<string>()
    const left = (run: Stopped, why: string) => notRetried('not_retried_after_fix', run, at, why)

    for (const run of stopped.filter(({ ended }) => ended === 'failed')) {
      const { runId, attempt, changeRequestId } = run
      const reason = `Retried once after a person fixed Runner ${runner}'s host`
      const needless = yield* settledSince(run)

      if (needless !== undefined) {
        yield* left(run, needless)
        continue
      }

      const retried = yield* retryRun(`retry:${runKey(run)}`, runId, reason, { attempt }).pipe(
        Effect.as(true),
        Effect.catchTag('StepFailed', refused =>
          Effect.as(left(run, `Kitman refused its retry: ${refused.reason}`), false)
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
        yield* left(run, 'it ended partial and left no open ChangeRequest for a Conductor, so a person starts it again')
        continue
      }

      if (takenUp.has(changeRequestId)) {
        yield* left(run, `ChangeRequest ${changeRequestId} is already taken up`)
        continue
      }

      const needless = yield* settledSince(run)

      if (needless !== undefined) {
        yield* left(run, needless)
        continue
      }

      if (yield* landPartial(run, changeRequestId, runner, at)) takenUp.add(changeRequestId)
    }
  })

/** Starts a Conductor on the ChangeRequest a partial Run left open; whether it started. */
const landPartial = (run: Stopped, changeRequestId: string, runner: string, at: string) =>
  Effect.gen(function* () {
    const { runId, taskId, missionId } = run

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
