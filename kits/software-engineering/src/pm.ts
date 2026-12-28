import {
  action,
  activateMission,
  type ActionSubjectType,
  capabilitiesOf,
  claimMissionPm,
  defineLoop,
  getMission,
  listMissions,
  type MissionCatchUp,
  missionCatchUp,
  nextEvents,
  pauseChild,
  proposal,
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
  stopChild
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import conductor from './conductor'
import plan, { newestKeptPlan } from './plan'
import { pmAnswerOf, pmAsk } from './pm-ask'
import { hostFailureOf, hostOutages } from './pm-host-outage'
import pmMission, { startReadyGate, steeredTurn } from './pm-mission'
import { planProgress } from './pm-plan-progress'
import { proposeMissions } from './pm-proposals'
import { standingOf } from './pm-standing'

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
  questionSettledEvent,
  runSettledEvent
] as const

/** A Mission's Child Run, while it drives it. */
type Driving = { readonly runId: string; paused: boolean }

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

const integer = flow(Schema.decodeUnknownOption(Schema.Int), Option.getOrUndefined)

const filedBesidesGate = (output: Schema.Json | undefined, gateTaskId: string) =>
  Option.match(
    Schema.decodeUnknownOption(Schema.Struct({ tasks: Schema.Array(Schema.Struct({ taskId: Schema.String })) }))(
      output
    ),
    { onNone: () => false, onSome: ({ tasks }) => tasks.some(task => task.taskId !== gateTaskId) }
  )

const settledStatuses: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled', 'expired'])

const planAgain = 'Plan again'

const planItYourself = 'I will plan it'

type Advice = { readonly recommendation: string; readonly reason: string }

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
  readonly failure: string
  readonly advice: Advice
  /** The Plan Run that failed; none when none started. */
  readonly runId?: string
  readonly retryable?: Retryable | undefined
}

const nextPlanStart = (goingOn: GoingOn | undefined) => {
  if (goingOn === undefined) return 'A new Plan Run starts over from the accepted Proposal.'

  return goingOn.read
    ? 'A new Plan Run goes on from the last plan kept and any concerns still open on it.'
    : 'A new Plan Run goes on from the last plan kept and any concerns still open on it, or starts over from the accepted Proposal when none was kept: this PM may not read which.'
}

/** A new Plan of a Mission, and the failure it answers. */
type Replan = {
  readonly accepted: Accepted
  readonly failure: { readonly runId?: string; readonly summary: string }
}

/**
 * The PM Loop of a Vision or a standalone Mission: one Child Run of `pm-mission` drives each of its active Missions,
 * started when the Mission first becomes active, paused and resumed with it, and stopped when it is canceled or leaves
 * the Vision. It completes once its subject completed and its Child Runs settled.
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

      const journal = (
        name: string,
        kind: string,
        subject: { type: ActionSubjectType; id: string },
        reason: string,
        at?: string,
        failure?: Replan['failure']
      ) =>
        action(name, {
          v: 1,
          kind,
          subject,
          reason,
          ...(at === undefined ? undefined : { at }),
          ...(failure === undefined ? undefined : { failure })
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
            yield* journal(
              `not_caught_up:${name}`,
              'not_caught_up',
              { type: 'mission', id },
              `Not caught up on whether a Runner's host failed the oldest from before it started, too many to read at once: ${omitted.failedRuns} failed Runs`
            )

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

      /** Starts a Child Run that reads its Mission's Events from `after`, the Event or snapshot that started it. */
      const start = (id: string, reason: string, after: number, at?: string) =>
        Effect.gen(function* () {
          const count = (started.get(id) ?? 0) + 1
          const name = count === 1 ? `mission:${id}` : `mission:${id}#${count}`

          started.set(id, count)

          const child = yield* startChild(name, pmMission, { missionId: id, after })

          self = child.parentRunId
          driving.set(id, { runId: child.runId, paused: false })
          yield* claimMissionPm(`claim:${name}`, id, child.runId)
          yield* journal(`child_started:${name}`, 'child_started', { type: 'mission', id }, reason, at)
          yield* catchUpOnHosts(name, id)
          yield* outages.applyAnswers(at)
        })

      const stop = (id: string, reason: string, at?: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined) return

          const name = `${id}:${child.runId}`

          yield* stopChild(`stop:${name}`, child.runId, reason)
          yield* releaseMissionPm(`release:${name}`, id, child.runId)
          driving.delete(id)
          yield* journal(`child_stopped:${name}`, 'child_stopped', { type: 'mission', id }, reason, at)
        })

      const pause = (id: string, sequence: number, reason: string, at: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined || child.paused) return

          yield* pauseChild(`pause:${id}:${sequence}`, child.runId, reason)
          child.paused = true
          yield* journal(`child_paused:${id}:${sequence}`, 'child_paused', { type: 'mission', id }, reason, at)
        })

      const resume = (id: string, sequence: number, reason: string, at: string) =>
        Effect.gen(function* () {
          const child = driving.get(id)

          if (child === undefined || !child.paused) return

          yield* resumeChild(`resume:${id}:${sequence}`, child.runId, reason)
          child.paused = false
          yield* journal(`child_resumed:${id}:${sequence}`, 'child_resumed', { type: 'mission', id }, reason, at)
          yield* outages.applyAnswers(at)
        })

      const planning = new Map<string, Accepted>()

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

      // The failure reaches the Mission's readers and the lead, who may not see the Plan's Team: say its cause by its code, never its summary.
      const planFailed = (accepted: Accepted, attempt: string, failed: PlanFailed) =>
        Effect.gen(function* () {
          if (ended !== undefined) return

          const { failure, runId, retryable } = failed
          const { missionId } = accepted

          const { at } = yield* journal(
            `plan_failed:${attempt}`,
            'plan_failed',
            { type: 'mission', id: missionId },
            failure
          )

          const replan: Replan = {
            accepted,
            failure: { ...(runId === undefined ? undefined : { runId }), summary: failure }
          }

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

          const opened = yield* pmAsk(`plan_again:${attempt}`, {
            kind: 'mission_scope',
            prompt: `Planning Mission ${missionId} failed${gained ? '' : ' again'}: ${failure}${noCloser}. It stays planned.${earlier} Plan it again, or will you plan it?`,
            options: [planAgain, planItYourself],
            recommendation: advice.recommendation,
            reason: `${advice.reason} ${nextPlanStart(accepted.goingOn)}`,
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
              'not_asked',
              { type: 'mission', id: missionId },
              `Not asked: Kitman refused its Question (${opened.refused}): ${failure}`
            )

          asked.set(opened.questionId, replan)
        })

      const planSettled = (accepted: Accepted, result: RunResult) =>
        Effect.gen(function* () {
          const { runId } = result
          const attempt = `${accepted.missionId}:${runId}`

          const failed = (failure: string, advice = retry, goingOn?: GoingOn, retryable?: Retryable) =>
            planFailed({ ...accepted, goingOn }, attempt, { failure, advice, runId, retryable })

          const mission = yield* stillPlanned(accepted.missionId, `planned:${runId}`)

          if (mission === undefined) return

          if (result.loop !== plan.id) return yield* failed(`its Run ${runId} is no Plan Run`)

          if (result.status !== 'completed') {
            const code = result.failure?.code
            const known = code === undefined ? undefined : planFailures.get(code)
            const ended = `its Plan Run ${runId} ${result.status}`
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

            if (known !== undefined) return yield* failed(`${ended}: ${known.why}`, known.advice, goingOn, retryable)

            return yield* failed(
              code === undefined || code === 'unknown' ? ended : `${ended} (${code})`,
              retry,
              goingOn
            )
          }

          if (mission.gateTaskId === undefined) return yield* failed(`its Plan Run ${runId} filed no gate Task`)

          // An Output too large to carry says nothing of what it filed; the gate Task Plan files with its Tasks does.
          if (result.outputTooLarge !== true && !filedBesidesGate(result.output, mission.gateTaskId))
            return yield* failed(`its Plan Run ${runId} filed no Tasks besides its gate Task`)

          const activated = yield* activateMission(`activate:${accepted.missionId}:${runId}`, accepted.missionId).pipe(
            Effect.catchTag('StepFailed', failure => Effect.succeed(failure))
          )

          if (activated instanceof StepFailed) {
            if (activated.code !== undefined && lostMission.has(activated.code)) return

            return yield* activated.code === 'mission_has_no_gate'
              ? failed(`its Plan Run ${runId} filed no gate Task`)
              : failed(`Kitman refused to set it active (${activated.code ?? 'refused'})`, activationRefused)
          }

          if (activated.activated)
            yield* journal(
              `mission_activated:${accepted.missionId}`,
              'mission_activated',
              { type: 'mission', id: accepted.missionId },
              `Its Plan Run ${runId} filed its Tasks and gate Task`
            )

          if (!driving.has(accepted.missionId)) yield* start(accepted.missionId, 'Its Mission was planned', cursor)
        })

      /** What `read` finds of the Plan Run; none once it is gone, after asking the lead. */
      const unlessGone = (accepted: Accepted, runId: string, read: ReturnType<typeof runResult>) =>
        Effect.gen(function* () {
          const result = yield* read.pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

          if (result === undefined && (yield* stillPlanned(accepted.missionId, `gone:${runId}`)) !== undefined)
            yield* planFailed(accepted, `${accepted.missionId}:${runId}`, {
              failure: `its Plan Run ${runId} is gone`,
              advice: retry,
              runId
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
              failure: `Kitman could not read its accepted Proposal (${revision.code ?? 'refused'})`,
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
              failure: `Kitman refused to start its Plan Run (${started.code ?? 'refused'})`,
              advice: startRefused
            })

          // A start replayed from the version before went on from no plan but the failed Run's own.
          const goesOn = accepted.goingOn?.read === true && accepted.goingOn.fromPlanRunId === replan?.failure.runId

          if (replan !== undefined)
            yield* journal(
              `planned_again:${name}`,
              'planned_again',
              { type: 'mission', id: accepted.missionId },
              `Started Plan Run ${started.runId}${goesOn ? ', which goes on from the last plan it kept,' : ''} after ${replan.failure.summary}`,
              at,
              replan.failure
            )

          return yield* follow(accepted, started.runId)
        })

      const planDueAgain = Effect.gen(function* () {
        for (let due = replans.shift(); due !== undefined; due = replans.shift())
          yield* startPlan(due.accepted, `plan:${due.accepted.missionId}:${due.failure.runId ?? ''}`, due)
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
        if (mission.status === 'active') yield* start(mission.id, `Mission ${mission.name} is active`, snapshot.cursor)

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

        if (to === 'active')
          return driving.has(id)
            ? resume(id, event.sequence, 'Its Mission was resumed', at)
            : start(id, 'Its Mission became active', event.sequence, at)

        if (to === 'paused') return pause(id, event.sequence, 'Its Mission was paused', at)

        if (to === 'canceled') return stop(id, 'Its Mission was canceled', at)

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
                yield* stop(id, 'Its Mission left the Vision', event.occurredAt)

                for (const [runId, accepted] of planning) if (accepted.missionId === id) planning.delete(runId)

                for (const [questionId, { accepted }] of asked) if (accepted.missionId === id) asked.delete(questionId)
              }

              if (text(data.to) === visionId && !ours.has(id)) {
                ours.add(id)

                const joined = yield* getMission(`joined:${id}:${event.sequence}`, id)

                if (joined.status === 'active')
                  yield* start(id, 'An active Mission joined the Vision', event.sequence, event.occurredAt)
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

                for (const id of Array.from(driving.keys()))
                  yield* stop(id, 'Its Vision was canceled', event.occurredAt)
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
              const about = asked.get(questionId)
              const answer = about === undefined ? undefined : Option.getOrUndefined(pmAnswerOf(event, questionId))

              if (about === undefined || answer === undefined) return

              asked.delete(questionId)

              if (answer.status === 'canceled' || answer.answer !== planAgain) return

              const { accepted } = about

              if ((yield* stillPlanned(accepted.missionId, `replan:${questionId}`)) !== undefined)
                yield* startPlan(accepted, `plan:${accepted.missionId}:${questionId}`, about, event.occurredAt)

              return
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

              for (const [id, child] of driving) if (child.runId === text(data.runId)) driving.delete(id)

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
      const decided = new Set<string>()

      // A Plan Run still going when its Vision ends is left: its Mission stays planned, and no PM drives it.
      for (let round = 1; ended === undefined || driving.size > 0; round++) {
        const until = ended === undefined ? outages.due() : undefined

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

        for (const event of read.events) {
          yield* handle(event)
          yield* planDueAgain
        }

        // A read that found nothing and was not steered waited until its deadline.
        const now = read.events.at(-1)?.occurredAt ?? (read.steered === true ? undefined : until)

        if (ended === undefined) yield* outages.ask(now)
      }

      const status = ended ?? 'completed'
      const subject = visionId === undefined ? 'Mission' : 'Vision'

      return { status, reason: `Its ${subject} was ${status} and its Child Runs settled` }
    })
})
