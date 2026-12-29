import {
  afterOutOfMemory,
  defaultSizes,
  sizeInTurn,
  type ReportedSize,
  type RunnerSize,
  type RunnerSizes,
  type SizedWork,
  type VerificationToSize,
  type WorkSize
} from '@kitman/core/runner-size'
import { currentDate, parseDate, toDate } from '@kitman/core/time'
import { repoBindings, runnerSizes } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, count, eq, gte, inArray, isNotNull, isNull, lt, max, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** How many of a key's latest sizes say what its work needs. */
const latestSizes = 20

/** With fewer sizes than this, the default still counts. */
const fewestSizes = 3

const recordedCheckDays = 30

const dayMs = 86_400_000

/** The value nine tenths of `values` do not exceed, which is always one of them. */
const percentile90 = (values: readonly number[]) =>
  values.toSorted((a, b) => a - b)[Math.ceil((values.length * 9) / 10) - 1] ?? 0

/** The latest sizes of one kind of work, or one check. */
type LatestSizes = {
  readonly whole: readonly WorkSize[]
  /** The most memory any of them ran out of, 0 when none did. */
  readonly ranOutAtMib: number
}

const noSizes: LatestSizes = { whole: [], ranOutAtMib: 0 }

const expectedFrom = (kind: SizedWork['kind'], { whole: sizes, ranOutAtMib }: LatestSizes): WorkSize => {
  const least = defaultSizes[kind]

  const expected = (value: keyof WorkSize) => {
    const seen = sizes.map(size => size[value])

    return seen.length < fewestSizes ? Math.max(least[value], ...seen) : percentile90(seen)
  }

  const durationMillis = expected('durationMillis')

  return kind === 'program'
    ? { ...least, durationMillis }
    : afterOutOfMemory({ memoryMib: expected('memoryMib'), cores: expected('cores'), durationMillis }, ranOutAtMib)
}

const coresUsed = sql<number>`CASE WHEN ${runnerSizes.durationMillis} > 0 THEN ${runnerSizes.cpuMillis} / ${runnerSizes.durationMillis} ELSE 0 END`

const keyColumns = {
  repoBindingId: runnerSizes.repoBindingId,
  kind: runnerSizes.kind,
  checkName: runnerSizes.checkName
}

type SizeKey = Pick<typeof runnerSizes.$inferSelect, keyof typeof keyColumns>

const keyOf = (work: SizedWork) => ({ kind: work.kind, checkName: work.kind === 'check' ? work.check : null })

const textOf = ({ repoBindingId, kind, checkName }: SizeKey) => JSON.stringify([repoBindingId, kind, checkName])

/** What says something of what its work needs: a partial size does only when the work ran out of memory. */
const tells = or(eq(runnerSizes.partial, false), isNotNull(runnerSizes.outOfMemoryMib))

/** The latest sizes of each key among those `where` holds for: the last whole ones, and any that ran out of memory since. */
const latestByKey = (db: Pick<Transaction, 'select'>, where: SQL | undefined) =>
  Effect.gen(function* () {
    const ranked = db
      .select({
        ...keyColumns,
        memoryMib: runnerSizes.peakMemoryMib,
        cores: coresUsed.as('cores'),
        durationMillis: runnerSizes.durationMillis,
        partial: runnerSizes.partial,
        outOfMemoryMib: runnerSizes.outOfMemoryMib,
        wholeSince:
          sql<number>`count(*) FILTER (WHERE NOT ${runnerSizes.partial}) OVER (PARTITION BY ${runnerSizes.repoBindingId}, ${runnerSizes.kind}, ${runnerSizes.checkName} ORDER BY ${runnerSizes.endedAt} DESC, ${runnerSizes.id} DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`.as(
            'whole_since'
          )
      })
      .from(runnerSizes)
      .where(and(where, tells))
      .as('ranked')

    const sizes = new Map<string, LatestSizes>()

    for (const row of yield* db.select().from(ranked).where(lt(ranked.wholeSince, latestSizes))) {
      const key = textOf(row)
      const { whole, ranOutAtMib } = sizes.get(key) ?? noSizes

      sizes.set(key, {
        whole: row.partial ? whole : [...whole, row],
        ranOutAtMib: Math.max(ranOutAtMib, row.outOfMemoryMib ?? 0)
      })
    }

    return (key: SizeKey) => sizes.get(textOf(key)) ?? noSizes
  })

export type WorkToSize = {
  readonly runnerId: string
  /** `undefined` for work without a repository. */
  readonly repoBindingId: string | undefined
  readonly work: SizedWork | VerificationToSize
}

/**
 * What work is expected to need: of each value, the 90th percentile of the last 20 sizes of its kind, or its check, in
 * that repository on that Runner, and at least twice the memory any of them ran out of, as did the setup of a measure or
 * command. A Verification runs its setup, if it has one, and its checks in turn.
 */
export const expectedSize = (
  db: Pick<Transaction, 'select' | 'selectDistinct'>,
  { runnerId, repoBindingId, work }: WorkToSize
) =>
  Effect.gen(function* () {
    const ofRepository = and(
      eq(runnerSizes.runnerId, runnerId),
      repoBindingId === undefined ? isNull(runnerSizes.repoBindingId) : eq(runnerSizes.repoBindingId, repoBindingId)
    )

    const isCheck = eq(runnerSizes.kind, 'check')
    const repository = repoBindingId ?? null

    if (work.kind !== 'verification') {
      const runsSetup = work.kind === 'measure' || work.kind === 'command'

      const latest = yield* latestByKey(
        db,
        and(
          ofRepository,
          work.kind === 'check'
            ? and(isCheck, eq(runnerSizes.checkName, work.check))
            : inArray(runnerSizes.kind, runsSetup ? [work.kind, 'setup'] : [work.kind])
        )
      )

      const expected = expectedFrom(work.kind, latest({ repoBindingId: repository, ...keyOf(work) }))

      return runsSetup
        ? afterOutOfMemory(expected, latest({ repoBindingId: repository, ...keyOf({ kind: 'setup' }) }).ranOutAtMib)
        : expected
    }

    const recorded =
      work.checks === undefined
        ? (yield* db
            .selectDistinct({ checkName: runnerSizes.checkName })
            .from(runnerSizes)
            .where(
              and(
                ofRepository,
                isCheck,
                tells,
                gte(runnerSizes.endedAt, toDate((yield* currentDate).getTime() - recordedCheckDays * dayMs))
              )
            )).flatMap(({ checkName }) => (checkName === null ? [] : [checkName]))
        : work.checks

    const latest = yield* latestByKey(
      db,
      and(ofRepository, or(eq(runnerSizes.kind, 'setup'), and(isCheck, inArray(runnerSizes.checkName, recorded))))
    )

    const checks = recorded.map(checkName =>
      expectedFrom('check', latest({ repoBindingId: repository, kind: 'check', checkName }))
    )

    // It runs some check, even where none was recorded.
    if (work.checks === undefined && checks.length === 0) checks.push(defaultSizes.check)

    const setup =
      work.setup === false
        ? []
        : [expectedFrom('setup', latest({ repoBindingId: repository, ...keyOf({ kind: 'setup' }) }))]

    return sizeInTurn([...setup, ...checks])
  })

/**
 * Stores each size once, by the id its Runner gave it. A size of a repository outside `workspaceIds`, those the Runner
 * works in, or of one that is gone, is dropped: refusing it would have the Runner send it for ever.
 */
export const recordSizes = (
  db: Pick<Transaction, 'select' | 'insert'>,
  input: {
    readonly runnerId: string
    readonly workspaceIds: readonly string[]
    readonly sizes: readonly ReportedSize[]
  }
) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const named = [...new Set(input.sizes.flatMap(({ repoBindingId }) => repoBindingId ?? []))]

    const served = new Set(
      (yield* db
        .select({ id: repoBindings.id })
        .from(repoBindings)
        .where(and(inArray(repoBindings.id, named), inArray(repoBindings.workspaceId, input.workspaceIds)))).map(
        ({ id }) => id
      )
    )

    const rows = input.sizes
      .filter(({ repoBindingId }) => repoBindingId === undefined || served.has(repoBindingId))
      .map(size => ({
        runnerId: input.runnerId,
        id: size.id,
        repoBindingId: size.repoBindingId ?? null,
        workUnitId: size.workUnitId ?? null,
        environment: size.environment,
        ...keyOf(size.work),
        peakMemoryMib: size.peakMemoryMib,
        cpuMillis: size.cpuMillis,
        durationMillis: size.durationMillis,
        partial: size.partial,
        outOfMemoryMib: size.outOfMemoryMib ?? null,
        // A Runner's clock may run ahead, which would keep the size among the latest; a leap second does not parse.
        endedAt: toDate(Math.min((parseDate(size.endedAt) ?? now).getTime(), now.getTime()))
      }))

    if (rows.length > 0) yield* db.insert(runnerSizes).values(rows).onConflictDoNothing()
  })

const workOf = ({ kind, checkName }: SizeKey): SizedWork =>
  kind === 'check' ? { kind, check: checkName ?? '' } : { kind }

/** Every key a Runner has whole sizes of, in the repositories of `workspaceIds` that the TeamReader may read. */
export const sizesOf = (
  db: Pick<Transaction, 'select'>,
  { runnerId, workspaceIds }: { readonly runnerId: string; readonly workspaceIds: readonly string[] }
) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const repositories = new Map(
      (yield* db
        .select({
          repoBindingId: repoBindings.id,
          host: repoBindings.host,
          owner: repoBindings.owner,
          name: repoBindings.name,
          pathPrefix: repoBindings.pathPrefix
        })
        .from(repoBindings)
        .where(and(inArray(repoBindings.workspaceId, workspaceIds), readableTeam(repoBindings.teamId, reader)))).map(
        ({ pathPrefix, ...repository }) => [
          repository.repoBindingId,
          { ...repository, ...(pathPrefix === null ? undefined : { pathPrefix }) }
        ]
      )
    )

    const readable = and(
      eq(runnerSizes.runnerId, runnerId),
      or(isNull(runnerSizes.repoBindingId), inArray(runnerSizes.repoBindingId, [...repositories.keys()]))
    )

    const keys = yield* db
      .select({
        ...keyColumns,
        sizes: count(),
        memoryMib: max(runnerSizes.peakMemoryMib),
        cores: sql<number>`max(${coresUsed})`,
        durationMillis: max(runnerSizes.durationMillis)
      })
      .from(runnerSizes)
      .leftJoin(repoBindings, eq(repoBindings.id, runnerSizes.repoBindingId))
      .where(and(readable, eq(runnerSizes.partial, false)))
      .groupBy(runnerSizes.repoBindingId, repoBindings.id, runnerSizes.kind, runnerSizes.checkName)
      .orderBy(
        asc(repoBindings.owner),
        asc(repoBindings.name),
        asc(repoBindings.id),
        asc(runnerSizes.kind),
        asc(runnerSizes.checkName)
      )

    const latest = yield* latestByKey(db, readable)

    return {
      items: keys.map((key): RunnerSize => {
        const repository = key.repoBindingId === null ? undefined : repositories.get(key.repoBindingId)

        return {
          ...(repository === undefined ? undefined : { repository }),
          work: workOf(key),
          sizes: key.sizes,
          expected: expectedFrom(key.kind, latest(key)),
          highest: {
            memoryMib: key.memoryMib ?? 0,
            cores: key.cores,
            durationMillis: key.durationMillis ?? 0
          }
        }
      })
    } satisfies RunnerSizes
  })
