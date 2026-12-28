import { runActorId, safeFailureSummary, type Run } from '@kitman/core'
import { substantiveCriteria } from '@kitman/core/question-split'
import { redactCredentials } from '@kitman/core/redaction'
import { newerKitmanVersion } from '@kitman/core/release-channel'
import { currentDate } from '@kitman/core/time'
import {
  changeRequests,
  labels,
  missions,
  proposalRevisions,
  questions,
  repoBindings,
  runs,
  stepAttempts,
  taskLabels,
  tasks
} from '@kitman/db'
import {
  missionReadByEveryReaderOfVision,
  readableRun,
  readableTeam,
  runReadByEveryReaderOfVision,
  teamReadByEveryReaderOfRun
} from '@kitman/db/team-reader'
import {
  isParkedByPm,
  MilestoneId,
  MissionId,
  priorityFromValue,
  TaskId,
  TaskTypeId,
  TeamId,
  WorkflowStateId
} from '@kitman/tasks/domain'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { actsForOf, type CitedSubject, proposedAt, recordCitations } from '../cited-proposals'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { planOutOfScopeOf } from '../oversight'
import type { Transaction } from '../program-journal'
import { runSubjectsIn } from '../run-events'
import { idleNowIn } from '../run-idle'
import { onlineRunnersOf, reaches } from '../runner-fit'
import { narrowedKind } from '../split-offs'
import { steersOf } from '../steering'
import { type ChangeRequestRepository, forgeRepositoryOf } from './forge-effects'
import { lockRunAfterItsSteps, stopIn } from './lifecycle'
import { anyPmRunOfIn, requireReadableRun } from './missions'
import { backlogStateOf, isClosedTask, requireMissionPm, requirePmMission, requirePmTask } from './park-task'
import { followUpDigest } from './plan-tasks'
import { type ProgramLease, type StoreContext, requireRunLease, unsettledStatuses } from './shared'

/** Why a PM builds a Task it narrowed, and why it then takes the Task over. */
const narrowedPurpose = 'pm:narrowed'

const takeoverPurpose = 'pm:takeover'

const groundsRuns = 10

const groundsSteps = 40

const groundsFailureChars = 500

export type PurposedRun = { readonly runId: string; readonly status: Run['status']; readonly steer?: string }

export type DiagnosisGrounds = {
  readonly task: {
    readonly id: string
    readonly key: string
    readonly title: string
    readonly promise?: string
    readonly description?: string
    readonly acceptanceCriteria: readonly string[]
    readonly labels: readonly string[]
    /** A person created it or is assigned to it. */
    readonly requestedByPerson: boolean
    readonly closed: boolean
    readonly parked: boolean
    /** Not every reader of the calling Run may read its Team, so its content is left out. */
    readonly withheld?: true
  }
  readonly mission: {
    readonly id: string
    readonly name: string
    readonly promise?: string
    readonly outOfScope: readonly string[]
  }
  readonly runs: readonly {
    readonly id: string
    readonly loop: string
    readonly purpose?: string
    readonly status: Run['status']
    readonly failure?: string
    readonly steps: readonly { readonly name: string; readonly status: string; readonly failure?: string }[]
    /** Not every reader of the calling Run may read its Team, so its Steps and failure are left out. */
    readonly withheld?: true
  }[]
  readonly narrowed?: PurposedRun
  readonly takeover?: PurposedRun
}

export type NarrowTaskRequest = {
  readonly taskId: string
  readonly missionId: string
  readonly keep: readonly string[]
  readonly splitOff?: {
    readonly title: string
    readonly promise: string
    readonly body: string
    readonly criteria: readonly string[]
  }
  readonly dropped?: readonly string[]
  readonly approvedByQuestionId?: string
}

export type TaskNarrowed = {
  readonly taskId: string
  readonly splitOff?: { readonly taskId: string; readonly taskKey: string }
}

export type IdleRunStop = { readonly outcome: 'stopped' | 'settled' | 'moving' }

export type LandingGroundsRequest = {
  readonly missionId: string
  readonly taskId: string
  readonly changeRequestId?: string
  /** The id or key of a Task the landing may wait for. */
  readonly blocker?: string
}

/** What a stopped landing depends on, with the branches whose heads only its forge knows. */
export type LandingTarget = {
  readonly branches?: {
    readonly repository: ChangeRequestRepository
    readonly number: string
    readonly source: string
    readonly target: string
  }
  readonly runnerVersions?: { readonly oldest: string; readonly newest: string }
  readonly blocker?: {
    readonly taskId: string
    readonly done: boolean
    readonly closed: boolean
    readonly parked: boolean
  }
}

export type LessonRequest = {
  readonly step: string
  readonly missionId: string
  readonly about: 'mission' | 'vision'
  readonly text: string
}

export type PmLesson = {
  readonly runId: string
  readonly workspaceId: string
  readonly actsFor: string
  readonly subject: { readonly missionId: string } | { readonly visionId: string }
  readonly text: string
}

export type LessonProposal =
  | { readonly status: 'proposed'; readonly memoryId: string }
  | { readonly status: 'already_proposed' }

export interface PmNonconvergenceStore {
  /**
   * What the Mission's PM diagnoses a Task from: the Task, the Mission's Promise and out-of-scope list, the Task's latest
   * Runs its Delivery Owner may read with their Steps and failures, and the latest narrowed rebuild and take-over a PM of
   * the Mission ever started. The content of a Task or Run whose Team not every reader of the calling Run may read is
   * left out. The same authority as `parkTask`; a Task of a Team its Delivery Owner may not read is not found.
   */
  readonly diagnosisGrounds: (
    lease: ProgramLease,
    of: { readonly taskId: string; readonly missionId: string }
  ) => Effect.Effect<DiagnosisGrounds, Error>
  /**
   * Leaves the Task the criteria in `keep` and files those of `splitOff` as a Backlog Task of its Mission related to it,
   * in one transaction. A second `splitOff` returns the Task split off before and edits nothing, or is refused with
   * narrowed_before when it would also drop a criterion the Task still lists. The same authority as `parkTask`; refused
   * with task_closed, with narrow_criteria_mismatch unless each criterion goes to exactly one place,
   * with narrow_takes_all when the Task would keep none, and with narrow_not_approved when it drops one that no person's
   * answer to `approvedByQuestionId`, a human-only Question of the calling Run, approved.
   */
  readonly narrowTask: (lease: ProgramLease, request: NarrowTaskRequest) => Effect.Effect<TaskNarrowed, Error>
  /**
   * What the landing of a Task of the Mission depends on: its ChangeRequest's branches, the oldest and newest version its
   * Team's online Runners report, and how `blocker` stands. The same authority as `parkTask`; a ChangeRequest of another
   * Team is left out, and so is a ChangeRequest, its repository or a blocker that its Delivery Owner or any reader of the
   * calling Run may not read.
   */
  readonly landingTarget: (lease: ProgramLease, of: LandingGroundsRequest) => Effect.Effect<LandingTarget, Error>
  /** Stops a Run of the Mission that is idle now; one that settled, or moves again, is left as it is. */
  readonly stopIdleRun: (
    lease: ProgramLease,
    stop: { readonly missionId: string; readonly runId: string; readonly reason: string }
  ) => Effect.Effect<IdleRunStop, Error>
  /**
   * `make` stores the lesson, calling `record` in the transaction that inserts it, so a Step stores one. The same
   * authority as `parkTask`; about the Vision, refused with mission_without_vision when the Mission serves none, and
   * with vision_seen_more_widely unless everyone who may see it may read the Run and the Mission.
   */
  readonly proposeLesson: (
    lease: ProgramLease,
    request: LessonRequest,
    make: (
      lesson: PmLesson,
      record: (tx: Transaction, subject: CitedSubject) => Effect.Effect<void, Error>
    ) => Effect.Effect<LessonProposal, Error>
  ) => Effect.Effect<LessonProposal, Error>
}

const failureOf = (failure: string | null) =>
  failure === null ? undefined : { failure: redactCredentials(failure).slice(0, groundsFailureChars) }

const missionScopeOf = (tx: Transaction, missionId: string) =>
  Effect.gen(function* () {
    const [mission] = yield* tx
      .select({ name: missions.name, promise: missions.promise, proposed: proposalRevisions.payloadJson })
      .from(missions)
      .leftJoin(
        proposalRevisions,
        and(
          eq(proposalRevisions.proposalId, missions.proposalId),
          eq(proposalRevisions.revisionNumber, missions.proposalRevision)
        )
      )
      .where(eq(missions.id, missionId))
      .limit(1)

    return mission ?? (yield* new ApplicationNotFoundError(`Mission ${missionId} not found`))
  })

const stepsOf = (tx: Transaction, runIds: readonly string[]) =>
  Effect.gen(function* () {
    if (runIds.length === 0) return new Map<string, DiagnosisGrounds['runs'][number]['steps']>()

    const attempts = yield* tx
      .selectDistinctOn([stepAttempts.runId, stepAttempts.stepKey], {
        runId: stepAttempts.runId,
        name: stepAttempts.stepKey,
        status: stepAttempts.status,
        failure: stepAttempts.failureSummary,
        sequence: stepAttempts.sequence
      })
      .from(stepAttempts)
      .where(inArray(stepAttempts.runId, [...runIds]))
      .orderBy(stepAttempts.runId, stepAttempts.stepKey, desc(stepAttempts.attempt))

    return new Map(
      runIds.map(runId => [
        runId,
        attempts
          .filter(attempt => attempt.runId === runId)
          .toSorted((a, b) => a.sequence - b.sequence)
          .slice(-groundsSteps)
          .map(({ name, status, failure }) => ({ name, status, ...failureOf(failure) }))
      ])
    )
  })

/** Whether everyone who may read the Run `runId` may read what `teamId` owns. */
const sharedWithReadersOf = (tx: Transaction, runId: string, teamId: string | null) =>
  Effect.map(
    tx.execute<{ shared: boolean }>(sql`SELECT ${teamReadByEveryReaderOfRun(sql`${teamId}::text`, runId)} AS shared`),
    ({ rows }) => rows[0]?.shared === true
  )

/**
 * The latest Run of the Task with `purpose` that a PM of the Mission started; any Loop may start one with that purpose.
 * Its steer is left out unless every reader of the calling Run may read its Team.
 */
const purposedRunOf = (
  tx: Transaction,
  of: { readonly workspaceId: string; readonly missionId: string; readonly taskId: string; readonly callerId: string },
  purpose: string
) =>
  Effect.gen(function* () {
    const candidates = yield* tx
      .select({
        id: runs.id,
        status: runs.status,
        teamId: runs.teamId,
        parentRunId: runs.parentRunId,
        startedByRunId: runs.startedByRunId
      })
      .from(runs)
      .where(and(eq(runs.workspaceId, of.workspaceId), eq(runs.taskId, of.taskId), eq(runs.purpose, purpose)))
      .orderBy(desc(runs.createdAt), desc(runs.id))

    for (const run of candidates) {
      const starter = run.startedByRunId ?? run.parentRunId

      if (starter === null || !(yield* anyPmRunOfIn(tx, of.workspaceId, of.missionId, [starter]))) continue

      const [steer] = (yield* sharedWithReadersOf(tx, of.callerId, run.teamId)) ? yield* steersOf(tx, run.id) : []

      return { runId: run.id, status: run.status, ...(steer === undefined ? undefined : { steer: steer.text }) }
    }

    return undefined
  })

const landingBranchesOf = (
  tx: Transaction,
  of: {
    readonly workspaceId: string
    readonly person: string | undefined
    readonly callerId: string
    /** The Team of the Task it lands. */
    readonly teamId: string
    readonly changeRequestId: string
  }
) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({ changeRequest: changeRequests, repositoryTeamId: repoBindings.teamId })
      .from(changeRequests)
      .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
      .where(
        and(
          eq(changeRequests.id, of.changeRequestId),
          eq(changeRequests.workspaceId, of.workspaceId),
          or(isNull(changeRequests.teamId), eq(changeRequests.teamId, of.teamId)),
          readableTeam(changeRequests.teamId, { person: of.person }),
          readableTeam(repoBindings.teamId, { person: of.person })
        )
      )
      .limit(1)

    if (found === undefined) return undefined

    const { changeRequest, repositoryTeamId } = found

    for (const teamId of new Set([changeRequest.teamId, repositoryTeamId]))
      if (!(yield* sharedWithReadersOf(tx, of.callerId, teamId))) return undefined

    const repository = forgeRepositoryOf(changeRequest)

    return repository === undefined
      ? undefined
      : {
          repository,
          number: changeRequest.externalId,
          source: changeRequest.sourceBranch,
          target: changeRequest.targetBranch
        }
  })

const labelsOf = (tx: Transaction, taskId: string) =>
  tx
    .select({ name: labels.name })
    .from(taskLabels)
    .innerJoin(labels, eq(labels.id, taskLabels.labelId))
    .where(eq(taskLabels.taskId, taskId))
    .orderBy(asc(labels.name))

const blockerOf = (
  tx: Transaction,
  of: {
    readonly workspaceId: string
    readonly person: string | undefined
    readonly callerId: string
    readonly blocker: string
  }
) =>
  Effect.gen(function* () {
    const [task] = yield* tx
      .select({ id: tasks.id, teamId: tasks.teamId, stateCategory: tasks.stateCategory })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, of.workspaceId),
          or(eq(tasks.id, of.blocker), eq(tasks.taskKey, of.blocker)),
          readableTeam(tasks.teamId, { person: of.person })
        )
      )
      .limit(1)

    if (task === undefined || !(yield* sharedWithReadersOf(tx, of.callerId, task.teamId))) return undefined

    const parked = (yield* labelsOf(tx, task.id)).some(isParkedByPm)

    return { taskId: task.id, done: task.stateCategory === 'completed', closed: isClosedTask(task), parked }
  })

/** The oldest and newest version the online Runners report that take the Team's Runs `person` requests. */
const runnerVersionsOf = (
  tx: Transaction,
  of: { readonly workspaceId: string; readonly teamId: string; readonly person: string | undefined }
) =>
  Effect.gen(function* () {
    const online = yield* onlineRunnersOf(tx, {
      workspaceId: of.workspaceId,
      teamIds: [of.teamId],
      now: yield* currentDate
    })

    const work = { teamId: of.teamId, requestedByUserId: of.person ?? null, heldFor: null }

    const versions = online
      .flatMap(runner => (runner.version !== undefined && reaches(runner, work, true) ? [runner.version] : []))
      .toSorted((a, b) => (newerKitmanVersion(a, b) ? 1 : newerKitmanVersion(b, a) ? -1 : 0))

    const [oldest] = versions
    const newest = versions.at(-1)

    return oldest === undefined || newest === undefined ? undefined : { oldest, newest }
  })

/** Refuses criteria dropped from the Mission with no person's answer to a human-only Question of the calling Run. */
const requireApproval = (tx: Transaction, runId: string, questionId: string | undefined) =>
  Effect.gen(function* () {
    const [question] =
      questionId === undefined
        ? []
        : yield* tx
            .select({ humanOnly: questions.humanOnly, status: questions.status, answer: questions.answerJson })
            .from(questions)
            .where(and(eq(questions.id, questionId), eq(questions.runId, runId)))
            .limit(1)

    const approved =
      question?.humanOnly === true &&
      question.status === 'answered' &&
      question.answer?.answeredByUserId !== undefined &&
      question.answer.byDefault !== true &&
      question.answer.byAuto !== true

    if (!approved)
      return yield* new ApplicationError(
        'narrow_not_approved',
        "Dropping a criterion changes the Mission's scope, which only a person's answer to a human-only Question of this Run approves"
      )
  })

/** The Vision the Mission serves, as the subject of what the Run `runId` writes for everyone who may see it. */
const visionToldBy = (
  tx: Transaction,
  runId: string,
  mission: { readonly id: string; readonly visionId: string | null }
) =>
  Effect.gen(function* () {
    const { id, visionId } = mission

    if (visionId === null)
      return yield* new ApplicationError('mission_without_vision', `Mission ${id} serves no Vision`)

    const { rows } = yield* tx.execute<{ shared: boolean }>(
      sql`SELECT (${runReadByEveryReaderOfVision(runId, visionId)} AND ${missionReadByEveryReaderOfVision(id, visionId)}) AS shared`
    )

    if (rows[0]?.shared !== true)
      return yield* new ApplicationError(
        'vision_seen_more_widely',
        `Not everyone who sees the Vision of Mission ${id} may read the Mission and this Run`
      )

    return visionId
  })

export const pmNonconvergenceStore = ({
  db,
  taskCommands,
  noticed,
  redactorFor
}: StoreContext): PmNonconvergenceStore => ({
  diagnosisGrounds: (lease, of) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run: caller, reader, task } = yield* requirePmTask(tx, lease, of, 'diagnoses one of its Tasks')

        const [readable] = yield* tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, task.id), readableTeam(tasks.teamId, { person: reader.person })))
          .limit(1)

        if (readable === undefined)
          return yield* new ApplicationNotFoundError(`Task ${of.taskId} not found in Mission ${of.missionId}`)

        const shared = yield* sharedWithReadersOf(tx, caller.id, task.teamId)
        const mission = yield* missionScopeOf(tx, of.missionId)

        const outOfScope = [
          ...(mission.proposed?.mission?.scope.out ?? []),
          ...(shared ? yield* planOutOfScopeOf(tx, { origin: task.originJson }) : [])
        ]

        const carried = yield* labelsOf(tx, task.id)

        const latest = yield* tx
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.workspaceId, caller.workspaceId),
              eq(runs.taskId, task.id),
              readableRun({ person: reader.person })
            )
          )
          .orderBy(desc(runs.createdAt), desc(runs.id))
          .limit(groundsRuns)

        const sharedRuns = new Set(
          (yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                inArray(
                  runs.id,
                  latest.map(run => run.id)
                ),
                teamReadByEveryReaderOfRun(runs.teamId, caller.id)
              )
            )).map(run => run.id)
        )

        const steps = yield* stepsOf(tx, [...sharedRuns])

        const scope = { workspaceId: caller.workspaceId, missionId: of.missionId, taskId: task.id, callerId: caller.id }
        const narrowed = yield* purposedRunOf(tx, scope, narrowedPurpose)
        const takeover = yield* purposedRunOf(tx, scope, takeoverPurpose)

        return {
          task: {
            id: task.id,
            ...(shared
              ? {
                  key: task.taskKey,
                  title: task.title,
                  ...(task.promise === null ? undefined : { promise: task.promise }),
                  ...(task.description === null ? undefined : { description: task.description }),
                  acceptanceCriteria: task.acceptanceCriteriaJson,
                  labels: carried.map(label => label.name)
                }
              : { key: task.id, title: task.id, acceptanceCriteria: [], labels: [], withheld: true as const }),
            requestedByPerson: task.creatorActorType === 'human' || task.assigneeId !== null,
            closed: isClosedTask(task),
            parked: carried.some(isParkedByPm)
          },
          mission: {
            id: of.missionId,
            name: mission.name,
            ...(mission.promise === null ? undefined : { promise: mission.promise }),
            outOfScope: [...new Set(outOfScope)]
          },
          runs: latest.map(run => ({
            id: run.id,
            loop: run.loopId,
            ...(run.purpose === null ? undefined : { purpose: run.purpose }),
            status: run.status,
            ...(sharedRuns.has(run.id) ? failureOf(run.failureSummary) : { withheld: true as const }),
            steps: steps.get(run.id) ?? []
          })),
          ...(narrowed === undefined ? undefined : { narrowed }),
          ...(takeover === undefined ? undefined : { takeover })
        }
      })
    ),
  narrowTask: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        // The Task's row lock orders two narrowings, so the second finds the first's split-off Task.
        const { run, task } = yield* requirePmTask(tx, lease, request, 'narrows one of its Tasks')
        const actor = { type: 'agent', id: runActorId(run.id) } as const
        const cause = { kind: 'run', runId: run.id } as const
        const by = { workspaceId: run.workspaceId, actor, cause }

        const [earlier] = yield* tx
          .select({ taskId: tasks.id, taskKey: tasks.taskKey })
          .from(tasks)
          .where(
            and(
              eq(tasks.workspaceId, run.workspaceId),
              sql`${tasks.originJson} ->> 'kind' = 'follow_up'`,
              sql`${tasks.originJson} ->> 'sourceTaskId' = ${task.id}`,
              sql`${tasks.originJson} ->> 'followUpKind' = ${narrowedKind}`
            )
          )
          .limit(1)

        const listed = new Set(substantiveCriteria(task.acceptanceCriteriaJson))
        const dropped = substantiveCriteria(request.dropped ?? [])

        if (earlier !== undefined && request.splitOff !== undefined) {
          if (dropped.some(criterion => listed.has(criterion)))
            return yield* new ApplicationError(
              'narrowed_before',
              `Task ${task.id} already split criteria off to ${earlier.taskKey}, so this narrowing was not applied`
            )

          return { taskId: task.id, splitOff: earlier }
        }

        if (isClosedTask(task))
          return yield* new ApplicationError(
            'task_closed',
            `Task ${task.id} is ${task.stateCategory}, so it is not narrowed`
          )

        const keep = new Set(substantiveCriteria(request.keep))
        const moved = substantiveCriteria(request.splitOff?.criteria ?? [])

        const narrowedAlready =
          request.splitOff === undefined &&
          keep.size === listed.size &&
          [...keep].every(criterion => listed.has(criterion))

        if (narrowedAlready) return { taskId: task.id }

        const placed = [...keep, ...moved, ...dropped]

        if (
          placed.length !== listed.size ||
          new Set(placed).size !== placed.length ||
          !placed.every(criterion => listed.has(criterion)) ||
          (request.splitOff !== undefined && moved.length === 0)
        )
          return yield* new ApplicationError(
            'narrow_criteria_mismatch',
            'Every acceptance criterion the Task lists must be kept, moved or dropped exactly once, word for word'
          )

        if (listed.size > 0 && keep.size === 0)
          return yield* new ApplicationError('narrow_takes_all', 'This would leave the Task no acceptance criterion')

        if (dropped.length > 0) yield* requireApproval(tx, run.id, request.approvedByQuestionId)

        if (keep.size < listed.size)
          yield* taskCommands.edit({
            ...by,
            taskId: TaskId.make(task.id),
            acceptanceCriteria: [...keep],
            expectedRevision: task.revision
          })

        if (request.splitOff === undefined) return { taskId: task.id }

        const backlog = yield* backlogStateOf(tx, task.teamId)
        const missionId = MissionId.make(request.missionId)

        const made = yield* taskCommands.create({
          ...by,
          teamId: TeamId.make(task.teamId),
          stateId: WorkflowStateId.make(backlog.id),
          title: request.splitOff.title.trim().slice(0, 240),
          promise: request.splitOff.promise,
          description: request.splitOff.body,
          acceptanceCriteria: moved,
          outOfScope: task.outOfScopeJson,
          typeId: TaskTypeId.make(task.typeId),
          priority: priorityFromValue(task.priority),
          projectId: missionId,
          ...(task.domain === null ? undefined : { domain: task.domain }),
          ...(task.repoBindingId === null ? undefined : { repoBindingId: task.repoBindingId }),
          origin: {
            kind: 'follow_up',
            runId: run.id,
            sourceTaskId: task.id,
            followUpKind: narrowedKind,
            digest: followUpDigest(narrowedKind, moved)
          },
          launching: true
        })

        if (task.milestoneId !== null)
          yield* taskCommands.plan({
            ...by,
            taskId: made.id,
            projectId: missionId,
            milestoneId: MilestoneId.make(task.milestoneId)
          })

        yield* taskCommands.addRelation({
          ...by,
          taskId: TaskId.make(task.id),
          relatedTaskId: made.id,
          kind: 'related'
        })

        return { taskId: task.id, splitOff: { taskId: made.id, taskKey: made.key } }
      })
    ),
  landingTarget: (lease, { missionId, taskId, changeRequestId, blocker }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run, reader, task } = yield* requirePmTask(
          tx,
          lease,
          { missionId, taskId },
          'reads what a stopped landing depends on'
        )

        const { workspaceId } = run
        const { person } = reader

        const branches =
          changeRequestId === undefined
            ? undefined
            : yield* landingBranchesOf(tx, {
                workspaceId,
                person,
                callerId: run.id,
                teamId: task.teamId,
                changeRequestId
              })

        const waitsFor =
          blocker === undefined ? undefined : yield* blockerOf(tx, { workspaceId, person, callerId: run.id, blocker })

        const runnerVersions = yield* runnerVersionsOf(tx, { workspaceId, person, teamId: task.teamId })

        return {
          ...(branches === undefined ? undefined : { branches }),
          ...(runnerVersions === undefined ? undefined : { runnerVersions }),
          ...(waitsFor === undefined ? undefined : { blocker: waitsFor })
        }
      })
    ),
  stopIdleRun: (lease, { missionId, runId, reason }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { run: caller } = yield* requireRunLease(tx, lease)
          const { target } = yield* requireReadableRun(tx, caller, runId)

          if ((yield* runSubjectsIn(tx, target)).missionId !== missionId)
            return yield* new ApplicationNotFoundError(`Run ${runId} of Mission ${missionId} not found`)

          yield* requireMissionPm(tx, caller.id, missionId, 'stops one of its idle Runs')

          const locked = yield* lockRunAfterItsSteps(tx, runId)

          if (locked === undefined || !unsettledStatuses.includes(locked.status)) return { outcome: 'settled' as const }

          if (!(yield* idleNowIn(tx, runId))) return { outcome: 'moving' as const }

          yield* stopIn(tx, runId, safeFailureSummary(reason))

          return { outcome: 'stopped' as const }
        })
      )
      .pipe(noticed),
  proposeLesson: (lease, { step, missionId, about, text }, make) =>
    Effect.gen(function* () {
      const lesson = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const { run, mission } = yield* requirePmMission(tx, lease, missionId, 'proposes its lessons')
          const earlier = yield* proposedAt(tx, { runId: run.id, step })

          if (earlier !== undefined) return { memoryId: earlier.id }

          const redact = yield* redactorFor(run.id)

          return {
            runId: run.id,
            workspaceId: run.workspaceId,
            actsFor: yield* actsForOf(run),
            subject: about === 'mission' ? { missionId } : { visionId: yield* visionToldBy(tx, run.id, mission) },
            text: redact(text)
          }
        })
      )

      if (lesson.memoryId !== undefined) return { status: 'proposed' as const, memoryId: lesson.memoryId }

      return yield* make(lesson, (tx, subject) =>
        recordCitations(tx, { workspaceId: lesson.workspaceId, runId: lesson.runId, step, subject, citations: [] })
      )
    })
})
