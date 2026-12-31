import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { AttemptTokens } from '@kitman/core/tokens'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Pull from 'effect/Pull'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the reader is a plain synchronous process
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { compiled } from './srt-sandbox'

/** An OpenCode database and the session in it. `confinedTo` is the directory of one a sandboxed agent can write. */
export type OpencodeStore = {
  readonly database: string
  readonly sessionId?: string
  readonly confinedTo?: string
}

/** A read of an OpenCode database that gave no answer. */
export class OpencodeReadFailed extends Data.TaggedError('OpencodeReadFailed')<{ readonly reason: string }> {
  override get message() {
    return `OpenCode's session could not be read: ${this.reason}`
  }
}

/** How much of a session one read takes; a longer line takes more, up to `maxLineBytes`. */
export const sliceBytes = 1024 * 1024

/**
 * A line this long is passed over: the agent can write the file, and decoding a line takes many times its size in
 * memory, on the Runner's one thread. Real lines reach about 4 MiB.
 */
export const maxLineBytes = 8 * 1024 * 1024

/** Lines decoded before the Runner's thread goes back to its leases and other Steps. */
export const linesPerTurn = 1024

/** Not `Schema.Json`, whose walk of a line built for it doubles the memory; `record` checks what comes of a line. */
export const decodedOption = Option.liftThrowable((text: string): JsonValue => JSON.parse(text))

export const decoded = (text: string) => Option.getOrUndefined(decodedOption(text))

/** A cut string can share the memory of the whole line it came from, so what outlives a line is kept as its own copy. */
export const ownText = (text: string) => new TextDecoder().decode(new TextEncoder().encode(text))

/** The agent's data, which `decoded` already parsed, and which `Schema.Json` would walk on the Runner's thread. */
const Parsed = Schema.declare((_value: unknown): _value is JsonValue => true)

const OpencodeV2PartSchema = Schema.Struct({ ordinal: Schema.Finite, part: Parsed })

export type OpencodeV2Part = typeof OpencodeV2PartSchema.Type

const OpencodeV2MessageSchema = Schema.Struct({
  id: Schema.String,
  seq: Schema.Finite,
  closed: Schema.Boolean,
  /** Null for a message too long to read. */
  parts: Schema.NullOr(Schema.Array(OpencodeV2PartSchema))
})

export type OpencodeV2Message = typeof OpencodeV2MessageSchema.Type

const PartSchema = Schema.Struct({
  id: Schema.String,
  position: Schema.Finite,
  role: Schema.NullOr(Schema.String),
  part: Parsed
})

type Part = typeof PartSchema.Type

/** Every part carries its message's role, so a long one would be sent once a part. */
const maxRoleChars = 64

/** `{ ordinal, part }` around each makes a message of tiny parts many times its size. */
const maxPartsPerMessage = 4096

const bytesOf = (column: string) => `length(cast(${column} as blob))`

const unlessLong = (column: string) => `case when ${bytesOf(column)} <= ${maxLineBytes} then ${column} end`

/**
 * Decodes the parts in `ids`, in that order, stopping after about `sliceBytes`; `rest` is the ids not reached. One past
 * `maxLineBytes` comes back with no part, and settles as nothing.
 */
const decodedParts = (db: DatabaseSync, ids: readonly string[]) => {
  const statement = db.prepare(
    `select part.rowid as position, ${unlessLong('message.data')} as message, ${unlessLong('part.data')} as part from part join message on message.id = part.message_id where part.id = ?`
  )

  const parts: Part[] = []
  let bytes = 0
  let reached = 0

  while (reached < ids.length && bytes < sliceBytes) {
    const id = ids[reached++]
    const row = id === undefined ? undefined : statement.get(id)

    if (id !== undefined && RuntimeType.isNumber(row?.position)) {
      const message = RuntimeType.isString(row.message) ? decoded(row.message) : undefined
      const part = RuntimeType.isString(row.part) ? decoded(row.part) : undefined
      bytes += RuntimeType.isString(row.part) ? row.part.length : 0
      const role = RuntimeType.isJsonObject(message) ? message.role : undefined
      const shortRole = RuntimeType.isString(role) && role.length <= maxRoleChars ? role : null
      parts.push({ id, position: row.position, role: shortRole, part: part ?? null })
    }
  }

  return { parts, rest: ids.slice(reached) }
}

/**
 * Rowids follow the order OpenCode first wrote parts in, and rewriting a part keeps its rowid, so a part that arrives
 * late is still past `position`, whatever its `time_created`. `part` has no AUTOINCREMENT: once the newest rows of the
 * whole table are deleted, new parts reuse their rowids, and those at or behind `position` are lost.
 */
const partsPast = 'from part join message on message.id = part.message_id where part.session_id = ? and part.rowid > ?'

/** A message's parts as OpenCode reads them: its `session_part` rows when it has any, otherwise its own `content`. */
const opencodeV2Parts = (db: DatabaseSync, hasPartTable: boolean, id: string, data: JsonValue | undefined) => {
  const rows = hasPartTable
    ? db.prepare('select ordinal, data from session_part where message_id = ? order by ordinal').all(id)
    : []

  if (rows.length > 0)
    return rows.flatMap((row): OpencodeV2Part[] =>
      RuntimeType.isNumber(row.ordinal) && RuntimeType.isString(row.data)
        ? [{ ordinal: row.ordinal, part: decoded(row.data) ?? null }]
        : []
    )

  const content = RuntimeType.isJsonObject(data) ? data.content : undefined

  return Array.isArray(content) ? content.map((part, ordinal) => ({ ordinal, part })) : []
}

/** The tables OpenCode has kept sessions in: 2.2 creates only `session_v2`, and an upgraded database holds both. */
const opencodeSessionTables = [
  { table: 'session_v2', kind: 'opencode_v2' },
  { table: 'session', kind: 'opencode' }
] as const

/**
 * A subagent's session has a parent; the Step's own is the newest without one, from `startedAt` on, because an earlier
 * attempt in this worktree left its own. A session copied to V2 continues there.
 */
const newestSessionOf = (db: DatabaseSync, worktree: string, startedAt: number) => {
  const present = new Set(
    db
      .prepare("select name from sqlite_master where type = 'table'")
      .all()
      .map(row => row.name)
  )

  const newest = opencodeSessionTables
    .filter(({ table }) => present.has(table))
    .flatMap(({ table, kind }) => {
      const row = db
        .prepare(
          `select id, time_created from ${table} where directory = ? and parent_id is null and time_created >= ? order by time_created desc limit 1`
        )
        .get(worktree, startedAt)

      return RuntimeType.isString(row?.id) && RuntimeType.isNumber(row.time_created)
        ? [{ kind, id: row.id, createdAt: row.time_created }]
        : []
    })

  return newest.reduce<(typeof newest)[number] | null>(
    (best, session) => (best === null || session.createdAt > best.createdAt ? session : best),
    null
  )
}

/**
 * The assistant messages past `seq`, stopping after about `sliceBytes`; `next` is the `seq` to read on from, when it
 * stopped before the last of them. OpenCode rewrites a message in place until it completes, and only the session's
 * latest assistant message can still be written, so one with a later one is closed even if a killed agent never
 * completed it.
 */
const messagesPastOf = (db: DatabaseSync, seq: number, sessionId: string) => {
  const hasPartTable = db.prepare("select 1 from sqlite_master where name = 'session_part'").get() !== undefined

  const size = hasPartTable
    ? `${bytesOf('data')} + coalesce((select sum(${bytesOf('data')}) from session_part where message_id = session_message.id), 0)`
    : bytesOf('data')

  const found = db
    .prepare(
      `select id, seq, ${size} as size, json_extract(data, '$.time.completed') is not null as completed from session_message where session_id = ? and type = 'assistant' and seq > ? order by seq limit ?`
    )
    .all(sessionId, seq, linesPerTurn + 1)

  const read = db.prepare('select data from session_message where id = ?')
  const messages: OpencodeV2Message[] = []
  let bytes = 0
  let reached = 0
  let next: number | undefined

  for (const [index, row] of found.slice(0, linesPerTurn).entries()) {
    if (bytes >= sliceBytes) break
    reached = index + 1

    if (!RuntimeType.isString(row.id) || !RuntimeType.isNumber(row.seq) || !RuntimeType.isNumber(row.size)) continue
    next = row.seq
    const closed = row.completed === 1 || index < found.length - 1

    if (row.size > maxLineBytes) {
      messages.push({ id: row.id, seq: row.seq, closed, parts: null })
      continue
    }

    const data = read.get(row.id)?.data
    bytes += row.size
    const parts = opencodeV2Parts(db, hasPartTable, row.id, RuntimeType.isString(data) ? decoded(data) : undefined)

    messages.push({ id: row.id, seq: row.seq, closed, parts: parts.length > maxPartsPerMessage ? null : parts })
  }

  return { messages, next: reached < found.length ? next : undefined }
}

/** The parts past `position`, stopping after about `sliceBytes`; `next` is the position to read on from, if any. */
const partsPastOf = (db: DatabaseSync, position: number, sessionId: string) => {
  const found = db
    .prepare(`select part.rowid as position, part.id as id ${partsPast} order by part.rowid limit ?`)
    .all(sessionId, position, linesPerTurn + 1)

  const rows = found.slice(0, linesPerTurn)

  const listed = rows.flatMap(row =>
    RuntimeType.isString(row.id) && RuntimeType.isNumber(row.position) ? [{ id: row.id, position: row.position }] : []
  )

  const { parts, rest } = decodedParts(
    db,
    listed.map(({ id }) => id)
  )

  const last = rest.length > 0 ? listed[listed.length - rest.length - 1] : rows.at(-1)
  const more = rest.length > 0 || found.length > rows.length

  return { parts, next: more && RuntimeType.isNumber(last?.position) ? last.position : undefined }
}

const LastErrorSchema = Schema.Struct({
  error: Parsed,
  /** When the message that ended with it was completed, in epoch milliseconds. */
  completedAt: Schema.NullOr(Schema.Finite)
})

export type OpencodeLastError = typeof LastErrorSchema.Type

/**
 * The error the session's newest assistant message ended with; null when it ended with none. A 2.x step that fails
 * before its assistant message begins, as on an expired sign-in, leaves its error only on the `idle` message after it.
 */
const lastErrorOf = (db: DatabaseSync, v2: boolean, sessionId: string): OpencodeLastError => {
  const error = unlessLong("json_extract(data, '$.error')")
  const completedAt = "json_extract(data, '$.time.completed')"

  const row = v2
    ? db
        .prepare(
          `select ${error} as error, coalesce(${completedAt}, json_extract(data, '$.time.created')) as completedAt from session_message where session_id = ? and type in ('assistant', 'idle') and seq >= coalesce((select max(seq) from session_message where session_id = ? and type = 'assistant'), 0) and json_type(data, '$.error') = 'object' order by type = 'assistant' desc, seq desc limit 1`
        )
        .get(sessionId, sessionId)
    : db
        .prepare(
          `select ${error} as error, ${completedAt} as completedAt from message where session_id = ? and json_extract(data, '$.role') = 'assistant' order by time_created desc, rowid desc limit 1`
        )
        .get(sessionId)

  return {
    error: RuntimeType.isString(row?.error) ? (decoded(row.error) ?? null) : null,
    completedAt: RuntimeType.isNumber(row?.completedAt) ? row.completedAt : null
  }
}

/**
 * The model the session's newest assistant message to name one ran, as `provider/model`; null when none named one.
 * 2.2 keeps it under `model`, earlier versions beside the role.
 */
const lastModelOf = (db: DatabaseSync, v2: boolean, sessionId: string) => {
  const named = (provider: string, model: string) =>
    `case when length(cast(${model} as blob)) <= 200 and length(cast(coalesce(${provider}, '') as blob)) <= 200 then case when ${provider} is null then ${model} else ${provider} || '/' || ${model} end end`

  const row = v2
    ? db
        .prepare(
          `select ${named("json_extract(data, '$.model.providerID')", "json_extract(data, '$.model.id')")} as model from session_message where session_id = ? and type = 'assistant' and json_type(data, '$.model.id') = 'text' order by seq desc limit 1`
        )
        .get(sessionId)
    : db
        .prepare(
          `select ${named("json_extract(data, '$.providerID')", "json_extract(data, '$.modelID')")} as model from message where session_id = ? and json_extract(data, '$.role') = 'assistant' and json_type(data, '$.modelID') = 'text' order by time_created desc, rowid desc limit 1`
        )
        .get(sessionId)

  return RuntimeType.isString(row?.model) ? row.model : null
}

/** The session bound first and, at any depth, its subagents' sessions, which name their parent. */
const sessionTree =
  'with recursive sessions(id) as (select ? union select session_v2.id from session_v2 join sessions on session_v2.parent_id = sessions.id)'

/**
 * Changes with every write to the session or its subagents' sessions, including those that give the Transcript nothing
 * yet: a subagent's tool writes nothing to its parent until it returns.
 */
const extentOf = (db: DatabaseSync, sessionId: string) =>
  Number(
    db
      .prepare(
        `${sessionTree} select coalesce(max(time_updated), 0) as extent from session_message where session_id in sessions`
      )
      .get(sessionId)?.extent
  )

/**
 * What the messages the session and its subagents' sessions began from `since` on say their model calls spent. A
 * compaction is a call of its own, which no assistant message counts. A count that is no whole number, or takes its
 * total past what Kitman stores, is left out. OpenCode writes zeros for a call whose usage it never got, so nothing but
 * zeros is `none`.
 */
const tokensOf = (db: DatabaseSync, since: number, sessionId: string): AttemptTokens => {
  const rows = db
    .prepare(
      `${sessionTree} select ${unlessLong("json_extract(data, '$.tokens')")} as tokens from session_message where session_id in sessions and time_created >= ? and ((type = 'assistant' and json_extract(data, '$.time.completed') is not null) or (type = 'compaction' and json_extract(data, '$.status') = 'completed'))`
    )
    .iterate(sessionId, since)

  const total = { input: 0, output: 0, cached: 0 }

  const add = (kind: keyof typeof total, count: JsonValue | undefined) => {
    if (
      RuntimeType.isNumber(count) &&
      count > 0 &&
      Number.isInteger(count) &&
      Number.isSafeInteger(total[kind] + count)
    )
      total[kind] += count
  }

  for (const row of rows) {
    const tokens = RuntimeType.isString(row.tokens) ? decoded(row.tokens) : undefined

    if (!RuntimeType.isJsonObject(tokens)) continue
    const cache = RuntimeType.isJsonObject(tokens.cache) ? tokens.cache : {}
    add('input', tokens.input)
    add('input', cache.write)
    add('output', tokens.output)
    add('output', tokens.reasoning)
    add('cached', cache.read)
  }

  return total.input + total.output + total.cached === 0 ? 'none' : total
}

type Reading<Input, Output> = {
  readonly output: Schema.Codec<Output, unknown>
  readonly read: (db: DatabaseSync, input: Input, sessionId: string) => Output
}

const reading = <Input, Output>(
  output: Schema.Schema<Output>,
  read: Reading<Input, Output>['read']
): Reading<Input, Output> => ({
  // SAFETY: every schema here decodes from JSON, which is all `isolatedRead` hands it.
  output: output as Reading<Input, Output>['output'],
  read
})

const readings = {
  newestSession: reading(
    Schema.NullOr(
      Schema.Struct({ kind: Schema.Literals(['opencode', 'opencode_v2']), id: Schema.String, createdAt: Schema.Finite })
    ),
    (db, { worktree, startedAt }: { readonly worktree: string; readonly startedAt: number }) =>
      newestSessionOf(db, worktree, startedAt)
  ),
  parts: reading(
    Schema.Struct({ parts: Schema.Array(PartSchema), rest: Schema.Array(Schema.String) }),
    (db, { ids }: { readonly ids: readonly string[] }) => decodedParts(db, ids)
  ),
  partsPast: reading(Schema.Array(PartSchema), (db, { position }: { readonly position: number }, sessionId) => {
    const rows = db
      .prepare(`select part.id as id ${partsPast} order by part.rowid limit ?`)
      .all(sessionId, position, linesPerTurn)

    return decodedParts(
      db,
      rows.flatMap(row => (RuntimeType.isString(row.id) ? [row.id] : []))
    ).parts
  }),
  partsPastCount: reading(Schema.Finite, (db, { position }: { readonly position: number }, sessionId) =>
    Number(db.prepare(`select count(*) as parts ${partsPast}`).get(sessionId, position)?.parts)
  ),
  messagesPast: reading(
    Schema.Array(OpencodeV2MessageSchema),
    (db, { seq }: { readonly seq: number }, sessionId) => messagesPastOf(db, seq, sessionId).messages
  ),
  lastError: reading(LastErrorSchema, (db, { v2 }: { readonly v2: boolean }, sessionId) =>
    lastErrorOf(db, v2, sessionId)
  ),
  lastModel: reading(Schema.NullOr(Schema.String), (db, { v2 }: { readonly v2: boolean }, sessionId) =>
    lastModelOf(db, v2, sessionId)
  ),
  tokens: reading(AttemptTokens, (db, { since }: { readonly since: number }, sessionId) =>
    tokensOf(db, since, sessionId)
  ),
  extent: reading(Schema.Finite, (db, _input: Record<string, never>, sessionId) => extentOf(db, sessionId))
}

type Readings = typeof readings

type ReadingName = keyof Readings

type InputOf<Name extends ReadingName> = Parameters<Readings[Name]['read']>[1]

type OutputOf<Name extends ReadingName> = ReturnType<Readings[Name]['read']>

const SessionKindSchema = Schema.Literals(['opencode', 'opencode_v2'])

const FrameSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('found'),
    session: Schema.NullOr(Schema.Struct({ kind: SessionKindSchema, id: Schema.String }))
  }),
  Schema.Struct({ kind: Schema.Literal('extent'), extent: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal('error'), ...LastErrorSchema.fields }),
  Schema.Struct({ kind: Schema.Literal('model'), model: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('tokens'), tokens: AttemptTokens }),
  Schema.Struct({ kind: Schema.Literal('unsaid'), reason: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('messages'), messages: Schema.Array(OpencodeV2MessageSchema) }),
  Schema.Struct({ kind: Schema.Literal('open'), parts: Schema.Array(PartSchema) }),
  Schema.Struct({ kind: Schema.Literal('past'), parts: Schema.Array(PartSchema) })
])

export type OpencodeFrame = typeof FrameSchema.Type

// SAFETY: every frame decodes from JSON, which is all `lookAtOpencode` hands it.
const decodedFrame = Schema.decodeEffect(FrameSchema as Schema.Codec<OpencodeFrame, unknown>)

/** Finds the session as `newestSession` does; otherwise the store's session is of `kind`. */
export type OpencodeSought = {
  readonly find?: { readonly worktree: string; readonly startedAt: number }
  readonly kind?: typeof SessionKindSchema.Type
}

/** Asks for only what the session's messages from then on spent. */
type OpencodeTokensLook = { readonly tokensSince: number }

type OpencodeTranscriptLook = {
  readonly closedTo: number
  /** The extent at which what the last message said was read. */
  readonly saidAt: number | null
  readonly open: readonly string[]
  readonly recordedTo: number
}

export type OpencodeLook = OpencodeSought & (OpencodeTokensLook | OpencodeTranscriptLook)

/** A failed query for the last message spares the transcript read with it, and the other query. */
const unlessFailed = (frame: () => OpencodeFrame): OpencodeFrame => {
  try {
    return frame()
  } catch (error) {
    return { kind: 'unsaid', reason: String(error).slice(0, 500) }
  }
}

function* saidOf(db: DatabaseSync, v2: boolean, sessionId: string): Generator<OpencodeFrame> {
  yield unlessFailed(() => ({ kind: 'error', ...lastErrorOf(db, v2, sessionId) }))
  yield unlessFailed(() => ({ kind: 'model', model: lastModelOf(db, v2, sessionId) }))
}

function* framesOf(db: DatabaseSync, look: OpencodeLook, sessionId: string): Generator<OpencodeFrame> {
  let session = look.kind === undefined ? undefined : { kind: look.kind, id: sessionId }

  if (look.find !== undefined) {
    const found = newestSessionOf(db, look.find.worktree, look.find.startedAt)
    session = found === null ? undefined : { kind: found.kind, id: found.id }
    yield { kind: 'found', session: session ?? null }
  }

  if (session === undefined) return
  const { id } = session

  if ('tokensSince' in look) {
    yield { kind: 'tokens', tokens: session.kind === 'opencode_v2' ? tokensOf(db, look.tokensSince, id) : 'none' }

    return
  }

  if (session.kind === 'opencode_v2') {
    const extent = extentOf(db, id)
    yield { kind: 'extent', extent }

    if (extent !== look.saidAt) yield* saidOf(db, true, id)

    for (let seq: number | undefined = look.closedTo; seq !== undefined;) {
      const { messages, next } = messagesPastOf(db, seq, id)

      if (messages.length > 0) yield { kind: 'messages', messages }
      seq = next !== undefined && next > seq ? next : undefined
    }

    return
  }

  yield* saidOf(db, false, id)

  for (let ids = look.open; ids.length > 0;) {
    const { parts, rest } = decodedParts(db, ids)
    yield { kind: 'open', parts }
    ids = rest
  }

  for (let position: number | undefined = look.recordedTo; position !== undefined;) {
    const { parts, next } = partsPastOf(db, position, id)

    if (parts.length > 0) yield { kind: 'past', parts }
    position = next !== undefined && next > position ? next : undefined
  }
}

/** A session's largest read decodes to a few times `maxLineBytes`. */
const maxReaderHeapBytes = 256 * 1024 * 1024

const inDatabase = <A>(database: string, hostile: boolean, use: (db: DatabaseSync) => A) => {
  const db = new DatabaseSync(database, { readOnly: true })

  try {
    if (hostile)
      db.exec(`pragma trusted_schema = off; pragma query_only = on; pragma hard_heap_limit = ${maxReaderHeapBytes};`)

    return use(db)
  } finally {
    db.close()
  }
}

/** Well above a real read, which ends near `sliceBytes` plus one `maxLineBytes` message; the Runner decodes all of it. */
const maxAnswerBytes = 16 * 1024 * 1024

/** A real read takes milliseconds; the Runner kills the reader of a FIFO or of a query built never to end. */
const answerTimeout = '3 seconds'

/** The process that reads a database the agent can write; a compiled Runner is `kitman opencode-read`. */
export const opencodeReaderCommand = (): readonly [string, ...string[]] =>
  compiled
    ? [process.execPath, 'opencode-read']
    : [process.execPath, fileURLToPath(import.meta.resolve('./opencode-reader.main.ts'))]

const spawnReader = (request: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [command, ...args] = opencodeReaderCommand()

    return yield* spawner.spawn(
      ChildProcess.make(command, args, {
        stdin: Stream.make(new TextEncoder().encode(request)),
        stderr: 'ignore',
        // The Runner's environment holds its credentials.
        extendEnv: false,
        env: {},
        killSignal: 'SIGKILL'
      })
    )
  })

const readFailed = (error: Error) =>
  error instanceof OpencodeReadFailed ? error : new OpencodeReadFailed({ reason: error.message })

const notAnswered = () => Effect.fail(new OpencodeReadFailed({ reason: 'the reader did not answer in time' }))

const isolatedRead = <Name extends ReadingName>(store: OpencodeStore, name: Name, input: InputOf<Name>) =>
  // SAFETY: the answer was decoded with `readings[name].output`, whose type is `OutputOf<Name>`.
  Effect.gen(function* () {
    const handle = yield* spawnReader(encodeUnknownJsonStringSync({ store, name, input }))
    const chunks: Uint8Array[] = []
    let bytes = 0

    const [, exitCode] = yield* Effect.all(
      [
        Stream.runForEach(handle.stdout, chunk =>
          Effect.suspend(() => {
            bytes += chunk.length
            chunks.push(chunk)

            return bytes > maxAnswerBytes
              ? Effect.fail(new OpencodeReadFailed({ reason: 'the reader said too much' }))
              : Effect.void
          })
        ),
        handle.exitCode
      ],
      { concurrency: 2 }
    )

    if (exitCode !== 0) return yield* new OpencodeReadFailed({ reason: `the reader exited with ${exitCode}` })
    const answer = decoded(new TextDecoder().decode(Buffer.concat(chunks)))

    return yield* Schema.decodeEffect(readings[name].output)(answer)
  }).pipe(
    Effect.scoped,
    Effect.mapError(readFailed),
    Effect.timeoutOrElse({ duration: answerTimeout, orElse: notAnswered })
  ) as Effect.Effect<OutputOf<Name>, OpencodeReadFailed, ChildProcessSpawner.ChildProcessSpawner>

const newline = 10

/**
 * Reads all one poll of a sandboxed session takes in one reader process, handing `onFrame` each line of its answer as
 * it comes; the reader is stopped once `onFrame` gives false. True when the reader gave all it had.
 */
export const lookAtOpencode = <R>(
  store: OpencodeStore,
  look: OpencodeLook,
  onFrame: (frame: OpencodeFrame) => Effect.Effect<boolean, never, R>
) =>
  Effect.gen(function* () {
    const handle = yield* spawnReader(encodeUnknownJsonStringSync({ store, look }))
    const pull = yield* Stream.toPull(handle.stdout)

    // Only the reader's own time counts: `onFrame` sends to Kitman while the reader waits.
    const nextChunks = pull.pipe(
      Pull.catchDone(() => Effect.undefined),
      Effect.timeoutOrElse({ duration: answerTimeout, orElse: notAnswered })
    )

    let line: Uint8Array[] = []
    let lineBytes = 0

    for (let chunks = yield* nextChunks; chunks !== undefined; chunks = yield* nextChunks)
      for (const chunk of chunks)
        for (let start = 0; start < chunk.length;) {
          const end = chunk.indexOf(newline, start)
          const piece = chunk.subarray(start, end < 0 ? chunk.length : end)
          lineBytes += piece.length

          if (lineBytes > maxAnswerBytes) return yield* new OpencodeReadFailed({ reason: 'the reader said too much' })
          line.push(piece)

          if (end < 0) break
          start = end + 1
          const frame = decoded(new TextDecoder().decode(Buffer.concat(line)))
          line = []
          lineBytes = 0

          if (!(yield* onFrame(yield* decodedFrame(frame)))) return false
        }

    const exitCode = yield* handle.exitCode.pipe(Effect.timeoutOrElse({ duration: answerTimeout, orElse: notAnswered }))

    if (exitCode !== 0) return yield* new OpencodeReadFailed({ reason: `the reader exited with ${exitCode}` })

    if (lineBytes > 0) return yield* new OpencodeReadFailed({ reason: 'the reader stopped mid-line' })

    return true
  }).pipe(Effect.scoped, Effect.mapError(readFailed))

/**
 * Reads the session database: on this thread when only OpenCode can write it, otherwise in a process of its own.
 * A database the agent can write can hang any read, so the Runner's thread never opens one.
 */
export const readOpencode = <Name extends ReadingName>(
  store: OpencodeStore,
  name: Name,
  input: InputOf<Name>
): Effect.Effect<OutputOf<Name>, OpencodeReadFailed, ChildProcessSpawner.ChildProcessSpawner> =>
  store.confinedTo === undefined
    ? Effect.try({
        try: () => answerFrom(store, name, input, false),
        catch: error => new OpencodeReadFailed({ reason: String(error) })
      })
    : isolatedRead(store, name, input)

/** A file's time moves in ticks of up to 10 ms, so a write this soon after another can leave it as it was. */
const racyMillis = 100

const filesStamp = (database: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files = yield* Effect.forEach([database, `${database}-wal`], file => Effect.option(fs.lstat(file)))

    const times = files.map(info =>
      Option.getOrElse(
        Option.flatMap(info, ({ mtime }) => mtime),
        () => undefined
      )
    )

    return {
      stamp: files
        .map((info, index) => (Option.isSome(info) ? `${times[index]?.getTime()}:${info.value.size}` : ''))
        .join('|'),
      writtenAt: Math.max(0, ...times.map(time => time?.getTime() ?? 0))
    }
  })

/** Waits this many times for a database still being written to settle. */
const settleTries = 3

/**
 * The times and sizes of the database and its WAL, which every write OpenCode commits changes. One that is not
 * settled can hide a write made after it was taken, in the same tick.
 */
export const databaseStamp = (database: string) =>
  Effect.gen(function* () {
    for (let tries = 1; ; tries++) {
      const { stamp, writtenAt } = yield* filesStamp(database)
      const wait = writtenAt + racyMillis - (yield* Clock.currentTimeMillis)

      if (wait < 0 || tries === settleTries) return { stamp, settled: wait < 0 }
      // The agent can set its files' times, to one far ahead.
      yield* Effect.sleep(Math.min(wait, racyMillis) + 1)
    }
  })

const answerFrom = <Name extends ReadingName>(
  store: OpencodeStore,
  name: Name,
  input: InputOf<Name>,
  hostile: boolean
) =>
  inDatabase(store.database, hostile, db =>
    // SAFETY: TypeScript cannot follow `Name` through the lookup; `readings[name]` is the reading for this `input`.
    (readings[name].read as (db: DatabaseSync, input: InputOf<Name>, sessionId: string) => OutputOf<Name>)(
      db,
      input,
      store.sessionId ?? ''
    )
  )

/** Refuses a link, a FIFO or a second name for a file elsewhere, among the files SQLite will open by these names. */
const assertConfined = (database: string, root: string) => {
  for (const file of [database, `${database}-wal`, `${database}-shm`, `${database}-journal`]) {
    const stat = lstatSync(file, { throwIfNoEntry: false })

    if (file === database && stat === undefined) throw new Error('No database')

    if (stat !== undefined && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Not a plain file')
  }

  if (!realpathSync(database).startsWith(`${realpathSync(root)}/`)) throw new Error('Outside its directory')
}

/** Writes all of `bytes` to stdout, waiting while the Runner has yet to read what is there. */
const written = (bytes: Uint8Array) => {
  const pause = new Int32Array(new SharedArrayBuffer(4))

  for (let at = 0; at < bytes.length;)
    try {
      at += writeSync(1, bytes, at)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EAGAIN')) throw error
      Atomics.wait(pause, 0, 0, 1)
    }
}

/** The reader process: one request on stdin, its answer on stdout. A failure is only its exit code. */
export const runOpencodeReader = () => {
  const request = decoded(readFileSync(0, 'utf8'))

  if (!RuntimeType.isJsonObject(request) || !RuntimeType.isJsonObject(request.store)) throw new Error('No request')
  const { database, sessionId, confinedTo } = request.store

  if (!RuntimeType.isString(database) || !RuntimeType.isString(confinedTo)) throw new Error('No confined database')
  assertConfined(database, confinedTo)

  const store = { database, confinedTo, ...(RuntimeType.isString(sessionId) ? { sessionId } : undefined) }

  if (RuntimeType.isJsonObject(request.look)) {
    // SAFETY: the request comes from `lookAtOpencode`, on this process's stdin, and never from the agent.
    const look = request.look as OpencodeLook
    const encoder = new TextEncoder()

    return inDatabase(database, true, db => {
      for (const frame of framesOf(db, look, store.sessionId ?? ''))
        written(encoder.encode(`${encodeUnknownJsonStringSync(frame)}\n`))
    })
  }

  // SAFETY: the request comes from `isolatedRead`, on this process's stdin, and never from the agent.
  const reading = request.name as ReadingName
  // SAFETY: as above; `isolatedRead` sends the input of `reading`.
  const input = request.input as never

  process.stdout.write(encodeUnknownJsonStringSync(answerFrom(store, reading, input, true)))
}

/** Tables OpenCode uses to store logins or secrets, always cleared from any snapshot leaving an Environment. */
const opencodeAuthTables = ['account', 'account_state', 'control_account', 'credential', 'env_secret'] as const

/**
 * Writes a consistent single-file snapshot of OpenCode's SQLite database `source` to `target` using `VACUUM INTO`
 * (safe while WAL mode is active), securely deletes any auth/credential rows, vacuums to clear freelist and cell space,
 * and leaves no `-wal`, `-shm`, or `-journal` files behind.
 */
export const runOpencodeBackup = (source: string | undefined, target: string | undefined) => {
  if (source === undefined || target === undefined) throw new Error('usage: kitman opencode-backup <source> <target>')

  if (!existsSync(source)) return

  rmSync(target, { force: true })
  rmSync(`${target}-wal`, { force: true })
  rmSync(`${target}-shm`, { force: true })
  rmSync(`${target}-journal`, { force: true })

  const reader = new DatabaseSync(source, { readOnly: true })

  try {
    reader.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
  } finally {
    reader.close()
  }

  const snapshot = new DatabaseSync(target)

  try {
    snapshot.exec('pragma secure_delete = ON;')
    snapshot.exec('pragma journal_mode = DELETE;')

    const tables = new Set(
      snapshot
        .prepare("select name from sqlite_master where type = 'table'")
        .all()
        .map(row => row.name)
    )

    for (const table of opencodeAuthTables) if (tables.has(table)) snapshot.exec(`delete from "${table}"`)

    snapshot.exec('vacuum;')
    snapshot.exec('pragma journal_mode = DELETE;')
  } finally {
    snapshot.close()
  }

  rmSync(`${target}-wal`, { force: true })
  rmSync(`${target}-shm`, { force: true })
  rmSync(`${target}-journal`, { force: true })
}
