import { createId, type ClassifierAgreementAttribution, type SignalName, type SignalSubjectKind } from '@kitman/core'
import { and, eq, sql } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import { organizations, signals, type SignalRow } from './schema'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

export type SignalDb = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

export type SignalValueInput =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'enum'; readonly value: string }
  | { readonly kind: 'unknown' }

export interface EmitSignalInput {
  readonly workspaceId: string
  readonly teamId?: string | null | undefined
  readonly subjectKind: SignalSubjectKind
  readonly subjectId: string
  readonly name: SignalName
  readonly value: SignalValueInput
  readonly unit?: string | null | undefined
  readonly at: Date
  readonly source: string
  readonly key: string
  readonly attributionJson?: ClassifierAgreementAttribution | null | undefined
}

const toColumns = (value: SignalValueInput) => {
  if (value.kind === 'number')
    return {
      valueKind: 'number' as const,
      valueNumber: value.value,
      valueBoolean: null,
      valueEnum: null
    }

  if (value.kind === 'boolean')
    return {
      valueKind: 'boolean' as const,
      valueNumber: null,
      valueBoolean: value.value,
      valueEnum: null
    }

  if (value.kind === 'enum')
    return {
      valueKind: 'enum' as const,
      valueNumber: null,
      valueBoolean: null,
      valueEnum: value.value
    }

  return {
    valueKind: 'unknown' as const,
    valueNumber: null,
    valueBoolean: null,
    valueEnum: null
  }
}

const sameValue = (row: SignalRow, next: SignalValueInput): boolean => {
  if (row.valueKind !== next.kind) return false

  if (next.kind === 'number') return row.valueNumber === next.value

  if (next.kind === 'boolean') return row.valueBoolean === next.value

  if (next.kind === 'enum') return row.valueEnum === next.value

  return true
}

/**
 * Inserts an initial append-only Signal row idempotently.
 * Safe under concurrent duplicate emissions via `signals_root_key_uidx` (`WHERE supersedes IS NULL`).
 * Returns `true` if a new row was inserted, `false` if the root emission already existed.
 */
export const emitSignalIn = (tx: SignalDb, input: EmitSignalInput): Effect.Effect<boolean, Error> =>
  tx
    .insert(signals)
    .values({
      id: createId(),
      workspaceId: input.workspaceId,
      teamId: input.teamId ?? null,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      name: input.name,
      ...toColumns(input.value),
      unit: input.unit ?? null,
      at: input.at,
      source: input.source,
      key: input.key,
      supersedes: null,
      attributionJson: input.attributionJson ?? null
    })
    .onConflictDoNothing()
    .returning({ id: signals.id })
    .pipe(Effect.map(rows => rows.length > 0))

/**
 * Emits a Signal if none exists for `(workspaceId, subjectKind, subjectId, name, key)`, or appends a new row that
 * `supersedes` the current active head when `shouldSupersede(active)` returns `true`.
 * Returns `true` if a row was inserted, `false` if skipped or a concurrent supersede won.
 */
export const replaceSignalHeadIn = (
  tx: SignalDb,
  input: EmitSignalInput,
  shouldSupersede: (active: SignalRow) => boolean
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const [active] = yield* tx
      .select()
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, input.workspaceId),
          eq(signals.subjectKind, input.subjectKind),
          eq(signals.subjectId, input.subjectId),
          eq(signals.name, input.name),
          eq(signals.key, input.key),
          sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
        )
      )
      .limit(1)

    if (active === undefined) return yield* emitSignalIn(tx, input)

    if (!shouldSupersede(active)) return false

    const inserted = yield* tx
      .insert(signals)
      .values({
        id: createId(),
        workspaceId: input.workspaceId,
        teamId: input.teamId ?? null,
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        name: input.name,
        ...toColumns(input.value),
        unit: input.unit ?? null,
        at: input.at,
        source: input.source,
        key: input.key,
        supersedes: active.id,
        attributionJson: input.attributionJson ?? null
      })
      .onConflictDoNothing()
      .returning({ id: signals.id })

    return inserted.length > 0
  })

/**
 * Emits a Signal if none exists for `(subjectKind, subjectId, name, key)`, or appends a new row that
 * `supersedes` the current active head if its value differs.
 * Returns `true` if a row was inserted, `false` if an identical active head already existed or a concurrent supersede won.
 */
export const recordOrSupersedeSignalIn = (tx: SignalDb, input: EmitSignalInput): Effect.Effect<boolean, Error> =>
  replaceSignalHeadIn(tx, input, active => !sameValue(active, input.value))

/** Reads the immutable `signals_started_at` stamp for a Workspace. */
export const signalsStartedAtIn = (db: SignalDb, workspaceId: string): Effect.Effect<Date | undefined, Error> =>
  db
    .select({ signalsStartedAt: organizations.signalsStartedAt })
    .from(organizations)
    .where(eq(organizations.id, workspaceId))
    .limit(1)
    .pipe(Effect.map(([row]) => row?.signalsStartedAt))
