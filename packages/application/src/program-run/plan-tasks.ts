import type { LaunchOutcome } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { repoBindings, runs, taskThreadEntries, tasks } from '@kitman/db'
import { and, desc, eq, gte, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import type { Transaction } from '../program-journal'
import { priorityValue, MissionId, TaskId, TeamId, UserId } from '@kitman/tasks/domain'
import { postRunNote } from './artifacts'
import { type ProgramLease, type StoreContext, requireGranted, unsettledStatuses } from './shared'

export interface PlanTasksStore {
  /**
   * Checks the lease and `create_tasks`, and makes a Task per plan ticket, with the ticket as its origin and its
   * blockers as blocks relations. A ticket's Task is made once per Run, and picked up once related unless `builds`;
   * with `releases`, the Tasks an earlier call made with `builds` are picked up too.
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
      readonly blockedBy: readonly string[]
      /** Gives the Task the first Type with this Outcome, else the default. */
      readonly outcome?: LaunchOutcome
      /** The repository the ticket changes, which its Task keeps when the Workspace has it. */
      readonly repoBindingId?: string
    }[],
    /** The Project the Tasks land in; the Project of the Run's Task when left out. */
    projectId?: string,
    options?: {
      /** The caller builds the Tasks as its own Child Runs, so none is picked up. */
      readonly builds?: boolean
      /** The caller will not build the Tasks it made earlier with `builds` after all. */
      readonly releases?: boolean
      readonly planReviewed?: boolean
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
}

/** An alert's priority as its Task takes it. */
export type AlertPriority = 'urgent' | 'high' | 'medium' | 'low'

const ticketsBlockEachOther = (ticket: string, blocker: string) =>
  new ApplicationError(
    'step_refused',
    `Ticket "${ticket}" cannot be blocked by "${blocker}": the tickets would block each other`
  )

export const planTasksStore = ({ db, taskCommands }: StoreContext): PlanTasksStore => {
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

  return {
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

          const earlier = yield* madeFromTickets()
          const missing = tickets.filter(ticket => !earlier.some(task => task.ticketKey === ticket.key))
          const actor = { type: 'agent', id: `run:${run.id}` } as const

          if (missing.length > 0) {
            const home = yield* planHome(tx, run)
            const project = projectId ?? home.projectId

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

            for (const ticket of missing)
              yield* taskCommands.create({
                workspaceId: run.workspaceId,
                teamId: home.teamId,
                title: ticket.title.trim().slice(0, 240) || ticket.key,
                description: ticket.body,
                acceptanceCriteria: ticket.acceptanceCriteria,
                ...(ticket.promise === undefined ? undefined : { promise: ticket.promise }),
                ...(ticket.outOfScope === undefined ? undefined : { outOfScope: ticket.outOfScope }),
                ...(ticket.outcome === undefined ? undefined : { outcome: ticket.outcome }),
                ...(project === undefined ? undefined : { projectId: MissionId.make(project) }),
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
                cause: { kind: 'run', runId: run.id },
                ...(RuntimeType.isString(launcher) ? { launchedBy: UserId.make(launcher) } : undefined),
                launching: true
              })
          }

          const taskOf = new Map((yield* madeFromTickets()).map(task => [task.ticketKey, task.id]))

          const created = tickets.flatMap(ticket => {
            const taskId = taskOf.get(ticket.key)

            return taskId === undefined ? [] : [{ key: ticket.key, taskId }]
          })

          const taskIdOf = new Map(created.map(entry => [entry.key, entry.taskId]))

          for (const ticket of tickets)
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
                    actor: { type: 'agent', id: `run:${run.id}` },
                    cause: { kind: 'run', runId: run.id }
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

          const picked =
            options.builds === true
              ? []
              : options.releases === true
                ? created
                : created.filter(entry => missing.some(ticket => ticket.key === entry.key))

          if (picked.length > 0)
            yield* taskCommands.pickUpMade({ taskIds: picked.map(entry => TaskId.make(entry.taskId)), actor })

          return created
        })
      )
  }
}
