import {
  currentStepTitle,
  decodeJournalExit,
  isPhaseEnd,
  isPhaseRecord,
  isRunTicketsPart,
  runGraphInTurns,
  runPhasesOf,
  RunVisitRecord,
  safeFailureSummary,
  type RunGraph,
  type RunGraphStep,
  type RunVisit,
  withRunTickets
} from '@kitman/core'
import { refusedRoundOf } from '@kitman/core/agent-round'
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
import { readableRun, readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { LoopOutline } from '@kitman/core/loop-outline'
import type { SettledFirst } from '@kitman/core/run-outline'
import type { KitmanDb } from './db'
import { manifestOutline, runManifest, runManifests } from './loop-catalog'
import { stepNode } from './program-journal'
import type { ProgramRunStore } from './program-run.store'
import { launchedColumns, runDisplaysWithSlots, stepFallback } from './run-displays'
import { runFromRow } from './run.service'
import { takingTurns } from './taking-turns'

export const succeeded = (exit: JsonValue) =>
  Effect.option(decodeJournalExit(exit)).pipe(
    Effect.map(decoded => Option.isSome(decoded) && Exit.isSuccess(decoded.value))
  )

/** Whether a journaled Activity ended well; the record of a failed visit of a defined Step, or of a phase, says so. */
export const activitySucceeded = (name: string, exit: JsonValue) =>
  Effect.option(decodeJournalExit(exit)).pipe(
    Effect.map(
      decoded =>
        Option.isSome(decoded) &&
        Exit.isSuccess(decoded.value) &&
        !(
          name.startsWith('step/') &&
          RuntimeType.isJsonObject(decoded.value.value) &&
          'error' in decoded.value.value
        ) &&
        !(isPhaseEnd(name) && RuntimeType.isJsonObject(decoded.value.value) && decoded.value.value.ok === false)
    )
  )

const decodeVisit = Schema.decodeUnknownOption(RunVisitRecord)

const visitPrefix = 'step/'

/** The defined Step's visit a journal Activity records, when it records one. */
const visitOf = ({
  name,
  exitJson,
  createdAt
}: Pick<typeof runJournalActivities.$inferSelect, 'name' | 'exitJson' | 'createdAt'>) =>
  name.startsWith(visitPrefix)
    ? Effect.option(decodeJournalExit(exitJson)).pipe(
        Effect.map((exit): readonly RunVisit[] => {
          const record = decodeVisit(Option.isSome(exit) && Exit.isSuccess(exit.value) ? exit.value.value : undefined)

          return Option.isSome(record)
            ? [{ ...record.value, name: name.slice(visitPrefix.length), at: createdAt.toISOString() }]
            : []
        })
      )
    : Effect.succeed([])

const ticketsPart = ({ name, exitJson }: Pick<typeof runJournalActivities.$inferSelect, 'name' | 'exitJson'>) =>
  Effect.map(Effect.option(decodeJournalExit(exitJson)), exit => {
    const text = Option.isSome(exit) && Exit.isSuccess(exit.value) ? exit.value.value : undefined

    return RuntimeType.isString(text) ? [[name, text] as const] : []
  })

const phaseRecord = ({
  name,
  exitJson,
  createdAt
}: Pick<typeof runJournalActivities.$inferSelect, 'name' | 'exitJson' | 'createdAt'>) =>
  Effect.map(Effect.option(decodeJournalExit(exitJson)), exit => ({
    name,
    at: createdAt.toISOString(),
    value: Option.isSome(exit) && Exit.isSuccess(exit.value) ? exit.value.value : undefined
  }))

const checksOf = (result: JsonValue | null | undefined) => {
  if (!RuntimeType.isJsonObject(result) || !Array.isArray(result.checks)) return undefined

  return {
    checks: {
      passed: result.checks.filter(check => RuntimeType.isJsonObject(check) && check.status === 'passed').length,
      total: result.checks.length
    }
  }
}

const maxRoundsOf = Schema.decodeUnknownOption(Schema.Struct({ maxRounds: Schema.Int }))

/** The journal Activity each Step kind launches with, named `<prefix>/<step>`. */
const launchKinds = {
  agent_work: 'agent',
  ask: 'question',
  call: 'child',
  wait_for: 'wait',
  verify: 'check'
} as const

/** The Step an Activity launched; one that launched an agent's, such as `sync/<step>`, is an agent Step. */
const launchOf = (name: string, launchedAgent: boolean) => {
  const slash = name.indexOf('/')
  const prefix = name.slice(0, slash)

  if (slash <= 0) return undefined

  if (RuntimeType.isKeyOf(launchKinds, prefix)) return { kind: launchKinds[prefix], step: name.slice(slash + 1) }

  return launchedAgent ? { kind: launchKinds.agent_work, step: name.slice(slash + 1) } : undefined
}

const isClaim = (name: string) => name.startsWith('claim/') || name.startsWith('let_go/')

/** The journal deferred naming the winner of a `first` and what its losing entries launched. */
const firstRecord = 'first/'

type JournalDeferred = { readonly name: string; readonly exitJson: JsonValue }

const decodeStopped = Schema.decodeUnknownOption(
  Schema.Struct({
    stopped: Schema.Array(Schema.Struct({ launches: Schema.Array(Schema.Struct({ deferredName: Schema.String })) }))
  })
)

const FirstEntries = Schema.Array(Schema.Struct({ entry: Schema.String, names: Schema.Array(Schema.String) }))

const decodeFirst = Schema.decodeUnknownOption(
  Schema.Struct({ winner: Schema.String, stopped: FirstEntries, kept: FirstEntries })
)

const firstValue = ({ name, exitJson }: JournalDeferred) =>
  name.startsWith(firstRecord)
    ? Effect.option(decodeJournalExit(exitJson)).pipe(
        Effect.map(exit => (Option.isSome(exit) && Exit.isSuccess(exit.value) ? exit.value.value : undefined))
      )
    : Effect.undefined

/** The deferreds of the launches a `first` stopped, when `deferred` is its record. */
export const stoppedByFirst = (deferred: JournalDeferred) =>
  Effect.map(firstValue(deferred), value => {
    const record = decodeStopped(value)
    const entries = Option.isSome(record) ? record.value.stopped : []

    return entries.flatMap(entry => entry.launches.map(launch => launch.deferredName))
  })

const settledFirst = (deferred: JournalDeferred & { readonly createdAt: Date }) =>
  Effect.map(firstValue(deferred), (value): readonly SettledFirst[] => {
    const record = decodeFirst(value)

    return Option.isSome(record)
      ? [{ name: deferred.name.slice(firstRecord.length), ...record.value, at: deferred.createdAt.toISOString() }]
      : []
  })

const filesChangedIn = (tries: readonly { readonly filesChanged: number | null }[]) => {
  const latest = tries.findLast(({ filesChanged }) => filesChanged !== null)

  return latest === undefined || latest.filesChanged === null ? undefined : { filesChanged: latest.filesChanged }
}

const latestBy = <Row, Key>(rows: readonly Row[], key: (row: Row) => Key) => new Map(rows.map(row => [key(row), row]))

const byRun = <Row extends { readonly runId: string }>(rows: readonly Row[]) => {
  const grouped = new Map<string, Row[]>()

  for (const row of rows) grouped.set(row.runId, [...(grouped.get(row.runId) ?? []), row])

  return (runId: string): readonly Row[] => grouped.get(runId) ?? []
}

/**
 * Reads what the Run graph of each of these Runs is worked out from, and gives the work itself: with an outline it takes
 * long, so a caller in a transaction does it after that.
 */
const readRunGraphs = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  shown: readonly (typeof runs.$inferSelect)[],
  now: Date,
  outlineOf: (run: typeof runs.$inferSelect) => LoopOutline | undefined = () => undefined
): Effect.Effect<() => Effect.Effect<(runId: string) => RunGraph>, Error> =>
  Effect.gen(function* () {
    const runIds = shown.map(run => run.id)

    if (runIds.length === 0) return () => Effect.succeed(() => ({ columns: [], needs: [] }))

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
            role: sql<string | null>`${stepAttempts.launchJson}->>'role'`,
            filesChanged: sql<
              number | null
            >`case when jsonb_typeof(${stepAttempts.launchJson}->'changedPaths') = 'array' then jsonb_array_length(${stepAttempts.launchJson}->'changedPaths') end`,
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
            resultJson: runVerifications.resultJson,
            ranIn: runVerifications.ranIn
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
          .where(and(inArray(runs.parentRunId, runIds), readableRun(reader)))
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
    const shownChildOf = yield* runDisplaysWithSlots(db, store, children.map(runFromRow), now)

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

        const stopped = new Map(
          (yield* Effect.forEach(resolvedOf(run.id), deferred =>
            Effect.map(stoppedByFirst(deferred), names =>
              names.map(name => [stepNode(name), { stoppedAt: deferred.createdAt.toISOString() }] as const)
            )
          )).flat()
        )

        const firsts = (yield* Effect.forEach(resolvedOf(run.id), settledFirst)).flat()

        const questionOf = latestBy(askedOf(run.id), question => question.deferredName)
        const verificationOf = latestBy(verificationsOf(run.id), verification => verification.deferredName)
        const childOf = latestBy(childrenOf(run.id), child => child.parentDeferredName)

        const recorded = [...latestBy(journaledOf(run.id), activity => activity.name).values()]
        const journaled = recorded.filter(({ name }) => !isRunTicketsPart(name) && !isPhaseRecord(name))

        const phases = runPhasesOf(
          yield* Effect.forEach(
            recorded.filter(({ name }) => isPhaseRecord(name)),
            phaseRecord
          )
        )

        const ticketsParts = new Map(
          (yield* Effect.forEach(
            recorded.filter(({ name }) => isRunTicketsPart(name)),
            ticketsPart
          )).flat()
        )

        const lastLaunchOf = latestBy(journaled, activity => stepNode(activity.name))
        const activities = journaled.filter(({ name }) => stepNode(name) === name && refusedRoundOf(name) === undefined)

        const visits = (yield* Effect.forEach(journaled, visitOf))
          .flat()
          .map(visit => withRunTickets(visit, ticketsParts))

        const visitAt = new Map(visits.map(visit => [`${visitPrefix}${visit.name}`, visit]))

        const steps = yield* Effect.forEach(activities, activity => {
          const { name, createdAt } = activity
          const last = lastLaunchOf.get(name) ?? activity

          return Effect.map(activitySucceeded(last.name, last.exitJson), (ok): RunGraphStep => {
            const tries = attempts.filter(
              attempt => attempt.deferredName !== null && stepNode(attempt.deferredName) === name
            )

            const latest = tries.at(-1)
            const launch = launchOf(name, tries.length > 0)
            const recordedAt = createdAt.toISOString()

            // A launch that failed resolves nothing; the Step ends with it.
            const ended =
              ends.get(ok ? (latest?.deferredName ?? name) : last.name) ??
              (ok ? undefined : { at: last.createdAt.toISOString(), ok })

            const refused = launch?.kind === 'agent' && latest?.status === 'failed'
            const resolution = ended === undefined ? undefined : { at: ended.at, ok: ended.ok && !refused }
            const verified = verificationOf.get(name)

            const verification =
              verified === undefined
                ? undefined
                : {
                    verification: {
                      id: verified.id,
                      attempt: verified.attempt,
                      status: verified.status,
                      leased: verified.leaseId !== null,
                      ...(verified.ranIn === null ? undefined : { ranIn: verified.ranIn }),
                      ...(verified.failureSummary === null
                        ? undefined
                        : { failureSummary: safeFailureSummary(verified.failureSummary) })
                    }
                  }

            const visit = visitAt.get(name)

            const interrupted =
              RuntimeType.isJsonObject(verified?.resultJson) && verified.resultJson.status === 'interrupted'

            if (launch === undefined)
              return {
                kind: 'activity',
                id: name,
                name,
                recordedAt,
                ok,
                ...(visit !== undefined
                  ? { outcome: visit.outcome }
                  : interrupted
                    ? { outcome: 'interrupted' }
                    : undefined),
                ...(verified === undefined && !ends.has(name) && !isClaim(name)
                  ? undefined
                  : {
                      launched: {
                        ...verification,
                        ...stopped.get(name),
                        ...(resolution === undefined ? undefined : { resolved: resolution }),
                        ...(interrupted ? { interrupted: true } : undefined)
                      }
                    })
              }

            const reached = {
              id: name,
              name: launch.step,
              startedAt: recordedAt,
              ...stopped.get(name),
              ...(resolution === undefined ? undefined : { resolved: resolution })
            }

            switch (launch.kind) {
              case 'agent':
                return {
                  ...reached,
                  kind: launch.kind,
                  fallback: stepFallback(tries),
                  ...(latest === undefined || latest.role === null ? undefined : { role: latest.role }),
                  ...filesChangedIn(tries),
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
                          ...(latest.ranIn === null ? undefined : { sandbox: latest.ranIn }),
                          ...(latest.wayIn === null ? undefined : { wayIn: latest.wayIn }),
                          ...(latest.runnerId === null || latest.runnerName === null
                            ? undefined
                            : { runner: { id: latest.runnerId, name: latest.runnerName } })
                        }
                      })
                }

              case 'check': {
                const result = verified?.resultJson

                return {
                  ...reached,
                  kind: launch.kind,
                  ...verification,
                  ...checksOf(result),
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
                const shownChild = child === undefined ? undefined : shownChildOf(runFromRow(child))

                return {
                  ...reached,
                  kind: launch.kind,
                  ...(child === undefined || shownChild === undefined
                    ? undefined
                    : {
                        loop: child.loopId,
                        waitsOnlyForSlot: shownChild.waitsOnlyForSlot,
                        child: {
                          runId: child.id,
                          loopTitle:
                            RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title)
                              ? manifest.title
                              : child.loopId,
                          display: shownChild.display,
                          ...taskFieldOf(child.taskId)
                        }
                      })
                }
              }

              case 'wait':
                return { ...reached, kind: launch.kind }
            }
          })
        })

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

        return yield* takingTurns(() =>
          runGraphInTurns(
            { status: run.status, output: run.outputJson },
            [...steps, ...waits],
            blocks,
            visits,
            outlineOf(run),
            firsts,
            { phases, maxRounds: Option.getOrUndefined(maxRoundsOf(run.inputJson))?.maxRounds }
          )
        )
      })

    return () =>
      Effect.forEach(shown, run => Effect.map(graphOf(run), graph => [run.id, graph] as const)).pipe(
        Effect.map(drawn => {
          const graphs = new Map(drawn)

          return (runId: string) => graphs.get(runId) ?? { columns: [], needs: [] }
        })
      )
  })

/** The title of the Step each of these Runs is in, by its id (ADR-0118). */
export const currentStepTitles = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  runIds: readonly string[],
  now: Date
): Effect.Effect<ReadonlyMap<string, string>, Error> =>
  Effect.gen(function* () {
    if (runIds.length === 0) return new Map()

    const rows = yield* db
      .select()
      .from(runs)
      .where(inArray(runs.id, [...new Set(runIds)]))

    const graphOf = yield* runGraphsOf(db, store, rows, now)

    return new Map(
      rows.flatMap(run => {
        const title = currentStepTitle(run.status, graphOf(run.id).steps ?? [])

        return title === undefined ? [] : [[run.id, title] as const]
      })
    )
  })

/** The Run graph of each of these Runs, from their journals and the records their Steps keep (ADR-0072). */
export const runGraphsOf = (
  ...read: Parameters<typeof readRunGraphs>
): Effect.Effect<(runId: string) => RunGraph, Error> => Effect.flatMap(readRunGraphs(...read), graphs => graphs())

/**
 * Reads what the Run graph of a Run is worked out from, with its Loop's outline laid under its journal (ADR-0072,
 * ADR-0102), and gives the work itself, to do outside a transaction.
 */
export const readRunGraph = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  run: typeof runs.$inferSelect,
  now: Date
): Effect.Effect<() => Effect.Effect<RunGraph>, Error> =>
  Effect.gen(function* () {
    const outline = manifestOutline(yield* runManifest(db, run))
    const graphs = yield* readRunGraphs(db, store, [run], now, () => outline)

    return () => Effect.map(graphs(), graphOf => graphOf(run.id))
  })
