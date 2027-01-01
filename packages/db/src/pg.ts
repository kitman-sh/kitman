import { PgClient } from '@effect/sql-pg'
import * as PgTypes from '@effect/sql-pg/PgTypes'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'

const invalidTimestamp = new PgTypes.CodecError({ message: 'Expected a finite PostgreSQL timestamp.' })

const timestampText = (oid: number): PgTypes.Codec<string | Date> => ({
  // Decode timestamps as ISO strings so raw SQL rows match the text values Drizzle codecs normalize.
  decode: bytes =>
    Result.flatMap(PgTypes.decode(bytes, oid, 1), value =>
      value instanceof Date && Number.isFinite(value.getTime())
        ? Result.succeed(value.toISOString())
        : Result.fail(invalidTimestamp)
    ),
  encode: value => PgTypes.encode(value instanceof Date ? value : DateTime.toDateUtc(DateTime.makeUnsafe(value)), oid)
})

const tsvectorOid = 3614

const tsvectorWeights = ['', 'C', 'B', 'A'] as const

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

const utf8Encoder = new TextEncoder()

/** Decodes PostgreSQL's binary `tsvector` wire format (`tsvectorsend`) into its text representation. */
const decodeTsvector = (bytes: Uint8Array): Result.Result<string, PgTypes.CodecError> => {
  if (bytes.byteLength < 4) return Result.fail(new PgTypes.CodecError({ message: 'Truncated PostgreSQL tsvector.' }))

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint32(0, false)
  let offset = 4
  const entries: string[] = []

  for (let index = 0; index < count; index += 1) {
    const end = bytes.indexOf(0, offset)

    if (end === -1 || end + 3 > bytes.byteLength) {
      return Result.fail(new PgTypes.CodecError({ message: 'Malformed PostgreSQL tsvector entry.' }))
    }

    let lexeme: string

    try {
      lexeme = utf8Decoder.decode(bytes.subarray(offset, end))
    } catch {
      return Result.fail(new PgTypes.CodecError({ message: 'Invalid UTF-8 in PostgreSQL tsvector lexeme.' }))
    }

    offset = end + 1
    const positionCount = view.getUint16(offset, false)
    offset += 2

    if (offset + positionCount * 2 > bytes.byteLength) {
      return Result.fail(new PgTypes.CodecError({ message: 'Truncated PostgreSQL tsvector positions.' }))
    }

    const quoted = `'${lexeme.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`

    if (positionCount === 0) {
      entries.push(quoted)
      continue
    }

    const positions: string[] = []

    for (let posIndex = 0; posIndex < positionCount; posIndex += 1) {
      const word = view.getUint16(offset, false)
      offset += 2
      const weight = tsvectorWeights[(word >> 14) & 3] ?? ''
      positions.push(`${word & 0x3fff}${weight}`)
    }

    entries.push(`${quoted}:${positions.join(',')}`)
  }

  return Result.succeed(entries.join(' '))
}

const tsvectorCodec: PgTypes.Codec<string> = {
  decode: decodeTsvector,
  encode: value => Result.succeed(utf8Encoder.encode(value))
}

/** Client codec registry that keeps timestamp columns as ISO strings and decodes binary `tsvector` values. */
export const kitmanPgTypes: PgTypes.Registry = PgTypes.makeRegistry()

kitmanPgTypes.register(PgTypes.OID.timestamp, timestampText(PgTypes.OID.timestamp), {
  arrayOid: PgTypes.OID.timestampArray
})

kitmanPgTypes.register(PgTypes.OID.timestamptz, timestampText(PgTypes.OID.timestamptz), {
  arrayOid: PgTypes.OID.timestamptzArray
})

kitmanPgTypes.register(tsvectorOid, tsvectorCodec)

const victimReasons: ReadonlySet<unknown> = new Set(['DeadlockError', 'SerializationError'])

/** Whether a failure, however wrapped, is Postgres aborting the transaction to break a deadlock or a serialization conflict. */
const isVictim = (cause: unknown, depth = 0): boolean => {
  if (depth > 8 || !Predicate.isObject(cause)) return false

  if (Cause.isCause(cause))
    return cause.reasons.some(reason =>
      isVictim(
        Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined,
        depth + 1
      )
    )

  if (Predicate.hasProperty(cause, '_tag') && victimReasons.has(cause._tag)) return true

  return (
    (Predicate.hasProperty(cause, 'reason') && isVictim(cause.reason, depth + 1)) ||
    (Predicate.hasProperty(cause, 'cause') && isVictim(cause.cause, depth + 1))
  )
}

const VictimReruns = 3

/** What the ambient transaction runs after its work and before it commits. */
class BeforeCommit extends Context.Service<BeforeCommit, Array<Effect.Effect<void>>>()('@kitman/db/BeforeCommit') {}

/**
 * Runs `effect` at the end of the outermost transaction, just before it commits, or now outside one. A write that
 * takes a lock held until commit, such as the live events commit lock, holds it then for no more than itself. A
 * savepoint that rolls back drops what it queued.
 */
export const beforeCommit = (effect: Effect.Effect<void>) =>
  Effect.flatMap(Effect.serviceOption(BeforeCommit), queued =>
    Option.isSome(queued) ? Effect.sync(() => void queued.value.push(effect)) : effect
  )

/** What the outermost transaction runs once it has committed. */
class AfterCommit extends Context.Service<AfterCommit, Array<Effect.Effect<void>>>()('@kitman/db/AfterCommit') {}

/**
 * Runs `effect` once the outermost transaction has committed, outside it, or now outside one. It takes no lock the
 * transaction held, so it can lock rows in an order the transaction could not. A savepoint or transaction that rolls
 * back drops what it queued.
 */
export const afterCommit = (effect: Effect.Effect<void>) =>
  Effect.flatMap(Effect.serviceOption(AfterCommit), queued =>
    Option.isSome(queued) ? Effect.sync(() => void queued.value.push(effect)) : effect
  )

/** Runs `self` with its own after-commit queue, then hands what it queued to `then` once it succeeds. */
const queueingAfterCommit = <A, E, R>(
  self: Effect.Effect<A, E, R>,
  then: (queued: ReadonlyArray<Effect.Effect<void>>) => Effect.Effect<void>
) =>
  Effect.suspend(() => {
    const queued: Array<Effect.Effect<void>> = []

    return Effect.provideService(self, AfterCommit, queued).pipe(Effect.tap(() => then(queued)))
  })

/** A savepoint that succeeds passes what it queued for after commit to its transaction; the outermost runs it. */
const afterParentCommits = (queued: ReadonlyArray<Effect.Effect<void>>) =>
  Effect.flatMap(Effect.serviceOption(AfterCommit), parent =>
    Option.isSome(parent)
      ? Effect.sync(() => void parent.value.push(...queued))
      : Effect.forEach(queued, effect => effect, { discard: true })
  )

/** What a transaction gathers from each of its savepoints, handed to `run` once before it commits. */
export type Gathering<A> = { readonly run: (items: ReadonlyArray<A>) => Effect.Effect<void> }

const gathered = new WeakMap<Effect.Effect<void>, { readonly gathering: Gathering<never>; readonly items: unknown[] }>()

const leadingCount = (queued: ReadonlyArray<Effect.Effect<void>>) => {
  const index = queued.findIndex(effect => !gathered.has(effect))

  return index === -1 ? queued.length : index
}

const gatheringIn = (queued: ReadonlyArray<Effect.Effect<void>>, gathering: Gathering<never>) =>
  queued.slice(0, leadingCount(queued)).find(effect => gathered.get(effect)?.gathering === gathering)

/**
 * Adds `item` to what the outermost transaction hands `gathering` before it commits, ahead of everything queued with
 * `beforeCommit`: a lock it takes is then taken before any live events commit lock. Outside a transaction it runs now.
 */
export const gatherBeforeCommit = <A>(gathering: Gathering<A>, item: A) =>
  Effect.flatMap(Effect.serviceOption(BeforeCommit), queued => {
    if (Option.isNone(queued)) return gathering.run([item])

    return Effect.sync(() => {
      const open = gatheringIn(queued.value, gathering)

      if (open !== undefined) return void gathered.get(open)?.items.push(item)

      const items: A[] = [item]
      const effect = Effect.suspend(() => gathering.run(items))

      gathered.set(effect, { gathering, items })
      queued.value.splice(leadingCount(queued.value), 0, effect)
    })
  })

/** Runs `self` with its own queue, then hands what it queued to `then` once it succeeds. */
const queueing = <A, E, R>(
  self: Effect.Effect<A, E, R>,
  then: (queued: ReadonlyArray<Effect.Effect<void>>) => Effect.Effect<void>
) =>
  Effect.suspend(() => {
    const queued: Array<Effect.Effect<void>> = []

    return Effect.provideService(self, BeforeCommit, queued).pipe(Effect.tap(() => then(queued)))
  })

/** Runs what a transaction queued, in order; what those queue in turn runs after them, so live writes stay last. */
const runAll = (queued: ReadonlyArray<Effect.Effect<void>>) =>
  Effect.suspend(() => {
    const pending = [...queued]

    const next = (): Effect.Effect<void> => {
      const effect = pending.shift()

      return effect === undefined ? Effect.void : Effect.flatMap(effect, next)
    }

    return Effect.provideService(next(), BeforeCommit, pending)
  })

/** A savepoint that succeeds passes what it queued to its transaction. */
const toParent = (queued: ReadonlyArray<Effect.Effect<void>>) =>
  Effect.flatMap(Effect.serviceOption(BeforeCommit), parent =>
    Option.isSome(parent)
      ? Effect.sync(() => {
          const first = leadingCount(queued)

          for (const effect of queued.slice(0, first)) {
            const own = gathered.get(effect)
            const open = own === undefined ? undefined : gatheringIn(parent.value, own.gathering)

            if (own !== undefined && open !== undefined) gathered.get(open)?.items.push(...own.items)
            else parent.value.splice(leadingCount(parent.value), 0, effect)
          }

          parent.value.push(...queued.slice(first))
        })
      : runAll(queued)
  )

/**
 * Reruns an outermost transaction Postgres aborted as a deadlock or serialization victim. It rolled back, so a rerun
 * starts clean; a nested one fails up to the transaction that holds its locks. Each transaction runs what it queued
 * with `beforeCommit` last, and the outermost runs what it queued with `afterCommit` once it has committed.
 */
const rerunVictims = (client: PgClient.PgClient): PgClient.PgClient => {
  const { withTransaction, transactionService } = client

  // Each run queues for after commit afresh, so a run Postgres aborted leaves nothing to run.
  const committing = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const after: Array<Effect.Effect<void>> = []

      return Effect.map(withTransaction(Effect.provideService(queueing(self, runAll), AfterCommit, after)), value => ({
        value,
        after
      }))
    })

  const rerunning = <A, E, R>(self: Effect.Effect<A, E, R>, reruns: number): ReturnType<typeof committing<A, E, R>> =>
    Effect.catchCauseIf(
      committing(self),
      cause => reruns > 0 && isVictim(cause),
      () => rerunning(self, reruns - 1)
    )

  return Object.assign(client, {
    withTransaction: <R, E, A>(self: Effect.Effect<A, E, R>) =>
      Effect.flatMap(Effect.serviceOption(transactionService), open =>
        Option.isSome(open)
          ? queueingAfterCommit(withTransaction(queueing(self, toParent)), afterParentCommits)
          : Effect.flatMap(rerunning(self, VictimReruns), ({ value, after }) =>
              Effect.as(afterParentCommits(after), value)
            )
      )
  })
}

/**
 * Sessions without JIT. Kitman's statements are short, and a plan whose estimate passes `jit_above_cost` (as a custom
 * plan for a large Team's filtered list does) spent 504 ms compiling for 10 ms of execution.
 */
const startupParameters = { jit: 'off' }

export const defaultPgMaxConnections = 10

export const defaultPgAcquireTimeoutMs = 5_000

export const defaultPgStatementTimeoutMs = 15_000

export const defaultPgLockTimeoutMs = 5_000

export const defaultPgIdleInTransactionSessionTimeoutMs = 30_000

export type KitmanPgClientOptions = Omit<PgClient.PgPoolConfig, 'types'> & {
  /** Maximum statement runtime in ms (`statement_timeout`); set to `0` to disable. Defaults to `15_000`. */
  readonly statementTimeoutMs?: number | undefined
  /** Maximum wait for a lock in ms (`lock_timeout`); set to `0` to disable. Defaults to `5_000`. */
  readonly lockTimeoutMs?: number | undefined
  /** Maximum idle time inside an open transaction in ms (`idle_in_transaction_session_timeout`); set to `0` to disable. Defaults to `30_000`. */
  readonly idleInTransactionSessionTimeoutMs?: number | undefined
}

export const kitmanPgStartupParameters = (
  options: Pick<
    KitmanPgClientOptions,
    'startupParameters' | 'statementTimeoutMs' | 'lockTimeoutMs' | 'idleInTransactionSessionTimeoutMs'
  > = {}
) => ({
  ...startupParameters,
  statement_timeout: String(options.statementTimeoutMs ?? defaultPgStatementTimeoutMs),
  lock_timeout: String(options.lockTimeoutMs ?? defaultPgLockTimeoutMs),
  idle_in_transaction_session_timeout: String(
    options.idleInTransactionSessionTimeoutMs ?? defaultPgIdleInTransactionSessionTimeoutMs
  ),
  ...options.startupParameters
})

/**
 * Kitman's Postgres client: its codecs, sessions without JIT, bounded pool/session timeouts, and outermost
 * transactions rerun when Postgres picks them as a victim.
 */
export const kitmanPgClientLayer = (options: KitmanPgClientOptions) => {
  const {
    statementTimeoutMs,
    lockTimeoutMs,
    idleInTransactionSessionTimeoutMs,
    maxConnections,
    startupParameters: extraStartupParameters,
    ...poolOptions
  } = options

  return PgClient.layerFrom(
    Effect.map(
      PgClient.make({
        ...poolOptions,
        acquireTimeout: poolOptions.acquireTimeout ?? defaultPgAcquireTimeoutMs,
        maxConnections: maxConnections ?? defaultPgMaxConnections,
        startupParameters: kitmanPgStartupParameters({
          statementTimeoutMs,
          lockTimeoutMs,
          idleInTransactionSessionTimeoutMs,
          startupParameters: extraStartupParameters
        }),
        types: kitmanPgTypes
      }),
      rerunVictims
    )
  )
}
