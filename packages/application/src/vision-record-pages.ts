import {
  renderNotification,
  safeFailureSummary,
  type VisionRecordInboxItem,
  type VisionRecordQuery,
  type VisionRecordRelease,
  type VisionRecordRun,
  type VisionRecordTask,
  type VisionRecordTotals,
  type VisionRunOutcome,
  type VisionRunSpend
} from '@kitman/core'
import { parseDate } from '@kitman/core/time'
import { missions, releases, repoBindings, runs, stepAttempts, taskReleases, tasks, taskTypes, teams } from '@kitman/db'
import { cursorInstantOf } from '@kitman/db/cursor-instant'
import { readableMission, readableRun, readableRunAs, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { InboxQueries } from '@kitman/tasks/application'
import { buildLoopId, priorityFromValue, UserId } from '@kitman/tasks/domain'
import { InboxQueriesPgLive, TasksDb } from '@kitman/tasks/infrastructure'
import { and, desc, eq, gte, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { hiddenProposals, type Readable } from './cited-proposals'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import { decodeInstantCursor, encodeInstantCursor } from './instant-cursor'
import { attemptSpend } from './pm-show'
import type { Transaction } from './program-journal'
import { missingParts } from './runs-below'

const firewatchLoopId = 'firewatch'

const defaultLimit = 25

/** A page ends before the item that would take it past this many characters, so an agent can read it at once. */
const pageCharacters = 40_000

/** How much of a long text a list shows; reading the item by its id gives all of it. */
const excerptCharacters = 500

const failedStepsShown = 5

const closedCategories = ['completed', 'canceled', 'duplicate'] as const

/** Whose record is read: the Vision, for the Delivery Owner of its PM's Run. */
export type Subject = {
  readonly workspaceId: string
  readonly visionId: string
  readonly reader: TeamReaderValue
}

type Query = Omit<VisionRecordQuery, 'read'>

type Page<Item> = { readonly total: number; readonly items: readonly Item[]; readonly next?: string }

const invalidCursor = () => new ApplicationError('invalid_cursor', 'The cursor is invalid')

/** The start of a text, never ending in half a character, which Postgres refuses in JSON. */
export const clipped = (text: string, characters: number) => text.slice(0, characters).replace(/[\uD800-\uDBFF]$/, '')

const excerpt = (text: string, query: Query) =>
  query.id !== undefined || text.length <= excerptCharacters
    ? text
    : `${clipped(text, excerptCharacters)}… [${text.length - excerptCharacters} characters more: read it by its id]`

/** The page of `rows`, one more than it may hold, that fits its size; at least one item, however long. */
const fitted = <Item>(
  total: number,
  rows: readonly { readonly cursor: string; readonly item: Item }[],
  query: Query
): Page<Item> => {
  const limit = query.limit ?? defaultLimit
  let characters = 0

  const past = rows.findIndex(({ item }, index) => {
    characters += JSON.stringify(item).length

    return index >= limit || (index > 0 && characters > pageCharacters)
  })

  const shown = past === -1 ? rows : rows.slice(0, past)
  const last = shown.at(-1)

  return {
    total,
    items: shown.map(({ item }) => item),
    ...(shown.length < rows.length && last !== undefined ? { next: last.cursor } : undefined)
  }
}

/** A page of a list read whole, whose cursor is how many items come before it. */
export const listed = <Item>(items: readonly Item[], query: Query) =>
  Effect.gen(function* () {
    if (query.cursor !== undefined && !/^\d{1,9}$/u.test(query.cursor)) return yield* invalidCursor()

    const start = Number(query.cursor ?? 0)

    return fitted(
      items.length,
      items
        .slice(start, start + (query.limit ?? defaultLimit) + 1)
        .map((item, index) => ({ cursor: String(start + index + 1), item })),
      query
    )
  })

/** The rows after the cursor of a list ordered newest first by `at`, then `id`. */
const afterCursor = (at: AnyPgColumn, id: AnyPgColumn, query: Query) =>
  query.cursor === undefined
    ? Effect.undefined
    : Effect.map(
        decodeInstantCursor(query.cursor),
        after => sql`(${at}, ${id}) < (${after.createdAt}::timestamp, ${after.id})`
      )

const sinceDate = (query: Query) => (query.since === undefined ? undefined : parseDate(query.since))

const counted = sql<number>`count(*)::int`

const inMission = (row: {
  readonly missionId: string | null
  readonly readMissionId: string | null
  readonly missionName: string | null
}) =>
  row.missionId === null
    ? undefined
    : {
        mission:
          row.readMissionId === null || row.missionName === null
            ? { hidden: true as const }
            : { id: row.readMissionId, name: row.missionName }
      }

const outcomeOf = (reader: TeamReaderValue) =>
  sql<VisionRunOutcome>`(CASE WHEN ${runs.status} = 'completed' THEN CASE WHEN ${missingParts(reader)} THEN 'partial' ELSE 'succeeded' END WHEN ${runs.status} IN ('failed', 'expired') THEN 'failed' WHEN ${runs.status} = 'canceled' THEN 'stopped' ELSE 'running' END)`

/**
 * The Vision's top-level Runs and every Build: those of its Missions' Tasks, and those that name one of its Missions or
 * the Vision itself and no Task.
 */
export const ofVision = (tx: Transaction, { visionId, reader }: Subject) => {
  const inVision = tx
    .select({ id: missions.id })
    .from(missions)
    .where(and(eq(missions.visionId, visionId), readableMission(missions.id, reader)))

  const worked = tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(inArray(tasks.missionId, inVision), readableTeam(tasks.teamId, reader)))

  return and(
    or(isNull(runs.parentRunId), eq(runs.loopId, buildLoopId)),
    or(
      inArray(runs.taskId, worked),
      and(
        isNull(runs.taskId),
        or(
          inArray(sql`${runs.contextJson} -> 'mission' ->> 'id'`, inVision),
          sql`${runs.contextJson} -> 'vision' ->> 'id' = ${visionId}`
        )
      )
    )
  )
}

export const firewatched = and(isNull(runs.parentRunId), eq(runs.loopId, firewatchLoopId))

const runsWhere = ({ workspaceId, reader }: Subject, scope: SQL | undefined, query: Query) => {
  const since = sinceDate(query)

  return and(
    eq(runs.workspaceId, workspaceId),
    readableRun(reader),
    scope,
    query.id === undefined ? undefined : eq(runs.id, query.id),
    query.loop === undefined ? undefined : eq(runs.loopId, query.loop),
    since === undefined ? undefined : or(isNull(runs.completedAt), gte(runs.completedAt, since)),
    query.outcome === undefined ? undefined : sql`${outcomeOf(reader)} = ${query.outcome}`
  )
}

type SpendRow = { [Column in 'input' | 'output' | 'cached']: string } & { readonly unreported: number }

const spendOf = (row: SpendRow | undefined): VisionRunSpend => ({
  tokens: { input: row?.input ?? '0', output: row?.output ?? '0', cached: row?.cached ?? '0' },
  unreportedAttempts: row?.unreported ?? 0
})

/** The rows of `tree` with each Run below them the reader may read, once per `root`. */
const withRunsBelow = (seed: SQL, reader: TeamReaderValue) =>
  sql`WITH RECURSIVE tree(root, id) AS (${seed} UNION SELECT tree.root, below_run.id FROM ${runs} AS below_run JOIN tree ON below_run.parent_run_id = tree.id WHERE ${readableRunAs('below_run', reader)})`

const spentColumns = sql`${attemptSpend.input} AS input, ${attemptSpend.output} AS output, ${attemptSpend.cached} AS cached, ${attemptSpend.unreported} AS unreported`

const ofTree = sql`FROM tree JOIN ${stepAttempts} ON ${stepAttempts.runId} = tree.id AND ${stepAttempts.deferredName} IS NOT NULL`

const spendByRun = (tx: Transaction, runIds: readonly string[], reader: TeamReaderValue) =>
  runIds.length === 0
    ? Effect.succeed(new Map<string, SpendRow>())
    : Effect.map(
        tx.execute<SpendRow & { readonly root: string }>(
          sql`${withRunsBelow(sql`SELECT seed.id, seed.id FROM ${runs} AS seed WHERE seed.id IN ${[...runIds]}`, reader)} SELECT tree.root, ${spentColumns} ${ofTree} GROUP BY tree.root`
        ),
        ({ rows }) => new Map(rows.map(row => [row.root, row]))
      )

/** Each Run's Steps whose latest attempt failed, by Run. */
const failedStepsByRun = (tx: Transaction, runIds: readonly string[]) =>
  Effect.gen(function* () {
    const byRun = new Map<string, { readonly step: string; readonly failure?: string }[]>()

    if (runIds.length === 0) return byRun

    const latest = tx
      .selectDistinctOn([stepAttempts.runId, stepAttempts.stepKey], {
        runId: stepAttempts.runId,
        step: stepAttempts.stepKey,
        status: stepAttempts.status,
        failure: stepAttempts.failureSummary
      })
      .from(stepAttempts)
      .where(and(inArray(stepAttempts.runId, [...runIds]), sql`${stepAttempts.deferredName} IS NOT NULL`))
      .orderBy(stepAttempts.runId, stepAttempts.stepKey, desc(stepAttempts.createdAt), desc(stepAttempts.attempt))
      .as('latest')

    for (const { runId, step, failure } of yield* tx.select().from(latest).where(eq(latest.status, 'failed'))) {
      const failed = byRun.get(runId) ?? []

      failed.push({ step, ...(failure === null ? undefined : { failure: safeFailureSummary(failure) }) })
      byRun.set(runId, failed)
    }

    return byRun
  })

const alertField = (field: string) => sql`nullif(btrim(${runs.inputJson} -> 'alert' ->> ${field}), '')`

export const runsPage = (tx: Transaction, subject: Subject, scope: SQL | undefined, query: Query) =>
  Effect.gen(function* () {
    const { reader } = subject
    const where = runsWhere(subject, scope, query)
    const missionId = sql<string | null>`coalesce(${tasks.missionId}, ${runs.contextJson} -> 'mission' ->> 'id')`

    const rows = yield* tx
      .select({
        cursorAt: cursorInstantOf(runs.createdAt),
        id: runs.id,
        loop: runs.loopId,
        outcome: outcomeOf(reader),
        parentRunId: runs.parentRunId,
        taskKey: tasks.taskKey,
        taskTitle: tasks.title,
        missionId,
        readMissionId: missions.id,
        missionName: missions.name,
        createdAt: runs.createdAt,
        completedAt: runs.completedAt,
        failure: runs.failureSummary,
        alert: sql<string | null>`coalesce(${alertField('title')}, ${alertField('name')}, ${alertField('summary')})`,
        fix: sql<string | null>`${runs.outputJson} ->> 'fix'`
      })
      .from(runs)
      .leftJoin(tasks, and(eq(tasks.id, runs.taskId), readableTeam(tasks.teamId, reader)))
      .leftJoin(missions, and(eq(missions.id, missionId), readableMission(missions.id, reader)))
      .where(and(where, yield* afterCursor(runs.createdAt, runs.id, query)))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit((query.limit ?? defaultLimit) + 1)

    const runIds = rows.map(row => row.id)
    const spent = yield* spendByRun(tx, runIds, reader)
    const failedSteps = yield* failedStepsByRun(tx, runIds)
    const [matching] = yield* tx.select({ total: counted }).from(runs).where(where)

    const itemOf = (row: (typeof rows)[number]): VisionRecordRun => {
      const failed = failedSteps.get(row.id) ?? []
      const shown = query.id === undefined ? failed.slice(0, failedStepsShown) : failed
      const watched = row.loop === firewatchLoopId

      return {
        id: row.id,
        loop: row.loop,
        outcome: row.outcome,
        ...(row.parentRunId === null ? undefined : { parentRunId: row.parentRunId }),
        ...(row.taskKey === null || row.taskTitle === null
          ? undefined
          : { task: { key: row.taskKey, title: row.taskTitle } }),
        ...inMission(row),
        createdAt: row.createdAt.toISOString(),
        ...(row.completedAt === null ? undefined : { endedAt: row.completedAt.toISOString() }),
        ...(row.failure === null ? undefined : { failure: excerpt(safeFailureSummary(row.failure), query) }),
        ...(failed.length === 0
          ? undefined
          : {
              failedSteps: shown.map(({ step, failure }) => ({
                step,
                ...(failure === undefined ? undefined : { failure: excerpt(failure, query) })
              }))
            }),
        ...(shown.length === failed.length ? undefined : { moreFailedSteps: failed.length - shown.length }),
        spend: spendOf(spent.get(row.id)),
        ...(watched && row.alert !== null ? { alert: excerpt(row.alert, query) } : undefined),
        ...(watched && row.fix !== null ? { fix: row.fix } : undefined)
      }
    }

    return fitted(
      matching?.total ?? 0,
      rows.map(row => ({ cursor: encodeInstantCursor(row), item: itemOf(row) })),
      query
    )
  })

export const isBug = sql`EXISTS (SELECT 1 FROM ${taskTypes} WHERE ${taskTypes.id} = ${tasks.typeId} AND ${taskTypes.outcome} = 'bug')`

export const inNoMission = isNull(tasks.missionId)

const tasksWhere = ({ workspaceId, reader }: Subject, scope: SQL, query: Query) => {
  const since = sinceDate(query)

  return and(
    eq(tasks.workspaceId, workspaceId),
    readableTeam(tasks.teamId, reader),
    notInArray(tasks.stateCategory, [...closedCategories]),
    scope,
    query.id === undefined ? undefined : or(eq(tasks.id, query.id), eq(tasks.taskKey, query.id)),
    since === undefined ? undefined : gte(tasks.createdAt, since)
  )
}

export const tasksPage = (tx: Transaction, subject: Subject, scope: SQL, query: Query) =>
  Effect.gen(function* () {
    const where = tasksWhere(subject, scope, query)

    const rows = yield* tx
      .select({
        cursorAt: cursorInstantOf(tasks.createdAt),
        id: tasks.id,
        key: tasks.taskKey,
        title: tasks.title,
        description: tasks.description,
        state: tasks.stateCategory,
        priority: tasks.priority,
        team: teams.name,
        missionId: tasks.missionId,
        readMissionId: missions.id,
        missionName: missions.name,
        createdAt: tasks.createdAt
      })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .leftJoin(missions, and(eq(missions.id, tasks.missionId), readableMission(missions.id, subject.reader)))
      .where(and(where, yield* afterCursor(tasks.createdAt, tasks.id, query)))
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit((query.limit ?? defaultLimit) + 1)

    const [matching] = yield* tx.select({ total: counted }).from(tasks).where(where)

    const itemOf = (row: (typeof rows)[number]): VisionRecordTask => ({
      id: row.id,
      key: row.key,
      title: row.title,
      ...(row.description === null || row.description === ''
        ? undefined
        : { description: excerpt(row.description, query) }),
      state: row.state,
      priority: priorityFromValue(row.priority),
      team: row.team,
      ...inMission(row),
      createdAt: row.createdAt.toISOString()
    })

    return fitted(
      matching?.total ?? 0,
      rows.map(row => ({ cursor: encodeInstantCursor(row), item: itemOf(row) })),
      query
    )
  })

const releasesWhere = ({ workspaceId, reader }: Subject, query: Query) => {
  const since = sinceDate(query)

  return and(
    eq(releases.workspaceId, workspaceId),
    readableTeam(releases.teamId, reader),
    readableTeam(repoBindings.teamId, reader),
    query.id === undefined ? undefined : or(eq(releases.id, query.id), eq(releases.tag, query.id)),
    since === undefined ? undefined : gte(releases.publishedAt, since)
  )
}

const countReleases = (tx: Transaction, subject: Subject, query: Query) =>
  Effect.map(
    tx
      .select({ total: counted })
      .from(releases)
      .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
      .where(releasesWhere(subject, query)),
    ([matching]) => matching?.total ?? 0
  )

export const releasesPage = (tx: Transaction, subject: Subject, query: Query) =>
  Effect.gen(function* () {
    const { visionId, reader } = subject

    const rows = yield* tx
      .select({
        cursorAt: cursorInstantOf(releases.publishedAt),
        id: releases.id,
        tag: releases.tag,
        title: releases.title,
        owner: repoBindings.owner,
        repository: repoBindings.name,
        prerelease: releases.prerelease,
        publishedAt: releases.publishedAt,
        notes: releases.notes
      })
      .from(releases)
      .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
      .where(and(releasesWhere(subject, query), yield* afterCursor(releases.publishedAt, releases.id, query)))
      .orderBy(desc(releases.publishedAt), desc(releases.id))
      .limit((query.limit ?? defaultLimit) + 1)

    const released =
      rows.length === 0
        ? []
        : yield* tx
            .select({ releaseId: taskReleases.releaseId, key: tasks.taskKey })
            .from(taskReleases)
            .innerJoin(tasks, eq(tasks.id, taskReleases.taskId))
            .where(
              and(
                inArray(
                  taskReleases.releaseId,
                  rows.map(row => row.id)
                ),
                eq(taskReleases.visionId, visionId),
                isNull(taskReleases.revertedAt),
                readableTeam(tasks.teamId, reader),
                readableMission(taskReleases.missionId, reader)
              )
            )
            .orderBy(tasks.number, tasks.id)

    const itemOf = (row: (typeof rows)[number]): VisionRecordRelease => ({
      id: row.id,
      tag: row.tag,
      ...(row.title === null ? undefined : { title: row.title }),
      repository: `${row.owner}/${row.repository}`,
      prerelease: row.prerelease,
      publishedAt: row.publishedAt.toISOString(),
      ...(row.notes === '' ? undefined : { notes: excerpt(row.notes, query) }),
      visionTasks: released.filter(task => task.releaseId === row.id).map(task => task.key)
    })

    return fitted(
      yield* countReleases(tx, subject, query),
      rows.map(row => ({ cursor: encodeInstantCursor(row), item: itemOf(row) })),
      query
    )
  })

/** The Delivery Owner's own open Inbox items, as their Inbox shows them. */
export const inboxPage = (tx: Transaction, { workspaceId, reader }: Subject, query: Query, readableAs: ReadableAs) =>
  Effect.gen(function* () {
    if (reader.person === undefined) return { total: 0, items: [] }

    const hidden = yield* hiddenProposals(tx, { workspaceId, readable: readableAs(reader.person, workspaceId) })

    const found = yield* Effect.flatMap(InboxQueries, inbox =>
      inbox.items({ workspaceId, userId: UserId.make(reader.person ?? ''), hidden, filter: 'inbox' })
    ).pipe(
      Effect.provide(
        InboxQueriesPgLive.pipe(
          // SAFETY: both are drizzle's effect-postgres database over the one PgClient; a transaction's handle takes the same queries.
          Layer.provide(Layer.succeed(TasksDb)(tx as TasksDb['Service']))
        )
      )
    )

    const since = sinceDate(query)

    const items = found.flatMap((item): VisionRecordInboxItem[] => {
      const [newest] = item.notifications

      if (newest === undefined) return []

      if (query.id !== undefined && item.subject.id !== query.id) return []

      if (since !== undefined && item.latestAt < since) return []

      const { title, body } = renderNotification(newest)

      return [
        {
          subject: item.subject,
          ...(item.action === undefined ? undefined : { action: item.action }),
          title,
          body: excerpt(body, query),
          latestAt: item.latestAt.toISOString()
        }
      ]
    })

    return yield* listed(items, query)
  })

/** Whether the viewer may read what a Run's repositories hold, for a person in a Workspace. */
export type ReadableAs = (userId: string, workspaceId: string) => Readable

const descriptionPartCharacters = 10_000

/** The text in parts that join into it, none splitting a character. */
export const partsOf = (text: string) => text.match(new RegExp(`[\\s\\S]{1,${descriptionPartCharacters}}`, 'gu')) ?? []

/** What the record holds, counted; its Runs, Firewatch Runs and Releases since `since`. */
export const visionRecordTotals = (db: KitmanDbValue, subject: Subject, since: string | undefined) =>
  db.transaction(
    tx =>
      Effect.gen(function* () {
        const { reader } = subject
        const query = since === undefined ? {} : { since }
        const where = runsWhere(subject, ofVision(tx, subject), query)

        const outcomes = tx
          .select({ outcome: outcomeOf(reader).as('outcome') })
          .from(runs)
          .where(where)
          .as('outcomes')

        const found = yield* tx
          .select({ outcome: outcomes.outcome, total: counted })
          .from(outcomes)
          .groupBy(outcomes.outcome)

        const totalOf = (outcome: VisionRunOutcome) => found.find(row => row.outcome === outcome)?.total ?? 0

        const { rows: spent } = yield* tx.execute<SpendRow>(
          sql`${withRunsBelow(sql`SELECT 'all', ${runs.id} FROM ${runs} WHERE ${where}`, reader)} SELECT ${spentColumns} ${ofTree}`
        )

        const totalWhere = (table: typeof runs | typeof tasks, matching: SQL | undefined) =>
          Effect.map(tx.select({ total: counted }).from(table).where(matching), ([row]) => row?.total ?? 0)

        return {
          runs: {
            outcomes: {
              running: totalOf('running'),
              succeeded: totalOf('succeeded'),
              partial: totalOf('partial'),
              failed: totalOf('failed'),
              stopped: totalOf('stopped')
            },
            spend: spendOf(spent[0])
          },
          bugTasks: yield* totalWhere(tasks, tasksWhere(subject, isBug, {})),
          firewatchRuns: yield* totalWhere(runs, runsWhere(subject, firewatched, query)),
          releases: yield* countReleases(tx, subject, query),
          unplannedTasks: yield* totalWhere(tasks, tasksWhere(subject, inNoMission, {}))
        } satisfies VisionRecordTotals
      }),
    { accessMode: 'read only' }
  )
