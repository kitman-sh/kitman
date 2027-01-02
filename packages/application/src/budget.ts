import {
  budgetFactsForStatus,
  budgetUtcPeriodBounds,
  ChoiceRecord,
  computeBudgetSpend,
  createId,
  effectiveBudgets,
  matchesAgentFamily,
  ModelProfileName,
  normalizeBudgetMatch,
  type Budget,
  type BudgetDeleted,
  type BudgetHistory,
  type BudgetList,
  type BudgetMatch,
  type BudgetOwner,
  type BudgetPeriod,
  type BudgetRevision,
  type BudgetStatus,
  type FactSnapshot
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import {
  budgetRevisions,
  budgets,
  runs,
  signals,
  stepAttempts,
  teams,
  type BudgetRevisionRow,
  type BudgetRow
} from '@kitman/db'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'

type Reader = Pick<KitmanDbValue | Transaction, 'select' | 'execute'>

const decodeChoiceRecord = Schema.decodeUnknownOption(ChoiceRecord)

const decodeBudgetName = Schema.decodeUnknownOption(ModelProfileName)

const TERMINAL_ATTEMPT_STATUSES = ['completed', 'failed', 'canceled'] as const

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): BudgetOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const toBudget = (
  row: BudgetRow,
  options?: { readonly status?: BudgetStatus; readonly shadowedByTeam?: boolean }
): Budget => {
  const match = normalizeBudgetMatch(row.matchJson)

  return {
    id: row.id,
    owner: ownerOfRow(row),
    name: row.name,
    amountUsd: row.amountUsd,
    period: row.period,
    ...(match === undefined ? undefined : { match }),
    revision: row.revision,
    ...(options?.shadowedByTeam === true ? { shadowedByTeam: true } : undefined),
    ...(options?.status === undefined ? undefined : { status: options.status }),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

const toBudgetRevision = (row: BudgetRevisionRow): BudgetRevision => {
  const match = normalizeBudgetMatch(row.matchJson)

  return {
    id: row.id,
    budgetId: row.budgetId,
    owner: ownerOfRow(row),
    name: row.name,
    revision: row.revision,
    action: row.action,
    amountUsd: row.amountUsd,
    period: row.period,
    ...(match === undefined ? undefined : { match }),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString()
  }
}

const ownerWhere = (owner: BudgetOwner) =>
  and(
    eq(budgets.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(budgets.teamId) : eq(budgets.teamId, owner.teamId)
  )

const assertValidBudgetName = (name: string): Effect.Effect<string, ApplicationError> => {
  const trimmed = name.trim()
  const decoded = decodeBudgetName(trimmed)

  if (Option.isNone(decoded)) {
    return Effect.fail(
      new ApplicationError(
        'invalid_budget',
        `Invalid budget name "${name}"; expected a lowercase slug using letters, digits, and hyphens (max 80 characters).`
      )
    )
  }

  return Effect.succeed(decoded.value)
}

const assertValidAmountUsd = (amountUsd: number): Effect.Effect<number, ApplicationError> => {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return Effect.fail(
      new ApplicationError('invalid_budget', 'Budget amountUsd must be a finite number greater than 0.')
    )
  }

  return Effect.succeed(amountUsd)
}

const runTeamNotPrivateSql = sql`(${runs.teamId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${teams} AS private_team WHERE private_team.id = ${runs.teamId} AND private_team.visibility = 'private'))`

const signalTeamNotPrivateSql = sql`(${signals.teamId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${teams} AS private_team WHERE private_team.id = ${signals.teamId} AND private_team.visibility = 'private'))`

const matchesBudgetAgent = (
  choiceRecordJson: ChoiceRecord | null,
  launchJson: { readonly agentId?: string | null | undefined } | null,
  match: BudgetMatch | undefined
): boolean => {
  if (match?.agent === undefined) return true

  const exact = match.exact === true
  const decoded = decodeChoiceRecord(choiceRecordJson)

  if (Option.isSome(decoded)) {
    return matchesAgentFamily(
      { id: decoded.value.agent.id, extendsChain: decoded.value.agent.extendsChain },
      match.agent,
      exact
    )
  }

  const fallbackAgent = launchJson?.agentId

  if (fallbackAgent === undefined || fallbackAgent === null || fallbackAgent.length === 0) return false

  return matchesAgentFamily({ id: fallbackAgent, extendsChain: [] }, match.agent, exact)
}

/**
 * Computes live spend status for a single Budget over its current calendar UTC period.
 *
 * Scoping & defense-in-depth invariants:
 * - Team budget: strictly attempts & active `price.usd` Signals owned by that Team.
 * - Workspace budget: strictly Workspace-visible (non-private) Teams & Workspace runs/Signals,
 *   so private Team spend never leaks into a Workspace budget or another Team's Choice Record.
 * - Enforces `signals.key = signals.subject_id` and active head check
 *   (`NOT EXISTS newer.supersedes = signals.id`).
 * - Counts only terminal StepAttempts (`completed`, `failed`, `canceled`) in `[periodStart, periodEnd)`.
 */
export const computeBudgetStatusForRow = (
  db: Reader,
  row: Pick<BudgetRow, 'workspaceId' | 'teamId' | 'amountUsd' | 'period' | 'matchJson'>,
  now: Date,
  reader?: TeamReaderValue
): Effect.Effect<BudgetStatus, Error> =>
  Effect.gen(function* () {
    const bounds = budgetUtcPeriodBounds(row.period, now)
    const match = normalizeBudgetMatch(row.matchJson)
    const attemptAtExpr = sql<Date>`coalesce(${stepAttempts.completedAt}, ${stepAttempts.startedAt}, ${stepAttempts.createdAt})`

    const candidateAttempts = yield* db
      .select({
        id: stepAttempts.id,
        choiceRecordJson: stepAttempts.choiceRecordJson,
        launchJson: stepAttempts.launchJson
      })
      .from(stepAttempts)
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .where(
        and(
          eq(stepAttempts.workspaceId, row.workspaceId),
          eq(runs.workspaceId, row.workspaceId),
          row.teamId === null
            ? and(runTeamNotPrivateSql, readableTeam(runs.teamId, reader))
            : and(eq(runs.teamId, row.teamId), eq(stepAttempts.teamId, row.teamId)),
          inArray(stepAttempts.status, [...TERMINAL_ATTEMPT_STATUSES]),
          gte(attemptAtExpr, bounds.start),
          lt(attemptAtExpr, bounds.end),
          match?.loop === undefined ? undefined : eq(runs.loopId, match.loop)
        )
      )

    const matchingAttemptIds = candidateAttempts
      .filter(attempt => matchesBudgetAgent(attempt.choiceRecordJson, attempt.launchJson, match))
      .map(attempt => attempt.id)

    if (matchingAttemptIds.length === 0) {
      return computeBudgetSpend(row.amountUsd, bounds, [])
    }

    const priceRows = yield* db
      .select({
        subjectId: signals.subjectId,
        valueKind: signals.valueKind,
        valueNumber: signals.valueNumber
      })
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, row.workspaceId),
          eq(signals.subjectKind, 'attempt'),
          eq(signals.name, 'price.usd'),
          sql`${signals.subjectId} = ANY(${sql.param(matchingAttemptIds)}::text[])`,
          eq(signals.key, signals.subjectId),
          row.teamId === null
            ? and(signalTeamNotPrivateSql, readableTeam(signals.teamId, reader))
            : eq(signals.teamId, row.teamId),
          sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
        )
      )

    const priceByAttempt = new Map<string, number | null>()

    for (const signal of priceRows) {
      const known =
        signal.valueKind === 'number' && signal.valueNumber !== null && Number.isFinite(signal.valueNumber)
          ? signal.valueNumber
          : null

      priceByAttempt.set(signal.subjectId, known)
    }

    const prices = matchingAttemptIds.map(id => priceByAttempt.get(id) ?? null)

    return computeBudgetSpend(row.amountUsd, bounds, prices)
  })

/**
 * Loads all active effective Budgets for `(workspaceId, teamId?)` (Team shadows Workspace of the same name)
 * and computes their `budget.<name>.*` Fact entries at `now`.
 */
export const computeEffectiveBudgetFacts = (
  tx: Reader,
  owner: BudgetOwner,
  now: Date
): Effect.Effect<FactSnapshot, Error> =>
  Effect.gen(function* () {
    const workspaceRows = yield* tx
      .select()
      .from(budgets)
      .where(and(eq(budgets.workspaceId, owner.workspaceId), isNull(budgets.teamId), isNull(budgets.deletedAt)))
      .orderBy(asc(budgets.name))

    const teamRows =
      owner.teamId === undefined
        ? []
        : yield* tx
            .select()
            .from(budgets)
            .where(
              and(
                eq(budgets.workspaceId, owner.workspaceId),
                eq(budgets.teamId, owner.teamId),
                isNull(budgets.deletedAt)
              )
            )
            .orderBy(asc(budgets.name))

    const effective = effectiveBudgets({ workspace: workspaceRows, team: teamRows })

    if (effective.length === 0) return {}

    const snapshot: Record<string, FactSnapshot[string]> = {}

    for (const row of effective) {
      const status = yield* computeBudgetStatusForRow(tx, row, now)

      Object.assign(snapshot, budgetFactsForStatus(row.name, status))
    }

    return snapshot
  })

/**
 * Lists active Budgets for the Workspace, or with `owner.teamId` the effective Budgets for that Team
 * (Team Budgets shadow Workspace Budgets of the same name). Includes live current-period spend status.
 */
export const listBudgets = (
  db: Reader,
  owner: BudgetOwner,
  options: { readonly now?: Date | undefined; readonly reader?: TeamReaderValue | undefined } = {}
): Effect.Effect<BudgetList, Error> =>
  Effect.gen(function* () {
    const now = options.now ?? (yield* currentDate)

    const workspaceRows = yield* db
      .select()
      .from(budgets)
      .where(and(eq(budgets.workspaceId, owner.workspaceId), isNull(budgets.teamId), isNull(budgets.deletedAt)))
      .orderBy(asc(budgets.name))

    const teamRows =
      owner.teamId === undefined
        ? []
        : yield* db
            .select()
            .from(budgets)
            .where(
              and(
                eq(budgets.workspaceId, owner.workspaceId),
                eq(budgets.teamId, owner.teamId),
                isNull(budgets.deletedAt)
              )
            )
            .orderBy(asc(budgets.name))

    const effective = effectiveBudgets({ workspace: workspaceRows, team: teamRows })
    const items: Budget[] = []

    for (const row of effective) {
      const status = yield* computeBudgetStatusForRow(db, row, now, options.reader)

      items.push(toBudget(row, { status }))
    }

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      items
    }
  })

/**
 * Shows an active Budget by name for the Owner, with live current-period spend status.
 * With `owner.teamId`, a Team Budget shadows a Workspace Budget of the same name.
 */
export const showBudget = (
  db: Reader,
  owner: BudgetOwner,
  name: string,
  options: { readonly now?: Date | undefined; readonly reader?: TeamReaderValue | undefined } = {}
): Effect.Effect<Budget, Error> =>
  Effect.gen(function* () {
    const validName = yield* assertValidBudgetName(name)
    const now = options.now ?? (yield* currentDate)

    const teamRow =
      owner.teamId === undefined
        ? undefined
        : (yield* db
            .select()
            .from(budgets)
            .where(
              and(
                eq(budgets.workspaceId, owner.workspaceId),
                eq(budgets.teamId, owner.teamId),
                eq(budgets.name, validName),
                isNull(budgets.deletedAt)
              )
            )
            .limit(1))[0]

    const row =
      teamRow ??
      (yield* db
        .select()
        .from(budgets)
        .where(
          and(
            eq(budgets.workspaceId, owner.workspaceId),
            isNull(budgets.teamId),
            eq(budgets.name, validName),
            isNull(budgets.deletedAt)
          )
        )
        .limit(1))[0]

    if (row === undefined) {
      return yield* new ApplicationNotFoundError(`Budget "${validName}" not found.`)
    }

    const status = yield* computeBudgetStatusForRow(db, row, now, options.reader)

    return toBudget(row, { status })
  })

/**
 * Creates or updates a Workspace or Team Budget as a new immutable revision.
 * Serializes concurrent first-time creates for the same `(workspaceId, teamId, name)` scope key
 * using `pg_advisory_xact_lock(hashtextextended(...))`.
 */
export const setBudget = (
  db: KitmanDbValue,
  owner: BudgetOwner,
  name: string,
  input: {
    readonly amountUsd: number
    readonly period: BudgetPeriod
    readonly match?: BudgetMatch | undefined
    readonly userId: string
    readonly now?: Date | undefined
  }
): Effect.Effect<Budget, Error> =>
  Effect.gen(function* () {
    const validName = yield* assertValidBudgetName(name)
    const validAmount = yield* assertValidAmountUsd(input.amountUsd)
    const normalizedMatch = normalizeBudgetMatch(input.match)
    const now = input.now ?? (yield* currentDate)

    const saved = yield* db.transaction(tx =>
      Effect.gen(function* () {
        const scopeLockKey = `budget:${encodeUnknownJsonStringSync([
          owner.workspaceId,
          owner.teamId ?? null,
          validName
        ])}`

        yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scopeLockKey}, 0))`)

        const [existing] = yield* tx
          .select()
          .from(budgets)
          .where(and(ownerWhere(owner), eq(budgets.name, validName)))
          .limit(1)
          .for('update')

        if (existing === undefined) {
          const budgetId = createId()

          const [inserted] = yield* tx
            .insert(budgets)
            .values({
              id: budgetId,
              workspaceId: owner.workspaceId,
              teamId: owner.teamId ?? null,
              name: validName,
              amountUsd: validAmount,
              period: input.period,
              matchJson: normalizedMatch ?? null,
              revision: 1,
              createdBy: input.userId,
              createdAt: now,
              updatedAt: now,
              deletedAt: null
            })
            .returning()

          yield* tx.insert(budgetRevisions).values({
            id: createId(),
            budgetId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId ?? null,
            name: validName,
            revision: 1,
            action: 'created',
            amountUsd: validAmount,
            period: input.period,
            matchJson: normalizedMatch ?? null,
            createdBy: input.userId,
            createdAt: now
          })

          if (inserted === undefined) return yield* Effect.die('Failed to insert Budget row')

          return inserted
        }

        const nextRevision = existing.revision + 1
        const action = existing.deletedAt !== null ? ('created' as const) : ('updated' as const)

        const [updated] = yield* tx
          .update(budgets)
          .set({
            amountUsd: validAmount,
            period: input.period,
            matchJson: normalizedMatch ?? null,
            revision: nextRevision,
            createdBy: input.userId,
            updatedAt: now,
            deletedAt: null
          })
          .where(eq(budgets.id, existing.id))
          .returning()

        yield* tx.insert(budgetRevisions).values({
          id: createId(),
          budgetId: existing.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name: validName,
          revision: nextRevision,
          action,
          amountUsd: validAmount,
          period: input.period,
          matchJson: normalizedMatch ?? null,
          createdBy: input.userId,
          createdAt: now
        })

        if (updated === undefined) return yield* Effect.die('Failed to update Budget row')

        return updated
      })
    )

    const status = yield* computeBudgetStatusForRow(db, saved, now)

    return toBudget(saved, { status })
  })

/**
 * Deletes an active Budget for the Owner by marking `deletedAt` and appending a `deleted` revision.
 * Prior revisions remain readable via `budgetHistory`.
 */
export const deleteBudget = (
  db: KitmanDbValue,
  owner: BudgetOwner,
  name: string,
  userId: string
): Effect.Effect<BudgetDeleted, Error> =>
  Effect.gen(function* () {
    const validName = yield* assertValidBudgetName(name)
    const now = yield* currentDate

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        const scopeLockKey = `budget:${encodeUnknownJsonStringSync([
          owner.workspaceId,
          owner.teamId ?? null,
          validName
        ])}`

        yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scopeLockKey}, 0))`)

        const [existing] = yield* tx
          .select()
          .from(budgets)
          .where(and(ownerWhere(owner), eq(budgets.name, validName), isNull(budgets.deletedAt)))
          .limit(1)
          .for('update')

        if (existing === undefined) {
          return yield* new ApplicationNotFoundError(`Budget "${validName}" not found.`)
        }

        const nextRevision = existing.revision + 1

        yield* tx
          .update(budgets)
          .set({
            revision: nextRevision,
            updatedAt: now,
            deletedAt: now
          })
          .where(eq(budgets.id, existing.id))

        yield* tx.insert(budgetRevisions).values({
          id: createId(),
          budgetId: existing.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name: validName,
          revision: nextRevision,
          action: 'deleted',
          amountUsd: existing.amountUsd,
          period: existing.period,
          matchJson: existing.matchJson,
          createdBy: userId,
          createdAt: now
        })

        return {
          id: existing.id,
          owner,
          name: validName,
          revision: nextRevision,
          deleted: true as const,
          createdBy: userId,
          createdAt: now.toISOString()
        }
      })
    )
  })

/** Lists all immutable revisions of an Owner's Budget (including deleted Budgets). */
export const budgetHistory = (db: Reader, owner: BudgetOwner, name: string): Effect.Effect<BudgetHistory, Error> =>
  Effect.gen(function* () {
    const validName = yield* assertValidBudgetName(name)

    const [budget] = yield* db
      .select()
      .from(budgets)
      .where(and(ownerWhere(owner), eq(budgets.name, validName)))
      .limit(1)

    if (budget === undefined) {
      return yield* new ApplicationNotFoundError(`Budget "${validName}" not found.`)
    }

    const rows = yield* db
      .select()
      .from(budgetRevisions)
      .where(eq(budgetRevisions.budgetId, budget.id))
      .orderBy(asc(budgetRevisions.revision))

    return {
      budgetId: budget.id,
      owner: ownerOfRow(budget),
      name: budget.name,
      deleted: budget.deletedAt !== null,
      items: rows.map(toBudgetRevision)
    }
  })
