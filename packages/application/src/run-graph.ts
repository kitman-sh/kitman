import { decodeJournalExit, runGraph, safeFailureSummary, type RunGraph, type RunGraphStep } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  questions,
  runJournalActivities,
  runJournalClocks,
  runJournalDeferreds,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  taskRelations,
  tasks,
  workUnits
} from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import type { KitmanDb } from './db'
import { runManifests } from './loop-catalog'
import type { ProgramRunStore } from './program-run.store'
import { launchedColumns, runDisplays, stepFallback } from './run-displays'
import { runFromRow } from './run.service'

export const succeeded = (exit: JsonValue) =>
  Effect.option(decodeJournalExit(exit)).pipe(
    Effect.map(decoded => Option.isSome(decoded) && Exit.isSuccess(decoded.value))
  )

/** The journal Activity each Step kind launches with, named `<prefix>/<step>`. */
const launchKinds = {
  agent_work: 'agent',
  ask: 'question',
  call: 'child',
  wait_for: 'wait',
  verify: 'check'
} as const

const launchOf = (name: string) => {
  const slash = name.indexOf('/')
  const prefix = name.slice(0, slash)

  return slash > 0 && RuntimeType.isKeyOf(launchKinds, prefix)
    ? { kind: launchKinds[prefix], step: name.slice(slash + 1) }
    : undefined
}

const latestBy = <Row, Key>(rows: readonly Row[], key: (row: Row) => Key) => new Map(rows.map(row => [key(row), row]))

const byRun = <Row extends { readonly runId: string }>(rows: readonly Row[]) => {
  const grouped = new Map<string, Row[]>()

  for (const row of rows) grouped.set(row.runId, [...(grouped.get(row.runId) ?? []), row])

  return (runId: string): readonly Row[] => grouped.get(runId) ?? []
}

/** The Run graph of each of these Runs, from their journals and the records their Steps keep (ADR-0072). */
export const runGraphsOf = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  shown: readonly (typeof runs.$inferSelect)[],
  now: Date
): Effect.Effect<(runId: string) => RunGraph, Error> =>
  Effect.gen(function* () {
    const runIds = shown.map(run => run.id)

    if (runIds.length === 0) return () => ({ columns: [], needs: [] })

    const reader = yield* TeamReader

    const reads = yield* Effect.all(
      {
        journaled: db
          .select({
            runId: runJournalActivities.runId,
            name: runJournalActivities.name,
            exitJson: runJournalActivities.exitJson,
            createdAt: runJournalActivities.createdAt
          })
          .from(runJournalActivities)
          .where(inArray(runJournalActivities.runId, runIds))
          .orderBy(asc(runJournalActivities.createdAt), asc(runJournalActivities.attempt)),
        resolved: db
          .select({
            runId: runJournalDeferreds.runId,
            name: runJournalDeferreds.name,
            exitJson: runJournalDeferreds.exitJson,
            createdAt: runJournalDeferreds.createdAt
          })
          .from(runJournalDeferreds)
          .where(inArray(runJournalDeferreds.runId, runIds)),
        clocks: db
          .select({
            runId: runJournalClocks.runId,
            name: runJournalClocks.name,
            deferredName: runJournalClocks.deferredName,
            createdAt: runJournalClocks.createdAt
          })
          .from(runJournalClocks)
          .where(inArray(runJournalClocks.runId, runIds)),
        attempts: db
          .select({
            runId: stepAttempts.runId,
            id: stepAttempts.id,
            deferredName: stepAttempts.deferredName,
            attempt: stepAttempts.attempt,
            status: stepAttempts.status,
            failureSummary: stepAttempts.failureSummary,
            leaseId: workUnits.leaseId,
            agentId: sql<string | null>`${stepAttempts.launchJson}->>'agentId'`,
            ...launchedColumns,
            runnerId: runners.id,
            runnerName: runners.name
          })
          .from(stepAttempts)
          .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
          .leftJoin(runners, eq(runners.id, workUnits.leaseOwnerId))
          .where(and(inArray(stepAttempts.runId, runIds), isNotNull(stepAttempts.deferredName)))
          .orderBy(asc(stepAttempts.attempt)),
        verifications: db
          .select({
            runId: runVerifications.runId,
            id: runVerifications.id,
            deferredName: runVerifications.deferredName,
            attempt: runVerifications.attempt,
            status: runVerifications.status,
            leaseId: workUnits.leaseId,
            failureSummary: runVerifications.failureSummary,
            resultJson: runVerifications.resultJson
          })
          .from(runVerifications)
          .leftJoin(workUnits, eq(workUnits.id, runVerifications.id))
          .where(inArray(runVerifications.runId, runIds)),
        asked: db
          .select({ runId: questions.runId, deferredName: questions.deferredName, status: questions.status })
          .from(questions)
          .where(and(inArray(questions.runId, runIds), isNotNull(questions.deferredName)))
          .orderBy(asc(questions.createdAt)),
        children: db
          .select()
          .from(runs)
          .where(and(inArray(runs.parentRunId, runIds), readableTeam(runs.teamId, reader)))
          .orderBy(asc(runs.createdAt))
      },
      { concurrency: 'unbounded' }
    )

    const children = reads.children
    const childTaskIds = [...new Set(children.flatMap(child => (child.taskId === null ? [] : [child.taskId])))]

    const { childTasks, blocks } = yield* Effect.all(
      {
        childTasks: db
          .select({ id: tasks.id, key: tasks.taskKey, title: tasks.title })
          .from(tasks)
          .where(and(inArray(tasks.id, childTaskIds), readableTeam(tasks.teamId, reader))),
        blocks: db
          .select({ blocking: taskRelations.taskId, blocked: taskRelations.relatedTaskId })
          .from(taskRelations)
          .where(
            and(
              eq(taskRelations.kind, 'blocks'),
              inArray(taskRelations.taskId, childTaskIds),
              inArray(taskRelations.relatedTaskId, childTaskIds)
            )
          )
      },
      { concurrency: 'unbounded' }
    )

    const taskOf = new Map(childTasks.map(task => [task.id, task]))

    const taskFieldOf = (taskId: string | null) => {
      const task = taskId === null ? undefined : taskOf.get(taskId)

      return task === undefined ? undefined : { task }
    }

    const journaledOf = byRun(reads.journaled)
    const resolvedOf = byRun(reads.resolved)
    const clocksOf = byRun(reads.clocks)
    const attemptsOf = byRun(reads.attempts)
    const verificationsOf = byRun(reads.verifications)
    const askedOf = byRun(reads.asked)

    const childrenOf = byRun(
      children.flatMap(child => (child.parentRunId === null ? [] : [{ ...child, runId: child.parentRunId }]))
    )

    const manifestOfRun = yield* runManifests(db, children)
    const displayOf = yield* runDisplays(db, store, children.map(runFromRow), now)

    const graphOf = (run: typeof runs.$inferSelect) =>
      Effect.gen(function* () {
        const attempts = attemptsOf(run.id)
        const clocks = clocksOf(run.id)

        const ends = new Map(
          yield* Effect.forEach(resolvedOf(run.id), deferred =>
            Effect.map(
              succeeded(deferred.exitJson),
              ok => [deferred.name, { at: deferred.createdAt.toISOString(), ok }] as const
            )
          )
        )

        const questionOf = latestBy(askedOf(run.id), question => question.deferredName)
        const verificationOf = latestBy(verificationsOf(run.id), verification => verification.deferredName)
        const childOf = latestBy(childrenOf(run.id), child => child.parentDeferredName)
        const activities = [...latestBy(journaledOf(run.id), activity => activity.name).values()]

        const steps = yield* Effect.forEach(activities, ({ name, exitJson, createdAt }) =>
          Effect.map(succeeded(exitJson), (ok): RunGraphStep => {
            const launch = launchOf(name)
            const recordedAt = createdAt.toISOString()

            if (launch === undefined) return { kind: 'activity', id: name, name, recordedAt, ok }

            // A launch that failed resolves nothing; the Step ends with it.
            const resolution = ends.get(name) ?? (ok ? undefined : { at: recordedAt, ok })

            const reached = {
              id: name,
              name: launch.step,
              startedAt: recordedAt,
              ...(resolution === undefined ? undefined : { resolved: resolution })
            }

            switch (launch.kind) {
              case 'agent': {
                const tries = attempts.filter(attempt => attempt.deferredName === name)
                const latest = tries.at(-1)

                return {
                  ...reached,
                  kind: launch.kind,
                  fallback: stepFallback(tries),
                  attempts: tries.map(attempt => ({
                    id: attempt.id,
                    attempt: attempt.attempt,
                    status: attempt.status,
                    leased: attempt.leaseId !== null,
                    ...(attempt.failureSummary === null
                      ? undefined
                      : { failureSummary: safeFailureSummary(attempt.failureSummary) })
                  })),
                  ...(latest === undefined || latest.agentId === null
                    ? undefined
                    : {
                        agent: {
                          id: latest.agentId,
                          ...(latest.ranHarness === null ? undefined : { harness: latest.ranHarness }),
                          ...(latest.ranModel === null ? undefined : { model: latest.ranModel }),
                          ...(latest.runnerId === null || latest.runnerName === null
                            ? undefined
                            : { runner: { id: latest.runnerId, name: latest.runnerName } })
                        }
                      })
                }
              }

              case 'check': {
                const verification = verificationOf.get(name)
                const result = verification?.resultJson

                return {
                  ...reached,
                  kind: launch.kind,
                  ...(verification === undefined
                    ? undefined
                    : {
                        verification: {
                          id: verification.id,
                          attempt: verification.attempt,
                          status: verification.status,
                          leased: verification.leaseId !== null,
                          ...(verification.failureSummary === null
                            ? undefined
                            : { failureSummary: safeFailureSummary(verification.failureSummary) })
                        }
                      }),
                  ...(RuntimeType.isJsonObject(result) && RuntimeType.isBoolean(result.passed)
                    ? { passed: result.passed }
                    : undefined)
                }
              }

              case 'question': {
                const question = questionOf.get(name)

                return {
                  ...reached,
                  kind: launch.kind,
                  ...(question === undefined ? undefined : { question: question.status })
                }
              }

              case 'child': {
                const child = childOf.get(name)
                const manifest = child === undefined ? undefined : manifestOfRun(child)

                return {
                  ...reached,
                  kind: launch.kind,
                  ...(child === undefined
                    ? undefined
                    : {
                        child: {
                          runId: child.id,
                          loopTitle:
                            RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title)
                              ? manifest.title
                              : child.loopId,
                          display: displayOf(runFromRow(child)),
                          ...taskFieldOf(child.taskId)
                        }
                      })
                }
              }

              case 'wait':
                return { ...reached, kind: launch.kind }
            }
          })
        )

        const waits = clocks.map((clock): RunGraphStep => {
          const resolution = ends.get(clock.deferredName)

          return {
            kind: 'wait',
            id: clock.deferredName,
            name: clock.name,
            startedAt: clock.createdAt.toISOString(),
            ...(resolution === undefined ? undefined : { resolved: resolution })
          }
        })

        return runGraph(run, [...steps, ...waits], blocks)
      })

    const graphs = new Map(
      yield* Effect.forEach(shown, run => Effect.map(graphOf(run), graph => [run.id, graph] as const))
    )

    return (runId: string) => graphs.get(runId) ?? { columns: [], needs: [] }
  })

/** The Run graph of a Run (ADR-0072). */
export const runGraphOf = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  run: typeof runs.$inferSelect,
  now: Date
): Effect.Effect<RunGraph, Error> => Effect.map(runGraphsOf(db, store, [run], now), graphOf => graphOf(run.id))
