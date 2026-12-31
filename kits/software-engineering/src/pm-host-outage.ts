import { type ActionSubjectType, type RecordedEvent, retryRun, startRun } from '@kitman-sh/sdk/loop'
import type { PmCause } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { decisionTable } from './decision-table'
import { action, refusedCause } from './pm-action'
import { pmAnswerOf, pmAsk } from './pm-ask'
import { clipped } from './pm-reason'
import { conductorLoop, pmConductorPurpose, pmLoops, releaseLoops } from './pm-stalled-work'
import { settledCause, standingOf, taskClosed } from './pm-standing'

type HostCause = Extract<PmCause, { kind: 'host-failed' }>['hostCause']

/** What each host cause a Runner reports is, as a person reads it after "its". */
const causes: Readonly<Record<HostCause, string>> = {
  disk_full: 'disk is full',
  docker: 'docker daemon is unavailable',
  sandbox: 'sandbox is unavailable',
  credentials: 'Harness login was refused'
}

const isHostCause = (cause: string | undefined): cause is HostCause =>
  cause !== undefined && Object.hasOwn(causes, cause)

/** How long a lone host failure waits for another of its Runner and cause before a person is asked about it. */
export const hostOutageWindowMillis = 30 * 60 * 1000

export const hostFixed = 'host_fixed'

export const leaveFailed = 'leave_failed'

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

const integer = flow(Schema.decodeUnknownOption(Schema.Int), Option.getOrUndefined)

/** How a Run its Runner's host stopped ended: a partial one completed, so it cannot be retried itself. */
type Ended = 'failed' | 'partial'

export type HostFailure = {
  /** Names this attempt in the PM's Steps, without the id of a restricted Run. */
  readonly key: string
  readonly runId: string
  readonly attempt: number
  readonly ended: Ended
  readonly hostCause: HostCause
  readonly missionId?: string
  readonly taskId?: string
  readonly changeRequestId?: string
  readonly runnerId?: string
  readonly runner?: string
  /** Someone who may read the PM's Run may not read this one, so the PM shows its id nowhere. */
  readonly restricted: boolean
}

/**
 * The failure on its Runner's host that the data of a `run.failed` or `run.partial` reports, if it reports one. A Child
 * Run's is its parent's, which reports it as its own; a Release's is asked about once its `release.finished` is read.
 * `source`, unique in the PM's Run, is what it was read from.
 */
export const hostFailureOf = (data: RecordedEvent['data'], ended: Ended, source: string): HostFailure | undefined => {
  const runId = text(data.runId)
  const hostCause = text(data.hostCause)

  if (runId === undefined || !isHostCause(hostCause) || text(data.parentRunId) !== undefined) return undefined

  const loop = text(data.loop) ?? ''

  if (releaseLoops.has(loop) || pmLoops.has(loop)) return undefined

  const missionId = text(data.missionId)
  const taskId = text(data.taskId)
  const changeRequestId = text(data.changeRequestId)
  const runnerId = text(data.runnerId)
  const runner = text(data.runnerName) ?? runnerId
  const attempt = integer(data.attempt) ?? 1
  const restricted = data.restricted === true

  return {
    key: restricted ? `unnamed:${source}` : `${runId}:${attempt}`,
    runId,
    attempt,
    ended,
    hostCause,
    ...(missionId === undefined ? undefined : { missionId }),
    ...(taskId === undefined ? undefined : { taskId }),
    ...(changeRequestId === undefined ? undefined : { changeRequestId }),
    ...(runnerId === undefined ? undefined : { runnerId }),
    ...(runner === undefined ? undefined : { runner }),
    restricted
  }
}

type About = {
  readonly runId: string
  readonly missionId: string
  readonly taskId?: string | undefined
  readonly restricted: boolean
}

/** What a fact about the Run names: only its Mission for a restricted one. */
const namedIn = ({ runId, missionId, taskId, restricted }: About) =>
  restricted ? { missionId } : { runId, ...(taskId === undefined ? undefined : { taskId }) }

/**
 * Whether the stopped Run's Task is Done or canceled, so it needs nothing, which it then journals. `dealtWith` names
 * the Steps the PM may have dealt with the Run by already, also on an earlier Loop version: then it is not closed.
 */
const recordedAsClosed = (
  step: string,
  run: Omit<Stopped, 'taskId' | 'changeRequestId' | 'source'> & Pick<About, 'taskId'>,
  at: string,
  dealtWith: Pick<Parameters<typeof standingOf>[1], 'askedAs' | 'actedAs'>
) =>
  Effect.gen(function* () {
    const standing = yield* standingOf(step, {
      runId: run.runId,
      attempt: run.attempt,
      failedAt: run.at,
      missionId: run.missionId,
      ...dealtWith
    })

    if (!taskClosed(standing)) return false

    yield* action(`not_needed_host:${run.key}`, {
      v: 1,
      at,
      kind: 'not_needed',
      subject: subjectOf(run),
      fact: { kind: 'not_needed', ...namedIn(run), cause: settledCause(standing) }
    })

    return true
  })

/**
 * Journals that the Mission's Run, which its Runner's host stopped, is not retried, as a retry fails the same way, or
 * needs nothing, as its Task is Done or canceled.
 */
export const recordHostFailure = (missionId: string, failure: HostFailure, at: string) =>
  Effect.gen(function* () {
    const notRetriedStep = `not_retried:${failure.key}`
    const run = { ...failure, missionId, at }

    if (yield* recordedAsClosed(`standing_host:${failure.key}`, run, at, { actedAs: [notRetriedStep] })) return

    yield* action(notRetriedStep, {
      v: 1,
      at,
      kind: 'not_retried',
      subject: subjectOf(run),
      fact: {
        kind: 'not_retried',
        ...namedIn(run),
        cause: {
          kind: 'host-failed',
          hostCause: failure.hostCause,
          ...(failure.runnerId === undefined ? undefined : { runnerId: failure.runnerId })
        }
      }
    })
  })

/** What an action about the Run is on: its Mission for a restricted one. */
const subjectOf = ({
  runId,
  missionId,
  restricted
}: About): { readonly type: ActionSubjectType; readonly id: string } =>
  restricted ? { type: 'mission', id: missionId } : { type: 'run', id: runId }

type Stopped = {
  readonly key: string
  readonly restricted: boolean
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

type Host = { readonly runnerId: string; readonly hostCause: HostCause }

/** One Runner failing Runs for one cause. While its Question is open, the host counts as not fixed. */
type Outage = {
  readonly runner: string
  readonly host: Host
  /** The attempt last taken in of each Run. */
  readonly seen: Map<string, number>
  /** Not named by a Question yet. */
  waiting: readonly Stopped[]
  /** How often it was due to be asked about, which names the Steps that read whether its Runs' Tasks are closed. */
  timesDue: number
  open?: { readonly questionId: string; readonly stopped: Stopped[] }
  /** Named by a settled Question whose answer is not applied yet, as the PM does not drive their Mission now. */
  answered: readonly Answered[]
}

type Answered = { readonly run: Stopped; readonly fixed: boolean; readonly at: string }

/** How many of the Runs are restricted, by Mission. */
const unnamedRuns = (stopped: readonly Stopped[]) => {
  const counts = new Map<string, number>()

  for (const { restricted, missionId } of stopped)
    if (restricted) counts.set(missionId, (counts.get(missionId) ?? 0) + 1)

  return Array.from(counts, ([missionId, count]) => ({ missionId, count }))
}

/** The Runs as a person reads them: restricted ones counted by Mission, never by id. */
const listed = (stopped: readonly Stopped[], named: (run: Stopped) => string = ({ runId }) => runId) =>
  [
    ...stopped.flatMap(run => (run.restricted ? [] : [named(run)])),
    ...unnamedRuns(stopped).map(
      ({ missionId, count }) =>
        `${count} ${count === 1 ? 'Run' : 'Runs'} of Mission ${missionId} that not every reader here may open`
    )
  ].join(', ')

const withEnd = ({ runId, ended }: Stopped) => (ended === 'partial' ? `${runId} (ended partial)` : runId)

/** What the Question says of the partial Runs no Conductor can take up. */
const toStartAgain = (stopped: readonly Stopped[]) => {
  const orphaned = stopped.filter(({ ended, changeRequestId }) => ended === 'partial' && changeRequestId === undefined)

  return orphaned.length === 0
    ? ''
    : ` No open ChangeRequest is left by ${listed(orphaned)}: start that work again yourself.`
}

const earliest = (stopped: readonly Stopped[]) => Math.min(...stopped.map(({ at }) => Date.parse(at)))

/** Whether a person is asked about the Runs at the ISO time `now`: without one, only about two Runs or more. */
const isDue = (stopped: readonly Stopped[], now: string | undefined) =>
  stopped.length >= 2 || (now !== undefined && Date.parse(now) >= earliest(stopped) + hostOutageWindowMillis)

/**
 * A PM's watch over Runs of its Missions that a Runner's host stopped. It asks one human-only Question per Runner and
 * cause: once two Runs stopped, or once the window passed after a lone one. Runs stopped the same way while it is open
 * join it. One whose Task is Done or canceled by then is journaled, and neither asked about nor joined. `standing` says
 * whether the PM drives a Mission: the Runs of one it does not drive now, and a person's answer about them, wait until it
 * does.
 */
export const hostOutages = (
  subject: { readonly type: ActionSubjectType; readonly id: string },
  standing: (missionId: string) => 'driven' | 'paused' | undefined
) => {
  const outages = new Map<string, Outage>()

  const isDriven = ({ missionId }: Stopped) => standing(missionId) === 'driven'

  /** The Runs of `outage` a Question may name now; none while one is open. */
  const askable = (outage: Outage) => (outage.open === undefined ? outage.waiting.filter(isDriven) : [])

  /** Takes in a failure of a Runner it can tell apart; only `ask` asks about it. */
  const failed = (failure: HostFailure, source: string, at: string) =>
    Effect.gen(function* () {
      const { key: runKey, restricted, runId, attempt, ended, runnerId, missionId, taskId, changeRequestId } = failure

      if (runnerId === undefined || missionId === undefined) return

      if (standing(missionId) === undefined) return

      const key = `${runnerId}:${failure.hostCause}`

      const outage = outages.get(key) ?? {
        runner: failure.runner ?? runnerId,
        host: { runnerId, hostCause: failure.hostCause },
        seen: new Map<string, number>(),
        waiting: [],
        timesDue: 0,
        answered: []
      }

      outages.set(key, outage)

      if ((outage.seen.get(runId) ?? 0) >= attempt) return
      outage.seen.set(runId, attempt)

      const stopped = {
        key: runKey,
        restricted,
        runId,
        attempt,
        ended,
        missionId,
        taskId,
        changeRequestId,
        source,
        at
      }

      if (outage.open === undefined || !isDriven(stopped)) {
        outage.waiting = [...outage.waiting, stopped]

        return
      }

      const joinedStep = `host_joined:${runKey}`

      if (yield* recordedAsClosed(`host_joining:${runKey}`, stopped, at, { actedAs: [joinedStep] })) return

      outage.open.stopped.push(stopped)

      yield* action(joinedStep, {
        v: 1,
        at,
        kind: 'asked',
        subject: { type: 'question', id: outage.open.questionId },
        fact: { kind: 'host_joined', questionId: outage.open.questionId, ...outage.host, ...namedIn(stopped) }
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

  /** Asks about each outage that is due at the ISO time `now`, once the Runs whose Task is closed are left out. */
  const ask = (now?: string) =>
    Effect.gen(function* () {
      for (const [key, outage] of outages) {
        const waiting = askable(outage)
        const [first] = waiting

        if (first === undefined || !isDue(waiting, now)) continue

        const step = `${key}:${first.source}`
        const at = now ?? first.at

        outage.timesDue += 1

        const closed = yield* Effect.filter(waiting, run =>
          recordedAsClosed(`host_asking:${run.key}:${outage.timesDue}`, run, at, {
            askedAs: `host_outage:${step}`,
            actedAs: [`host_asked:${step}`]
          })
        )

        const stopped = waiting.filter(run => !closed.includes(run))

        outage.waiting = outage.waiting.filter(run => !closed.includes(run))

        if (!isDue(stopped, now)) continue

        const about = {
          ...outage.host,
          runIds: stopped.flatMap(run => (run.restricted ? [] : [run.runId])),
          unnamedRuns: unnamedRuns(stopped)
        }

        const holds = [
          ...new Set(stopped.flatMap(run => (run.restricted || run.taskId === undefined ? [] : [run.taskId])))
        ]

        const orphaned = stopped.filter(
          ({ ended, changeRequestId }) => ended === 'partial' && changeRequestId === undefined
        )

        const asked = yield* pmAsk(`host_outage:${step}`, {
          kind: 'person_approval',
          humanOnly: true,
          question:
            `Runner ${outage.runner} failed ${stopped.length === 1 ? 'a Run' : `${stopped.length} Runs`} on its host: ` +
            `its ${causes[outage.host.hostCause]}. A retry fails the same way until the host is fixed, so none was made: ` +
            `${listed(stopped, withEnd)}. Answer once the host is fixed: each that is still failed is retried once, and each ` +
            'that ended partial gets a new Conductor on the ChangeRequest it left open. A Run that fails the same ' +
            'way before you answer is taken up with them.' +
            toStartAgain(stopped),
          body: [
            decisionTable(
              ['Field', 'Value'],
              [
                ['Runner', outage.runner],
                ['Cause', causes[outage.host.hostCause]],
                ['Runs affected', listed(stopped, withEnd)],
                ...(orphaned.length === 0 ? [] : [['No open ChangeRequest', listed(orphaned)]])
              ]
            )
          ],
          options: [
            {
              id: hostFixed,
              label: 'The host is fixed: retry them',
              action: 'Retry Runs',
              consequence: 'Takes up once each of these Runs that still needs it.'
            },
            {
              id: leaveFailed,
              label: 'Leave them failed',
              consequence: 'Leaves them for a person to restart.'
            }
          ],
          recommendation: {
            option: hostFixed,
            why: 'They failed only on their Runner host, so once it is fixed a single retry should pass.'
          },
          unanswered: { waits: true },
          ...(holds.length === 0 ? undefined : { holds }),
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
                fact: { kind: 'host_asked', ...about, questionId: asked.questionId }
              }
            : {
                v: 1,
                at,
                kind: 'not_asked',
                subject,
                fact: { kind: 'host_not_asked', ...about, detail: clipped(asked.refused) }
              }
        )
      }
    })

  /**
   * Applies each settled Question's answer to the Runs of the Missions the PM drives now: takes them up if the host is
   * fixed. Called whenever the PM starts or goes on driving a Mission, it applies each answer to a Run once.
   */
  const applyAnswers = (now?: string) =>
    Effect.gen(function* () {
      for (const outage of outages.values()) {
        const due = outage.answered.filter(({ run }) => isDriven(run))

        outage.answered = outage.answered.filter(answered => !due.includes(answered))

        for (const { run, fixed, at } of due)
          if (!fixed) yield* notRetried('host_left', run, now ?? at, { kind: 'host-not-fixed', ...outage.host })

        const fixed = due.filter(answered => answered.fixed)
        const [first] = fixed

        if (first !== undefined)
          yield* takeUp(
            fixed.map(({ run }) => run),
            outage,
            now ?? first.at
          )
      }
    })

  /** Once `event` settles an outage's Question, applies its answer. */
  const settled = (event: RecordedEvent) =>
    Effect.gen(function* () {
      for (const outage of outages.values()) {
        const { open } = outage

        if (open === undefined) continue

        const answer = Option.getOrUndefined(pmAnswerOf(event, open.questionId))

        if (answer === undefined) continue

        delete outage.open

        const fixed = answer.status === 'answered' && answer.by === 'person' && answer.answer === hostFixed

        outage.answered = [...outage.answered, ...open.stopped.map(run => ({ run, fixed, at: event.occurredAt }))]
        yield* applyAnswers(event.occurredAt)
      }
    })

  return { failed, due, ask, settled, applyAnswers }
}

const notRetried = (step: string, stopped: Stopped, at: string, cause: PmCause) =>
  action(`${step}:${stopped.key}`, {
    v: 1,
    at,
    kind: 'not_retried',
    subject: subjectOf(stopped),
    fact: { kind: 'not_retried', ...namedIn(stopped), cause }
  })

/** Why a stopped Run needs nothing any more, such as its Task being Done; undefined while it still needs its PM. */
const settledSince = (run: Stopped) =>
  Effect.map(
    standingOf(`host_standing:${run.key}`, {
      runId: run.runId,
      attempt: run.attempt,
      failedAt: run.at,
      missionId: run.missionId
    }),
    standing =>
      standing.needed || standing.why === 'before_version'
        ? undefined
        : settledCause(run.restricted ? { ...standing, byRunId: undefined } : standing)
  )

/** A refusal may name the Run it is about, so a restricted Run's is not told. */
const refusalOf = (run: Stopped, refused: { readonly reason: string }) =>
  refusedCause(run.restricted ? { reason: 'Why is not told, as not every reader here may open the Run' } : refused)

/** Retries the failed Runs, then starts a Conductor for each partial one whose ChangeRequest none of them works on. */
const takeUp = (stopped: readonly Stopped[], { runner, host }: Outage, at: string) =>
  Effect.gen(function* () {
    const takenUp = new Set<string>()
    const fixed: PmCause = { kind: 'host-fixed', ...host }
    const left = (run: Stopped, cause: PmCause) => notRetried('not_retried_after_fix', run, at, cause)

    for (const run of stopped.filter(({ ended }) => ended === 'failed')) {
      const { key, runId, attempt, changeRequestId } = run
      const reason = `Retried once after a person fixed Runner ${runner}'s host`
      const needless = yield* settledSince(run)

      if (needless !== undefined) {
        yield* left(run, needless)
        continue
      }

      const retried = yield* retryRun(`retry:${key}`, runId, reason, { attempt }).pipe(
        Effect.as(true),
        Effect.catchTag('StepFailed', refused => Effect.as(left(run, refusalOf(run, refused)), false))
      )

      if (!retried) continue

      if (changeRequestId !== undefined) takenUp.add(changeRequestId)
      yield* action(`retried:${key}`, {
        v: 1,
        at,
        kind: 'retried',
        subject: subjectOf(run),
        fact: { kind: 'retried', ...namedIn(run), cause: fixed }
      })
    }

    for (const run of stopped.filter(({ ended }) => ended === 'partial')) {
      const { changeRequestId } = run

      if (changeRequestId !== undefined && takenUp.has(changeRequestId)) {
        yield* left(run, { kind: 'taken-up' })
        continue
      }

      const needless = yield* settledSince(run)

      if (needless !== undefined) {
        yield* left(run, needless)
        continue
      }

      if (changeRequestId === undefined) {
        yield* left(run, { kind: 'no-change-request' })
        continue
      }

      if (yield* landPartial(run, changeRequestId, fixed, at)) takenUp.add(changeRequestId)
    }
  })

/** Starts a Conductor on the ChangeRequest a partial Run left open; whether it started. */
const landPartial = (run: Stopped, changeRequestId: string, cause: PmCause, at: string) =>
  Effect.gen(function* () {
    const { key, runId, attempt, taskId, missionId } = run

    const started = yield* startRun(
      `conductor_host:${key}`,
      conductorLoop,
      { changeRequestId, ...(taskId === undefined ? undefined : { taskId }) },
      {
        purpose: pmConductorPurpose,
        idempotencyKey: `pm-host:${runId}:${attempt}`,
        ...(taskId === undefined ? { missionId } : { taskId })
      }
    ).pipe(
      Effect.map(conductor => conductor.runId),
      Effect.catchTag('StepFailed', refused =>
        (refused.code === 'task_run_unsettled'
          ? action(`not_needed_host:${key}`, {
              v: 1,
              at,
              kind: 'not_needed',
              subject: subjectOf(run),
              fact: { kind: 'not_needed', ...namedIn(run), cause: { kind: 'superseded' } }
            })
          : notRetried('not_retried_after_fix', run, at, refusalOf(run, refused))
        ).pipe(Effect.as(undefined))
      )
    )

    if (started === undefined) return false

    yield* action(`conductor_started:${key}`, {
      v: 1,
      at,
      kind: 'conductor_started',
      subject: subjectOf(run),
      fact: {
        kind: 'run_started',
        ...(run.restricted
          ? { missionId }
          : { runId, ...(taskId === undefined ? undefined : { taskId }), startedRunId: started, changeRequestId }),
        loop: conductorLoop.id,
        cause
      }
    })

    return true
  })
