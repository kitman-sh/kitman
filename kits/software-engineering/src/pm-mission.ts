import {
  action,
  type FailureStanding,
  type ActionSubjectType,
  capabilitiesOf,
  defineLoop,
  type EventsRead,
  type CaughtUpFailure,
  type CaughtUpQuestion,
  getMission,
  handOn,
  missionCatchUp,
  nextEvents,
  passTurn,
  pmAnswer,
  PmAnswerKind,
  type PmQuestionGrounds,
  pmQuestionGrounds,
  pmRunOf,
  parkTask,
  Precedent,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent,
  recoverRun,
  releaseBacklog,
  retryRun,
  startGate,
  startRun,
  type MissionWithPermissions,
  type StepFailed
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact, PmRunEnding } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { applyMove, askAboutDeadline, type AskedDeadlines, followDeadlineAnswer } from './pm-deadline'
import { hostFailureOf, recordHostFailure } from './pm-host-outage'
import { pm } from './agents'
import build from './build'
import land from './land'
import { pmAnswerOf, pmAsk, PmQuestionKind } from './pm-ask'
import { followKitmanBugAnswer, rebuildAfterFix } from './pm-kitman-fault'
import {
  diagnose,
  diagnosisNeededOf,
  type DiagnosisQuestions,
  followDiagnosisAnswer,
  followFailedRebuild,
  followFailedTakeover,
  pmNarrowedPurpose,
  pmTakeoverPurpose
} from './pm-nonconvergence'
import { clipped, Reason, reasonChars } from './pm-reason'
import { grantWords, type Leave, releaseDecisionOf } from './pm-reserved'
import { releaseLanded } from './pm-landed-release'
import {
  answerReleaseQuestion,
  askAboutFailedRelease,
  type FailedRelease,
  type ReleaseQuestion,
  releaseQuestionStep
} from './pm-release-failure'
import { settledWords, standingOf, taskClosed } from './pm-standing'
import { earliest, type ReportCause, reportHealth, type Reporting, standingToReport, startReporting } from './pm-update'
import conductor from './conductor'
import release from './release'
import { stuckLandings } from './pm-stuck-landing'
import {
  conductorLoop,
  pmConductorAgainPurpose,
  pmConductorPurpose,
  pmConductorPurposes,
  pmLoops,
  releaseLoops
} from './pm-stalled-work'

export { DiagnosisNeeded, diagnosisNeededOf } from './pm-nonconvergence'

/** The Events about its Mission a PM's Child Run reads. */
export const missionEventTypes = [
  'mission.status_changed',
  'mission.lead_changed',
  'mission.target_date_changed',
  'mission.vision_changed',
  'mission.completed',
  'mission.gate_ready',
  'mission.deploy_finished',
  'mission.land_merged',
  'milestone.closed',
  'release.finished',
  'task.state_changed',
  'feedback.fixed',
  'run.failed',
  'run.idle',
  'run.partial',
  'run.question_asked',
  questionSettledEvent
] as const

/** The reason the PM recovers an idle Run with; a Run whose record holds it was already recovered once. */
export const recoveryReason = 'The PM recovered this Run: nothing was moving it'

/** Failures only a person resolves, and why: a refused approval, a declined human-only Question, a conflicted branch. */
const personOnly: ReadonlyMap<string, string> = new Map([
  ['ApprovalRefused', ' is for a person to resolve'],
  ['Unapproved', ' is for a person to resolve'],
  ['QuestionRefused', ' is for a person to resolve'],
  // A retry merges the same work onto the same branch again.
  ['BranchConflict', ': its work conflicts with its branch, for a person to settle or rebase']
])

const buildLoop = build.id

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

const integer = flow(Schema.decodeUnknownOption(Schema.Int), Option.getOrUndefined)

const sentenceLimit = 240

/** RetryRunRequest's longest reason. */
const retryReasonLimit = 500

const clamped = (reason: string, limit: number) =>
  reason.length <= limit ? reason : `${reason.slice(0, limit - 1).trimEnd()}…`

/** A failure summary's first sentence, on one line and cut short. */
const firstSentence = (summary: string) => {
  const line = summary.replace(/\s+/gu, ' ').trim()
  const sentence = /^.+?[.!?](?=\s|$)/u.exec(line)?.[0] ?? line

  return clamped(sentence, sentenceLimit)
}

/** The failure a retry acts on, as its action and the retried Run's reason carry it; none when the Event names none. */
const failureOf = (data: RecordedEvent['data']) => {
  const runId = text(data.failedChildRunId)
  const summary = text(data.failureSummary)
  const sentence = summary === undefined || summary.trim() === '' ? undefined : firstSentence(summary)

  if (runId === undefined && sentence === undefined) return undefined

  return {
    ...(runId === undefined ? undefined : { runId }),
    ...(sentence === undefined ? undefined : { summary: sentence })
  }
}

const failureWords = (failure: NonNullable<ReturnType<typeof failureOf>>) =>
  [failure.runId === undefined ? 'It failed' : `Child Run ${failure.runId} failed`, failure.summary]
    .filter(part => part !== undefined)
    .join(': ')

/** The reason a retry gives the retried Run: why it was retried, and the failure it acts on, as a retry takes it. */
export const retryRunReason = (reason: string, data: RecordedEvent['data']) => {
  const failure = failureOf(data)

  return clamped(failure === undefined ? reason : `${reason}. ${failureWords(failure)}`, retryReasonLimit)
}

/** Failures of the infrastructure a Run ran on, not of its work: one more attempt may well succeed. */
const infrastructure: ReadonlySet<string> = new Set([
  'ForgeProviderError',
  'ForgeUnreachable',
  'GitLabDeliveryError',
  'GitHubDeliveryError',
  'RepoMaterializationError',
  'SourceFetchFailed',
  'RunnerStopped',
  'RunnerUpdated',
  'RunnerRpcError',
  'RunnerReplicaError',
  'RunnerReplicaCancellation',
  'RunnerStorageError',
  'HerdrCoreConnectionLost',
  'HerdrCoreRpcError',
  'LiveRpcError',
  'LiveCallError',
  'McpHttpError',
  'KitmanMcpUnreachable',
  'SecretProxyUnavailable',
  'SecretProxyUnreachable',
  'ServicesUnavailable',
  'LoopbackTunnelUnavailable',
  'CheckDockerUnavailable',
  'CheckPostgresUnavailable',
  'CheckStalled',
  'ContainerError',
  'NpmRegistryError',
  'WorkspaceGone'
])

/** The Loops whose failed Run the PM replaces with a new Conductor on its ChangeRequest. */
const landingLoops: ReadonlySet<string> = new Set([conductor.id, 'land'])

type Stalled = {
  readonly missionId: string
  readonly runId: string
  readonly attempt: number
  readonly key: string
  readonly taskId: string | undefined
  readonly changeRequestId: string | undefined
  readonly what: string
  readonly ended: PmRunEnding
  readonly why: string
  readonly at: string
}

const aboutRun = ({ runId, taskId }: { readonly runId: string; readonly taskId?: string | undefined }) => ({
  runId,
  ...(taskId === undefined ? undefined : { taskId })
})

const aboutStalled = (stalled: Stalled) => ({ ...aboutRun(stalled), ended: stalled.ended })

/** The PM's Questions, by Question id, whose answers it carries out on its next turn. */
type Asked = DiagnosisQuestions & { readonly stalled: Map<string, Stalled> }

const stalledSubject = ({ runId, taskId }: Stalled) =>
  taskId === undefined ? { type: 'run' as const, id: runId } : { type: 'task' as const, id: taskId }

/** Leaves the stalled work to the unsettled Run its Task has, for which Kitman refused a new Conductor. */
const leftToUnsettledRun = (step: string, stalled: Stalled, refused: StepFailed) =>
  action(step, {
    v: 1,
    at: stalled.at,
    kind: 'not_needed',
    subject: stalledSubject(stalled),
    fact: { kind: 'not_needed', ...aboutStalled(stalled), cause: refusedCause(refused) }
  })

/**
 * Asks a person how a Run's stalled work goes on, remembering the Question in `asked`, and journals `asked`, or
 * `not_asked` when Kitman refuses. `situation` tells the person what `cause` tells the PM's readers.
 */
const askAboutStalled = (stalled: Stalled, situation: string, cause: PmCause, asked: Asked, recommendation?: string) =>
  Effect.gen(function* () {
    const { runId, taskId, changeRequestId, why, at } = stalled
    const subject = stalledSubject(stalled)
    const ended = stalled.ended.kind

    const opened = yield* pmAsk(`ask_${ended}:${stalled.key}`, {
      kind: 'person_approval',
      prompt: `${stalled.what} ${runId}${taskId === undefined ? '' : ` for Task ${taskId}`} ended ${ended}: ${why}. ${situation}. How should its work go on? Answer "park it", "conductor it", "start it again" or "hand it on", or say what to do.`,
      recommendation:
        recommendation ??
        (taskId === undefined
          ? `Hand it on to diagnosis`
          : `Park it: move its Task to Backlog with a finding${changeRequestId === undefined ? '' : `, leaving ChangeRequest ${changeRequestId} open`}`),
      reason: clipped(`${situation}, so a person decides how its work goes on`),
      subject,
      missionId: stalled.missionId
    }).pipe(
      Effect.tap(question => Effect.sync(() => asked.stalled.set(question.questionId, stalled))),
      Effect.map(({ questionId }) => ({ questionId })),
      Effect.catchTags({
        StepFailed: failed => Effect.succeed({ refused: failed.reason }),
        PmQuestionRefused: failed => Effect.succeed({ refused: failed.message })
      })
    )

    const fact: PmFact =
      'refused' in opened
        ? { kind: 'not_asked', ...aboutStalled(stalled), cause, detail: clipped(opened.refused) }
        : { kind: 'asked', ...aboutStalled(stalled), questionId: opened.questionId, cause }

    yield* action(`asked_${ended}:${stalled.key}`, { v: 1, at, kind: fact.kind, subject, fact })
  })

/** The stopped landings of the Mission, whose Questions join `asked`. */
const landingsAsking = (asked: Asked) =>
  stuckLandings({
    isAsked: taskId =>
      [...asked.stalled.values()].some(stalled => stalled.taskId === taskId) ||
      [...asked.diagnoses.values()].some(({ stuck }) => stuck.needed.taskId === taskId),
    ask: (landing, situation, refused) => askAboutStalled(landing, situation, refusedCause(refused), asked)
  })

/** The PM's hold on the Mission's stopped landings, and the Runs whose landing a later one read with them stands for. */
type Landings = ReturnType<typeof landingsAsking> & { readonly later: Map<string, string> }

/** Whether the PM decides how the Run's work lands: it landed, or built, a Task. */
const landsTask = (loop: string | undefined) => loop === buildLoop || landingLoops.has(loop ?? '')

const stoppedKey = (ended: PmRunEnding['kind'], data: RecordedEvent['data']) =>
  `${ended}:${text(data.runId)}:${integer(data.attempt) ?? 1}`

const stopEventTypes: readonly string[] = ['run.failed', 'run.partial']

/** Notes, of the Runs in `events` that stopped landing one Task, the last not `followed` yet as followed for the others. */
const noteLaterStops = (events: readonly RecordedEvent[], followed: ReadonlySet<string>, later: Landings['later']) => {
  const last = new Map<string, { readonly runId: string; readonly stop: string }>()

  later.clear()

  for (const { type, data, sequence } of events.toReversed()) {
    const ended = type === 'run.partial' ? 'partial' : type === 'run.failed' ? 'failed' : undefined
    const loop = text(data.loop)
    const taskId = text(data.taskId)
    const runId = text(data.runId)

    if (ended === undefined || taskId === undefined || runId === undefined || text(data.parentRunId) !== undefined)
      continue

    // A failed Build is retried or diagnosed, not landed.
    if (ended === 'failed' ? !landingLoops.has(loop ?? '') : !landsTask(loop)) continue

    if (hostFailureOf(data, ended, String(sequence)) !== undefined) continue

    if (ended === 'failed' && followed.has(failureKey(data))) continue

    const stop = stoppedKey(ended, data)
    const latest = last.get(taskId)

    if (latest === undefined) last.set(taskId, { runId, stop })
    else if (latest.stop !== stop) later.set(stop, latest.runId)
  }
}

/** Takes the next move on the Run's stopped landing, or asks as the Loop version before did about a Run that one read. */
const decideLanding = <A, E, R>(
  landings: Landings,
  stalled: Stalled,
  situation: string | undefined,
  before: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const { taskId, ended, runId, attempt } = stalled

    if (taskId === undefined) return yield* Effect.asVoid(before)

    const why = situation === undefined ? stalled.why : clipped(`${stalled.why}. ${situation}`)
    const later = landings.later.get(stoppedKey(ended.kind, { runId, attempt }))

    if (!(yield* landings.follow({ ...stalled, taskId, why }, later))) yield* before
  })

/** Whether the Child Run is the take-over Build a PM of the Mission started, which the PM follows itself. */
const ownTakeover = (name: string, missionId: string, data: RecordedEvent['data']) => {
  const parentRunId = text(data.parentRunId)

  return parentRunId === undefined || text(data.loop) !== buildLoop || text(data.purpose) !== pmTakeoverPurpose
    ? Effect.succeed(false)
    : Effect.map(pmRunOf(name, parentRunId, missionId), parent => parent.pm)
}

/** The stalled Run as its Task's diagnosis takes it; undefined when it works for no Task. */
const stuckOf = ({ missionId, taskId, runId, key, at, why, changeRequestId }: Stalled) =>
  taskId === undefined
    ? undefined
    : { missionId, needed: diagnosisNeededOf({ taskId, runId }), runId, key, at, why, changeRequestId }

/** The attempt up to which the PM retries a Build failing on its infrastructure, before handing its Task on. */
const infrastructureAttempts = 3

/**
 * A failed Run of the Mission, which the PM never leaves unhandled: a Child Run it leaves to its parent; a Release to
 * its `release.finished`; a Build it retries once; a Conductor or Land that failed on its infrastructure it replaces,
 * once, with a new Conductor, and takes the next move on its Task's landing itself when it failed otherwise; any other Run
 * that failed on its infrastructure it retries once; about anything else, it asks a person.
 */
const followFailedRun = (
  missionId: string,
  data: RecordedEvent['data'],
  at: string,
  asked: Asked,
  landings: Landings
) =>
  Effect.gen(function* () {
    const runId = text(data.runId)
    const loop = text(data.loop)

    if (runId === undefined || pmLoops.has(loop ?? '')) return

    const taskId = text(data.taskId)
    const attempt = integer(data.attempt) ?? 1
    const errorClass = text(data.errorClass) ?? 'unknown'
    const childErrorClass = text(data.failedChildErrorClass)
    const step = text(data.step) ?? text(data.stepKind)
    const failure = failureOf(data)

    const ended: PmRunEnding = {
      kind: 'failed',
      errorClass,
      ...(step === undefined ? undefined : { step }),
      ...(childErrorClass === undefined ? undefined : { childErrorClass }),
      ...(failure?.runId === undefined ? undefined : { childRunId: failure.runId }),
      ...(failure?.summary === undefined ? undefined : { summary: failure.summary })
    }

    const where = step ?? 'the Run'

    const why = clipped(
      `${errorClass} in ${where}${childErrorClass === undefined ? '' : ` (its Child Run failed with ${childErrorClass})`}${failure === undefined ? '' : `. ${failureWords(failure)}`}`
    )

    const key = `${runId}:${attempt}`
    const parentRunId = text(data.parentRunId)
    const changeRequestId = text(data.changeRequestId)
    const purpose = text(data.purpose)
    const run = { type: 'run' as const, id: runId }

    if (parentRunId !== undefined && !(yield* ownTakeover(`pm_parent:${key}`, missionId, data)))
      return yield* action(`left_to_parent:${key}`, {
        v: 1,
        at,
        kind: 'left_to_parent',
        subject: run,
        fact: { kind: 'left_to_parent', ...aboutRun({ runId, taskId }), ended, parentRunId }
      })

    if (releaseLoops.has(loop ?? ''))
      return yield* action(`not_followed:${key}`, {
        v: 1,
        at,
        kind: 'not_followed',
        subject: { type: 'release', id: runId },
        reason: clipped(`Left to its release.finished, which asks the lead: ${why}`)
      })

    const standingAskedAs = (name: string, askedAs: string) =>
      standingOf(name, { runId, attempt, failedAt: at, missionId, askedAs })

    const failedStanding = yield* standingAskedAs(`standing:${key}`, `ask_failed:${key}`)

    // A Build's open Question may be its diagnosis's, whose answer the Loop version before never applied.
    const standing =
      loop === buildLoop && failedStanding.why === 'before_version'
        ? yield* standingAskedAs(`standing_diagnosis:${key}`, `ask_diagnosis:${key}`)
        : failedStanding

    if (!standing.needed)
      return yield* action(`not_needed:${key}`, {
        v: 1,
        at,
        kind: 'not_needed',
        subject: run,
        fact: { kind: 'not_needed', ...aboutRun({ runId, taskId }), ended, cause: settledCause(standing) }
      })

    const infraClass = [errorClass, childErrorClass].find(found => found !== undefined && infrastructure.has(found))
    const pmConductor = loop === conductorLoop.id && purpose !== undefined && pmConductorPurposes.has(purpose)
    const what = loop === buildLoop ? 'Build' : loop === conductorLoop.id ? 'Conductor' : `${loop ?? 'unknown'} Run`
    const stalled: Stalled = { missionId, runId, attempt, key, taskId, changeRequestId, what, ended, why, at }

    const ask: Ask = (situation, cause, recommendation) =>
      askAboutStalled(stalled, situation, cause, asked, recommendation)

    const goOn = (...[situation, cause, recommendation]: Parameters<Ask>) =>
      landingLoops.has(loop ?? '')
        ? decideLanding(landings, stalled, situation, ask(situation, cause, recommendation))
        : ask(situation, cause, recommendation)

    if (loop === buildLoop) {
      const stuck = stuckOf(stalled)

      if (stuck !== undefined && purpose === pmNarrowedPurpose) return yield* followFailedRebuild(stuck)

      if (stuck !== undefined && purpose === pmTakeoverPurpose) return yield* followFailedTakeover(stuck)

      return yield* followFailedBuild(data, { stalled, errorClass, infraClass, where, ask }, asked)
    }

    if (purpose === pmConductorAgainPurpose)
      return yield* goOn('The Conductor the PM started after its infrastructure failed has failed too', {
        kind: 'conductor-failed'
      })

    if (infraClass === undefined)
      return yield* goOn(
        pmConductor ? 'The Conductor the PM started for it failed' : `The PM does not retry ${errorClass} on its own`,
        { kind: pmConductor ? 'conductor-failed' : 'not-automatic' }
      )

    const again = `Start it again: ${infraClass} is a failure of its infrastructure, which may well pass on another attempt`

    if (!pmConductor && !landingLoops.has(loop ?? '')) return yield* retryOnce(data, stalled, infraClass, ask)

    if (changeRequestId === undefined)
      return yield* goOn(
        'It failed on its infrastructure, and left no open ChangeRequest for a new Conductor to land',
        { kind: 'no-change-request' },
        again
      )

    const started = yield* startRun(
      `conductor_failed:${key}`,
      conductorLoop,
      { changeRequestId, ...(taskId === undefined ? undefined : { taskId }) },
      {
        purpose: pmConductorAgainPurpose,
        idempotencyKey: `pm-failed:${key}`,
        ...(taskId === undefined ? { missionId } : { taskId })
      }
    ).pipe(
      Effect.map(started => started.runId),
      Effect.catchTag('StepFailed', refused =>
        (refused.code === 'task_run_unsettled'
          ? leftToUnsettledRun(`not_needed:${key}`, stalled, refused)
          : goOn(`Kitman refused a new Conductor for it: ${refused.reason}`, refusedCause(refused), again)
        ).pipe(Effect.as(undefined))
      )
    )

    if (started !== undefined)
      yield* action(`conductor_started:${key}`, {
        v: 1,
        at,
        kind: 'conductor_started',
        subject: stalledSubject(stalled),
        fact: {
          kind: 'run_started',
          ...aboutStalled(stalled),
          startedRunId: started,
          loop: conductorLoop.id,
          changeRequestId,
          cause: { kind: 'infrastructure' }
        }
      })
  })

/** Why stalled work needs nothing of the PM any more. */
const settledCause = ({ why, byRunId }: FailureStanding): PmCause => {
  if (why === undefined) return { kind: 'nothing-needed' }

  switch (why) {
    case 'task_done':
      return { kind: 'task-done' }
    case 'task_canceled':
      return { kind: 'task-canceled' }
    case 'superseded':
      return { kind: 'superseded', ...(byRunId === undefined ? undefined : { byRunId }) }
    case 'before_version':
      return { kind: 'before-version' }
  }
}

const refusedCause = ({ reason }: { readonly reason: string }): PmCause => ({
  kind: 'refused',
  detail: clipped(reason)
})

const refusedAnswerCause = ({
  reason,
  code
}: {
  readonly reason: string
  readonly code?: string | undefined
}): PmCause => ({
  kind: 'refused',
  detail: clipped(reason),
  ...(code === undefined ? undefined : { rule: code })
})

const stepFailedCause = (detail: string): PmCause => ({ kind: 'step-failed', detail: clipped(detail) })

type Ask = (situation: string, cause: PmCause, recommendation?: string) => ReturnType<typeof askAboutStalled>

type FailedRun = {
  readonly stalled: Stalled
  readonly errorClass: string
  /** The failure's class, or its Child Run's, when it is one of the infrastructure's. */
  readonly infraClass: string | undefined
  readonly where: string
  readonly ask: Ask
}

/** Retries a Run once, journaling `retried`; asks a person when a PM Run retried it before or Kitman refuses. */
const retryOnce = (data: RecordedEvent['data'], stalled: Stalled, cause: string, ask: FailedRun['ask']) =>
  Effect.gen(function* () {
    const { runId, key, missionId, at } = stalled
    const retriedBy = text(data.retriedByRunId)

    if (retriedBy !== undefined && (yield* pmRunOf(`pm_run:${key}`, retriedBy, missionId)).pm)
      return yield* ask(`It failed again after the PM retried it`, { kind: 'again' })

    const reason = `Retried once after ${cause} in ${text(data.step) ?? text(data.stepKind) ?? 'the Run'}`
    const failure = failureOf(data)

    const retried = yield* retryRun(`retry:${key}`, runId, retryRunReason(reason, data)).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', refused =>
        ask(
          `Kitman refused its retry: ${refused.reason}`,
          refusedCause(refused),
          `Start it again: ${cause} is a failure of its infrastructure, which may well pass on another attempt`
        ).pipe(Effect.as(false))
      )
    )

    if (retried)
      yield* action(`retried:${key}`, {
        v: 1,
        at,
        kind: 'retried',
        subject: { type: 'run', id: runId },
        fact: { kind: 'retried', ...aboutStalled(stalled), cause: { kind: 'infrastructure' } },
        ...(failure === undefined ? undefined : { failure })
      })
  })

/**
 * A failed Build of the Mission: retried once, unless only a person can resolve why it failed, when it asks one;
 * handed on to diagnosis when a PM Run of the Mission, this one or one before a restart, retried the attempt that
 * failed, unless it failed on its infrastructure again, which is retried up to `infrastructureAttempts`.
 */
const followFailedBuild = (
  data: RecordedEvent['data'],
  { stalled, errorClass, infraClass, where, ask }: FailedRun,
  asked: Asked
) =>
  Effect.gen(function* () {
    const { runId, key, missionId, at, attempt } = stalled
    const retriedBy = text(data.retriedByRunId)
    const run = { type: 'run' as const, id: runId }

    const retriedByPm = retriedBy !== undefined && (yield* pmRunOf(`pm_run:${key}`, retriedBy, missionId)).pm
    const infrastructureAgain = retriedByPm && infraClass !== undefined && attempt < infrastructureAttempts

    if (retriedByPm && !infrastructureAgain) {
      const stuck = stuckOf(stalled)

      if (stuck === undefined) return yield* ask('It failed again after the PM retried it', { kind: 'again' })

      yield* action(`handed_on:${key}`, {
        v: 1,
        at,
        kind: 'handed_on',
        subject: { type: 'task', id: stuck.needed.taskId },
        fact: { kind: 'handed_on', to: 'diagnosis', runId, taskId: stuck.needed.taskId, cause: { kind: 'again' } }
      })

      return yield* diagnose(stuck, asked)
    }

    const forPerson = personOnly.get(errorClass)

    if (forPerson !== undefined) {
      yield* action(`not_retried:${key}`, {
        v: 1,
        at,
        kind: 'not_retried',
        subject: run,
        fact: { kind: 'not_retried', ...aboutStalled(stalled), cause: { kind: 'person-only' } }
      })

      return yield* ask(`The PM does not retry it: ${errorClass}${forPerson}`, { kind: 'person-only' })
    }

    const reason = infrastructureAgain
      ? `Retried again after ${infraClass} in ${where}, a failure of its infrastructure`
      : `Retried once after ${errorClass} in ${where}`

    const failure = failureOf(data)

    const retried = yield* retryRun(`retry:${key}`, runId, retryRunReason(reason, data)).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', refused =>
        action(`not_retried:${key}`, {
          v: 1,
          at,
          kind: 'not_retried',
          subject: run,
          fact: { kind: 'not_retried', ...aboutStalled(stalled), cause: refusedCause(refused) }
        }).pipe(
          Effect.andThen(ask(`Kitman refused its retry: ${refused.reason}`, refusedCause(refused))),
          Effect.as(false)
        )
      )
    )

    if (retried)
      yield* action(`retried:${key}`, {
        v: 1,
        at,
        kind: 'retried',
        subject: run,
        fact: {
          kind: 'retried',
          ...aboutStalled(stalled),
          cause: { kind: infraClass === undefined ? 'failed' : 'infrastructure' }
        },
        ...(failure === undefined ? undefined : { failure })
      })
  })

/** Refusals that mean the Question no longer waits on the PM: settled, or its turn ended. */
const settledCodes: ReadonlySet<string> = new Set(['question_not_open', 'pm_turn_not_open'])

const isSettled = ({ code }: StepFailed) => code !== undefined && settledCodes.has(code)

/** The PM answers the Question itself, with why, its kind (`routine` or `taste`), and a checked precedent. */
export const PmAnswer = Schema.TaggedStruct('Answer', {
  value: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      'The answer: one of its options when it has them; else JSON text its answer schema accepts, such as "\\"Keep\\"" for a string, when it has one; else plain text.'
  }),
  reason: Reason,
  kind: PmAnswerKind,
  precedent: Precedent
})

/** The PM hands the Question on to a person, as one of the decisions it never takes itself. */
export const PmHandOn = Schema.TaggedStruct('HandOn', {
  kind: PmQuestionKind,
  recommendation: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(reasonChars)),
  reason: Reason
})

export const PmDecision = Schema.Struct({ decision: Schema.Union([PmAnswer, PmHandOn]) })

export type PmDecision = typeof PmDecision.Type

/** What the PM gives on a release it decides itself: an answer, and no way to hand it on. */
const PmReleaseDecision = Schema.Struct({ decision: PmAnswer })

/** A Question whose answer merges a ChangeRequest, as a Conductor's `merge`. */
const mergeQuestionName = /(^|\/)merge$/

/**
 * Why a merge is a person's to decide, or undefined when the PM may decide it: a merge into a branch Kitman could not
 * name, or that its Run does not recommend; and, unless the Mission has a delivery grant, one into the default branch
 * or, under a manual release, into any branch but the Mission's integration branch.
 */
export const mergeReservedBecause = ({ question, changeRequest, mission, deliveryGrant }: PmQuestionGrounds) => {
  if (changeRequest === undefined) return 'Kitman could not say which branch it merges into'

  // Conductor recommends `Wait` only on a head with tests verify never ran.
  if (question.recommended !== 'Merge')
    return 'its Run does not recommend it, as when verify never ran some of its tests'

  if (deliveryGrant !== undefined) return undefined

  const { targetBranch, defaultBranch } = changeRequest

  if (targetBranch === defaultBranch) return `it merges into ${defaultBranch}, the repository's default branch`

  if (targetBranch === mission.targetBranch) return undefined

  if (mission.releaseTrigger === 'manual')
    return `it merges into ${targetBranch}, outside the Mission's integration branch, and the Mission's release is manual`

  return undefined
}

const recommendedLabel = ({ recommended, optionDetails }: PmQuestionGrounds['question']) =>
  optionDetails?.find(option => option.id === recommended)?.label ?? recommended

const mergeHandOff = (grounds: PmQuestionGrounds, because: string) => ({
  kind: 'irreversible' as const,
  recommendation: recommendedLabel(grounds.question) ?? 'Wait',
  reason: `Handed on: a merge is a person's to make when ${because}; no earlier answer approves it.`
})

const releaseHandOff = (grounds: PmQuestionGrounds, because: string) => ({
  kind: 'irreversible' as const,
  recommendation: grounds.question.recommended ?? 'Wait',
  reason: clipped(`Handed on: ${because}.`)
})

type DeliveryDecision =
  | { readonly by: 'person'; readonly handOff: ReturnType<typeof releaseHandOff> }
  /** `leave` is left out for a merge that needs none. */
  | { readonly by: 'pm'; readonly act: 'merge' | 'release'; readonly leave?: Leave }

/** Who decides the Question `name` when it merges, tags or deploys; undefined for any other. */
const deliveryDecisionOf = (grounds: PmQuestionGrounds, name: string): DeliveryDecision | undefined => {
  if (mergeQuestionName.test(name)) {
    const because = mergeReservedBecause(grounds)

    if (because !== undefined) return { by: 'person', handOff: mergeHandOff(grounds, because) }

    return grounds.deliveryGrant === undefined
      ? { by: 'pm', act: 'merge' }
      : { by: 'pm', act: 'merge', leave: { under: 'grant', because: grantWords(grounds.deliveryGrant) } }
  }

  const release = releaseDecisionOf(grounds, name)

  if (release === undefined) return undefined

  return release.by === 'person'
    ? { by: 'person', handOff: releaseHandOff(grounds, release.because) }
    : { by: 'pm', act: 'release', leave: { under: release.under, because: release.because } }
}

/** The answer prompt's lines on whether the Question is the PM's own to answer, and by whose leave. */
const decideLines = (decision: Extract<DeliveryDecision, { by: 'pm' }> | undefined) => {
  const precedentRules = [
    'Every answer states its `kind` (`routine` or `taste`) and cites a `precedent` Kitman checks before accepting it: an active Decision (`{ decision }`), an accepted Taste Memory (`{ tasteMemory }`), a Surface guide path in a repository the Mission works in (`{ guide: { repoBindingId, path, section } }`), or a set part of the Mission (`{ mission: { missionId, part } }` where `part` is `problem`, `promise`, or `scope`).',
    '`direction` is always handed on; never answer a `direction` Question yourself.',
    '`taste` only with precedent: a `taste` answer must cite a Decision, a Taste Memory, or a Surface guide, never the Mission text alone.'
  ]

  if (decision?.leave === undefined)
    return [
      "Hand it on, with its kind, the answer you recommend and why, when the decision changes the Mission's scope (mission_scope), cannot be undone (irreversible), needs a person's approval (person_approval), moves a deadline (deadline), is a matter of taste with no Decision, Taste Memory, or guide covering it (taste), or sets direction (direction). Never answer one of those yourself.",
      ...precedentRules
    ]

  const { act, leave } = decision

  if (leave.under === 'settings')
    return [
      `A person switched automatic delivery on for this work: ${leave.because}. So releasing and deploying it, to production too, is yours to decide, and it cannot be handed on.`,
      ...precedentRules
    ]

  const granted = `A person gave you leave to deliver this Mission's work: ${leave.because}.`

  return act === 'release'
    ? [
        `${granted} It covers what this Question decides, so it is yours to decide, and it cannot be handed on.`,
        ...precedentRules
      ]
    : [
        `${granted} It covers this merge, into the default branch too, so that it cannot be undone or needs a person's approval is no reason to hand it on.`,
        "Hand it on, with its kind, the answer you recommend and why, only when it changes the Mission's scope (mission_scope), moves a deadline (deadline), is a matter of taste with no precedent (taste), or sets direction (direction).",
        ...precedentRules
      ]
}

const changeRequestLine = ({ changeRequest, mission }: PmQuestionGrounds) =>
  changeRequest === undefined
    ? undefined
    : `It works on ChangeRequest ${changeRequest.id}, from ${changeRequest.sourceBranch} into ${changeRequest.targetBranch}${
        changeRequest.targetBranch === mission.targetBranch ? ", the Mission's integration branch" : ''
      }; the repository's default branch is ${changeRequest.defaultBranch}.`

const quoted = (text: string) => text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/u).map(line => `  > ${line}`)

/** The most characters of a Question's blocks the answer Step's prompt carries. */
const blocksCap = 12_000

const optionLines = ({ options, optionDetails }: PmQuestionGrounds['question']) => {
  if (optionDetails !== undefined)
    return [
      'Options. Answer with the id alone; when you hand it on, recommend one by its label:',
      ...optionDetails.map(({ id, label, consequence }) => `- ${id}: ${label}. ${consequence}`)
    ].join('\n')

  return options === undefined ? undefined : `Options: ${options.map(option => `"${option}"`).join(', ')}`
}

const blockLines = ({ blocks }: PmQuestionGrounds['question']) => {
  if (blocks === undefined || blocks.length === 0) return undefined
  const shown = JSON.stringify(blocks)

  return shown.length <= blocksCap
    ? `It shows these blocks as evidence:\n${shown}`
    : `It shows these blocks as evidence, cut to ${blocksCap} of ${shown.length} characters:\n${shown.slice(0, blocksCap)}`
}

const recommendationLine = (question: PmQuestionGrounds['question']) => {
  const { recommended, recommendationReason: reason } = question

  if (recommended === undefined) return reason === undefined ? undefined : `The Run recommends no answer: ${reason}`

  return `The Run recommends "${recommended}"${reason === undefined ? '' : `: ${reason}`}`
}

const conversationLines = (conversation: NonNullable<PmQuestionGrounds['question']['conversation']>) =>
  conversation.flatMap(({ by, words, drafted }) => [
    `- ${by === 'person' ? 'A person' : 'The Run that asked'}:`,
    ...quoted(words),
    ...(drafted === undefined
      ? []
      : [
          `  It drafted an option, answered with "${drafted.optionId}":`,
          ...quoted(`${drafted.label}: ${drafted.consequence}`)
        ])
  ])

/**
 * The answer Step's prompt: the Question, the Run that asked it and its Task, the Mission's Promise, and a person's steer;
 * and, for a merge or release that is the PM's by the delivery settings or a delivery grant, that leave.
 */
export const answerPrompt = (grounds: PmQuestionGrounds, name: string, steer?: string) => {
  const { question, run, task, mission, vision, visionDecisions, handedOn } = grounds
  const delivery = deliveryDecisionOf(grounds, name)
  const decision = delivery?.by === 'pm' ? delivery : undefined
  const mayHandOn = decision?.act !== 'release'
  const isVisionTurn = handedOn !== undefined && handedOn.some(entry => entry.level === 'mission')

  return [
    isVisionTurn
      ? `The Mission PM handed on a Question of the Mission ${mission.name} (${mission.id}) to you as the Vision PM. ${mayHandOn ? 'Answer it, or hand it on to a person.' : 'Answer it yourself.'}`
      : `A Run of the Mission ${mission.name} (${mission.id}) asks a Question, and you have the first turn on it. ${mayHandOn ? 'Answer it, or hand it on to a person.' : 'Answer it yourself.'}`,
    ...(vision === undefined
      ? []
      : [
          '## Vision',
          `${vision.name} (${vision.id})${vision.description === undefined ? '' : `\n\n${vision.description}`}`
        ]),
    '## Mission',
    [
      mission.problem === undefined ? 'Its Problem is not set.' : `Its Problem: ${mission.problem}`,
      mission.promise === undefined ? 'Its Promise is not set.' : `Its Promise: ${mission.promise}`,
      mission.scope === undefined
        ? 'Its Scope is not set.'
        : [
            'Its Scope:',
            ...mission.scope.in.map(item => `- in: ${item}`),
            ...mission.scope.out.map(item => `- out: ${item}`)
          ].join('\n')
    ].join('\n\n'),
    '## Decisions',
    grounds.decisions === undefined || grounds.decisions.length === 0
      ? 'No active Decisions are recorded on this Mission.'
      : grounds.decisions
          .map(
            decision =>
              `- ${decision.id}${decision.kind === undefined ? '' : ` (${decision.kind})`}: ${decision.title} — ${decision.decision}`
          )
          .join('\n'),
    ...(visionDecisions === undefined || visionDecisions.length === 0
      ? []
      : [
          '## Vision Decisions',
          visionDecisions
            .map(
              decision =>
                `- ${decision.id}${decision.kind === undefined ? '' : ` (${decision.kind})`}: ${decision.title} — ${decision.decision}`
            )
            .join('\n')
        ]),
    ...(handedOn === undefined || handedOn.length === 0
      ? []
      : [
          '## Handed On',
          handedOn
            .map(
              entry =>
                `- ${entry.level === 'vision' ? 'Vision PM' : 'Mission PM'} (${entry.kind}), recommending "${entry.recommendation}": ${entry.reason}`
            )
            .join('\n')
        ]),
    '## Taste Memories',
    grounds.tasteMemories === undefined || grounds.tasteMemories.length === 0
      ? 'No accepted Taste Memories are available.'
      : grounds.tasteMemories.map(memory => `- ${memory.id}: ${memory.content}`).join('\n'),
    ...(grounds.guides === undefined || grounds.guides.length === 0
      ? []
      : [
          '## Surface Guides',
          grounds.guides.map(guide => `- ${guide.repoBindingId} ${guide.path} (Surface ${guide.surface})`).join('\n')
        ]),
    '## Question',
    [
      question.prompt,
      optionLines(question),
      question.options === undefined && question.answerSchema === undefined
        ? 'It takes a plain-text answer, not JSON.'
        : undefined,
      question.answerSchema === undefined
        ? undefined
        : `${question.options === undefined ? 'Its answer must be' : 'Besides its options, it takes'} JSON text matching this schema, so a string is quoted, as "\\"Keep\\"":\n${['```json', JSON.stringify(question.answerSchema, null, 2), '```'].join('\n')}`,
      recommendationLine(question),
      blockLines(question)
    ]
      .filter(line => line !== undefined)
      .join('\n\n'),
    ...(question.conversation === undefined
      ? []
      : ['## Conversation on the Question', conversationLines(question.conversation).join('\n')]),
    '## Task',
    task === undefined
      ? 'The Run works for no Task.'
      : [
          `${task.key} ${task.title} (${task.id})`,
          task.promise === undefined ? undefined : `Promise: ${task.promise}`,
          task.acceptanceCriteria.length === 0
            ? undefined
            : ['Acceptance criteria:', ...task.acceptanceCriteria.map(criterion => `- ${criterion}`)].join('\n'),
          task.description
        ]
          .filter(line => line !== undefined)
          .join('\n\n'),
    '## Run',
    [
      changeRequestLine(grounds),
      `${run.loop} Run ${run.id}, its Steps so far:`,
      ...(run.steps.length === 0
        ? ['- none']
        : run.steps.map(
            step => `- ${step.name}: ${step.status}${step.failure === undefined ? '' : ` (${step.failure})`}`
          ))
    ]
      .filter(line => line !== undefined)
      .join('\n'),
    ...(steer === undefined ? [] : ["## A person's steer", steer]),
    '## Decide',
    [
      steer === undefined
        ? 'Follow the standing orders in your brief.'
        : "Follow the standing orders in your brief, and the person's steer where they allow it.",
      ...decideLines(decision),
      mayHandOn
        ? "A person's earlier answer approves only the same kind of Question on the same ChangeRequest or target branch; never read it as approval of another merge or decision."
        : undefined,
      `${mayHandOn ? 'Otherwise answer' : 'Answer'} it, with one of its options when it has them, and say why in one sentence a person can check against the record.`
    ]
      .filter(line => line !== undefined)
      .join('\n')
  ].join('\n\n')
}

/** The review Question a Plan Run asks of each revision of its plan. */
const planReviewName = /(^|\/)planReviewed\[\d+\]\/review$/

const planReviewHandOff = {
  kind: 'person_approval',
  recommendation:
    'Read what the plan reviewer still disputes at the end of the plan, request changes on each point you agree with, and approve once the plan reads right.',
  reason:
    'Handed on: approving a plan decides what gets built, so a person decides it, above all over points the plan reviewer still disputes, which no default approves.'
} as const

const handedToPerson = (
  questionId: string,
  runId: string | undefined,
  handOff: { readonly kind: string; readonly recommendation: string },
  detail?: string
): PmFact => ({
  kind: 'handed_on',
  to: 'person',
  questionId,
  ...(runId === undefined ? undefined : { runId }),
  decision: handOff.kind,
  recommendation: handOff.recommendation,
  ...(detail === undefined ? undefined : { detail })
})

/** Hands a Plan Run's review Question on to a person with why, journaling `handed_on`: the PM approves no plan. Whether it did. */
const handOnPlanReview = (at: string, questionId: string, key: string) =>
  Effect.gen(function* () {
    const handed = yield* handOn(`hand_on:${key}`, questionId, planReviewHandOff).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', () => Effect.succeed(false))
    )

    if (handed)
      yield* action(`handed_on:${key}`, {
        v: 1,
        at,
        kind: 'handed_on',
        subject: { type: 'question', id: questionId },
        fact: handedToPerson(questionId, undefined, planReviewHandOff, planReviewHandOff.reason)
      })

    return handed
  })

/** A work Run's open Question the PM may decide. */
type AskedQuestion = {
  readonly questionId: string
  readonly humanOnly: boolean
  readonly loop?: string | undefined
  readonly name?: string | undefined
  readonly at: string
  /** The Event that said the PM got its turn only later, which names the Steps apart from those an earlier read took. */
  readonly reopenedBy?: number
}

/**
 * Decides a work Run's Question that `run.question_asked` announced, on the PM's turn: the pm agent's answer Step
 * answers it or hands it on. Kitman refusing that answer, or the Step ending without one, passes the turn, so its
 * person is told as if no PM were there. A Question already settled, or whose turn ended, is journaled skipped. A
 * plan review it hands on to a person, as the PM approves no plan. A human-only Question, and one a PM's own Run asked,
 * is left alone.
 */
export const decideWorkQuestion = (event: RecordedEvent, decided: Decided = new Map()) => {
  const questionId = text(event.data.questionId)

  if (questionId === undefined || event.data.handedOnTo === 'vision') return Effect.void

  return decideQuestion(
    {
      questionId,
      humanOnly: event.data.humanOnly === true,
      loop: text(event.data.loop),
      name: text(event.data.name),
      at: event.occurredAt,
      ...(event.data.reopened === true ? { reopenedBy: event.sequence } : undefined)
    },
    decided
  )
}

/**
 * Decides a work Run's Question that a Mission PM handed on to its Vision PM via `run.question_asked` with
 * `handedOnTo: 'vision'`.
 */
export const decideVisionQuestion = (event: RecordedEvent, decided: Decided = new Map()) => {
  const questionId = text(event.data.questionId)

  if (questionId === undefined || event.data.handedOnTo !== 'vision') return Effect.void

  return decideQuestion(
    {
      questionId,
      humanOnly: event.data.humanOnly === true,
      loop: text(event.data.loop),
      name: text(event.data.name),
      at: event.occurredAt,
      reopenedBy: event.sequence
    },
    decided
  )
}

/**
 * The Questions a Run's PM took up, so its `run.question_asked` and a steered turn decide each once between them. It takes
 * one up again when it gets the turn on it again.
 */
export type Decided = Map<string, 'taken' | 'skipped'>

const decideQuestion = (asked: AskedQuestion, once: Decided, steer?: string) =>
  Effect.gen(function* () {
    const { questionId, reopenedBy } = asked
    const before = once.get(questionId)

    if (asked.humanOnly || pmLoops.has(asked.loop ?? '')) return

    if (before !== undefined && reopenedBy === undefined) return

    const key = reopenedBy === undefined ? questionId : `${questionId}:${reopenedBy}`

    once.set(questionId, 'taken')

    if (planReviewName.test(asked.name ?? '')) {
      if (!(yield* handOnPlanReview(asked.at, questionId, key))) once.set(questionId, 'skipped')

      return
    }

    const subject = { type: 'question' as const, id: questionId }

    const journal = (fact: PmFact, reason?: string) =>
      action(`${fact.kind}:${key}`, {
        v: 1,
        at: asked.at,
        kind: fact.kind,
        subject,
        fact,
        ...(reason === undefined ? undefined : { reason })
      })

    const skipped = (refused: StepFailed) => {
      once.set(questionId, 'skipped')

      return journal({ kind: 'skipped', questionId, cause: refusedCause(refused) })
    }

    const pass = (why: string, cause: PmCause) =>
      passTurn(`pass:${key}`, questionId, clipped(`Passed: ${why}`)).pipe(
        Effect.andThen(journal({ kind: 'passed', questionId, cause })),
        Effect.catchTag('StepFailed', skipped)
      )

    /** Settled or ended: skipped; any other refusal passes the turn with the rule named. */
    const refusedWith = (what: string) => (refused: StepFailed) =>
      isSettled(refused)
        ? skipped(refused)
        : pass(
            `Kitman refused ${what}${refused.code === undefined ? '' : ` (${refused.code})`}: ${refused.reason}`,
            refusedAnswerCause(refused)
          )

    const refusedRead = (refused: StepFailed) => Effect.asVoid(refusedWith('its read of the Question')(refused))

    const readGrounds = (step: string, onRefused = refusedRead) =>
      pmQuestionGrounds(`${step}:${key}`, questionId).pipe(
        Effect.asSome,
        Effect.catchTag('StepFailed', refused => Effect.as(onRefused(refused), Option.none()))
      )

    const quietOnceSettled = (refused: StepFailed) => (isSettled(refused) ? Effect.void : refusedRead(refused))

    // One a steered turn already decided, before this read its reopening, is settled.
    const first = yield* readGrounds('grounds', before === 'taken' ? quietOnceSettled : refusedRead)

    if (Option.isNone(first)) return

    // An earlier version of this Loop journaled grounds without settings, and may have decided the Question.
    const readBefore =
      first.value.deliverySettings === undefined && releaseDecisionOf(first.value, asked.name ?? '') !== undefined

    const grounds = readBefore ? yield* readGrounds('grounds_again', quietOnceSettled) : first

    if (Option.isNone(grounds)) return

    const runId = grounds.value.run.id

    const handOnAs = (handOff: ReturnType<typeof releaseHandOff>) =>
      handOn(`hand_on:${key}`, questionId, handOff).pipe(
        Effect.andThen(journal(handedToPerson(questionId, runId, handOff, handOff.reason))),
        Effect.catchTag('StepFailed', refusedWith('its hand-on'))
      )

    const name = asked.name ?? ''
    const delivery = deliveryDecisionOf(grounds.value, name)

    if (delivery?.by === 'person') return yield* handOnAs(delivery.handOff)

    const answerWith = (value: string, reason: string, answerKind: PmAnswerKind, precedent: Precedent) =>
      pmAnswer(`decide:${key}`, questionId, value, reason, answerKind, precedent).pipe(
        Effect.andThen(journal({ kind: 'answered', questionId, runId }, reason)),
        Effect.catchTag('StepFailed', refusedWith('its answer'))
      )

    /**
     * Answers a merge or release only if the settings and delivery grant, which may have changed while the agent decided,
     * still leave it to the PM.
     */
    const answerDelivery = (
      { value, reason, kind: answerKind, precedent }: typeof PmAnswer.Type,
      { act, leave }: Extract<DeliveryDecision, { by: 'pm' }>
    ) =>
      Effect.gen(function* () {
        // An earlier version of this Loop answered a merge without this read, so a Run moved here may have answered it.
        const mayBeAnswered = act === 'merge' && leave === undefined
        const now = yield* readGrounds('settings', mayBeAnswered ? quietOnceSettled : refusedRead)

        if (Option.isNone(now)) return

        const still = deliveryDecisionOf(now.value, name)

        if (still?.by !== 'pm')
          return yield* handOnAs(
            still?.handOff ?? releaseHandOff(now.value, 'Kitman could not read the delivery settings')
          )

        yield* answerWith(
          value,
          still.leave === undefined ? reason : clipped(`Answered, as ${still.leave.because}: ${reason}`),
          answerKind,
          precedent
        )
      })

    const decided = yield* pm(`${readBefore ? 'answer_again' : 'answer'}:${key}`, {
      prompt: answerPrompt(grounds.value, name, steer),
      output: delivery?.act === 'release' ? PmReleaseDecision : PmDecision
    }).pipe(
      Effect.asSome,
      Effect.catchTags({
        StepFailed: failed =>
          Effect.as(pass(`its answer Step failed: ${failed.reason}`, stepFailedCause(failed.reason)), Option.none()),
        OutputInvalid: invalid =>
          Effect.as(
            pass(`its answer Step gave no Answer or HandOn: ${invalid.message}`, stepFailedCause(invalid.message)),
            Option.none()
          )
      })
    )

    if (Option.isNone(decided)) return
    const { decision } = decided.value

    if (decision._tag === 'Answer') {
      if (delivery !== undefined) return yield* answerDelivery(decision, delivery)

      return yield* answerWith(decision.value, decision.reason, decision.kind, decision.precedent)
    }

    const { kind, recommendation, reason } = decision

    yield* handOn(`decide:${key}`, questionId, { kind, recommendation, reason }).pipe(
      Effect.andThen(journal(handedToPerson(questionId, runId, decision), reason)),
      Effect.catchTag('StepFailed', refusedWith('its hand-on'))
    )
  })

export const PmSteered = Schema.Struct({
  steer: Schema.String.check(Schema.isMaxLength(reasonChars)).annotate({
    description:
      "The person's steer from your brief, restated for the decisions that follow; empty when your brief carries none."
  }),
  reply: Reason.annotate({ description: 'What you do on it, in one sentence a person can check against the record.' })
})

/** The steered turn's prompt: the Questions waiting on the PM's turn, which it decides next with the steer before it. */
export const steeredPrompt = (waiting: readonly CaughtUpQuestion[]) =>
  [
    "A person steered you while you waited on your Missions' Events: their steer is in your brief.",
    'Restate it as `steer`, so the decisions that follow on this turn read it, and say in `reply` what you do on it.',
    waiting.length === 0
      ? 'No Question waits on your turn now.'
      : [
          'Next on this turn you answer or hand on each Question that waits on your turn, with the steer before you:',
          ...waiting.map(question => `- Question ${question.questionId}, asked by Run ${question.runId}`)
        ].join('\n')
  ].join('\n\n')

/**
 * A turn a steer starts while the PM waits on Events: the pm agent reads the steer, then the PM decides each open
 * Question of `missionIds` it has the turn on, with the steer in each answer prompt. A Mission Kitman will not catch
 * up on is left out.
 */
export const steeredTurn = (
  round: number,
  missionIds: readonly string[],
  subject: { readonly type: ActionSubjectType; readonly id: string },
  decided: Decided
) =>
  Effect.gen(function* () {
    const waiting: CaughtUpQuestion[] = []

    for (const missionId of missionIds) {
      const caughtUp = yield* missionCatchUp(`steered_questions:${round}:${missionId}`, missionId).pipe(
        Effect.map(read => read.openQuestions),
        Effect.catchTag('StepFailed', () => Effect.succeed([]))
      )

      waiting.push(...caughtUp.filter(question => question.pmTurnOpen === true && !decided.has(question.questionId)))
    }

    const read = yield* pm(`steered:${round}`, { prompt: steeredPrompt(waiting), output: PmSteered }).pipe(
      Effect.map(steered => ({ steer: steered.steer.trim(), reply: steered.reply, cause: undefined })),
      Effect.catchTags({
        StepFailed: failed => Effect.succeed({ steer: '', reply: '', cause: stepFailedCause(failed.reason) }),
        OutputInvalid: invalid => Effect.succeed({ steer: '', reply: '', cause: stepFailedCause(invalid.message) })
      })
    )

    yield* action(`steered_turn:${round}`, {
      v: 1,
      kind: 'steered',
      subject,
      reason: read.reply,
      fact: { kind: 'steered', ...(read.cause === undefined ? undefined : { cause: read.cause }) }
    })

    for (const question of waiting)
      yield* decideQuestion(
        {
          questionId: question.questionId,
          humanOnly: question.humanOnly,
          loop: question.loop,
          name: question.name,
          at: question.occurredAt
        },
        decided,
        read.steer === '' ? undefined : read.steer
      )
  })

/**
 * A Run of the Mission Kitman reported idle: recovered once, and handed on to diagnosis when its record shows a PM Run
 * recovered it before. One no longer idle records nothing.
 */
const recoverIdle = (missionId: string, event: RecordedEvent, asked: Asked) =>
  Effect.gen(function* () {
    const runId = text(event.data.runId)
    const taskId = text(event.data.taskId)

    if (runId === undefined) return

    const at = event.occurredAt
    const run = { type: 'run' as const, id: runId }

    const outcome = yield* recoverRun(`recover:${event.sequence}`, { missionId, runId, reason: recoveryReason }).pipe(
      Effect.map(recovery => recovery.outcome),
      Effect.catchTag('StepFailed', refused =>
        action(`not_recovered:${event.sequence}`, {
          v: 1,
          at,
          kind: 'not_recovered',
          subject: run,
          reason: `Not recovered: Kitman refused its recovery: ${refused.reason}`
        }).pipe(Effect.as('refused' as const))
      )
    )

    if (outcome === 'recovered')
      yield* action(`recovered:${event.sequence}`, {
        v: 1,
        at,
        kind: 'recovered',
        subject: run,
        reason: recoveryReason
      })

    if (outcome !== 'already_recovered') return

    const needed = taskId === undefined ? undefined : diagnosisNeededOf({ taskId, runId })

    yield* action(`handed_on:${event.sequence}`, {
      v: 1,
      at,
      kind: 'handed_on',
      subject: needed === undefined ? run : { type: 'task', id: needed.taskId },
      fact: {
        kind: 'handed_on',
        to: 'diagnosis',
        ...aboutRun({ runId, ...(needed === undefined ? undefined : { taskId: needed.taskId }) }),
        cause: { kind: 'again' }
      }
    })

    if (needed !== undefined)
      yield* diagnose(
        {
          missionId,
          needed,
          runId,
          key: `idle:${event.sequence}`,
          at,
          why: 'nothing moves it, though the PM recovered it once',
          changeRequestId: text(event.data.changeRequestId),
          idle: true
        },
        asked
      )
  })

/** Names one attempt's failure, so the catch-up pass and `run.failed` follow it once between them. */
const failureKey = (data: RecordedEvent['data']) => `${text(data.runId) ?? ''}:${integer(data.attempt) ?? 1}`

/** Follows a failed Run of the Mission; one its Runner's host failed is recorded, not retried. */
const followFailure = (
  missionId: string,
  data: RecordedEvent['data'],
  source: string,
  at: string,
  asked: Asked,
  landings: Landings
) => {
  const hostFailure = hostFailureOf(data, 'failed', source)

  return hostFailure === undefined
    ? followFailedRun(missionId, data, at, asked, landings)
    : recordHostFailure(missionId, hostFailure, at)
}

/** A failed Run from before the Child Run started, followed as its `run.failed` would be. */
const catchUpFailure = (missionId: string, failed: CaughtUpFailure, source: string, asked: Asked, landings: Landings) =>
  Effect.gen(function* () {
    const { occurredAt, ...data } = failed

    if (failed.restricted !== true)
      yield* action(`caught_up:${failed.runId}:${failed.attempt}`, {
        v: 1,
        at: occurredAt,
        kind: 'run.failed',
        subject: { type: 'run', id: failed.runId },
        fact: {
          kind: 'read',
          cause: { kind: 'event', eventType: 'run.failed' },
          missionId,
          ...aboutRun({ runId: failed.runId, taskId: text(failed.taskId) }),
          caughtUp: true
        }
      })

    yield* followFailure(missionId, data, source, occurredAt, asked, landings)
  })

/** An open Question from before the Child Run started, read as its `run.question_asked` would be. */
const catchUpQuestion = (missionId: string, question: CaughtUpQuestion) =>
  action(`caught_up:question:${question.questionId}`, {
    v: 1,
    at: question.occurredAt,
    kind: 'run.question_asked',
    subject: { type: 'run', id: question.runId },
    fact: {
      kind: 'read',
      cause: { kind: 'event', eventType: 'run.question_asked' },
      missionId,
      runId: question.runId,
      questionId: question.questionId,
      caughtUp: true
    }
  })

/**
 * Follows a partial Run of the Mission, which the PM never leaves unhandled: a Child Run it leaves to its parent; one
 * whose Task is Done or canceled needs nothing; on the landing of a Task it takes the next move itself; on a Build's or
 * Conductor's open ChangeRequest without a Task it starts one Conductor; about anything else, it asks a person.
 */
const followPartialRun = (
  missionId: string,
  event: RecordedEvent,
  actedOn: Set<string>,
  asked: Asked,
  landings: Landings
) =>
  Effect.gen(function* () {
    const data = event.data
    const runId = text(data.runId)
    const at = event.occurredAt

    if (runId === undefined)
      return yield* action(`not_followed:${event.sequence}`, {
        v: 1,
        at,
        kind: 'not_followed',
        subject: { type: 'mission', id: missionId },
        fact: { kind: 'not_followed', missionId, cause: { kind: 'event', eventType: event.type } }
      })

    const loop = text(data.loop)
    const purpose = text(data.purpose)
    const isConductor = loop === conductorLoop.id
    const isBuild = loop === buildLoop
    const pmConductor = isConductor && purpose !== undefined && pmConductorPurposes.has(purpose)

    const taskId = text(data.taskId)
    const attempt = integer(data.attempt) ?? 1
    const partial = text(data.reason) ?? 'it left work unfinished'
    const changeRequestId = text(data.changeRequestId)
    const parentRunId = text(data.parentRunId)
    const retriedBy = text(data.retriedByRunId)
    const taskRunPurposes = Array.isArray(data.taskRunPurposes) ? data.taskRunPurposes : []
    const key = `${runId}:${attempt}`
    const subject = taskId === undefined ? { type: 'run' as const, id: runId } : { type: 'task' as const, id: taskId }
    const what = isBuild ? 'Build' : isConductor ? 'Conductor' : `${loop ?? 'unknown'} Run`

    const stalled: Stalled = {
      missionId,
      runId,
      attempt,
      key,
      taskId,
      changeRequestId,
      what,
      ended: { kind: 'partial', summary: clipped(partial) },
      why: partial,
      at
    }

    const ask = (situation: string, cause: PmCause) => askAboutStalled(stalled, situation, cause, asked)

    if (parentRunId !== undefined && !(yield* ownTakeover(`pm_parent_partial:${key}`, missionId, data)))
      return yield* action(`left_to_parent:${key}`, {
        v: 1,
        at,
        kind: 'left_to_parent',
        subject,
        fact: { kind: 'left_to_parent', ...aboutStalled(stalled), parentRunId }
      })

    const standing = yield* standingOf(`standing_partial:${key}`, {
      runId,
      attempt,
      failedAt: at,
      missionId,
      askedAs: `ask_partial:${key}`,
      actedAs: [`asked_partial:${key}`]
    })

    const notNeeded = action(`not_needed_partial:${key}`, {
      v: 1,
      at,
      kind: 'not_needed',
      subject: { type: 'run', id: runId },
      fact: { kind: 'not_needed', ...aboutStalled(stalled), cause: settledCause(standing) }
    })

    const oneConductor = Effect.gen(function* () {
      if (!isBuild && !isConductor)
        return yield* taskClosed(standing) || (landsTask(loop) && standing.why === 'superseded')
          ? notNeeded
          : ask(`The PM starts nothing of its own after a partial ${what}`, { kind: 'not-automatic' })

      const actedBefore =
        pmConductor ||
        taskRunPurposes.some(purpose => pmConductorPurposes.has(String(purpose))) ||
        (taskId !== undefined && actedOn.has(taskId)) ||
        (retriedBy !== undefined && (yield* pmRunOf(`pm_run_partial:${key}`, retriedBy, missionId)).pm)

      if (taskId !== undefined) actedOn.add(taskId)

      if (!standing.needed) return yield* notNeeded

      if (actedBefore) return yield* ask('It ended partial again after the PM acted on it', { kind: 'again' })

      if (changeRequestId === undefined)
        return yield* ask('It left no open ChangeRequest for a Conductor to land', { kind: 'no-change-request' })

      const started = yield* startRun(
        `conductor:${key}`,
        conductorLoop,
        { changeRequestId, ...(taskId === undefined ? undefined : { taskId }) },
        {
          purpose: pmConductorPurpose,
          idempotencyKey: `pm-partial:${key}`,
          ...(taskId === undefined ? { missionId } : { taskId })
        }
      ).pipe(
        Effect.map(run => run.runId),
        Effect.catchTag('StepFailed', refused =>
          (refused.code === 'task_run_unsettled'
            ? leftToUnsettledRun(`not_needed_partial:${key}`, stalled, refused)
            : ask(`Kitman refused its Conductor: ${refused.reason}`, refusedCause(refused))
          ).pipe(Effect.as(undefined))
        )
      )

      if (started !== undefined)
        yield* action(`conductor_started:${key}`, {
          v: 1,
          at,
          kind: 'conductor_started',
          subject,
          fact: {
            kind: 'run_started',
            ...aboutStalled(stalled),
            startedRunId: started,
            loop: conductorLoop.id,
            changeRequestId,
            cause: { kind: 'event', eventType: event.type }
          }
        })
    })

    return yield* taskId !== undefined && landsTask(loop) && standing.needed
      ? decideLanding(landings, stalled, undefined, oneConductor)
      : oneConductor
  })

const movedFact = (
  moved: { readonly taskId: string; readonly fromStateId?: string | undefined; readonly stateId: string },
  cause: PmCause,
  kind: 'moved' | 'released' = 'moved'
): PmFact => ({
  kind,
  taskId: moved.taskId,
  ...(moved.fromStateId === undefined ? undefined : { fromStateId: moved.fromStateId }),
  toStateId: moved.stateId,
  cause
})

const finished = (mission: MissionWithPermissions) =>
  mission.progress !== undefined && mission.progress.total > 0 && mission.progress.completed === mission.progress.total

type BranchRepository = NonNullable<MissionWithPermissions['branchRepositories']>[number]

/**
 * Waits for the branch, which a held Land may work, as no Event tells the PM when that one ends. It names the open
 * ChangeRequest, so Kitman starts the Land in the Team that holds it, and the release trigger, as that ChangeRequest
 * delivers no Task whose Mission Conductor could read it from.
 */
export const missionLandInput = (
  source: string,
  { repoBindingId, changeRequestId }: Pick<BranchRepository, 'repoBindingId' | 'changeRequestId'>,
  releaseTrigger: MissionWithPermissions['releaseTrigger']
) => ({
  source,
  repoBindingId,
  waitForBranch: true,
  ...(changeRequestId === undefined ? undefined : { changeRequestId }),
  ...(releaseTrigger === undefined ? undefined : { releaseTrigger })
})

type BranchRound =
  | { readonly _tag: 'NoBranch' }
  | { readonly _tag: 'Open' }
  | { readonly _tag: 'Done'; readonly round: string }

/** A round of a Mission's branch is done at one count of done and total Tasks; a Task added or reopened starts another. */
const branchRound = (mission: MissionWithPermissions): BranchRound =>
  mission.targetBranch === undefined
    ? { _tag: 'NoBranch' }
    : finished(mission)
      ? { _tag: 'Done', round: `${mission.progress?.completed}/${mission.progress?.total}` }
      : { _tag: 'Open' }

/** Who releases the branch a Land delivers under a `manual` release trigger, as the Land's journal entry says it. */
const manualReleaseWords = ({ deliveryGrant }: MissionWithPermissions) =>
  deliveryGrant === undefined || deliveryGrant.ceiling === 'merge'
    ? '; it starts no Release, as the release trigger is manual'
    : `; it starts no Release itself, as the release trigger is manual; the PM starts one after a merge into the default branch, as ${grantWords(deliveryGrant)}`

/** Lands the Mission's own branch once for each done round, and succeeds with the round it is in. */
const landMissionBranch = (name: string, mission: MissionWithPermissions, landed: string | undefined, at?: string) =>
  Effect.gen(function* () {
    const round = branchRound(mission)
    const source = mission.targetBranch

    if (round._tag !== 'Done' || round.round === landed || source === undefined) return round

    const subject = { type: 'mission' as const, id: mission.id }

    const record = (key: string, kind: 'land_started' | 'land_not_started', reason: string) =>
      action(`${kind}:${key}`, { v: 1, ...(at === undefined ? undefined : { at }), kind, subject, reason })

    const repositories = mission.branchRepositories ?? []

    if (repositories.length === 0)
      yield* record(
        name,
        'land_not_started',
        `Not started the Land of ${source}: every Task of the Mission is done, but Kitman knows no repository its Delivery Owner may see where their work merged into it and still has to be delivered`
      )

    for (const { openDelivery, ...repository } of repositories) {
      const { repoBindingId, releaseTrigger = mission.releaseTrigger } = repository
      const key = `${name}:${repoBindingId}`
      const releases = releaseTrigger === 'manual' ? manualReleaseWords(mission) : ''

      if (openDelivery !== undefined) {
        yield* record(key, 'land_not_started', `Not started a Land of ${source}: ${openDelivery} already delivers it`)
        continue
      }

      // No idempotency key: Kitman would return an earlier round's settled Land under it.
      yield* startRun(`land:${key}`, land, missionLandInput(source, repository, releaseTrigger), {
        purpose: 'pm:land',
        scope: { missionId: mission.id }
      }).pipe(
        Effect.andThen(started =>
          record(
            key,
            'land_started',
            clipped(`Started Land ${started.runId} of ${source}, as every Task of the Mission is done${releases}`)
          )
        ),
        Effect.catchTag('StepFailed', refused =>
          record(key, 'land_not_started', `Not started the Land of ${source}: Kitman refused it: ${refused.reason}`)
        )
      )
    }

    return round
  })

/** What the PM does on a person's answer about stalled work. */
export const AnswerAction = Schema.Literals(['park', 'conductor', 'again', 'hand_on'])

export type AnswerAction = typeof AnswerAction.Type

/** The pm agent's reading of a person's free-text answer: one action, or none when the answer asks for no such action. */
export const PmAnswerReading = Schema.Struct({
  action: Schema.Union([AnswerAction, Schema.Literal('none')]),
  reason: Reason
})

const readAnswerPrompt = (stalled: Stalled, answer: string) =>
  [
    `You asked a person how the work of ${stalled.what} ${stalled.runId}${stalled.taskId === undefined ? '' : ` for Task ${stalled.taskId}`} goes on, after it ended ${stalled.ended.kind}: ${stalled.why}.`,
    '## Their answer',
    answer,
    '## Decide',
    [
      'Read the one action their answer asks for:',
      '- park: move its Task to Backlog and write a finding',
      `- conductor: start a Conductor on its ChangeRequest${stalled.changeRequestId === undefined ? ' (it has none)' : ` ${stalled.changeRequestId}`}`,
      `- again: start ${stalled.what} ${stalled.runId} again`,
      '- hand_on: hand its Task on to diagnosis',
      '- none: it asks for none of these, or you cannot tell which; say why in one sentence.'
    ].join('\n')
  ].join('\n\n')

/** The actions the PM journals on a person's answer about stalled work, at least one for each answer it followed. */
const answerOutcomes = ['finding', 'parked', 'conductor_started', 'retried', 'handed_on'] as const

type AnswerOutcome = (typeof answerOutcomes)[number]

/**
 * Carries out a person's answer to the PM's Question about stalled work, on the turn its `question.settled` is read:
 * parks the Task in Backlog with a finding, starts a Conductor, starts the Run again, or hands the Task on to diagnosis,
 * journaling each. The pm agent reads which one the answer asks for; one the PM cannot carry out is journaled as a
 * finding with why, and asked again unless another unsettled Run has the Task. A Question of another Run, or one canceled,
 * is left alone.
 */
const followAnswer = (event: RecordedEvent, asked: Asked) =>
  Effect.gen(function* () {
    const settled = Option.getOrUndefined(Schema.decodeUnknownOption(QuestionSettled)(event.data))

    if (settled !== undefined) {
      yield* followDiagnosisAnswer(settled, event.occurredAt, asked.diagnoses)
      yield* followKitmanBugAnswer(settled, event.occurredAt, asked.kitmanBugs)
    }

    const stalled = settled === undefined ? undefined : asked.stalled.get(settled.questionId)

    if (settled === undefined || stalled === undefined) return

    asked.stalled.delete(settled.questionId)

    if (settled.status === 'no_longer_needed') return

    const { questionId, answer } = settled
    const { runId, taskId, changeRequestId, missionId } = stalled
    const at = event.occurredAt
    const subject = stalledSubject(stalled)
    const answered = `a person's answer to Question ${questionId}: "${firstSentence(answer)}"`

    const cause: PmCause = { kind: 'answer', questionId }

    const journal = (kind: AnswerOutcome, fact: PmFact, reason?: string) =>
      action(`${kind}:${questionId}`, {
        v: 1,
        at,
        kind,
        subject,
        fact,
        ...(reason === undefined ? undefined : { reason })
      })

    const finding = (found: Pick<Extract<PmFact, { kind: 'finding' }>, 'outcome' | 'detail' | 'settled'>): PmFact => ({
      kind: 'finding',
      ...aboutStalled(stalled),
      questionId,
      ...(changeRequestId === undefined ? undefined : { changeRequestId }),
      ...found
    })

    /** `reason` is what the pm agent said of the answer, when it is why. */
    const notCarriedOut = (why: string, reason?: string) =>
      Effect.gen(function* () {
        const outcome = 'not-carried-out'
        const detail = clipped(why)

        const standing = yield* standingOf(`standing:${questionId}`, {
          runId,
          attempt: stalled.attempt,
          failedAt: stalled.at,
          missionId
        })

        // The person already took this failure up, so only a settled Task or later Run spares asking again.
        if (!standing.needed && standing.why !== 'before_version')
          return yield* journal('finding', finding({ outcome, detail, settled: settledCause(standing) }), reason)

        yield* journal('finding', finding({ outcome, detail }), reason)
        yield* askAboutStalled(
          { ...stalled, key: `${stalled.key}:again` },
          `The PM could not carry out the answer "${firstSentence(answer)}": ${why}`,
          { kind: 'not-carried-out', detail },
          asked
        )
      })

    const standingNow = yield* standingOf(`standing_answer:${questionId}`, {
      runId,
      attempt: stalled.attempt,
      failedAt: stalled.at,
      missionId,
      actedAs: answerOutcomes.map(kind => `${kind}:${questionId}`)
    })

    if (taskClosed(standingNow))
      return yield* journal('finding', finding({ outcome: 'not-carried-out', settled: settledCause(standingNow) }))

    const reading = yield* pm(`read_answer:${questionId}`, {
      prompt: readAnswerPrompt(stalled, answer),
      output: PmAnswerReading
    }).pipe(
      Effect.catchTags({
        StepFailed: failed =>
          Effect.succeed({ action: 'unread' as const, why: `its reading of the answer failed: ${failed.reason}` }),
        OutputInvalid: invalid =>
          Effect.succeed({ action: 'unread' as const, why: `its reading of the answer gave none: ${invalid.message}` })
      })
    )

    switch (reading.action) {
      case 'unread':
        return yield* notCarriedOut(reading.why)

      case 'none':
        return yield* notCarriedOut(reading.reason, reading.reason)

      case 'park': {
        if (taskId === undefined) return yield* notCarriedOut(`${stalled.what} ${runId} works for no Task to park`)

        const parked = yield* parkTask(`park:${questionId}`, taskId, missionId).pipe(
          Effect.catchTag('StepFailed', refused => Effect.succeed({ refused }))
        )

        if ('refused' in parked) {
          const { code, reason } = parked.refused

          return code === 'task_closed'
            ? yield* journal('finding', finding({ outcome: 'already-closed', detail: clipped(reason) }))
            : yield* notCarriedOut(`Kitman refused to park it: ${reason}`)
        }

        yield* journal('parked', movedFact(parked, cause))
        yield* journal('finding', finding({ outcome: 'parked' }))

        return
      }

      case 'conductor': {
        if (changeRequestId === undefined)
          return yield* notCarriedOut(`${stalled.what} ${runId} left no open ChangeRequest for a Conductor`)

        const started = yield* startRun(
          `conductor_answer:${questionId}`,
          conductorLoop,
          { changeRequestId, ...(taskId === undefined ? undefined : { taskId }) },
          {
            purpose: pmConductorPurpose,
            idempotencyKey: `pm-answer:${questionId}`,
            ...(taskId === undefined ? { missionId } : { taskId })
          }
        ).pipe(
          Effect.map(run => ({ runId: run.runId })),
          Effect.catchTag('StepFailed', refused => Effect.succeed({ refused }))
        )

        if ('refused' in started) {
          const why = `Kitman refused its Conductor: ${started.refused.reason}`

          // Another Run works on the Task by now, so there is nothing to ask the person again.
          return started.refused.code === 'task_run_unsettled'
            ? yield* journal('finding', finding({ outcome: 'not-carried-out', detail: clipped(why) }))
            : yield* notCarriedOut(why)
        }

        return yield* journal('conductor_started', {
          kind: 'run_started',
          ...aboutStalled(stalled),
          startedRunId: started.runId,
          loop: conductorLoop.id,
          changeRequestId,
          cause
        })
      }

      case 'again': {
        const reason = clipped(`Started again on ${answered}`)

        const refused = yield* retryRun(`retry_answer:${questionId}`, runId, reason).pipe(
          Effect.as<string | undefined>(undefined),
          Effect.catchTag('StepFailed', failed => Effect.succeed(failed.reason))
        )

        if (refused !== undefined) return yield* notCarriedOut(`Kitman refused its retry: ${refused}`)

        return yield* journal('retried', { kind: 'retried', ...aboutStalled(stalled), cause })
      }

      case 'hand_on': {
        const stuck = stuckOf({ ...stalled, key: `handed_on:${questionId}`, at })

        yield* journal('handed_on', { kind: 'handed_on', to: 'diagnosis', ...aboutRun(stalled), cause })

        if (stuck !== undefined) yield* diagnose(stuck, asked)

        return
      }
    }
  })

/** `refused`: the gate was ready, but not started; a change of lead may let it be. */
type GateState = 'unchecked' | 'refused' | 'moved'

/**
 * Moves the Mission's ready gate Task to pickup as the Run's Delivery Owner, journaling gate_started, or
 * gate_not_started with the gate's refusal. Succeeds with the gate's state after it: `unchecked` when it was not ready.
 */
export const startReadyGate = (name: string, missionId: string, at?: string) =>
  startGate(name, missionId).pipe(
    Effect.tap(started =>
      started._tag === 'Started'
        ? action(`gate_started:${name}`, {
            v: 1,
            ...(at === undefined ? undefined : { at }),
            kind: 'gate_started',
            subject: { type: 'task', id: started.taskId },
            fact: movedFact(started, { kind: 'gate-ready' })
          })
        : Effect.void
    ),
    Effect.as<GateState>('moved'),
    Effect.catchTag('StepFailed', refused =>
      action(`gate_not_started:${name}`, {
        v: 1,
        ...(at === undefined ? undefined : { at }),
        kind: 'gate_not_started',
        subject: { type: 'mission', id: missionId },
        fact: { kind: 'gate_not_started', missionId, cause: refusedCause(refused) }
      }).pipe(Effect.as<GateState>(refused.code === 'gate_not_ready' ? 'unchecked' : 'refused'))
    )
  )

/** The reason Kitman last refused to release the Mission's Backlog, until a release succeeds. */
type Refusal = { reason?: string }

/**
 * Moves the Mission's unblocked Backlog Tasks to pickup, as many as the Runners have room for, journaling released for
 * each, or not_released with Kitman's refusal when it differs from the last one. Succeeds with when to do so again with
 * no Event, while some wait for room.
 */
const releaseUnblocked = (missionId: string, round: number, refusal: Refusal) =>
  releaseBacklog(`release:${round}`, missionId).pipe(
    Effect.tap(() => Effect.sync(() => delete refusal.reason)),
    Effect.flatMap(({ released, againAt }) =>
      Effect.forEach(released, task =>
        action(`released:${round}:${task.taskId}`, {
          v: 1,
          kind: 'released',
          subject: { type: 'task', id: task.taskId },
          fact: movedFact(task, { kind: 'nothing-blocks' }, 'released')
        })
      ).pipe(Effect.as(againAt))
    ),
    Effect.catchTag('StepFailed', refused => {
      if (refused.reason === refusal.reason) return Effect.undefined

      refusal.reason = refused.reason

      return action(`not_released:${round}`, {
        v: 1,
        kind: 'not_released',
        subject: { type: 'mission', id: missionId },
        fact: { kind: 'not_released', missionId, cause: refusedCause(refused) }
      }).pipe(Effect.as(undefined))
    })
  )

const Input = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission this Child Run drives.' }),
  after: Schema.optional(Schema.Int).annotate({
    description: "The Event cursor its PM read up to when it started it; it reads its Mission's Events after it."
  })
})

const Output = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission it drove.' }),
  status: Schema.Literal('completed').annotate({ description: 'It ends only once its Mission completed.' }),
  reason: Schema.String.annotate({ description: 'Why it ended.' })
})

const DeployStatus = Schema.Literals(['pending', 'succeeded', 'failed', 'canceled'])

const ReleaseDeploy = Schema.Struct({
  runId: Schema.String,
  deployIds: Schema.Array(Schema.String),
  status: DeployStatus
})

/** The `release.finished` data the PM classifies on. */
const ReleaseFinished = Schema.Struct({
  runId: Schema.String,
  outcome: Schema.String,
  tag: Schema.optional(Schema.String),
  failure: Schema.optional(Schema.String),
  deploys: Schema.optional(Schema.Array(ReleaseDeploy))
})

/** The `mission.deploy_finished` data the PM waits on, with `runId` its Release's Run. */
const DeployFinished = Schema.Struct({
  runId: Schema.String,
  deployRunId: Schema.String,
  deployIds: Schema.Array(Schema.String),
  status: DeployStatus
})

/** A Release that published no tag. */
export const ReleaseFailed = Schema.TaggedStruct('ReleaseFailed', {
  runId: Schema.String,
  published: Schema.Literal(false)
})

/** A published Release with a Deploy that failed or was canceled. */
export const DeployFailed = Schema.TaggedStruct('DeployFailed', {
  runId: Schema.String,
  tag: Schema.String,
  deployIds: Schema.Array(Schema.String)
})

export type ReleaseClassification =
  | typeof ReleaseFailed.Type
  | typeof DeployFailed.Type
  | { readonly _tag: 'ReleaseChecked'; readonly runId: string; readonly tag: string; readonly deploys: number }
  | { readonly _tag: 'DeployPending'; readonly runId: string }

type ReleaseState = {
  readonly runId: string
  readonly tag: string
  readonly deploys: Map<string, typeof ReleaseDeploy.Type>
}

/** How a published Release stands by its Deploys. */
const classifyPublished = (release: ReleaseState): ReleaseClassification => {
  const deploys = [...release.deploys.values()]

  if (deploys.some(deploy => deploy.status === 'pending')) return { _tag: 'DeployPending', runId: release.runId }

  const failed = deploys.filter(deploy => deploy.status === 'failed' || deploy.status === 'canceled')

  if (failed.length > 0)
    return DeployFailed.make({
      runId: release.runId,
      tag: release.tag,
      deployIds: failed.flatMap(deploy => (deploy.deployIds.length > 0 ? deploy.deployIds : [deploy.runId]))
    })

  return { _tag: 'ReleaseChecked', runId: release.runId, tag: release.tag, deploys: deploys.length }
}

/** Journals a classification that is settled; a pending one journals nothing. */
const journalClassification = (name: string, at: string, classified: ReleaseClassification) => {
  const subject = { type: 'release' as const, id: classified.runId }

  switch (classified._tag) {
    case 'DeployPending':
      return Effect.void
    case 'ReleaseChecked':
      return action(name, {
        v: 1,
        at,
        kind: 'release_checked',
        subject,
        fact: {
          kind: 'release_checked',
          runId: classified.runId,
          tag: classified.tag,
          deploys: classified.deploys
        }
      })
    // Handed on to askAboutFailedRelease, which asks the lead.
    case 'ReleaseFailed':
      return action(name, {
        v: 1,
        at,
        kind: 'handed_on',
        subject,
        fact: { kind: 'handed_on', to: 'diagnosis', runId: classified.runId, cause: { kind: 'release-failed' } }
      })
    case 'DeployFailed':
      return action(name, {
        v: 1,
        at,
        kind: 'handed_on',
        subject,
        fact: {
          kind: 'handed_on',
          to: 'diagnosis',
          runId: classified.runId,
          tag: classified.tag,
          cause: { kind: 'deploy-failed', deployIds: classified.deployIds }
        }
      })
  }
}

const decodeReleaseFinished = Schema.decodeUnknownOption(ReleaseFinished)

const decodeDeployFinished = Schema.decodeUnknownOption(DeployFinished)

/**
 * One Mission under a PM, as a Child Run of its PM Loop Run: it reads its Mission's Events, journals what it does
 * about them, and ends once it has handled `mission.completed`. A Run of the Mission Kitman reports idle it recovers
 * once, and hands on to diagnosis when it goes idle again. It drafts a Mission Update once the Mission's health, after an
 * Event or by time alone, is no longer the one it last reported, a Milestone closes, or the Mission completes. It asks
 * the lead once about each target date its forecast passes. Under a `manual` release trigger it starts a Release at each
 * merge into the default branch that the Mission's delivery grant covers tagging. Pausing the Mission pauses it, with the Events it has not
 * read yet left for when it resumes.
 */
export default defineLoop({
  id: 'pm-mission',
  version: '1.0.0',
  title: 'PM Mission',
  description:
    'Drives one Mission for its PM: retries stalled Runs once, narrows, takes over or parks Tasks that still fail, and lands stalled and done work.',
  intent: {
    goal: "Follow one Mission's Events for its PM until it completes.",
    doneWhen: ["The Output's `status` is `completed`, and its `reason` says it handled its Mission's completion."]
  },
  input: Input,
  output: Output,
  agents: { pm: 'pm', writer: 'writer' },
  checkout: 'none',
  capabilities: ['agent_work', 'ask', 'call', 'read_mission', 'draft_update'],
  lends: [
    ...new Set([
      ...capabilitiesOf(conductor),
      ...capabilitiesOf(land),
      ...capabilitiesOf(build),
      ...capabilitiesOf(release)
    ])
  ],
  run: input =>
    Effect.gen(function* () {
      const missionId = input.missionId
      let after = input.after ?? 0
      const waiting = new Map<string, ReleaseState>()
      const askedReleases = new Map<string, ReleaseQuestion>()
      const releasesInHand = new Set<string>()
      const releasedRevisions = new Set<string>()
      let gate: GateState = 'unchecked'
      const actedOnPartial = new Set<string>()
      const read = yield* getMission('mission', missionId)
      const asked: Asked = { stalled: new Map(), diagnoses: new Map(), kitmanBugs: new Map() }
      const landings: Landings = { ...landingsAsking(asked), later: new Map() }
      const decided: Decided = new Map()
      const refusal: Refusal = {}

      if (read.gateReady) gate = yield* startReadyGate('gate:start', missionId)

      let branch = yield* landMissionBranch('start', read, undefined)

      const caughtUp = yield* missionCatchUp('catch_up', missionId)
      const followed = new Set(caughtUp.failedRuns.map(failureKey))

      for (const [index, failed] of caughtUp.failedRuns.entries())
        yield* catchUpFailure(missionId, failed, `catch_up:${index}`, asked, landings)

      for (const question of caughtUp.openQuestions) yield* catchUpQuestion(missionId, question)

      if (caughtUp.omitted !== undefined)
        yield* action('not_caught_up', {
          v: 1,
          kind: 'not_caught_up',
          subject: { type: 'mission', id: missionId },
          reason: `Not caught up on the oldest from before it started, too many to read at once: ${caughtUp.omitted.failedRuns} failed Runs and ${caughtUp.omitted.openQuestions} open Questions`
        })

      const settle = (
        event: RecordedEvent,
        classified: ReleaseClassification,
        deploys: ReleaseState['deploys'] | undefined,
        failure?: string
      ) => {
        const key = String(event.sequence)

        const failedRelease: FailedRelease | undefined =
          classified._tag === 'ReleaseFailed'
            ? { _tag: 'ReleaseFailed', runId: classified.runId, failure }
            : classified._tag === 'DeployFailed'
              ? {
                  ...classified,
                  deploys: [...(deploys?.values() ?? [])].map(({ runId, status }) => ({ runId, status }))
                }
              : undefined

        return Effect.gen(function* () {
          yield* journalClassification(`classified:${key}`, event.occurredAt, classified)

          if (failedRelease !== undefined || classified._tag === 'DeployPending') releasesInHand.add(classified.runId)
          else releasesInHand.delete(classified.runId)

          if (failedRelease === undefined) return

          const standing = yield* standingOf(`release_standing:${key}`, {
            runId: failedRelease.runId,
            failedAt: event.occurredAt,
            missionId,
            askedAs: releaseQuestionStep(key)
          })

          if (!standing.needed)
            return yield* action(`not_needed:${key}`, {
              v: 1,
              at: event.occurredAt,
              kind: 'not_needed',
              subject: { type: 'release', id: failedRelease.runId },
              reason: `Nothing to do: ${settledWords(standing)}`
            })

          const question = yield* askAboutFailedRelease(
            key,
            missionId,
            failedRelease,
            event.occurredAt,
            standing.deployedBy
          )

          if (question !== undefined) askedReleases.set(question.questionId, question)
        })
      }

      const classifyEvent = (event: RecordedEvent) => {
        if (event.type === 'release.finished') {
          const finished = Option.getOrUndefined(decodeReleaseFinished(event.data))

          if (finished === undefined || finished.outcome === 'not_released') return Effect.void

          if (finished.outcome !== 'published' || finished.tag === undefined)
            return settle(
              event,
              ReleaseFailed.make({ runId: finished.runId, published: false }),
              undefined,
              finished.failure
            )

          const release: ReleaseState = {
            runId: finished.runId,
            tag: finished.tag,
            deploys: new Map((finished.deploys ?? []).map(deploy => [deploy.runId, deploy]))
          }

          const classified = classifyPublished(release)

          if (classified._tag === 'DeployPending') waiting.set(release.runId, release)

          return settle(event, classified, release.deploys)
        }

        if (event.type === 'mission.deploy_finished') {
          const finished = Option.getOrUndefined(decodeDeployFinished(event.data))
          const release = finished === undefined ? undefined : waiting.get(finished.runId)

          if (finished === undefined || release === undefined) return Effect.void

          release.deploys.set(finished.deployRunId, {
            runId: finished.deployRunId,
            deployIds: finished.deployIds,
            status: finished.status
          })

          const classified = classifyPublished(release)

          if (classified._tag !== 'DeployPending') waiting.delete(release.runId)

          return settle(event, classified, release.deploys)
        }

        return Effect.void
      }

      const followReleaseAnswer = (event: RecordedEvent) =>
        Effect.gen(function* () {
          for (const question of askedReleases.values()) {
            const settled = Option.getOrUndefined(pmAnswerOf(event, question.questionId))

            if (settled === undefined) continue

            askedReleases.delete(question.questionId)

            return yield* answerReleaseQuestion(missionId, question, settled, event.occurredAt)
          }
        })

      const reporting: Reporting = {}
      const handledMoves = new Set<string>()
      const askedDeadlines: AskedDeadlines = new Set()
      let firstRead = true

      /** The standing, or undefined when it cannot be read; the first one read once an earlier answer is carried out. */
      const readStanding = (key: string, cause?: ReportCause) =>
        Effect.gen(function* () {
          const read = yield* standingToReport(key, missionId, cause, reporting)

          if (read === undefined || !firstRead) return read

          firstRead = false

          // Answered while no PM Run was there to carry it out.
          const { unappliedMove } = read

          if (unappliedMove === undefined || handledMoves.has(unappliedMove)) return read

          handledMoves.add(unappliedMove)
          yield* applyMove(missionId, unappliedMove, read.at)

          return yield* standingToReport(cause === undefined ? 'moved' : `${key}:moved`, missionId, cause, reporting)
        })

      const standing = yield* readStanding('start')

      if (standing !== undefined) Object.assign(reporting, startReporting(standing))

      const followHealth = (key: string, cause: ReportCause) =>
        Effect.gen(function* () {
          const standing = yield* readStanding(key, cause)

          if (standing === undefined) return

          yield* reportHealth(key, missionId, standing, cause, reporting)

          if (cause._tag === 'Time' || cause.event.type !== 'mission.completed')
            yield* askAboutDeadline(missionId, standing, askedDeadlines)
        })

      const handleEvent = (event: RecordedEvent) =>
        Effect.gen(function* () {
          if (event.type === 'run.idle') {
            yield* recoverIdle(missionId, event, asked)

            return
          }

          // Its own Question's answer is journaled by what the PM does on it.
          if (event.type === questionSettledEvent) {
            const settled = Option.getOrUndefined(Schema.decodeUnknownOption(QuestionSettled)(event.data))

            yield* followAnswer(event, asked)

            if (settled !== undefined) yield* landings.answered(settled, event.occurredAt)

            yield* landings.resume()
            yield* followReleaseAnswer(event)
            yield* followDeadlineAnswer(missionId, event, handledMoves)

            return
          }

          yield* classifyEvent(event)

          // Its release.finished, recorded before its run.failed or run.partial, already has the lead asked.
          if (
            releasesInHand.has(text(event.data.runId) ?? '') &&
            (event.type === 'run.failed' || event.type === 'run.partial')
          )
            return

          if (event.type === 'run.failed' && !followed.has(failureKey(event.data))) {
            followed.add(failureKey(event.data))
            yield* followFailure(missionId, event.data, String(event.sequence), event.occurredAt, asked, landings)
          }

          if (event.type === 'run.partial') {
            const hostFailure = hostFailureOf(event.data, 'partial', String(event.sequence))

            if (hostFailure === undefined) yield* followPartialRun(missionId, event, actedOnPartial, asked, landings)
            else yield* recordHostFailure(missionId, hostFailure, event.occurredAt)
          }

          if (event.type === 'feedback.fixed') yield* rebuildAfterFix(missionId, event)

          if (event.type === 'mission.land_merged') yield* releaseLanded(missionId, event, releasedRevisions)

          if (event.type === 'run.question_asked') yield* decideWorkQuestion(event, decided)

          if (event.type === 'mission.gate_ready' || (event.type === 'mission.lead_changed' && gate === 'refused'))
            gate = yield* startReadyGate(`gate:${event.sequence}`, missionId, event.occurredAt)

          if (event.type === 'task.state_changed') {
            yield* landings.taskMoved(event)
            branch = yield* landMissionBranch(
              String(event.sequence),
              yield* getMission(`mission:${event.sequence}`, missionId),
              branch._tag === 'Done' ? branch.round : undefined,
              event.occurredAt
            )
          }
        })

      /** The stops recorded after the last one read, up to its cursor. */
      let ahead: EventsRead = { events: [], cursor: 0 }

      for (let round = 1; ; round++) {
        const releaseAgainAt = yield* releaseUnblocked(missionId, round, refusal)
        const until = earliest(earliest(reporting.until, landings.due()), releaseAgainAt)

        const read = yield* nextEvents(`events:${round}`, {
          types: missionEventTypes,
          correlate: { missionId },
          after,
          // One at a time, so a new Child Run started in place of a failed one reads on from the Event that failed it.
          max: 1,
          ...(until === undefined ? undefined : { until }),
          steered: true
        })

        after = read.cursor

        // First, so its agent Step is the next one, which a queued steer goes to.
        if (read.steered === true) yield* steeredTurn(round, [missionId], { type: 'mission', id: missionId }, decided)

        if (read.events.length === 0 && read.steered !== true && until !== undefined) {
          yield* landings.checkDue(until)

          if (reporting.until !== undefined && Date.parse(reporting.until) <= Date.parse(until))
            yield* followHealth(`time:${round}:${reporting.until}`, { _tag: 'Time', due: reporting.until })
        }

        const stop = read.events.findLast(({ type }) => stopEventTypes.includes(type))

        // Without `max`, so stops it reads one at a time are still followed as one.
        if (stop !== undefined && read.cursor >= ahead.cursor)
          ahead = yield* nextEvents(`ahead:${round}`, {
            types: stopEventTypes,
            correlate: { missionId },
            after,
            until: stop.occurredAt
          })

        noteLaterStops(
          [...read.events, ...ahead.events.filter(({ sequence }) => sequence > read.cursor)],
          followed,
          landings.later
        )

        for (const [index, event] of read.events.entries()) {
          yield* handleEvent(event)
          yield* followHealth(`${event.sequence}:${event.type}`, { _tag: 'Event', event })

          if (event.type === 'mission.completed') {
            for (const trailing of read.events.slice(index + 1))
              if (trailing.type === 'mission.land_merged')
                yield* releaseLanded(missionId, trailing, releasedRevisions, { journalSkipped: true })

            const landed = yield* nextEvents(`landed:${event.sequence}`, {
              types: ['mission.land_merged'],
              correlate: { missionId },
              after,
              until: event.occurredAt
            })

            for (const merged of landed.events)
              yield* releaseLanded(missionId, merged, releasedRevisions, { journalSkipped: true })

            return { missionId, status: 'completed' as const, reason: 'Its Mission completed' }
          }
        }
      }
    })
})
