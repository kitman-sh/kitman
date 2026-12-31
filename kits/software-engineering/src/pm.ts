import {
  activateMission,
  capabilitiesOf,
  childRuns,
  claimMissionPm,
  defineLoop,
  getMission,
  listMissions,
  type MissionCatchUp,
  missionCatchUp,
  nextEvents,
  pauseChild,
  proposal,
  proposalRepliedEvent,
  questionSettledEvent,
  type PmMission,
  type RecordedEvent,
  releaseMissionPm,
  resumeChild,
  runResult,
  type RunResult,
  runSettledEvent,
  startChild,
  startRun,
  StepFailed,
  stopChild,
  withdrawQuestion
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact, PmPlanFailure } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import conductor from './conductor'
import { decisionTable } from './decision-table'
import plan, { newestKeptPlan } from './plan'
import { action } from './pm-action'
import { pmAnswerOf, pmAsk } from './pm-ask'
import { hostFailureOf, hostOutages } from './pm-host-outage'
import pmMission, { type Decided, decideVisionQuestion, startReadyGate, steeredTurn } from './pm-mission'
import { planProgress } from './pm-plan-progress'
import { answerProposalReply, proposeMissions } from './pm-proposals'
import { clipped } from './pm-reason'
import {
  failedDriverOf,
  type FailedDriver,
  giveUpOnDriver,
  newerVersionStep,
  newerVersionStepBetween,
  nextVersionCheck,
  startAgain,
  versionCheckedAt,
  waitForVersion
} from './pm-mission-restart'
import { standingOf } from './pm-standing'
import { writeBackDecision } from './pm-write-back'

const Input = Schema.Struct({
  visionId: Schema.optional(Schema.String).annotate({ description: 'The Vision whose Missions the PM drives.' }),
  missionId: Schema.optional(Schema.String).annotate({
    description: 'The standalone Mission the PM drives, one that serves no Vision.'
  })
})

const Output = Schema.Struct({
  status: Schema.Literals(['completed', 'canceled']).annotate({
    description: 'Whether its Vision or standalone Mission completed or was canceled.'
  }),
  reason: Schema.String.annotate({ description: 'Why the PM ended.' })
})

export class PmSubjectMissing extends Schema.TaggedError<PmSubjectMissing>()('PmSubjectMissing', {
  message: Schema.String
}) {}

/**
 * The Events the PM reads: its Missions' and Vision's changes, its owner's asks to shape, its Child Runs settling, its
 * Missions' Runs failing or ending partial, for those a Runner's host stopped, and its Questions settling.
 */
export const pmEventTypes = [
  'mission.status_changed',
  'mission.vision_changed',
  'mission.completed',
  'vision.status_changed',
  'vision.measure_moved',
  'vision.shape_requested',
  'vision.owner_changed',
  'vision.mission_accepted',
  'run.failed',
  'run.partial',
  'run.question_asked',
  questionSettledEvent,
  proposalRepliedEvent,
  runSettledEvent,
  'decision.recorded'
] as const

/** A Mission's Child Run, while it drives it. */
type Driving = {
  readonly runId: string
  paused: boolean
  /** The Event sequence it was started to read on from. */
  readonly after: number
  /** The ways the Child Runs it was started in place of failed at that same Event. */
  readonly ways: readonly string[]
}

type Start = {
  readonly after: number
  readonly at?: string | undefined
  /** The failed Child Run it is started in place of. */
  readonly inPlaceOf?: FailedDriver
  /** Its Step when no Event starts it; otherwise its Mission's next one. */
  readonly step?: string
}

/** A Mission whose failed Child Run waits for a newer version. */
type GivenUp = {
  /** The open Question that told its person. */
  questionId: string | undefined
  /** The Event the PM gave up on, and the read that gave it. */
  readonly sequence: number
  readonly round: number
  /** The versions Kitman refused to start it on. */
  readonly refusedVersions: Set<string>
}

/** Why a Child Run is stopped, paused or resumed, as it is told. */
const childChanges = {
  'mission-resumed': 'Its Mission was resumed',
  'mission-paused': 'Its Mission was paused',
  'mission-canceled': 'Its Mission was canceled',
  'mission-left': 'Its Mission left the Vision',
  'vision-canceled': 'Its Vision was canceled'
} as const

type ChildChange = keyof typeof childChanges

type MissionFact = Extract<
  PmFact,
  | { readonly childRunId: string }
  | {
      readonly kind:
        | 'plan_failed'
        | 'plan_not_asked'
        | 'planned_again'
        | 'mission_activated'
        | 'child_not_started'
        | 'not_caught_up'
    }
>

/** Why a Child Run is started. */
type StartCause =
  | { readonly kind: 'mission-active' | 'mission-joined' }
  | Extract<PmCause, { readonly kind: 'answer' | 'child-failed' | 'newer-version' }>

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

const integer = flow(Schema.decodeUnknownOption(Schema.Int), Option.getOrUndefined)

/** Reads, once however often it is asked, the Steps this Run's Child Runs were started by. */
const stepsStarted = (name: string) => {
  let read: readonly (string | undefined)[] | undefined

  return () =>
    Effect.gen(function* () {
      const steps = read ?? (yield* childRuns(name)).children.map(child => child.step)

      read = steps

      return steps
    })
}

const filedBesidesGate = (output: Schema.Json | undefined, gateTaskId: string) =>
  Option.match(
    Schema.decodeUnknownOption(Schema.Struct({ tasks: Schema.Array(Schema.Struct({ taskId: Schema.String })) }))(
      output
    ),
    { onNone: () => false, onSome: ({ tasks }) => tasks.some(task => task.taskId !== gateTaskId) }
  )

const settledStatuses: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled', 'expired'])

const planAgain = 'plan_again'

const planItYourself = 'plan_myself'

type PlanOptionId = typeof planAgain | typeof planItYourself

type Advice = { readonly recommendation: PlanOptionId; readonly reason: string }

const retry: Advice = {
  recommendation: planAgain,
  reason: 'A new Plan Run often succeeds where one failed, and costs nobody any time.'
}

type KnownPlanFailure = {
  readonly why: string
  readonly advice: Advice
  /** What helps once it failed so again and came no closer; the PM plans again itself until then. */
  readonly repeated?: Advice
}

/** Why a Plan Run failed, as the lead reads it after "its Plan Run failed", and what helps then, by failure code. */
const planFailures: ReadonlyMap<string, KnownPlanFailure> = new Map<string, KnownPlanFailure>([
  [
    'ReviewNotConverging',
    {
      why: 'its plan review did not converge, so the reviewer still held concerns about the last revised plan',
      advice: {
        recommendation: planAgain,
        reason:
          'A new Plan Run may settle the concerns that were left, and files nothing before plan review holds none.'
      },
      repeated: {
        recommendation: planItYourself,
        reason:
          'Plan review did not converge again, and no plan the PM could read left fewer concerns open, so a new Plan Run would likely end the same.'
      }
    }
  ],
  [
    'RunnerStopped',
    {
      why: 'its Runner stopped responding',
      advice: {
        recommendation: planAgain,
        reason: 'Its Runner stopped, which says nothing against the plan, so a new Plan Run may well succeed.'
      },
      repeated: {
        recommendation: planAgain,
        reason:
          'More than one Runner stopped while planning it, which says nothing against the plan: check the Runners first, then a new Plan Run may well succeed.'
      }
    }
  ],
  ...['PlanInputRefused', 'InputInvalid'].map(
    code =>
      [
        code,
        {
          why: 'Plan refused the Input it was given',
          advice: {
            recommendation: planItYourself,
            reason: 'A new Plan Run gets the same Input from the accepted Proposal, so Plan would refuse it again.'
          }
        }
      ] as const
  )
])

const startRefused: Advice = {
  recommendation: planItYourself,
  reason:
    'Kitman refused to start its Plan Run, so starting one again would be refused the same way until that changes.'
}

const activationRefused: Advice = {
  recommendation: planItYourself,
  reason: 'Its Plan Run filed its Tasks, but Kitman refused to set it active, so planning again would file them twice.'
}

const proposalUnread: Advice = {
  recommendation: planItYourself,
  reason: 'Kitman could not read the Proposal it was accepted from, so planning again would fail the same way.'
}

/** Activation refusals that leave this PM nothing to ask: the Mission moved on, left it, or is hidden from it. */
const lostMission: ReadonlySet<string> = new Set(['mission_not_planned', 'not_the_pm', 'not_found'])

/** The Plan Run a new one goes on from, and whether this PM could read the plan it kept. */
type GoingOn = { readonly fromPlanRunId: string; readonly read: boolean }

type Accepted = {
  readonly missionId: string
  readonly proposalId: string
  readonly revision: number
  /** The next Plan Run starts from the Proposal when left out. */
  readonly goingOn?: GoingOn | undefined
}

/** Set when the PM plans again itself while that can turn out differently. */
type Retryable = {
  readonly runId: string
  readonly cause: string
  readonly repeated: Advice
  /** How many concerns the last plan kept leaves open; none when no review of it was read. */
  readonly openConcerns: number | undefined
}

type PlanFailed = {
  readonly failure: PmPlanFailure
  readonly advice: Advice
  readonly detail?: string | undefined
  readonly retryable?: Retryable | undefined
}

const failureWords = (failure: PmPlanFailure) => {
  const coded = (words: string, code = 'refused') => `${words} (${code})`

  switch (failure.kind) {
    case 'not-a-plan':
      return `its Run ${failure.runId} is no Plan Run`
    case 'run-ended': {
      const words = `its Plan Run ${failure.runId} ${failure.status}`

      return failure.code === undefined ? words : coded(words, failure.code)
    }

    case 'run-gone':
      return `its Plan Run ${failure.runId} is gone`
    case 'no-gate':
      return `its Plan Run ${failure.runId} filed no gate Task`
    case 'no-tasks':
      return `its Plan Run ${failure.runId} filed no Tasks besides its gate Task`
    case 'activation-refused':
      return coded('Kitman refused to set it active', failure.code)
    case 'proposal-unread':
      return coded('Kitman could not read its accepted Proposal', failure.code)
    case 'start-refused':
      return coded('Kitman refused to start its Plan Run', failure.code)
  }
}

const codeOf = ({ code }: StepFailed) => (code === undefined ? undefined : { code })

const nextPlanStart = (goingOn: GoingOn | undefined) => {
  if (goingOn === undefined) return 'A new Plan Run starts over from the accepted Proposal.'

  return goingOn.read
    ? 'A new Plan Run goes on from the last plan kept and any concerns still open on it.'
    : 'A new Plan Run goes on from the last plan kept and any concerns still open on it, or starts over from the accepted Proposal when none was kept: this PM may not read which.'
}

/** A new Plan of a Mission, and the failure it answers. */
type Replan = {
  readonly accepted: Accepted
  readonly failure: PmPlanFailure
}

/**
 * The PM Loop of a Vision or a standalone Mission: one Child Run of `pm-mission` drives each of its active Missions,
 * started when the Mission first becomes active, paused and resumed with it, and stopped when it is canceled or leaves
 * the Vision. One that fails is started again where it stopped, unless the last start failed the same way and got no
 * further: then its person is told, and it waits for a newer version of its Loop. It completes once its subject
 * completed and its Child Runs settled.
 */
export default defineLoop({
  id: 'pm',
  version: '1.0.0',
  title: 'PM',
  description:
    "Drives a Vision's Missions, or a standalone Mission, each as one Child Run that follows the Mission's status.",
  intent: {
    goal: 'Drive each active Mission of its Vision, or its standalone Mission, as exactly one Child Run.',
    doneWhen: ["The Output's `status` is one of `completed` and `canceled`, and its `reason` says why the PM ended."]
  },
  input: Input,
  output: Output,
  agents: { pm: 'pm' },
  checkout: 'none',
  capabilities: ['call', 'agent_work', 'ask'],
  calls: () => [pmMission],
  // The PM starts Plan by id for each Mission a person accepts, and a Conductor for work its Runner's host stopped.
  lends: [...new Set([...capabilitiesOf(plan), ...capabilitiesOf(conductor)])],
  run: ({ visionId, missionId }) =>
    Effect.gen(function* () {
      if ((visionId === undefined) === (missionId === undefined))
        return yield* new PmSubjectMissing({ message: 'A PM drives either a Vision or a standalone Mission' })

      const proposeOn = (event: RecordedEvent, reason: string) =>
        visionId === undefined
          ? Effect.void
          : proposeMissions(visionId, String(event.sequence), reason, event.occurredAt)

      const snapshot = yield* listMissions(
        'missions',
        visionId === undefined ? { missionId: missionId ?? '' } : { visionId }
      )

      const driving = new Map<string, Driving>()
      /** How many Child Runs each Mission has had, which names the next. */
      const started = new Map<string, number>()
      const ours = new Set(snapshot.missions.map(mission => mission.id))
      let self: string | undefined
      let cursor = snapshot.cursor
      let ended: 'completed' | 'canceled' | undefined

      const outages = hostOutages(
        visionId === undefined ? { type: 'mission', id: missionId ?? '' } : { type: 'vision', id: visionId },
        id => {
          const child = driving.get(id)

          return child === undefined ? undefined : child.paused ? 'paused' : 'driven'
        }
      )

      const journal = (name: string, fact: MissionFact, at?: string, kind: string = fact.kind) =>
        action(name, {
          v: 1,
          kind,
          subject: { type: 'mission', id: fact.missionId },
          fact,
          ...(at === undefined ? undefined : { at })
        })

      /**
       * Takes in the Mission's Runs that a Runner's host failed before the PM read its Events, such as before it was
       * turned on during an outage, and that still need it.
       */
      const catchUpOnHosts = (name: string, id: string) =>
        Effect.gen(function* () {
          const { failedRuns, omitted }: MissionCatchUp = yield* missionCatchUp(`host_catch_up:${name}`, id).pipe(
            Effect.catchTag('StepFailed', () => Effect.succeed({ failedRuns: [], openQuestions: [] }))
          )

          if (omitted !== undefined && omitted.failedRuns > 0)
            yield* journal(`not_caught_up:${name}`, {
              kind: 'not_caught_up',
              missionId: id,
              failedRuns: omitted.failedRuns,
              openQuestions: 0
            })

          for (const [index, { occurredAt, ...data }] of failedRuns.entries()) {
            const failure = hostFailureOf({ ...data, missionId: id }, 'failed', `${name}:${index}`)

            if (failure === undefined) continue

            const { key, runId, attempt } = failure

            const standing = yield* standingOf(`host_caught_up:${name}:${key}`, {
              runId,
              attempt,
              failedAt: occurredAt,
              missionId: id
            })

            if (standing.needed) yield* outages.failed(failure, key, occurredAt)
          }
        })

      /** The active Missions whose Child Run failed, until another is started. */
      const failed = new Map<string, FailedDriver>()
      const givenUp = new Map<string, GivenUp>()
      /** When the PM next looks for a newer version. */
      let versionCheckAt: string | undefined
      let round = 1

      const withdrawAsked = (id: string) =>
        Effect.gen(function* () {
          const questionId = givenUp.get(id)?.questionId

          if (questionId === undefined) return

          yield* withdrawQuestion(`withdraw:${questionId}`, questionId).pipe(
            Effect.catchTag('StepFailed', () => Effect.void)
          )
        })

      /** Its failure is dealt with, so nobody is asked about it any more. */
      const letGo = (id: string) =>
        Effect.gen(function* () {
          yield* withdrawAsked(id)
          failed.delete(id)
          givenUp.delete(id)
        })

      /** Claims the Mission for the Child Run; false when another PM has it, which fails the PM unless `mayLose`. */
      const claim = (name: string, id: string, runId: string, mayLose: boolean) =>
        claimMissionPm(`claim:${name}`, id, runId).pipe(
          Effect.as(true),
          Effect.catchTag('StepFailed', refused => {
            // One that settled already says so in its run.settled, which this PM reads next.
            if (refused.code === 'child_run_settled') return Effect.succeed(true)

            return refused.code === 'not_the_pm' && mayLose ? Effect.succeed(false) : Effect.fail(refused)
          })
        )

      const leaveToOtherPm = (name: string, id: string, runId: string) =>
        Effect.gen(function* () {
          yield* stopChild(`stop:${name}`, runId, 'Its Mission has another PM')
          driving.delete(id)
        })

      const nextStartOf = (id: string) => {
        const count = (started.get(id) ?? 0) + 1

        started.set(id, count)

        return count === 1 ? `mission:${id}` : `mission:${id}#${count}`
      }

      /**
       * Starts a Child Run that reads its Mission's Events after `after`, the Event or snapshot that started it, or the
       * last one a failed one dealt with. Returns Kitman's refusal to start one in place of a failed one.
       */
      const start = (id: string, cause: StartCause, { after, at, inPlaceOf, step }: Start) =>
        Effect.gen(function* () {
          const name = step ?? nextStartOf(id)
          const restarted = inPlaceOf !== undefined

          const child = yield* startChild(name, pmMission, { missionId: id, after }).pipe(
            Effect.catchTag('StepFailed', refused => (restarted ? Effect.succeed(refused) : Effect.fail(refused)))
          )

          if (child instanceof StepFailed) return child

          self = child.parentRunId
          yield* letGo(id)
          driving.set(id, { runId: child.runId, paused: false, after, ways: inPlaceOf?.ways ?? [] })

          if (!(yield* claim(name, id, child.runId, restarted))) return yield* leaveToOtherPm(name, id, child.runId)

          yield* journal(
            `child_started:${name}`,
            { kind: 'child_started', missionId: id, childRunId: child.runId, cause },
            at
          )
          yield* catchUpOnHosts(name, id)
          yield* outages.applyAnswers(at)
        })

      const giveUp = (id: string, name: string, driver: FailedDriver, why: string, { sequence }: RecordedEvent) =>
        Effect.gen(function* () {
          const again = givenUp.has(id)

          yield* withdrawAsked(id)

          const { at, questionId } = yield* giveUpOnDriver(
            id,
            name,
            driver,
            why,
            again ? `${driver.runId}:${sequence}` : driver.runId
          )

          givenUp.set(id, { questionId, sequence, round, refusedVersions: new Set() })
          versionCheckAt ??= nextVersionCheck(at)
        })

      /** Starts a Child Run in place of the Mission's failed one, telling its person when Kitman refuses. */
      const restart = (id: string, name: string, driver: FailedDriver, cause: StartCause, event: RecordedEvent) =>
        Effect.gen(function* () {
          const refused = yield* start(id, cause, { after: driver.after, at: event.occurredAt, inPlaceOf: driver })

          if (refused !== undefined)
            yield* giveUp(
              id,
              name,
              driver,
              `Kitman refused to start it again (${refused.reason}) after it failed`,
              event
            )
        })

      /** The Mission's name while it is active; one Kitman refuses to read has its person told instead. */
      const activeName = (step: string, id: string, driver: FailedDriver, event: RecordedEvent) =>
        getMission(step, id).pipe(
          Effect.map(mission => (mission.status === 'active' ? mission.name : undefined)),
          Effect.catchTag('StepFailed', refused =>
            Effect.as(
              giveUp(id, id, driver, `Kitman refused to read the Mission (${refused.reason}) after it failed`, event),
              undefined
            )
          )
        )

      /**
       * Follows the end of the Child Run that drove the Mission: a failed one is started again from the last Event it dealt
       * with, but not a third time after failing the same way without having got further. One a person has since resumed
       * drives on.
       */
      const childSettled = (id: string, child: Driving, event: RecordedEvent) =>
        Effect.gen(function* () {
          const { runId } = child
          const key = `${runId}:${event.sequence}`
          const status = text(event.data.status)

          if (status !== 'failed' && status !== 'expired') return

          const result = yield* runResult(`child_result:${key}`, runId).pipe(
            Effect.catchTag('StepFailed', () => Effect.undefined)
          )

          if (result !== undefined && !settledStatuses.has(result.status)) {
            driving.set(id, child)

            if (!(yield* claim(key, id, runId, true))) yield* leaveToOtherPm(key, id, runId)

            return
          }

          if (result?.status === 'completed' || result?.status === 'canceled') return

          const { driver, stuck } = failedDriverOf(child, result, event.data)

          yield* action(`child_failed:${key}`, {
            v: 1,
            at: event.occurredAt,
            kind: 'child_failed',
            subject: { type: 'mission', id },
            fact: { kind: 'child_failed', missionId: id, runId, detail: clipped(driver.cause) },
            failure: { runId, summary: driver.cause }
          })

          if (ended !== undefined) return

          failed.set(id, driver)

          const name = yield* activeName(`failed_mission:${key}`, id, driver, event)

          if (name === undefined) return

          if (stuck && result?.newerVersion === undefined)
            return yield* giveUp(id, name, driver, 'its PM failed again without getting any further', event)

          yield* restart(id, name, driver, { kind: 'child-failed', runId, detail: clipped(driver.cause) }, event)
        })

      /**
       * Starts each given up Child Run again once its Loop has a newer version than the one that failed. A version Kitman
       * refuses is recorded and not tried again.
       */
      const restartOnNewerVersion = (turn: string) =>
        Effect.gen(function* () {
          for (const [id, { refusedVersions }] of Array.from(givenUp)) {
            const driver = failed.get(id)

            if (driver === undefined) continue

            const { runId } = driver

            const newer = yield* runResult(`child_version:${runId}:${turn}`, runId).pipe(
              Effect.map(result => result.newerVersion),
              Effect.catchTag('StepFailed', () => Effect.undefined)
            )

            if (newer === undefined || refusedVersions.has(newer)) continue

            const active = yield* getMission(`newer_mission:${runId}:${turn}`, id).pipe(
              Effect.map(mission => mission.status === 'active'),
              Effect.catchTag('StepFailed', () => Effect.succeed(false))
            )

            if (!active) continue

            const refused = yield* start(
              id,
              { kind: 'newer-version', version: newer },
              {
                after: driver.after,
                inPlaceOf: driver,
                step: newerVersionStep(id, cursor, newer)
              }
            )

            if (refused === undefined) continue

            refusedVersions.add(newer)
            yield* journal(`child_not_started:${runId}:${newer}`, {
              kind: 'child_not_started',
              missionId: id,
              version: newer,
              cause: { kind: 'refused', detail: clipped(refused.reason) }
            })
          }
        })

      /**
       * Drives again, before `event`, each Child Run started on a newer version between two Events that a PM moved to a new
       * version itself reads again in one read. Only a Mission given up on in that same read can have one.
       */
      const followNewerVersionStarts = (event: RecordedEvent, startedSteps: ReturnType<typeof stepsStarted>) =>
        Effect.gen(function* () {
          for (const [id, { sequence, round: gaveUpIn }] of Array.from(givenUp)) {
            const driver = failed.get(id)

            if (gaveUpIn !== round || driver === undefined) continue

            const step = newerVersionStepBetween(yield* startedSteps(), id, { from: sequence, to: event.sequence })

            if (step !== undefined)
              yield* start(
                id,
                { kind: 'newer-version' },
                {
                  after: driver.after,
                  inPlaceOf: driver,
                  step
                }
              )
          }
        })

      const stop = (id: string, cause: ChildChange, at?: string) =>
        Effect.gen(function* () {
          yield* letGo(id)

          const child = driving.get(id)

          if (child === undefined) return

          const name = `${id}:${child.runId}`

          yield* stopChild(`stop:${name}`, child.runId, childChanges[cause])
          yield* releaseMissionPm(`release:${name}`, id, child.runId)
          driving.delete(id)
          yield* journal(
            `child_stopped:${name}`,
            { kind: 'child_stopped', missionId: id, childRunId: child.runId, cause: { kind: cause } },
            at
          )
        })

      const pause = (id: string, sequence: number, cause: ChildChange, at: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined || child.paused) return

          yield* pauseChild(`pause:${id}:${sequence}`, child.runId, childChanges[cause])
          child.paused = true
          yield* journal(
            `child_paused:${id}:${sequence}`,
            { kind: 'child_paused', missionId: id, childRunId: child.runId, cause: { kind: cause } },
            at
          )
        })

      const resume = (id: string, sequence: number, cause: ChildChange, at: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined || !child.paused) return

          yield* resumeChild(`resume:${id}:${sequence}`, child.runId, childChanges[cause])
          child.paused = false
          yield* journal(
            `child_resumed:${id}:${sequence}`,
            { kind: 'child_resumed', missionId: id, childRunId: child.runId, cause: { kind: cause } },
            at
          )
          yield* outages.applyAnswers(at)
        })

      const planning = new Map<string, Accepted>()
      /** How many replies this PM Run has answered on each Proposal, which names the next reply Step. */
      const proposalReplies = new Map<string, number>()

      /** How many times this PM Run planned each Mission, which names the Steps of the next. */
      const plans = new Map<string, number>()

      /** The Plan Runs an earlier PM started; what its lead decided about them this PM Run cannot tell. */
      const inherited = new Set<string>()

      const asked = new Map<string, Replan>()

      const progress = new Map<string, ReturnType<typeof planProgress>>()

      /** The Plans the PM starts again without asking, once it handled what it is at. */
      const replans: Replan[] = []

      /** The Mission when it is still planned and still this PM's; none once it left, moved on or is hidden. */
      const stillPlanned = (missionId: string, name: string) =>
        Effect.gen(function* () {
          if (ended !== undefined || !ours.has(missionId)) return undefined

          const mission = yield* getMission(name, missionId).pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

          return mission?.status === 'planned' && mission.visionId === visionId ? mission : undefined
        })

      /** Whether planning again after this failure can turn out differently than the Plans before it. */
      const gainedBy = (missionId: string, { cause, openConcerns }: Retryable) => {
        const known = progress.get(missionId) ?? planProgress()

        progress.set(missionId, known)

        return known.gained(cause, openConcerns)
      }

      // The failure reaches the Mission's readers and the lead, who may not see the Plan's Team: name codes, never its summary.
      const planFailed = (accepted: Accepted, attempt: string, failed: PlanFailed) =>
        Effect.gen(function* () {
          if (ended !== undefined) return

          const { failure, detail, retryable } = failed
          const { missionId } = accepted
          const runId = 'runId' in failure ? failure.runId : undefined
          const about = { missionId, failure }

          const { at } = yield* journal(`plan_failed:${attempt}`, { kind: 'plan_failed', ...about })

          const replan: Replan = { accepted, failure }

          const gained = retryable === undefined || gainedBy(missionId, retryable)

          const mayBeDecided = runId !== undefined && inherited.has(runId)

          if (retryable !== undefined && gained && !mayBeDecided) {
            const standing = yield* standingOf(`plan_standing:${attempt}`, {
              runId: retryable.runId,
              failedAt: at,
              missionId
            })

            // The Loop version before asked about it, and its Question may still be open.
            if (standing.why !== 'before_version') {
              replans.push(replan)

              return
            }
          }

          const advice = gained ? failed.advice : retryable.repeated
          const noCloser = gained ? '' : ', and nothing shows it came closer than the Plan before it that failed so'

          const earlier = mayBeDecided
            ? ' An earlier PM started that Plan Run, so you may have decided this before.'
            : ''

          const summary =
            detail !== undefined && failure.kind === 'run-ended'
              ? `its Plan Run ${failure.runId} ${failure.status}: ${detail}`
              : detail === undefined
                ? failureWords(failure)
                : `${failureWords(failure)}: ${detail}`

          const opened = yield* pmAsk(`plan_again:${attempt}`, {
            kind: 'mission_scope',
            question: `Planning Mission ${missionId} failed${gained ? '' : ' again'}: ${summary}${noCloser}. It stays planned.${earlier} Plan it again, or will you plan it?`,
            body: [
              decisionTable(
                ['Field', 'Value'],
                [
                  ['Mission', missionId],
                  ...(runId === undefined ? [] : [['Plan Run', runId]]),
                  ['Failure', summary],
                  ['Next start', nextPlanStart(accepted.goingOn)]
                ]
              )
            ],
            options: [
              {
                id: planAgain,
                label: 'Plan again',
                action: 'Plan again',
                consequence: nextPlanStart(accepted.goingOn)
              },
              {
                id: planItYourself,
                label: 'I will plan it',
                consequence: 'Leaves the Mission planned for you to plan.'
              }
            ],
            recommendation: {
              option: advice.recommendation,
              why: `${advice.reason} ${nextPlanStart(accepted.goingOn)}`
            },
            unanswered: { waits: true },
            subject: { type: 'mission', id: missionId }
          }).pipe(
            Effect.catchTags({
              StepFailed: refusal => Effect.succeed({ refused: refusal.code ?? 'refused' }),
              PmQuestionRefused: refusal => Effect.succeed({ refused: refusal.message })
            })
          )

          if ('refused' in opened)
            return yield* journal(
              `not_asked:${attempt}`,
              { kind: 'plan_not_asked', ...about, detail: clipped(opened.refused) },
              undefined,
              'not_asked'
            )

          asked.set(opened.questionId, replan)
        })

      const planSettled = (accepted: Accepted, result: RunResult) =>
        Effect.gen(function* () {
          const { runId } = result
          const attempt = `${accepted.missionId}:${runId}`

          const failed = (
            failure: PmPlanFailure,
            advice = retry,
            goingOn?: GoingOn,
            retryable?: Retryable,
            detail?: string
          ) => planFailed({ ...accepted, goingOn }, attempt, { failure, advice, detail, retryable })

          const mission = yield* stillPlanned(accepted.missionId, `planned:${runId}`)

          if (mission === undefined) return

          if (result.loop !== plan.id) return yield* failed({ kind: 'not-a-plan', runId })

          if (result.status !== 'completed') {
            const code = result.failure?.code
            const known = code === undefined ? undefined : planFailures.get(code)
            const kept = yield* newestKeptPlan(runId)

            const goingOn =
              kept === undefined ? undefined : { fromPlanRunId: kept.runId, read: kept._tag === 'PlanFound' }

            const retryable =
              code === undefined || known?.repeated === undefined || result.status !== 'failed'
                ? undefined
                : {
                    runId,
                    cause: code,
                    repeated: known.repeated,
                    openConcerns: kept?._tag === 'PlanFound' ? kept.kept.concerns?.length : undefined
                  }

            const failure: PmPlanFailure = {
              kind: 'run-ended',
              runId,
              status: result.status,
              ...(code === undefined ? undefined : { code })
            }

            if (known !== undefined) return yield* failed(failure, known.advice, goingOn, retryable, known.why)

            return yield* failed(failure, retry, goingOn)
          }

          if (mission.gateTaskId === undefined) return yield* failed({ kind: 'no-gate', runId })

          // An Output too large to carry says nothing of what it filed; the gate Task Plan files with its Tasks does.
          if (result.outputTooLarge !== true && !filedBesidesGate(result.output, mission.gateTaskId))
            return yield* failed({ kind: 'no-tasks', runId })

          const activated = yield* activateMission(`activate:${accepted.missionId}:${runId}`, accepted.missionId).pipe(
            Effect.catchTag('StepFailed', failure => Effect.succeed(failure))
          )

          if (activated instanceof StepFailed) {
            if (activated.code !== undefined && lostMission.has(activated.code)) return

            return yield* activated.code === 'mission_has_no_gate'
              ? failed({ kind: 'no-gate', runId })
              : failed({ kind: 'activation-refused', runId, ...codeOf(activated) }, activationRefused)
          }

          if (activated.activated)
            yield* journal(`mission_activated:${accepted.missionId}`, {
              kind: 'mission_activated',
              missionId: accepted.missionId,
              runId
            })

          if (!driving.has(accepted.missionId))
            yield* start(accepted.missionId, { kind: 'mission-active' }, { after: cursor })
        })

      /** What `read` finds of the Plan Run; none once it is gone, after asking the lead. */
      const unlessGone = (accepted: Accepted, runId: string, read: ReturnType<typeof runResult>) =>
        Effect.gen(function* () {
          const result = yield* read.pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

          if (result === undefined && (yield* stillPlanned(accepted.missionId, `gone:${runId}`)) !== undefined)
            yield* planFailed(accepted, `${accepted.missionId}:${runId}`, {
              failure: { kind: 'run-gone', runId },
              advice: retry
            })

          return result
        })

      const follow = (accepted: Accepted, runId: string) =>
        Effect.gen(function* () {
          const result = yield* unlessGone(accepted, runId, runResult(`plan_run:${runId}`, runId))

          if (result === undefined) return

          if (result.loop !== plan.id || settledStatuses.has(result.status)) return yield* planSettled(accepted, result)

          planning.set(runId, accepted)
        })

      const startPlan = (accepted: Accepted, key: string, replan?: Replan, at?: string) =>
        Effect.gen(function* () {
          const attempt = (plans.get(accepted.missionId) ?? 0) + 1
          const name = `${accepted.missionId}#${attempt}`

          plans.set(accepted.missionId, attempt)

          const revision = yield* proposal(`proposal:${name}`, accepted.proposalId, accepted.revision).pipe(
            Effect.catchTag('StepFailed', failure => Effect.succeed(failure))
          )

          if (revision instanceof StepFailed)
            return yield* planFailed(accepted, name, {
              failure: { kind: 'proposal-unread', ...codeOf(revision) },
              advice: proposalUnread
            })

          const { promise, scope, teamId } = revision.mission

          const started = yield* startRun(
            `plan:${name}`,
            { id: 'plan' },
            {
              mode: 'file',
              missionId: accepted.missionId,
              goal: promise,
              scope: { in: [...scope.in], out: [...scope.out] },
              teamId,
              ...(accepted.goingOn === undefined ? undefined : { fromPlanRunId: accepted.goingOn.fromPlanRunId })
            },
            {
              purpose: 'pm:plan',
              idempotencyKey: key,
              scope: { missionId: accepted.missionId },
              teamId,
              defaultRepository: true
            }
          ).pipe(Effect.catchTag('StepFailed', failure => Effect.succeed(failure)))

          if (started instanceof StepFailed)
            return yield* planFailed(accepted, name, {
              failure: { kind: 'start-refused', ...codeOf(started) },
              advice: startRefused
            })

          // A start replayed from the version before went on from no plan but the failed Run's own.
          const failedRunId = replan !== undefined && 'runId' in replan.failure ? replan.failure.runId : undefined
          const goesOn = accepted.goingOn?.read === true && accepted.goingOn.fromPlanRunId === failedRunId

          if (replan !== undefined)
            yield* journal(
              `planned_again:${name}`,
              {
                kind: 'planned_again',
                missionId: accepted.missionId,
                startedRunId: started.runId,
                failure: replan.failure,
                ...(goesOn ? { goesOn: true as const } : undefined)
              },
              at
            )

          return yield* follow(accepted, started.runId)
        })

      const planDueAgain = Effect.gen(function* () {
        for (let due = replans.shift(); due !== undefined; due = replans.shift())
          yield* startPlan(
            due.accepted,
            `plan:${due.accepted.missionId}:${'runId' in due.failure ? due.failure.runId : ''}`,
            due
          )
      })

      const planAccepted = (accepted: Accepted, planRunId: string | undefined) => {
        if (plans.has(accepted.missionId)) return Effect.void

        if (planRunId === undefined) return startPlan(accepted, `plan:${accepted.missionId}`)

        plans.set(accepted.missionId, 1)
        inherited.add(planRunId)

        return follow(accepted, planRunId)
      }

      const acceptedOf = (mission: PmMission): Accepted | undefined =>
        mission.status === 'planned' && mission.proposalId !== undefined && mission.proposalRevision !== undefined
          ? { missionId: mission.id, proposalId: mission.proposalId, revision: mission.proposalRevision }
          : undefined

      for (const mission of snapshot.missions)
        if (mission.status === 'active')
          yield* start(mission.id, { kind: 'mission-active' }, { after: snapshot.cursor })

      yield* outages.ask()

      // An earlier PM's Plan Run, or none for a Mission accepted while no PM was on, is found from the Mission.
      if (visionId !== undefined)
        for (const mission of snapshot.missions) {
          const accepted = acceptedOf(mission)

          if (accepted !== undefined) yield* planAccepted(accepted, mission.planRunId)
        }

      yield* planDueAgain

      // Shapes after the snapshot, so Events recorded meanwhile are read.
      if (visionId !== undefined) yield* proposeMissions(visionId, 'start', 'its PM started on the active Vision')

      /** Follows one Mission's status: a first activation starts its Child Run, a pause pauses it, a cancel stops it. */
      const followStatus = (id: string, to: string, event: RecordedEvent) => {
        const at = event.occurredAt
        const active = { kind: 'mission-active' } as const

        if (to === 'active')
          return Effect.gen(function* () {
            if (driving.has(id)) return yield* resume(id, event.sequence, 'mission-resumed', at)

            const driver = failed.get(id)

            if (driver === undefined) return yield* start(id, active, { after: event.sequence, at })

            const name = yield* activeName(`activated_mission:${id}:${event.sequence}`, id, driver, event)

            if (name !== undefined) yield* restart(id, name, driver, active, event)
          })

        if (to === 'paused') return pause(id, event.sequence, 'mission-paused', at)

        if (to === 'canceled') return stop(id, 'mission-canceled', at)

        if (to === 'completed') return letGo(id)

        return Effect.void
      }

      const handle = (event: RecordedEvent) =>
        Effect.gen(function* () {
          const data = event.data
          const id = text(data.missionId)

          switch (event.type) {
            case 'mission.status_changed': {
              const to = text(data.to)

              if (id !== undefined && to !== undefined && ours.has(id)) yield* followStatus(id, to, event)

              if (missionId !== undefined && id === missionId && to === 'canceled') ended = 'canceled'

              return
            }

            case 'mission.vision_changed': {
              if (visionId === undefined || id === undefined) return

              if (text(data.from) === visionId && text(data.to) !== visionId) {
                ours.delete(id)
                yield* stop(id, 'mission-left', event.occurredAt)

                for (const [runId, accepted] of planning) if (accepted.missionId === id) planning.delete(runId)

                for (const [questionId, { accepted }] of asked)
                  if (accepted.missionId === id) {
                    asked.delete(questionId)
                    yield* withdrawQuestion(`withdraw:${questionId}`, questionId).pipe(
                      Effect.catchTag('StepFailed', () => Effect.void)
                    )
                  }
              }

              if (text(data.to) === visionId && !ours.has(id)) {
                ours.add(id)

                const joined = yield* getMission(`joined:${id}:${event.sequence}`, id)

                if (joined.status === 'active')
                  yield* start(
                    id,
                    { kind: 'mission-joined' },
                    {
                      after: event.sequence,
                      at: event.occurredAt
                    }
                  )
              }

              return
            }

            case 'mission.completed': {
              if (missionId !== undefined && id === missionId) ended = 'completed'

              if (id !== undefined && ours.has(id)) yield* proposeOn(event, `its Mission ${id} completed`)

              return
            }

            case 'vision.measure_moved': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              if (text(data.moved) === 'away' && data.onTarget === false)
                yield* proposeOn(event, `its measure ${text(data.measureId) ?? ''} moved away while off target`)

              return
            }

            case 'vision.shape_requested': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              yield* proposeOn(event, 'its owner asked')

              return
            }

            case 'vision.status_changed': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              const to = text(data.to)

              if (to === 'active') yield* proposeOn(event, 'the Vision became active')

              if (to === 'completed') ended = 'completed'

              if (to === 'canceled') {
                ended = 'canceled'

                for (const id of Array.from(driving.keys())) yield* stop(id, 'vision-canceled', event.occurredAt)
              }

              return
            }

            // pm-mission reads its Mission's Events only, so the PM checks its gates on a change of Vision owner.
            case 'vision.owner_changed': {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              for (const id of driving.keys()) {
                const mission = yield* getMission(`owner:${id}:${event.sequence}`, id)

                if (mission.gateReady) yield* startReadyGate(`gate:${id}:${event.sequence}`, id, event.occurredAt)
              }

              return
            }

            case 'vision.mission_accepted': {
              const proposalId = text(data.proposalId)
              const revision = integer(data.revision)

              if (visionId === undefined || text(data.visionId) !== visionId) return

              if (id === undefined || proposalId === undefined || revision === undefined || plans.has(id)) return

              ours.add(id)

              const mission = yield* stillPlanned(id, `accepted:${id}:${event.sequence}`)

              if (mission === undefined) return

              return yield* planAccepted({ missionId: id, proposalId, revision }, mission.planRunId)
            }

            case questionSettledEvent: {
              yield* outages.settled(event)

              const questionId = text(data.questionId) ?? ''

              for (const [id, given] of givenUp) {
                const driver = failed.get(id)
                const answer = Option.getOrUndefined(pmAnswerOf(event, questionId))

                if (given.questionId !== questionId || driver === undefined || answer === undefined) continue

                given.questionId = undefined

                if (answer.status === 'no_longer_needed') return

                switch (answer.answer) {
                  case startAgain:
                    break
                  case waitForVersion:
                  default:
                    return
                }

                const name = yield* activeName(`again_mission:${questionId}`, id, driver, event)

                if (name !== undefined) yield* restart(id, name, driver, { kind: 'answer', questionId }, event)

                return
              }

              const about = asked.get(questionId)
              const answer = about === undefined ? undefined : Option.getOrUndefined(pmAnswerOf(event, questionId))

              if (about === undefined || answer === undefined) return

              asked.delete(questionId)

              if (answer.status === 'no_longer_needed') return

              switch (answer.answer) {
                case planAgain:
                  break
                case planItYourself:
                default:
                  return
              }

              const { accepted } = about

              if ((yield* stillPlanned(accepted.missionId, `replan:${questionId}`)) !== undefined)
                yield* startPlan(accepted, `plan:${accepted.missionId}:${questionId}`, about, event.occurredAt)

              return
            }

            case proposalRepliedEvent: {
              if (visionId === undefined || text(data.visionId) !== visionId) return

              const proposalId = text(data.proposalId)

              if (proposalId === undefined) return

              const next = (proposalReplies.get(proposalId) ?? 0) + 1

              proposalReplies.set(proposalId, next)

              return yield* answerProposalReply(visionId, proposalId, next, event.occurredAt)
            }

            case runSettledEvent: {
              const settledRunId = text(data.runId) ?? ''
              const planned = planning.get(settledRunId)

              if (planned !== undefined) {
                const result = yield* unlessGone(
                  planned,
                  settledRunId,
                  runResult(`plan_result:${settledRunId}:${event.sequence}`, settledRunId)
                )

                // A failed Plan Run may be resumed before its settlement is read, and settles again.
                if (result !== undefined && !settledStatuses.has(result.status)) return

                planning.delete(settledRunId)

                return result === undefined ? undefined : yield* planSettled(planned, result)
              }

              if (self === undefined || text(data.parentRunId) !== self) return

              for (const [id, child] of driving) {
                if (child.runId !== settledRunId) continue

                driving.delete(id)
                yield* childSettled(id, child, event)

                return
              }

              return
            }

            // A Question a Mission PM handed on to its Vision PM.
            case 'run.question_asked': {
              if (visionId === undefined || data.handedOnTo !== 'vision') return

              if (text(data.visionId) !== undefined && text(data.visionId) !== visionId) return

              return yield* decideVisionQuestion(event, decided)
            }

            case 'decision.recorded': {
              if (visionId === undefined || text(data.scopeType) !== 'vision') return

              if (text(data.visionId) !== undefined && text(data.visionId) !== visionId) return

              const decisionId = text(data.decisionId)

              if (decisionId !== undefined) yield* writeBackDecision(decisionId, 'vision', event.occurredAt)

              return
            }

            // Its Child Runs record each failed Run not retried; across the Missions it drives, the PM asks about them.
            case 'run.failed':
            case 'run.partial': {
              const source = String(event.sequence)
              const failure = hostFailureOf(data, event.type === 'run.failed' ? 'failed' : 'partial', source)

              if (failure !== undefined) yield* outages.failed(failure, source, event.occurredAt)

              return
            }
          }
        })

      /** The Questions this Run decided on a steered turn, each once. */
      const decided: Decided = new Map()

      // A Plan Run still going when its Vision ends is left: its Mission stays planned, and no PM drives it.
      for (; ended === undefined || driving.size > 0; round++) {
        if (givenUp.size === 0) versionCheckAt = undefined

        const until =
          ended === undefined
            ? [outages.due(), versionCheckAt].filter(due => due !== undefined).toSorted()[0]
            : undefined

        const read = yield* nextEvents(`events:${round}`, {
          types: pmEventTypes,
          after: cursor,
          steered: true,
          ...(until === undefined ? undefined : { until })
        })

        cursor = read.cursor

        if (read.steered === true)
          yield* steeredTurn(
            round,
            [...driving.keys()],
            visionId === undefined ? { type: 'mission', id: missionId ?? '' } : { type: 'vision', id: visionId },
            decided
          )

        const startedSteps = stepsStarted(`children:${cursor}:${round}`)

        for (const event of read.events) {
          yield* followNewerVersionStarts(event, startedSteps)
          yield* handle(event)
          yield* planDueAgain
        }

        // A read that found nothing and was not steered waited until its deadline.
        const now = read.events.at(-1)?.occurredAt ?? (read.steered === true ? undefined : until)

        if (ended !== undefined) continue

        yield* outages.ask(now)

        if (now === undefined || versionCheckAt === undefined || now < versionCheckAt) continue

        const turn = `${cursor}:${round}`

        yield* restartOnNewerVersion(turn)
        // By the clock, as `now` may be long past after a pause.
        versionCheckAt = nextVersionCheck(yield* versionCheckedAt(turn))
      }

      const status = ended ?? 'completed'
      const subject = visionId === undefined ? 'Mission' : 'Vision'

      return { status, reason: `Its ${subject} was ${status} and its Child Runs settled` }
    })
})
