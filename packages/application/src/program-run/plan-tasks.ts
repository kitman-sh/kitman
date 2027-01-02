import {
  approvesSplit,
  PlannedPaths,
  substantiveCriteria,
  type LaunchOutcome,
  type QuestionSplit,
  type WorkDomain
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import {
  followUpCalls,
  repoBindings,
  runFiles,
  runs,
  taskEvidence,
  taskTeams,
  taskThreadEntries,
  tasks,
  taskTypes,
  teams,
  questions,
  workflowStates
} from '@kitman/db'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { followUpStepNameRefusal, gateTicketKey } from '@kitman-sh/sdk/loop/internal'
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, notInArray, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ApplicationError } from '../errors'
import type { Transaction } from '../program-journal'
import {
  priorityFromValue,
  priorityValue,
  type Priority,
  MilestoneId,
  MissionId,
  TaskId,
  TeamId,
  UserId,
  WorkflowStateId
} from '@kitman/tasks/domain'
import { allRead, readersOf } from '../release-trigger'
import { reservedFollowUpKinds, splitKind, splitOffsOf } from '../split-offs'
import { lockPruning } from '../workspace-storage'
import { postRunNote } from './artifacts'
import { type ProgramLease, type StoreContext, preferredPickup, requireGranted, unsettledStatuses } from './shared'

export interface PlanTasksStore {
  /**
   * Checks the lease and `create_tasks`, and makes a Task per plan ticket, with the ticket as its origin and its
   * blockers as blocks relations. A ticket's Task is made once per Run, and picked up once related unless `builds` or
   * `hold`; with `releases`, the Tasks an earlier call made with `builds` are picked up too. Whatever it files keeps
   * the Mission's gate in the same transaction: see `MissionGate.ensure`.
   */
  readonly createPlanTasks: (
    lease: ProgramLease,
    tickets: readonly {
      readonly key: string
      readonly title: string
      readonly body: string
      readonly acceptanceCriteria: readonly string[]
      readonly promise?: string | undefined
      readonly outOfScope?: readonly string[] | undefined
      readonly paths?: readonly string[] | undefined
      readonly domain?: WorkDomain | undefined
      readonly blockedBy: readonly string[]
      /** Gives the Task the first Type with this Outcome, else the default. */
      readonly outcome?: LaunchOutcome
      /** The repository the ticket changes, which its Task keeps when the Workspace has it. */
      readonly repoBindingId?: string
      /** Files the Task in the Team's first Backlog state with agent pickup off, never picked up. */
      readonly hold?: boolean
      /** Run Files of this Run, by id, that the Task keeps as evidence. */
      readonly evidence?: readonly string[] | undefined
      /** The plan Task's priority when left out. */
      readonly priority?: Priority | undefined
    }[],
    /** The Project the Tasks land in; the Project of the Run's Task when left out. */
    projectId?: string,
    options?: {
      /** The caller builds the Tasks as its own Child Runs, so none is picked up. */
      readonly builds?: boolean
      /** The caller will not build the Tasks it made earlier with `builds` after all. */
      readonly releases?: boolean
      readonly planReviewed?: boolean
      /** Criteria the Mission's gate gains: outcomes only visible once the work merges. */
      readonly afterMerge?: readonly string[]
      /** The Team the Tasks are filed for, instead of the Run's: see `namedHome`. */
      readonly teamId?: string
      /** Holds every ticket of the call, as each ticket's `hold` does. */
      readonly hold?: boolean
    }
  ) => Effect.Effect<readonly { readonly key: string; readonly taskId: string }[], Error>
  /**
   * Checks the lease and `create_tasks`, and puts the Run on the open Bug Task of the alert's fingerprint, made the
   * first time. A repeat while another Run of the Loop is open on it, or within `windowHours` of the last one's
   * settling, is noted on the Task as another occurrence and returned `joined`, and the Run stays off the Task. The
   * Task takes the alert's `priority`, and a resolve lowers it to low.
   */
  readonly alertTask: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly fingerprint: string
      readonly title: string
      readonly windowHours: number
      readonly resolved?: boolean
      readonly priority?: AlertPriority
    }
  ) => Effect.Effect<
    {
      readonly taskId?: string
      readonly created: boolean
      readonly resolved?: boolean
      readonly joined?: { readonly kind: 'run' | 'recent'; readonly runId: string }
    },
    Error
  >
  /** Files or finds the follow-up once per Run and Step name: a replay returns what the first call recorded. */
  readonly followUp: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly kind: string
      readonly subject: readonly string[]
      readonly title: string
      readonly body: string
      readonly acceptanceCriteria: readonly string[]
      readonly promise?: string | undefined
      readonly outOfScope?: readonly string[] | undefined
      readonly domain?: WorkDomain | undefined
      readonly outcome?: LaunchOutcome | undefined
      readonly existing: 'keep' | 'add_criteria'
    }
  ) => Effect.Effect<FollowedUp, Error>
  /**
   * Files the split-off Task of one entry of the split proposal a person last approved in this Run, once per Run and
   * Step name: a replay returns what the first call recorded.
   */
  readonly splitOff: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly criteria: readonly string[]
      readonly body: string
      readonly outcome?: LaunchOutcome | undefined
    }
  ) => Effect.Effect<SplitOff, Error>
  /**
   * Files the split-off Task of each entry of split Question `questionId` once a person answered it Split, whichever
   * Step asked it, for a Run granted `create_tasks`; an entry Kitman refuses files nothing. A later `splitOff` of an
   * entry in the same Run finds its Task and gives it its body.
   */
  readonly fileApprovedSplit: (questionId: string) => Effect.Effect<readonly SplitOff[], Error>
}

/** The split-off Task a `splitOff` call filed or found; one in a Team Kitman may not name has no id or key. */
export type SplitOff = {
  readonly taskId?: string
  readonly taskKey?: string
  readonly created: boolean
  readonly pickup: boolean
  readonly criteria: readonly string[]
  readonly dropped: readonly string[]
}

/** The follow-up Task a `followUp` call filed or found, and how many acceptance criteria it appended to a found one. */
export type FollowedUp = {
  readonly taskId: string
  readonly taskKey: string
  readonly created: boolean
  readonly added: number
}

/** Names a follow-up among its source Task's: the digest of its kind and subject, whatever their length. */
export const followUpDigest = (kind: string, subject: readonly string[]) =>
  digestSha256(encodeJsonStringSync([kind, ...subject]), 'hex')

/** Keys a `followUp` call's record by its Step name, escaped so no two names share a digest. */
export const followUpStepDigest = (step: string) => digestSha256(encodeJsonStringSync(step), 'hex')

/** Orders text by Unicode code point, as a split's subject is. */
const byCodePoint = (left: string, right: string) => {
  const [a, b] = [Array.from(left), Array.from(right)]

  for (let at = 0; at < Math.min(a.length, b.length); at++) {
    const difference = (a[at]?.codePointAt(0) ?? 0) - (b[at]?.codePointAt(0) ?? 0)

    if (difference !== 0) return difference
  }

  return a.length - b.length
}

/** Whether a person, not a default or full auto, answered a split Question Split. */
const approvedByPerson = ({
  contract,
  answer
}: {
  readonly contract: (typeof questions.$inferSelect)['contract']
  readonly answer: (typeof questions.$inferSelect)['answerJson']
}) =>
  answer !== null &&
  approvesSplit(contract, answer.value) &&
  answer.answeredByUserId !== undefined &&
  answer.byDefault !== true &&
  answer.byAuto !== true

/** What a split-off Task filed on a person's Split answer says until the Run's own `splitOff` gives it its body. */
const answeredSplitBody = (runId: string) => `A person approved splitting this off its Task in Run ${runId}.`

/** The refusals of filing a split's entry, which file nothing. */
const splitRefusalCodes: ReadonlySet<string> = new Set([
  'split_not_approved',
  'split_not_eligible',
  'split_criteria_unknown',
  'split_takes_all',
  'split_overlaps',
  'split_no_state',
  'task_not_found'
])

const followUpKindPattern = /^[a-z0-9-]{1,40}$/

/** An alert's priority as its Task takes it. */
export type AlertPriority = 'urgent' | 'high' | 'medium' | 'low'

const heldIn =
  (options: { readonly hold?: boolean | undefined }) =>
  (ticket: { readonly key: string; readonly hold?: boolean | undefined }) =>
    options.hold === true || ticket.hold === true || ticket.key === gateTicketKey

const teamCannotHoldTickets = (teamId: string) =>
  new ApplicationError(
    'team_cannot_hold_tickets',
    `Team ${teamId} has no Backlog state with agent pickup off to hold held tickets in: add a Backlog state with agent pickup off`
  )

/**
 * Checks the Run Files the tickets name as evidence, under the lock that holds back their expiry until this
 * transaction ends: each must be an available evidence file of this Run. Refuses with the first that is not.
 */
const requireEvidence = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  tickets: readonly { readonly evidence?: readonly string[] | undefined }[]
) =>
  Effect.gen(function* () {
    const named = [...new Set(tickets.flatMap(ticket => ticket.evidence ?? []))]

    if (named.length === 0) return

    yield* lockPruning(tx, run.workspaceId)

    const found = yield* tx
      .select({ id: runFiles.id, runId: runFiles.runId, purpose: runFiles.purpose, status: runFiles.status })
      .from(runFiles)
      .where(and(eq(runFiles.workspaceId, run.workspaceId), inArray(runFiles.id, named)))
      .orderBy(asc(runFiles.id))
      .for('share')

    for (const id of named) {
      const file = found.find(each => each.id === id)

      if (file === undefined || file.runId !== run.id || file.purpose !== 'evidence')
        return yield* new ApplicationError(
          'evidence_unavailable',
          `Run File ${id} is not a file of this Run, so no ticket can keep it as evidence`
        )

      if (file.status !== 'available')
        return yield* new ApplicationError(
          'evidence_unavailable',
          `Run File ${id} is ${file.status}, not available, so no ticket can keep it as evidence`
        )
    }
  })

const refusedStep = (refusal: Error) => Effect.fail(new ApplicationError('step_refused', refusal.message))

const ticketsBlockEachOther = (ticket: string, blocker: string) =>
  new ApplicationError(
    'step_refused',
    `Ticket "${ticket}" cannot be blocked by "${blocker}": the tickets would block each other`
  )

export const planTasksStore = ({ db, taskCommands, missionGate }: StoreContext): PlanTasksStore => {
  /** The Team and Project of the Run's Task, else the Run's own Team, else the Team its requester's new Tasks go to. */
  const planHome = (tx: Transaction, run: typeof runs.$inferSelect) =>
    Effect.gen(function* () {
      const [own] =
        run.taskId === null
          ? []
          : yield* tx
              .select({ teamId: tasks.teamId, projectId: tasks.missionId })
              .from(tasks)
              .where(eq(tasks.id, run.taskId))
              .limit(1)

      if (own !== undefined) return { teamId: TeamId.make(own.teamId), projectId: own.projectId ?? undefined }

      // A Run a Team's trigger started, such as an alert's, works for that Team.
      if (run.teamId !== null) return { teamId: TeamId.make(run.teamId), projectId: undefined }

      const requester = run.triggerJson.metadata?.requestedByUserId

      return yield* taskCommands
        .chooseTeam({
          workspaceId: run.workspaceId,
          ...(RuntimeType.isString(requester) ? { person: UserId.make(requester) } : undefined)
        })
        .pipe(
          Effect.orDie,
          Effect.map(teamId => ({ teamId, projectId: undefined }))
        )
    })

  /** A Team of the Run's Workspace the caller names; a private one only when it is the Run's own Team. */
  const namedHome = (tx: Transaction, run: typeof runs.$inferSelect, teamId: string) =>
    Effect.gen(function* () {
      const reached = [teamId, ...(run.teamId === null || run.teamId === teamId ? [] : [run.teamId])]

      const found = yield* tx
        .select({ id: teams.id, visibility: teams.visibility })
        .from(teams)
        .where(and(inArray(teams.id, reached), eq(teams.organizationId, run.workspaceId)))

      if (!found.some(team => team.id === teamId))
        return yield* new ApplicationError('step_refused', `Team ${teamId} is not a Team of this Workspace`)

      if (teamId !== run.teamId && found.some(team => team.visibility === 'private'))
        return yield* new ApplicationError(
          'step_refused',
          `Team ${teamId} cannot take this Run's Tasks: a private Team's Run files only in its own Team, and only its own Runs file in a private Team`
        )

      return { teamId: TeamId.make(teamId), projectId: undefined }
    })

  /** The open alert Task for the fingerprint in the Team the Run works for; another Team's is never touched. */
  const alertTaskOf = (tx: Transaction, workspaceId: string, teamId: string, fingerprint: string) =>
    tx
      .select({ id: tasks.id, teamId: tasks.teamId, priority: tasks.priority })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          eq(tasks.teamId, teamId),
          sql`${tasks.originJson} ->> 'kind' = 'alert'`,
          sql`${tasks.originJson} ->> 'fingerprint' = ${fingerprint}`,
          notInArray(tasks.stateCategory, ['completed', 'canceled', 'duplicate'])
        )
      )
      .orderBy(desc(tasks.createdAt))
      .limit(1)

  /** The Run and each Run above it, nearest first: a Step's result reaches every one's journal. */
  const lineageOf = (tx: Transaction, run: typeof runs.$inferSelect) =>
    Effect.gen(function* () {
      const lineage = [{ taskId: run.taskId, teamId: run.teamId }]
      const seen = new Set([run.id])
      let parentRunId = run.parentRunId

      while (parentRunId !== null && !seen.has(parentRunId)) {
        seen.add(parentRunId)

        const [parent] = yield* tx
          .select({ taskId: runs.taskId, teamId: runs.teamId, parentRunId: runs.parentRunId })
          .from(runs)
          .where(eq(runs.id, parentRunId))
          .limit(1)

        if (parent === undefined) break

        lineage.push({ taskId: parent.taskId, teamId: parent.teamId })
        parentRunId = parent.parentRunId
      }

      return lineage
    })

  /**
   * Which Tasks the Run may act on and name in its result. A private Run's authority and provenance stay in its own
   * Team; a public one's reach every public Team. Every reader of the Run and the Runs above it must read the Task.
   */
  const authorityOf = (tx: Transaction, run: typeof runs.$inferSelect, lineage: readonly { teamId: string | null }[]) =>
    Effect.gen(function* () {
      const teamIds = [...new Set(lineage.flatMap(entry => (entry.teamId === null ? [] : [entry.teamId])))]
      const everyone: TeamReaderValue = { person: undefined }

      const readers = [
        ...(lineage.some(entry => entry.teamId === null) ? [everyone] : []),
        ...(yield* Effect.forEach(teamIds, teamId => readersOf(tx, teamId))).flat()
      ]

      const [runTeam] =
        run.teamId === null
          ? []
          : yield* tx.select({ visibility: teams.visibility }).from(teams).where(eq(teams.id, run.teamId)).limit(1)

      const reach =
        run.teamId !== null && runTeam?.visibility === 'private'
          ? eq(tasks.teamId, run.teamId)
          : readableTeam(tasks.teamId, everyone)

      return and(
        reach,
        allRead(readers, reader => readableTeam(tasks.teamId, reader))
      )
    })

  /**
   * Locks the Task's row as a Task edit does and its Team against a visibility change, then reads it afresh: a move or
   * visibility change that committed while the lock waited is seen, unlike in the statement that waited.
   */
  const lockedTask = (tx: Transaction, run: typeof runs.$inferSelect, authority: SQL | undefined, taskId: string) =>
    Effect.gen(function* () {
      const [held] = yield* tx
        .select({ teamId: tasks.teamId })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, run.workspaceId)))
        .for('no key update')
        .limit(1)

      if (held === undefined) return undefined

      yield* tx.select({ id: teams.id }).from(teams).where(eq(teams.id, held.teamId)).for('share')

      const [task] = yield* tx
        .select({
          id: tasks.id,
          teamId: tasks.teamId,
          taskKey: tasks.taskKey,
          repoBindingId: tasks.repoBindingId,
          stateCategory: tasks.stateCategory,
          acceptanceCriteria: tasks.acceptanceCriteriaJson,
          revision: tasks.revision,
          missionId: tasks.missionId,
          milestoneId: tasks.milestoneId,
          authorized: sql<boolean>`coalesce(${authority ?? sql`true`}, false)`
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)

      return task
    })

  /** Takes the Team row lock a workflow edit takes, so an edit in flight is seen by the reads after it. */
  const lockWorkflow = (tx: Transaction, teamId: string) =>
    tx.select({ teamId: taskTeams.teamId }).from(taskTeams).where(eq(taskTeams.teamId, teamId)).for('no key update')

  /** The Team's first backlog, else unstarted, state that pickup starts no Run from. */
  const parkedStateOf = (tx: Transaction, teamId: string) =>
    Effect.gen(function* () {
      yield* lockWorkflow(tx, teamId)

      const candidates = yield* tx
        .select({ id: workflowStates.id, category: workflowStates.category })
        .from(workflowStates)
        .where(
          and(
            eq(workflowStates.teamId, teamId),
            eq(workflowStates.agentPickup, false),
            inArray(workflowStates.category, ['backlog', 'unstarted'])
          )
        )
        .orderBy(asc(workflowStates.position))

      return (
        candidates.find(state => state.category === 'backlog') ??
        candidates.find(state => state.category === 'unstarted')
      )
    })

  const holdingStateOf = (tx: Transaction, teamId: string) =>
    Effect.gen(function* () {
      yield* lockWorkflow(tx, teamId)

      const [holding] = yield* tx
        .select({ id: workflowStates.id })
        .from(workflowStates)
        .where(
          and(
            eq(workflowStates.teamId, teamId),
            eq(workflowStates.category, 'backlog'),
            eq(workflowStates.agentPickup, false)
          )
        )
        .orderBy(asc(workflowStates.position))
        .limit(1)

      return holding
    })

  const recordedRow = (tx: Transaction, runId: string, step: string) =>
    Effect.map(
      tx
        .select({
          taskId: followUpCalls.taskId,
          taskKey: followUpCalls.taskKey,
          created: followUpCalls.created,
          added: followUpCalls.added,
          split: followUpCalls.splitJson
        })
        .from(followUpCalls)
        .where(and(eq(followUpCalls.runId, runId), eq(followUpCalls.stepDigest, followUpStepDigest(step))))
        .limit(1),
      ([recorded]) => recorded
    )

  const recordedCall = (tx: Transaction, runId: string, step: string) =>
    Effect.map(recordedRow(tx, runId, step), (recorded): FollowedUp | undefined =>
      recorded === undefined || recorded.taskId === null || recorded.taskKey === null || recorded.split !== null
        ? undefined
        : { taskId: recorded.taskId, taskKey: recorded.taskKey, created: recorded.created, added: recorded.added }
    )

  const recordedSplit = (tx: Transaction, runId: string, step: string) =>
    Effect.map(recordedRow(tx, runId, step), (recorded): SplitOff | undefined =>
      recorded?.split === null || recorded === undefined
        ? undefined
        : {
            ...(recorded.taskId === null || recorded.taskKey === null
              ? undefined
              : { taskId: recorded.taskId, taskKey: recorded.taskKey }),
            created: recorded.created,
            ...recorded.split
          }
    )

  /** The last split Question an agent Step of the Run asked, whatever its state. */
  const lastSplitQuestionOf = (tx: Transaction, runId: string) =>
    Effect.map(
      tx
        .select({ split: questions.splitJson, answer: questions.answerJson, contract: questions.contract })
        .from(questions)
        .where(and(eq(questions.runId, runId), isNotNull(questions.splitJson), isNull(questions.deferredName)))
        .orderBy(desc(questions.createdAt), desc(questions.id))
        .limit(1),
      ([last]) => last
    )

  /**
   * Where a split-off Task waits, read under the Team row lock a workflow edit takes: the default state when it is a
   * backlog or unstarted pickup state, else the first such pickup state, else the state a follow-up waits in.
   */
  const splitStateOf = (tx: Transaction, teamId: string) =>
    Effect.gen(function* () {
      const [team] = yield* tx
        .select({ defaultStateId: taskTeams.defaultStateId })
        .from(taskTeams)
        .where(eq(taskTeams.teamId, teamId))
        .for('no key update')

      const states = yield* tx
        .select({ id: workflowStates.id, category: workflowStates.category, pickup: workflowStates.agentPickup })
        .from(workflowStates)
        .where(and(eq(workflowStates.teamId, teamId), inArray(workflowStates.category, ['backlog', 'unstarted'])))
        .orderBy(asc(workflowStates.position))

      const pickupState = preferredPickup(states, team?.defaultStateId)

      if (pickupState !== undefined) return { id: pickupState.id, pickup: true }

      const parked =
        states.find(state => state.category === 'backlog') ?? states.find(state => state.category === 'unstarted')

      return parked === undefined ? undefined : { id: parked.id, pickup: false }
    })

  const closedCategories = ['completed', 'canceled', 'duplicate'] as const

  /** The newest open follow-up of this identity the Run may act on, read after its lock; none once it is not. */
  const openFollowUpOf = (
    tx: Transaction,
    run: typeof runs.$inferSelect,
    authority: SQL | undefined,
    sourceTaskId: string,
    digest: string
  ) =>
    Effect.gen(function* () {
      const [candidate] = yield* tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.workspaceId, run.workspaceId),
            authority,
            sql`${tasks.originJson} ->> 'kind' = 'follow_up'`,
            sql`${tasks.originJson} ->> 'sourceTaskId' = ${sourceTaskId}`,
            sql`${tasks.originJson} ->> 'digest' = ${digest}`,
            notInArray(tasks.stateCategory, [...closedCategories])
          )
        )
        .orderBy(desc(tasks.createdAt))
        .limit(1)

      if (candidate === undefined) return undefined

      const locked = yield* lockedTask(tx, run, authority, candidate.id)

      return locked === undefined ||
        !locked.authorized ||
        closedCategories.some(category => category === locked.stateCategory)
        ? undefined
        : locked
    })

  /** Cut to 240 UTF-16 units without splitting a surrogate pair. */
  const followUpTitle = (title: string, kind: string) => {
    const cut = title.trim().slice(0, 240)

    return (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut) || kind
  }

  const sourceRefused = () =>
    new ApplicationError(
      'task_not_found',
      'The Task this Run follows up is in a Team this Run may not act on, or that not everyone who sees the Run may read'
    )

  /** Gives a split-off Task this Run's Split answer filed the body the Run's own `splitOff` names, once. */
  const bodyGiven = (tx: Transaction, run: typeof runs.$inferSelect, taskId: string, body: string) =>
    Effect.gen(function* () {
      const answered = answeredSplitBody(run.id)

      if (body === answered) return

      const [task] = yield* tx
        .select({ description: tasks.description, revision: tasks.revision })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for('no key update')
        .limit(1)

      if (task?.description !== answered) return

      yield* taskCommands.edit({
        workspaceId: run.workspaceId,
        taskId: TaskId.make(taskId),
        actor: { type: 'agent', id: `run:${run.id}` },
        cause: { kind: 'run', runId: run.id },
        description: body,
        expectedRevision: task.revision
      })
    })

  /** Files or finds the split-off Task of the proposal's entry with exactly `request.criteria`, refusing before it writes. */
  const splitEntryFiled = (
    tx: Transaction,
    run: typeof runs.$inferSelect,
    {
      lineage,
      sourceTaskId
    }: { readonly lineage: readonly { teamId: string | null }[]; readonly sourceTaskId: string | null },
    proposal: QuestionSplit,
    request: {
      readonly criteria: readonly string[]
      readonly body: string
      readonly outcome?: LaunchOutcome | undefined
    }
  ) =>
    Effect.gen(function* () {
      if (sourceTaskId !== proposal.taskId)
        return yield* new ApplicationError(
          'split_not_approved',
          "The split was approved for another Task than this Run's"
        )

      const authority = yield* authorityOf(tx, run, lineage)
      const source = yield* lockedTask(tx, run, authority, proposal.taskId)

      if (source === undefined)
        return yield* new ApplicationError('split_not_approved', 'The Task the split was approved for no longer exists')

      const [sourceTeam] = yield* tx
        .select({ visibility: teams.visibility })
        .from(teams)
        .where(eq(teams.id, source.teamId))

      if (sourceTeam?.visibility !== 'workspace')
        return yield* new ApplicationError(
          'split_not_eligible',
          'The Task is in a private Team now, and a Task of a private Team is not split from a Run'
        )

      if (!source.authorized) return yield* sourceRefused()

      const given = new Set(request.criteria.map(criterion => criterion.trim()))

      const entry = proposal.entries.find(
        candidate =>
          candidate.criteria.length === given.size && candidate.criteria.every(criterion => given.has(criterion))
      )

      if (entry === undefined)
        return yield* new ApplicationError(
          'split_not_approved',
          'These criteria are not those of an entry of the split the person approved: give one entry’s criteria exactly'
        )

      const listed = new Set(substantiveCriteria(source.acceptanceCriteria))
      const kept = entry.criteria.filter(criterion => listed.has(criterion))
      const dropped = entry.criteria.filter(criterion => !listed.has(criterion))

      if (kept.length === 0)
        return yield* new ApplicationError(
          'split_criteria_unknown',
          'The Task no longer lists any of the criteria this entry moves'
        )

      const splitOffs = yield* splitOffsOf(tx, run.workspaceId, source.id)
      const moved = new Set([...kept, ...splitOffs.flatMap(splitOff => splitOff.holds)])

      if ([...listed].every(criterion => moved.has(criterion)))
        return yield* new ApplicationError(
          'split_takes_all',
          'This split would leave the Task no acceptance criterion of its own'
        )

      const subject = kept.toSorted(byCodePoint)
      const digest = followUpDigest(splitKind, subject)
      const keptSet = new Set(kept)
      const named = (task: (typeof splitOffs)[number]) => task.visibility === 'workspace'

      const same = splitOffs.find(
        splitOff =>
          splitOff.digest === digest &&
          splitOff.holds.length === keptSet.size &&
          splitOff.holds.every(criterion => keptSet.has(criterion))
      )

      const overlapping = splitOffs.find(splitOff => splitOff.holds.some(criterion => keptSet.has(criterion)))

      if (same === undefined && overlapping !== undefined) {
        const shared = overlapping.holds.filter(criterion => keptSet.has(criterion))
        const holder = named(overlapping) ? overlapping.taskKey : 'Another split-off Task'

        return yield* new ApplicationError(
          'split_overlaps',
          `${holder} already holds ${shared.map(criterion => encodeJsonStringSync(criterion)).join(', ')}: a criterion moves to one Task at most`
        )
      }

      const result: SplitOff =
        same !== undefined
          ? yield* Effect.as(bodyGiven(tx, run, same.id, request.body), {
              ...(named(same) ? { taskId: same.id, taskKey: same.taskKey } : undefined),
              created: false,
              pickup: same.pickup,
              criteria: same.holds,
              dropped
            })
          : yield* Effect.gen(function* () {
              const state = yield* splitStateOf(tx, source.teamId)

              if (state === undefined)
                return yield* new ApplicationError(
                  'split_no_state',
                  'The Team has no backlog and no unstarted state for the split-off Task to wait in'
                )

              const actor = { type: 'agent', id: `run:${run.id}` } as const
              const cause = { kind: 'run', runId: run.id } as const
              const repoBindingId = run.repoBindingId ?? source.repoBindingId ?? undefined

              const made = yield* taskCommands.create({
                workspaceId: run.workspaceId,
                teamId: TeamId.make(source.teamId),
                stateId: WorkflowStateId.make(state.id),
                title: entry.title,
                promise: entry.promise,
                description: request.body,
                acceptanceCriteria: kept,
                ...(request.outcome === undefined ? undefined : { outcome: request.outcome }),
                ...(source.missionId === null ? undefined : { projectId: MissionId.make(source.missionId) }),
                ...(repoBindingId === undefined ? undefined : { repoBindingId }),
                origin: {
                  kind: 'follow_up',
                  runId: run.id,
                  sourceTaskId: source.id,
                  followUpKind: splitKind,
                  digest,
                  split: { criteria: kept }
                },
                actor,
                cause,
                launching: true
              })

              if (source.missionId !== null && source.milestoneId !== null)
                yield* taskCommands.plan({
                  workspaceId: run.workspaceId,
                  taskId: made.id,
                  actor,
                  cause,
                  projectId: MissionId.make(source.missionId),
                  milestoneId: MilestoneId.make(source.milestoneId)
                })

              yield* taskCommands.addRelation({
                workspaceId: run.workspaceId,
                taskId: TaskId.make(source.id),
                relatedTaskId: made.id,
                kind: 'blocks',
                actor,
                cause
              })

              if (state.pickup) yield* taskCommands.pickUpMade({ taskIds: [made.id], actor })

              return {
                taskId: made.id,
                taskKey: made.key,
                created: true,
                pickup: state.pickup,
                criteria: kept,
                dropped
              }
            })

      return result
    })

  return {
    followUp: (lease, request) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'create_tasks')
          const nameRefused = followUpStepNameRefusal(request.step)

          if (nameRefused !== undefined) return yield* new ApplicationError(nameRefused.code, nameRefused.reason)

          if (!followUpKindPattern.test(request.kind))
            return yield* new ApplicationError(
              'follow_up_kind_invalid',
              'A follow-up kind is 1 to 40 lowercase letters, digits and hyphens'
            )

          const reservedFor = reservedFollowUpKinds.get(request.kind)

          if (reservedFor !== undefined)
            return yield* new ApplicationError(
              'follow_up_kind_reserved',
              `The kind "${request.kind}" is the ${reservedFor} Step's; name the follow-up another kind`
            )

          const replayed = yield* recordedCall(tx, run.id, request.step)

          if (replayed !== undefined) return replayed

          const lineage = yield* lineageOf(tx, run)
          const sourceTaskId = lineage.find(entry => entry.taskId !== null)?.taskId ?? null

          if (sourceTaskId === null)
            return yield* new ApplicationError(
              'follow_up_needs_task',
              'A follow-up follows up a Task, and neither this Run nor any Run above it has one'
            )

          // One invocation at a time per source Task, so two of one identity never file two Tasks.
          yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`follow_up:${sourceTaskId}`}, 0))`)

          const raced = yield* recordedCall(tx, run.id, request.step)

          if (raced !== undefined) return raced

          const authority = yield* authorityOf(tx, run, lineage)
          const source = yield* lockedTask(tx, run, authority, sourceTaskId)

          if (source === undefined)
            return yield* new ApplicationError('task_not_found', 'The Task this Run follows up no longer exists')

          if (!source.authorized) return yield* sourceRefused()

          const digest = followUpDigest(request.kind, request.subject)
          const actor = { type: 'agent', id: `run:${run.id}` } as const
          const cause = { kind: 'run', runId: run.id } as const
          const open = yield* openFollowUpOf(tx, run, authority, source.id, digest)

          const result: FollowedUp =
            open !== undefined
              ? yield* Effect.gen(function* () {
                  const missing =
                    request.existing === 'add_criteria'
                      ? [...new Set(request.acceptanceCriteria)].filter(
                          criterion => !open.acceptanceCriteria.includes(criterion)
                        )
                      : []

                  if (missing.length > 0)
                    yield* taskCommands.edit({
                      workspaceId: run.workspaceId,
                      taskId: TaskId.make(open.id),
                      actor,
                      cause,
                      acceptanceCriteria: [...open.acceptanceCriteria, ...missing],
                      expectedRevision: open.revision
                    })

                  return { taskId: open.id, taskKey: open.taskKey, created: false, added: missing.length }
                })
              : yield* Effect.gen(function* () {
                  const state = yield* parkedStateOf(tx, source.teamId)

                  if (state === undefined)
                    return yield* new ApplicationError(
                      'follow_up_no_parked_state',
                      'The Team has no backlog or unstarted state that is not marked for agent pickup, so a follow-up has nowhere to wait'
                    )

                  const repoBindingId = run.repoBindingId ?? source.repoBindingId ?? undefined

                  const made = yield* taskCommands.create({
                    workspaceId: run.workspaceId,
                    teamId: TeamId.make(source.teamId),
                    stateId: WorkflowStateId.make(state.id),
                    title: followUpTitle(request.title, request.kind),
                    description: request.body,
                    acceptanceCriteria: request.acceptanceCriteria,
                    ...(request.promise === undefined ? undefined : { promise: request.promise }),
                    ...(request.outOfScope === undefined ? undefined : { outOfScope: request.outOfScope }),
                    ...(request.domain === undefined ? undefined : { domain: request.domain }),
                    ...(request.outcome === undefined ? undefined : { outcome: request.outcome }),
                    ...(repoBindingId === undefined ? undefined : { repoBindingId }),
                    origin: {
                      kind: 'follow_up',
                      runId: run.id,
                      sourceTaskId: source.id,
                      followUpKind: request.kind,
                      digest
                    },
                    actor,
                    cause,
                    launching: true
                  })

                  yield* taskCommands.addRelation({
                    workspaceId: run.workspaceId,
                    taskId: TaskId.make(source.id),
                    relatedTaskId: made.id,
                    kind: 'related',
                    actor,
                    cause
                  })

                  return { taskId: made.id, taskKey: made.key, created: true, added: 0 }
                })

          yield* tx
            .insert(followUpCalls)
            .values({ runId: run.id, stepDigest: followUpStepDigest(request.step), ...result })

          return result
        })
      ),
    splitOff: (lease, request) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'create_tasks')
          const nameRefused = followUpStepNameRefusal(request.step)

          if (nameRefused !== undefined) return yield* new ApplicationError(nameRefused.code, nameRefused.reason)

          const replayed = yield* recordedSplit(tx, run.id, request.step)

          if (replayed !== undefined) return replayed

          const lineage = yield* lineageOf(tx, run)
          const sourceTaskId = lineage.find(entry => entry.taskId !== null)?.taskId ?? null

          if (sourceTaskId !== null)
            yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`follow_up:${sourceTaskId}`}, 0))`)

          const raced = yield* recordedSplit(tx, run.id, request.step)

          if (raced !== undefined) return raced

          const last = yield* lastSplitQuestionOf(tx, run.id)

          if (last?.split == null || !approvedByPerson(last))
            return yield* new ApplicationError(
              'split_not_approved',
              'No person approved a split in this Run: its last split Question is not answered "Split" by a person'
            )

          const result = yield* splitEntryFiled(tx, run, { lineage, sourceTaskId }, last.split, request)

          yield* tx.insert(followUpCalls).values({
            runId: run.id,
            stepDigest: followUpStepDigest(request.step),
            taskId: result.taskId ?? null,
            taskKey: result.taskKey ?? null,
            created: result.created,
            added: 0,
            splitJson: { pickup: result.pickup, criteria: result.criteria, dropped: result.dropped }
          })

          return result
        })
      ),
    fileApprovedSplit: questionId =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const [question] = yield* tx
            .select({
              runId: questions.runId,
              split: questions.splitJson,
              answer: questions.answerJson,
              contract: questions.contract
            })
            .from(questions)
            .where(eq(questions.id, questionId))
            .limit(1)

          if (question?.split == null || !approvedByPerson(question)) return []

          const [run] = yield* tx.select().from(runs).where(eq(runs.id, question.runId)).limit(1)

          // Kitman files Tasks for a Run only under its create_tasks grant.
          if (run === undefined || !(run.grantedCapabilities ?? []).includes('create_tasks')) return []

          const lineage = yield* lineageOf(tx, run)
          const sourceTaskId = lineage.find(entry => entry.taskId !== null)?.taskId ?? null

          if (sourceTaskId !== null)
            yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`follow_up:${sourceTaskId}`}, 0))`)

          const [source] = yield* tx
            .select({ outcome: taskTypes.outcome })
            .from(tasks)
            .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
            .where(eq(tasks.id, question.split.taskId))
            .limit(1)

          const proposal = question.split

          const filed = yield* Effect.forEach(proposal.entries, entry =>
            splitEntryFiled(tx, run, { lineage, sourceTaskId }, proposal, {
              criteria: entry.criteria,
              body: answeredSplitBody(run.id),
              outcome: source?.outcome ?? undefined
            }).pipe(
              Effect.asSome,
              // An entry Kitman refuses files nothing, and its criteria stay the Task's for Review to judge.
              Effect.catchIf(
                error => error instanceof ApplicationError && splitRefusalCodes.has(error.code),
                () => Effect.succeedNone
              )
            )
          )

          return filed.flatMap(Option.toArray)
        })
      ),
    alertTask: (lease, request) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'create_tasks')

          const home = yield* planHome(tx, run)

          // One alert at a time per Team and fingerprint, so two repeats never make two Tasks.
          yield* tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`alert:${home.teamId}:${request.fingerprint}`}, 0))`
          )

          const [found] = yield* alertTaskOf(tx, run.workspaceId, home.teamId, request.fingerprint)

          if (found === undefined && request.resolved === true) return { created: false }

          if (found === undefined) {
            yield* taskCommands.create({
              workspaceId: run.workspaceId,
              teamId: home.teamId,
              title: request.title.trim().slice(0, 240) || request.fingerprint.slice(0, 240),
              description: '',
              acceptanceCriteria: [],
              outcome: 'bug',
              ...(request.priority === undefined ? undefined : { priority: request.priority }),
              origin: { kind: 'alert', fingerprint: request.fingerprint },
              actor: { type: 'agent', id: `run:${run.id}` },
              cause: { kind: 'run', runId: run.id },
              launching: true
            })

            const [made] = yield* alertTaskOf(tx, run.workspaceId, home.teamId, request.fingerprint)

            if (made === undefined) return yield* new ApplicationError('step_refused', 'The alert’s Task was not made')
            yield* tx.update(runs).set({ taskId: made.id }).where(eq(runs.id, run.id))

            return { taskId: made.id, created: true }
          }

          if (run.taskId === found.id) {
            const [resolve] = yield* tx
              .select({ id: taskThreadEntries.id })
              .from(taskThreadEntries)
              .where(
                and(
                  eq(taskThreadEntries.taskId, found.id),
                  sql`${taskThreadEntries.metadataJson} ->> 'resolved' = 'true'`,
                  gte(taskThreadEntries.createdAt, run.createdAt)
                )
              )
              .limit(1)

            return { taskId: found.id, created: false, ...(resolve === undefined ? undefined : { resolved: true }) }
          }

          const priority = request.resolved === true ? 'low' : request.priority

          if (priority !== undefined && found.priority !== priorityValue(priority))
            yield* taskCommands.setPriority({
              workspaceId: run.workspaceId,
              taskId: TaskId.make(found.id),
              actor: { type: 'agent', id: `run:${run.id}` },
              cause: { kind: 'run', runId: run.id },
              priority
            })

          const since = toDate((yield* currentDate).getTime() - request.windowHours * 60 * 60_000)
          const sameLoop = and(eq(runs.taskId, found.id), eq(runs.loopId, run.loopId), isNull(runs.parentRunId))

          const [open] = yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(and(sameLoop, ne(runs.id, run.id), inArray(runs.status, [...unsettledStatuses])))
            .orderBy(desc(runs.createdAt))
            .limit(1)

          const [recent] =
            open === undefined
              ? yield* tx
                  .select({ id: runs.id })
                  .from(runs)
                  .where(and(sameLoop, ne(runs.id, run.id), gte(runs.updatedAt, since)))
                  .orderBy(desc(runs.updatedAt))
                  .limit(1)
              : []

          const joined =
            open !== undefined
              ? ({ kind: 'run', runId: open.id } as const)
              : recent !== undefined
                ? ({ kind: 'recent', runId: recent.id } as const)
                : undefined

          if (joined === undefined) {
            yield* tx.update(runs).set({ taskId: found.id }).where(eq(runs.id, run.id))

            return { taskId: found.id, created: false }
          }

          const [noted] = yield* tx
            .select({ id: taskThreadEntries.id })
            .from(taskThreadEntries)
            .where(
              and(
                eq(taskThreadEntries.taskId, found.id),
                sql`${taskThreadEntries.metadataJson} ->> 'runId' = ${run.id}`,
                sql`${taskThreadEntries.metadataJson} ->> 'step' = ${request.step}`
              )
            )
            .limit(1)

          if (noted === undefined)
            yield* postRunNote(tx, {
              run,
              task: found,
              content: `The alert ${request.resolved === true ? 'resolved' : 'fired again'} (Run ${run.id}); folded into Run ${joined.runId}.`,
              metadata: {
                runId: run.id,
                step: request.step,
                ...(request.resolved === true ? { resolved: true as const } : undefined)
              }
            })

          return { taskId: found.id, created: false, joined }
        })
      ),
    createPlanTasks: (lease, tickets, projectId, options = {}) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'create_tasks')
          const held = heldIn(options)
          const actor = { type: 'agent', id: `run:${run.id}` } as const
          const cause = { kind: 'run', runId: run.id } as const
          const validatedPaths = new Map<string, readonly string[]>()

          for (const ticket of tickets) {
            if (ticket.paths === undefined) continue

            const decoded = yield* Schema.decodeEffect(PlannedPaths)(ticket.paths).pipe(
              Effect.mapError(
                error =>
                  new ApplicationError('step_refused', `Ticket "${ticket.key}" has invalid paths: ${error.message}`)
              )
            )

            if (decoded.length > 0) validatedPaths.set(ticket.key, decoded)
          }

          const gateTicket = tickets.find(ticket => ticket.key === gateTicketKey)
          const blockedByGate = tickets.find(ticket => ticket.blockedBy.includes(gateTicketKey))

          if (blockedByGate !== undefined)
            return yield* new ApplicationError(
              'step_refused',
              `Ticket "${blockedByGate.key}" cannot be blocked by the gate, which waits for every other ticket`
            )

          const madeFromTickets = () =>
            tx
              .select({ id: tasks.id, ticketKey: sql<string>`${tasks.originJson} ->> 'ticketKey'` })
              .from(tasks)
              .where(
                and(
                  eq(tasks.workspaceId, run.workspaceId),
                  sql`${tasks.originJson} ->> 'kind' = 'plan_ticket'`,
                  sql`${tasks.originJson} ->> 'runId' = ${run.id}`
                )
              )

          const home =
            options.teamId === undefined ? yield* planHome(tx, run) : yield* namedHome(tx, run, options.teamId)

          const project = projectId ?? home.projectId
          const earlier = yield* madeFromTickets()

          // Releasing what an earlier call filed, and so gated, files nothing to gate.
          const filesWork = tickets.some(
            ticket => ticket.key !== gateTicketKey && !earlier.some(task => task.ticketKey === ticket.key)
          )

          // The gate is kept before any Task is picked up, under the locks that keep a Mission to one gate.
          const mission =
            project === undefined || (options.releases === true && !filesWork)
              ? undefined
              : Option.getOrUndefined(
                  yield* missionGate.lock({ workspaceId: run.workspaceId, missionId: MissionId.make(project) })
                )

          if (options.releases !== true && gateTicket !== undefined && mission?.promise === undefined)
            return yield* new ApplicationError(
              'step_refused',
              'The gate ticket needs a Mission with a Promise to gate, and these tickets file into none'
            )

          const filesGate = mission?.promise !== undefined && mission.gateTaskId === undefined
          const filing = tickets.filter(ticket => ticket.key !== gateTicketKey || filesGate)
          const missing = filing.filter(ticket => !earlier.some(task => task.ticketKey === ticket.key))

          if (missing.length > 0) {
            const launcher =
              run.triggerJson.event === 'manual.requested' ? run.triggerJson.metadata?.requestedByUserId : undefined

            const named = [...new Set(missing.flatMap(ticket => ticket.repoBindingId ?? []))]

            const repositories = new Set(
              named.length === 0
                ? []
                : (yield* tx
                    .select({ id: repoBindings.id })
                    .from(repoBindings)
                    .where(and(eq(repoBindings.workspaceId, run.workspaceId), inArray(repoBindings.id, named)))).map(
                    binding => binding.id
                  )
            )

            const holding = missing.some(held) ? yield* holdingStateOf(tx, home.teamId) : undefined

            if (missing.some(held) && holding === undefined) return yield* teamCannotHoldTickets(home.teamId)

            yield* requireEvidence(tx, run, missing)

            const [planTask] =
              run.taskId === null
                ? []
                : yield* tx.select({ priority: tasks.priority }).from(tasks).where(eq(tasks.id, run.taskId)).limit(1)

            const planPriority = planTask === undefined ? 'none' : priorityFromValue(planTask.priority)

            for (const ticket of missing) {
              const priority = ticket.priority ?? planPriority
              const plannedPaths = validatedPaths.get(ticket.key)

              yield* taskCommands.create({
                workspaceId: run.workspaceId,
                teamId: home.teamId,
                title: ticket.title.trim().slice(0, 240) || ticket.key,
                description: ticket.body,
                acceptanceCriteria: ticket.acceptanceCriteria,
                ...(ticket.promise === undefined ? undefined : { promise: ticket.promise }),
                ...(ticket.outOfScope === undefined ? undefined : { outOfScope: ticket.outOfScope }),
                ...(plannedPaths === undefined ? undefined : { plannedPaths }),
                ...(ticket.domain === undefined ? undefined : { domain: ticket.domain }),
                ...(ticket.outcome === undefined ? undefined : { outcome: ticket.outcome }),
                ...(priority === 'none' ? undefined : { priority }),
                ...(project === undefined ? undefined : { projectId: MissionId.make(project) }),
                ...(held(ticket) && holding !== undefined
                  ? { stateId: WorkflowStateId.make(holding.id), held: true }
                  : undefined),
                ...(ticket.repoBindingId !== undefined && repositories.has(ticket.repoBindingId)
                  ? { repoBindingId: ticket.repoBindingId }
                  : undefined),
                origin: {
                  kind: 'plan_ticket',
                  runId: run.id,
                  ticketKey: ticket.key,
                  ...(options.planReviewed === true ? { planReviewed: true } : undefined)
                },
                actor,
                cause,
                ...(RuntimeType.isString(launcher) ? { launchedBy: UserId.make(launcher) } : undefined),
                launching: true
              })
            }
          }

          const made = yield* madeFromTickets()
          const taskOf = new Map(made.map(task => [task.ticketKey, task.id]))

          const evidence = missing.flatMap(ticket => {
            const taskId = taskOf.get(ticket.key)

            return taskId === undefined
              ? []
              : [...new Set(ticket.evidence ?? [])].map((runFileId, position) => ({
                  taskId,
                  runFileId,
                  workspaceId: run.workspaceId,
                  position
                }))
          })

          if (evidence.length > 0) yield* tx.insert(taskEvidence).values(evidence).onConflictDoNothing()

          const created = tickets.flatMap(ticket => {
            const taskId = taskOf.get(ticket.key)

            return taskId === undefined ? [] : [{ key: ticket.key, taskId }]
          })

          const taskIdOf = new Map(created.map(entry => [entry.key, entry.taskId]))

          for (const ticket of filing)
            for (const blocker of ticket.blockedBy) {
              const taskId = taskIdOf.get(ticket.key)
              const blockingTaskId = taskIdOf.get(blocker)

              if (taskId !== undefined && blockingTaskId !== undefined)
                yield* taskCommands
                  .addRelation({
                    workspaceId: run.workspaceId,
                    taskId: TaskId.make(blockingTaskId),
                    relatedTaskId: TaskId.make(taskId),
                    kind: 'blocks',
                    actor,
                    cause
                  })
                  // Tickets that block each other fail the Step; another refusal would read as a lost lease, and the
                  // Run's replay would send them again.
                  .pipe(
                    Effect.catchTag('RelationExists', () => Effect.void),
                    Effect.catchTags({
                      RelationToSelf: () => Effect.fail(ticketsBlockEachOther(ticket.key, blocker)),
                      BlockingCycle: () => Effect.fail(ticketsBlockEachOther(ticket.key, blocker))
                    })
                  )
            }

          if (mission?.promise !== undefined) {
            const gateTaskId = filesGate ? taskOf.get(gateTicketKey) : undefined

            yield* missionGate
              .ensure({
                workspaceId: run.workspaceId,
                missionId: mission.id,
                criteria: [...(options.afterMerge ?? []), ...(gateTicket?.acceptanceCriteria ?? [])],
                // Every Task this Run filed, in this call or an earlier one, waits under the gate.
                blockerTaskIds: made.flatMap(task =>
                  task.ticketKey === gateTicketKey || task.id === mission.gateTaskId ? [] : [TaskId.make(task.id)]
                ),
                ...(gateTaskId === undefined ? undefined : { fromTaskId: TaskId.make(gateTaskId) }),
                teamId: home.teamId,
                actor,
                cause
              })
              .pipe(
                Effect.catchTags({
                  MissionHasNoPromise: refusedStep,
                  GateInProgress: refusedStep,
                  GateAdoptionRefused: refusedStep,
                  GateCycle: refusedStep,
                  TeamCannotHoldGate: refusedStep
                })
              )
          }

          const pickable = created.filter(entry => {
            const ticket = filing.find(each => each.key === entry.key)

            return ticket !== undefined && !held(ticket)
          })

          const picked =
            options.builds === true
              ? []
              : options.releases === true
                ? pickable
                : pickable.filter(entry => missing.some(ticket => ticket.key === entry.key))

          if (picked.length > 0)
            yield* taskCommands.pickUpMade({ taskIds: picked.map(entry => TaskId.make(entry.taskId)), actor })

          return created
        })
      )
  }
}
