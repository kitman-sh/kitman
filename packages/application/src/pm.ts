import {
  auditedThroughAgent,
  createId,
  kitmanActorIds,
  safeFailureSummary,
  proposalsRequestedEvent,
  type DecisionThroughAgent,
  type Event,
  type Run,
  type RunActorRef
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, members, missions, pmRuns, runs, visions } from '@kitman/db'
import { readableMission, readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { TaskProgress } from '@kitman/tasks/application'
import { PmAlreadyOn, PmMissionInVision, PmNotAllowed, PmNotOn, PmSubjectClosed } from '@kitman/tasks/domain'
import { and, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { syncBranchesAnewIn } from './branch-sync-records'
import { ApplicationNotFoundError } from './errors'
import { storeEventIn } from './event.service'
import { pmEventKeys } from './mission-event-names'
import { pmEvent } from './pm-event-envelope'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { admitIn } from './program-run/admission'
import { stopIn } from './program-run/lifecycle'
import { endPmTurnsHeldByIn, pmStoppedReason } from './program-run/pm-turn'
import { type StoreContext, unsettledStatuses } from './program-run/shared'
import { showPmIn, type PmShow, type PmShowRequest } from './pm-show'
import { pauseIn, unpauseIn } from './run-pause'

/** The PM Loop every PM Run runs. */
export const pmLoop = 'pm'

/** What a PM drives: a Vision, or a Mission that serves no Vision. */
export type PmSubject = { readonly kind: 'vision' | 'mission'; readonly id: string }

export type PmRun = { readonly runId: string; readonly status: Run['status'] }

/** Set when the person decided it through their own agent, which the audit log then names with what they said. */
type MadeThrough = { readonly through?: DecisionThroughAgent | undefined }

export type PmStart = MadeThrough & {
  readonly workspaceId: string
  readonly subject: PmSubject
  /** The person turning it on, who owns its Run. */
  readonly personId: string
  /** A retry with the same key from the same person returns the Run the first started. */
  readonly idempotencyKey: string
}

export type PmStop = MadeThrough & {
  readonly workspaceId: string
  readonly subject: PmSubject
  readonly personId: string
}

export type ProposalsRequest = MadeThrough & {
  readonly workspaceId: string
  readonly visionId: string
  readonly personId: string
}

export interface PmStore {
  /**
   * Starts the subject's PM Run as the person, and makes it the subject's PM in the same transaction, only while it has
   * none. Refused with PmAlreadyOn naming the Run that is.
   */
  readonly startPm: (start: PmStart) => Effect.Effect<PmRun, Error>
  /** Cancels the subject's PM Run and, with it, its Child Runs; ending it clears the subject's PM. */
  readonly stopPm: (stop: PmStop) => Effect.Effect<PmRun, Error>
  /** The subject's PM as the fiber's TeamReader may see it: its state, actions and spend. */
  readonly showPm: (request: PmShowRequest) => Effect.Effect<PmShow, Error>
  /**
   * Records the person's ask that the Vision's PM shape, as a `vision.shape_requested` Event its PM reads, now or after a
   * pause or restart. For the Vision's owner or a Workspace admin who can see it; PmNotAllowed for anyone else.
   */
  readonly requestProposals: (request: ProposalsRequest) => Effect.Effect<{ readonly eventId: string }, Error>
}

/** The `vision.shape_requested` Event of one ask. */
export const proposalsRequestedOf = (
  request: ProposalsRequest & { readonly occurrence: string; readonly at: Date }
): Event => {
  const { scope, id } = pmEventKeys(proposalsRequestedEvent, request.visionId, request.occurrence)

  return pmEvent({
    eventType: proposalsRequestedEvent,
    workspaceId: request.workspaceId,
    producer: 'task_management',
    subject: { kind: 'vision', id: request.visionId },
    version: request.at.getTime(),
    at: request.at,
    id,
    scope,
    occurrence: request.occurrence,
    correlation: { visionId: request.visionId },
    data: { visionId: request.visionId, requestedBy: request.personId }
  })
}

/** Who Kitman pauses and resumes a PM Run as when its subject is paused or resumed. */
const subjectFollower: RunActorRef = { actorType: 'agent', actorId: kitmanActorIds.pmSubject }

/** A PM Run and its Child Runs work on no Task, so stopping them moves none. */
const noTask = () => Effect.die(new Error('A PM Run has no Task to move'))

const noTaskProgress = TaskProgress.of({ applyMilestone: noTask, reopen: noTask, complete: noTask })

/**
 * The subject's status, PM and the people who may turn it on, not found when private to people `reader` is not among;
 * locked unless `lock` is false.
 */
const subjectRow = (
  tx: Transaction,
  workspaceId: string,
  subject: PmSubject,
  options: { readonly lock?: boolean; readonly reader?: TeamReaderValue } = {}
) =>
  Effect.gen(function* () {
    if (subject.kind === 'vision') {
      const read = tx
        .select({ name: visions.name, status: visions.status, pmRunId: visions.pmRunId, ownerId: visions.ownerId })
        .from(visions)
        .where(
          and(
            eq(visions.id, subject.id),
            eq(visions.workspaceId, workspaceId),
            readableVision(visions.id, options.reader)
          )
        )
        .limit(1)

      const [vision] = yield* options.lock === false ? read : read.for('no key update')

      if (vision === undefined) return yield* new ApplicationNotFoundError('Vision not found')

      return {
        name: vision.name,
        status: vision.status,
        pmRunId: vision.pmRunId,
        people: [vision.ownerId],
        visionId: null
      }
    }

    const read = tx
      .select({
        name: missions.name,
        status: missions.status,
        pmRunId: missions.pmRunId,
        leadId: missions.leadId,
        visionId: missions.visionId
      })
      .from(missions)
      .where(
        and(
          eq(missions.id, subject.id),
          eq(missions.workspaceId, workspaceId),
          readableMission(missions.id, options.reader)
        )
      )
      .limit(1)

    const [mission] = yield* options.lock === false ? read : read.for('no key update')

    if (mission === undefined) return yield* new ApplicationNotFoundError('Mission not found')

    return {
      name: mission.name,
      status: mission.status,
      pmRunId: mission.pmRunId,
      people: [mission.leadId],
      visionId: mission.visionId
    }
  })

const refuseStranger = (tx: Transaction, workspaceId: string, personId: string, people: readonly (string | null)[]) =>
  Effect.gen(function* () {
    if (people.includes(personId)) return

    const [membership] = yield* tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.organizationId, workspaceId), eq(members.userId, personId)))
      .limit(1)

    if (membership?.role !== 'owner' && membership?.role !== 'admin') return yield* new PmNotAllowed()
  })

/** Refuses a PM for a Mission that serves a Vision, naming it, and for a completed or canceled subject. */
const refuseUndrivable = (subject: PmSubject, row: { readonly status: string; readonly visionId: string | null }) =>
  Effect.gen(function* () {
    if (row.visionId !== null) return yield* new PmMissionInVision({ missionId: subject.id, visionId: row.visionId })

    if (row.status === 'completed' || row.status === 'canceled')
      return yield* new PmSubjectClosed({ status: row.status })
  })

/** Where a PM Run of `subject` is recorded. */
const subjectColumns = (subject: PmSubject) =>
  subject.kind === 'vision' ? { visionId: subject.id } : { missionId: subject.id }

const setPm = (tx: Transaction, subject: PmSubject, runId: string) =>
  subject.kind === 'vision'
    ? tx
        .update(visions)
        .set({ pmRunId: runId })
        .where(and(eq(visions.id, subject.id), isNull(visions.pmRunId)))
        .returning({ id: visions.id })
    : tx
        .update(missions)
        .set({ pmRunId: runId })
        .where(and(eq(missions.id, subject.id), isNull(missions.pmRunId)))
        .returning({ id: missions.id })

/** Records what a person decided through their own agent; what they do themselves the PM Run already names them for. */
const recordThroughAgentIn = (
  tx: Transaction,
  decided: MadeThrough & {
    readonly workspaceId: string
    readonly subject: PmSubject
    readonly title: string
    readonly runId?: string
  },
  action: 'pm_turned_on' | 'pm_turned_off' | 'shape_requested'
) =>
  Effect.gen(function* () {
    const { through, workspaceId, subject, title, runId } = decided

    if (through === undefined) return

    const { metadata, ...actor } = auditedThroughAgent(through, {
      title,
      ...subjectColumns(subject),
      ...(runId === undefined ? undefined : { runId })
    })

    yield* tx.insert(auditEvents).values({
      id: createId(),
      workspaceId,
      ...actor,
      action: `${subject.kind}.${action}`,
      entityType: subject.kind,
      entityId: subject.id,
      metadataJson: metadata,
      createdAt: yield* currentDate
    })
  })

const runStatus = (tx: Transaction, runId: string) =>
  Effect.map(
    tx.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)).limit(1),
    ([row]) => row?.status ?? 'canceled'
  )

export const pmStore = ({ db, noticed, redactorForIn, similarService }: StoreContext): PmStore => ({
  startPm: start =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { workspaceId, subject, personId, idempotencyKey, through } = start
          // Locked first, so two turn-ons of one subject, and a retry of one, take turns.
          const row = yield* subjectRow(tx, workspaceId, subject, { reader: { person: personId } })

          const [retried] = yield* tx
            .select({ runId: pmRuns.runId })
            .from(pmRuns)
            .where(
              and(
                eq(pmRuns.workspaceId, workspaceId),
                eq(pmRuns.startedBy, personId),
                eq(pmRuns.idempotencyKey, idempotencyKey),
                subject.kind === 'vision' ? eq(pmRuns.visionId, subject.id) : eq(pmRuns.missionId, subject.id)
              )
            )
            .limit(1)

          if (retried !== undefined) return { runId: retried.runId, status: yield* runStatus(tx, retried.runId) }

          yield* refuseStranger(tx, workspaceId, personId, row.people)
          yield* refuseUndrivable(subject, row)

          if (row.pmRunId !== null) return yield* new PmAlreadyOn({ runId: row.pmRunId })

          const scope = subjectColumns(subject)

          const run = yield* admitIn(
            tx,
            {
              workspaceId,
              loop: pmLoop,
              input: scope,
              actor:
                through === undefined
                  ? { actorType: 'human', actorId: personId }
                  : { actorType: 'delegated_agent', actorId: through.agentId },
              requestedByUserId: personId,
              ...(through === undefined ? { startedByPerson: true } : undefined),
              ...scope,
              purpose: 'pm'
            },
            { redactorForIn, similar: similarService }
          )

          if ((yield* setPm(tx, subject, run.id)).length === 0)
            return yield* Effect.die('The PM changed under its lock')

          yield* tx.insert(pmRuns).values({
            runId: run.id,
            workspaceId,
            ...scope,
            startedBy: personId,
            idempotencyKey
          })
          yield* recordThroughAgentIn(tx, { ...start, title: row.name, runId: run.id }, 'pm_turned_on')
          yield* syncBranchesAnewIn(tx, subject)

          return { runId: run.id, status: run.status }
        })
      )
      .pipe(noticed),
  stopPm: stop =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          // Read unlocked: the Run is locked first, as a settling Run locks it before it clears its subject's PM.
          const row = yield* subjectRow(tx, stop.workspaceId, stop.subject, {
            lock: false,
            reader: { person: stop.personId }
          })

          yield* refuseStranger(tx, stop.workspaceId, stop.personId, row.people)

          if (row.pmRunId === null) return yield* new PmNotOn()

          yield* stopIn(
            tx,
            row.pmRunId,
            stop.through === undefined
              ? 'Abandoned: the PM was turned off'
              : `Abandoned: the PM was turned off through ${stop.through.agentName}`,
            stop.personId
          )
          yield* recordThroughAgentIn(tx, { ...stop, title: row.name, runId: row.pmRunId }, 'pm_turned_off')

          return { runId: row.pmRunId, status: yield* runStatus(tx, row.pmRunId) }
        })
      )
      .pipe(noticed),
  requestProposals: request =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const subject = { kind: 'vision', id: request.visionId } as const

          const row = yield* subjectRow(tx, request.workspaceId, subject, {
            lock: false,
            reader: { person: request.personId }
          })

          yield* refuseStranger(tx, request.workspaceId, request.personId, row.people)

          const asked = proposalsRequestedOf({ ...request, occurrence: createId(), at: yield* currentDate })

          yield* intakeIn(tx, yield* storeEventIn(tx, asked))
          yield* recordThroughAgentIn(tx, { ...request, subject, title: row.name }, 'shape_requested')

          return { eventId: asked.id }
        })
      )
      .pipe(noticed),
  showPm: request => showPmIn(db, request)
})

/**
 * Lets go of what a PM Run, or a PM's Child Run, held once it settled, in the transaction that settled it: its subject
 * has no PM until someone turns one on again, and a Mission it drove is driven by none.
 */
export const pmRunEndedIn = (tx: Transaction, run: { readonly id: string; readonly status: string }) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* endPmTurnsHeldByIn(tx, run.id, pmStoppedReason(run.status))
    yield* tx.update(visions).set({ pmRunId: null }).where(eq(visions.pmRunId, run.id))
    yield* tx.update(missions).set({ pmRunId: null }).where(eq(missions.pmRunId, run.id))
    yield* tx.update(missions).set({ pmChildRunId: null }).where(eq(missions.pmChildRunId, run.id))
    yield* tx
      .update(pmRuns)
      .set({ endedAt: now })
      .where(and(eq(pmRuns.runId, run.id), isNull(pmRuns.endedAt)))
  })

/**
 * Makes a PM Run being retried its subject's PM again, only while the subject has none, refused with PmAlreadyOn naming
 * the one it has, and only while a PM may drive it, as a turn on is. Any other Run is left as it is.
 */
export const retakePmIn = (tx: Transaction, run: { readonly id: string }) =>
  Effect.gen(function* () {
    const [pm] = yield* tx.select().from(pmRuns).where(eq(pmRuns.runId, run.id)).limit(1)

    if (pm === undefined) return

    const subject: PmSubject =
      pm.visionId !== null ? { kind: 'vision', id: pm.visionId } : { kind: 'mission', id: pm.missionId ?? '' }

    const row = yield* subjectRow(tx, pm.workspaceId, subject)

    if (row.pmRunId !== null && row.pmRunId !== run.id) return yield* new PmAlreadyOn({ runId: row.pmRunId })

    yield* refuseUndrivable(subject, row)
    yield* setPm(tx, subject, run.id)
    yield* tx.update(pmRuns).set({ endedAt: null }).where(eq(pmRuns.runId, run.id))
    yield* syncBranchesAnewIn(tx, subject)
  })

/**
 * Pauses, resumes or cancels the subject's PM Run as its status moves, in the transaction of the change; its Child
 * Runs wait with it, and are canceled with it. A PM Run a person paused is left for them to resume.
 */
export const followPmSubjectIn = (
  tx: Transaction,
  subject: PmSubject,
  change: { readonly from?: string | undefined; readonly to?: string | undefined }
) =>
  Effect.gen(function* () {
    const [row] =
      subject.kind === 'vision'
        ? yield* tx.select({ pmRunId: visions.pmRunId }).from(visions).where(eq(visions.id, subject.id)).limit(1)
        : yield* tx
            .select({ pmRunId: missions.pmRunId })
            .from(missions)
            .where(and(eq(missions.id, subject.id), isNull(missions.visionId)))
            .limit(1)

    const runId = row?.pmRunId ?? null

    if (runId === null) return

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (run === undefined || !unsettledStatuses.includes(run.status)) return

    if (change.to === 'paused') {
      yield* pauseIn(tx, runId, subjectFollower, `Its ${subject.kind === 'vision' ? 'Vision' : 'Mission'} was paused`)

      return
    }

    if (change.from === 'paused' && change.to === 'active') {
      if (run.pausedAt !== null && run.pausedByJson?.actorId === subjectFollower.actorId)
        yield* unpauseIn(
          tx,
          run,
          subjectFollower,
          `Its ${subject.kind === 'vision' ? 'Vision' : 'Mission'} was resumed`
        )

      return
    }

    if (change.to === 'canceled')
      yield* stopIn(
        tx,
        runId,
        safeFailureSummary(`Its ${subject.kind === 'vision' ? 'Vision' : 'Mission'} was canceled`)
      ).pipe(Effect.provideService(TaskProgress, noTaskProgress))
  })
