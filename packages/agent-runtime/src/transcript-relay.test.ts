import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { redactSecretValues, TranscriptAppendEntry } from '@kitman/core'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Logger from 'effect/Logger'
import type * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DatabaseSync } from 'node:sqlite'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { vi } from 'vitest'
import { egressControl } from './egress/control'
import { startEgress } from './egress/egress'
import { egressFilesIn } from './egress/egress-files'
import { engineConnection } from './egress/fake-engine.test-support'
import { VmId } from './egress/policy'
import { freePort } from './half-close.test-support'
import { transcriptJournal } from './transcript-journal'
import { readOpencode } from './opencode-store'
import {
  claudeLoginLost,
  claudeOutOfQuota,
  claudeProviderRefusal,
  claudeStatusLineUsage,
  codexLoginLost,
  codexProviderRefusal,
  codexUsageReading,
  opencodeProviderRefusal,
  antigravityError,
  antigravityProviderRefusal,
  loggedProviderRefusal,
  piProviderRefusal,
  readClaudeStatusLineUsage,
  sessionLines,
  transcriptRelay
} from './transcript-relay'
import {
  claudeRateLimitsFileName,
  claudeStatusLineScript,
  claudeStatusLineScriptName,
  usesClaudeSubscription,
  withClaudeStatusLine
} from './agent-step-attempt'
import { unixSocketsAllowed } from './unix-sockets.test-support'

class SocketClosed extends Data.TaggedError('SocketClosed')<{ readonly message: string }> {}

const lines = (...values: readonly JsonValue[]) => values.map(value => `${encodeJsonStringSync(value)}\n`).join('')

const claude = {
  said: (text: string) => ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] }
  }),
  edited: (id: string, path: string) => ({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id,
          name: 'Edit',
          input: { file_path: path, old_string: 'a', new_string: 'b' }
        }
      ]
    }
  }),
  result: (id: string, content: string) => ({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content }]
    }
  }),
  typed: (text: string) => ({
    type: 'user',
    message: { role: 'user', content: text }
  })
}

const said = (entries: readonly TranscriptAppendEntry[]) =>
  entries.flatMap(({ event }) => (event.kind === 'message' ? [event.text] : []))

const appended = (fs: FileSystem.FileSystem, path: string, text: string) =>
  fs.writeFile(path, new TextEncoder().encode(text), { flag: 'a' })

/** A session the agent can write, and a relay reading it. */
const relayedSession = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
  const path = `${configDir}/session.jsonl`
  const sent: TranscriptAppendEntry[] = []
  const relay = transcriptRelay({ harness: 'claude', send: entries => Effect.sync(() => void sent.push(...entries)) })
  yield* fs.writeFileString(path, '')

  return { fs, path, sent, relay, source: { kind: 'file', path, confinedTo: configDir } as const }
})

const toolCall = (id: string, name: string, input: JsonValue) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }
})

/** Encodes as the RPC client does, which dies on an entry it cannot encode, and records each call's encoded size. */
const encodingRelay = Effect.gen(function* () {
  const session = yield* relayedSession
  const frames: number[] = []
  const connection = { up: true }
  const encode = Schema.encodeEffect(Schema.Array(TranscriptAppendEntry))

  const relay = transcriptRelay({
    harness: 'claude',
    send: entries =>
      connection.up
        ? encode(entries).pipe(
            Effect.orDie,
            Effect.map(encoded => {
              frames.push(new TextEncoder().encode(encodeUnknownJsonStringSync(encoded)).length)
              session.sent.push(...entries)
            })
          )
        : Effect.fail(new SocketClosed({ message: 'socket closed' }))
  })

  return { ...session, relay, frames, connection }
})

const socketFrameLimit = 16 * 1024 ** 2

/** The longest the event loop went without a turn while `effect` ran. */
const longestFreeze = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let longest = 0
    let last = performance.now()

    const sample = Effect.sync(() => {
      longest = Math.max(longest, performance.now() - last)
      last = performance.now()
    })

    const sampling = yield* Effect.forkChild(
      TestClock.withLive(Effect.forever(Effect.andThen(Effect.sleep('5 millis'), sample)))
    )

    yield* effect
    yield* sample
    yield* Fiber.interrupt(sampling)

    return longest
  })

setFlagsFromString('--expose-gc')

// `bun run test` runs vitest under Bun, which has no `gc` global, and a workspace's own `test` script under Node.
const collectGarbage: () => void = 'Bun' in globalThis ? () => Bun.gc(true) : runInNewContext('gc')

const heapUsed = () => {
  collectGarbage()

  return process.memoryUsage().heapUsed
}

/** As OpenCode writes a part: rewriting it keeps its rowid. */
const partWrite = 'insert into part values (?, ?, ?, ?, ?) on conflict (id) do update set data = excluded.data'

const LiveOpencode = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Array(Schema.String),
    writes: Schema.Array(
      Schema.Struct({
        table: Schema.String,
        row: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite]))
      })
    )
  })
)

/** What OpenCode 2.2.4 wrote during two live sessions, each row as it stood at each write. */
const liveOpencode = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = new URL('../fixtures/opencode-2.2.4-session.json', import.meta.url).pathname
  const { schema, writes } = yield* Schema.decodeEffect(LiveOpencode)(yield* fs.readFileString(path))
  const sessions = writes.flatMap(({ table, row }) => (table === 'session_v2' ? [String(row.id)] : []))

  return {
    schema,
    sessions,
    rowOf: (sessionId: string | undefined) =>
      writes.find(({ table, row }) => table === 'session_v2' && row.id === sessionId),
    writesOf: (sessionId: string | undefined) =>
      writes.filter(({ table, row }) => table === 'session_message' && row.session_id === sessionId)
  }
})

type LiveWrite = { readonly row: { readonly [column: string]: string | number } }

// Tests here commit thousands of rows, or hundreds of large ones. Syncing each, or making and unlinking a journal file
// for each, took them past 30 s on a busy disk.
const scratchDatabase = 'pragma synchronous = off; pragma journal_mode = memory;'

/** As OpenCode keeps its database: each write goes to the WAL until a checkpoint copies it into the database. */
const walDatabase = 'pragma synchronous = off; pragma journal_mode = wal; pragma wal_autocheckpoint = 0;'

const opencodeV2Session = (sessionId = 'ses_1', journal = scratchDatabase) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = `${yield* fs.makeTempDirectoryScoped()}/opencode.db`
    const db = new DatabaseSync(database, { enableForeignKeyConstraints: false })
    db.exec(journal)

    for (const statement of (yield* liveOpencode).schema) db.exec(statement)

    const message = db.prepare(
      'insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?) on conflict (id) do update set time_updated = excluded.time_updated, data = excluded.data'
    )

    const part = db.prepare(
      "insert into session_part values (?, ?, ?, 'x', null, 1, 1, ?) on conflict (message_id, ordinal) do update set data = excluded.data"
    )

    let updates = 0

    /** Writes a message as OpenCode does: rewriting it keeps its `seq` and moves its `time_updated`. */
    const wrote = (id: string, seq: number, data: JsonValue, type = 'assistant') =>
      message.run(id, sessionId, type, seq, 1, ++updates, encodeJsonStringSync(data))

    const replay = ({ row }: LiveWrite) =>
      message.run(
        String(row.id),
        String(row.session_id ?? sessionId),
        String(row.type),
        Number(row.seq),
        Number(row.time_created),
        Number(row.time_updated),
        String(row.data)
      )

    const wrotePart = (messageId: string, ordinal: number, value: JsonValue) =>
      part.run(messageId, sessionId, ordinal, encodeJsonStringSync(value))

    const startedChild = (write: LiveWrite | undefined) => {
      const { id, project_id, parent_id, slug, directory, version, time_created, time_updated } = write?.row ?? {}

      db.prepare(
        'insert into session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated) values (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        String(id),
        String(project_id),
        sessionId,
        String(slug),
        String(directory),
        String(version),
        Number(time_created),
        Number(time_updated)
      )
      expect(parent_id).toBe(sessionId)
    }

    const startedSession = (id: string, parentId: string | null, directory = '/work') =>
      db
        .prepare(
          "insert into session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated) values (?, 'prj', ?, 'slug', ?, '2.2.4', 1, 1)"
        )
        .run(id, parentId, directory)

    const began = (directory: string) => startedSession(sessionId, null, directory)

    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))

    return {
      wrote,
      replay,
      wrotePart,
      startedChild,
      startedSession,
      began,
      store: { kind: 'opencode_v2', database, sessionId } as const
    }
  })

const v2Tool = (id: string, status: string, extra: Record<string, JsonValue> = {}) => ({
  type: 'tool',
  id,
  name: 'read',
  state: { status, input: { path: `${id}.txt` }, ...extra }
})

const v2Done = (id: string) => v2Tool(id, 'completed', { content: [{ type: 'text', text: `read ${id}` }] })

const closedAt = { time: { created: 1, completed: 2 } }

const opencodeSessionIn = (journal: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = `${yield* fs.makeTempDirectoryScoped()}/opencode.db`
    const db = new DatabaseSync(database)
    db.exec(
      journal +
        'create table message (id text primary key, session_id text, time_created integer, data text);' +
        'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
    )
    db.prepare('insert into message values (?, ?, ?, ?)').run(
      'msg_1',
      'ses_1',
      1,
      encodeJsonStringSync({ role: 'assistant' })
    )
    const part = db.prepare(partWrite)

    const wrote = (index: number, value: JsonValue) =>
      part.run(`prt_${index}`, 'msg_1', 'ses_1', index, encodeJsonStringSync(value))

    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))

    return { wrote, store: { kind: 'opencode', database, sessionId: 'ses_1' } as const }
  })

const opencodeSession = opencodeSessionIn(scratchDatabase)

const sandboxedReads = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const counted = { spawns: 0 }

  const counting = ChildProcessSpawner.make(command => {
    counted.spawns += 1

    return spawner.spawn(command)
  })

  return {
    counted,
    confinedTo: (database: string) => database.slice(0, database.lastIndexOf('/')),
    reading: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, ChildProcessSpawner.ChildProcessSpawner, counting)
  }
})

const settledText = (text: string) => ({ type: 'text', text, time: { start: 1, end: 2 } })

/** The session texts JSON-decoded while `effect` runs, which is what a read of the session takes. */
const decodedWhile = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const parse = vi.spyOn(JSON, 'parse')
    yield* effect
    const texts = parse.mock.calls.flatMap(([text]) => (text.includes('"type":"text"') ? [text] : []))
    parse.mockRestore()

    return texts
  })

describe('transcript relay', () => {
  it.effect('reads past a sparse session far larger than any read, and keeps relaying what the agent adds', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      yield* appended(fs, path, lines(claude.said('before')))
      yield* fs.truncate(path, 1024 ** 3)
      yield* appended(fs, path, `\n${lines(claude.said('after'))}`)

      yield* relay.read(source)
      expect(said(sent)).toEqual(['before', 'after'])

      yield* appended(fs, path, lines(claude.said('later')))
      yield* relay.read(source)
      expect(said(sent)).toEqual(['before', 'after', 'later'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('does not count a working session as stalled because it grew past what a checkpoint can read', () =>
    Effect.gen(function* () {
      const { fs, path, relay, source } = yield* relayedSession
      yield* fs.truncate(path, 300 * 1024 ** 2)
      yield* appended(fs, path, `\n${lines(claude.said('first'))}`)
      yield* relay.read(source)

      yield* TestClock.adjust('10 minutes')
      yield* appended(fs, path, lines(claude.said('still working')))
      yield* relay.read(source)
      yield* TestClock.adjust('10 minutes')

      expect(yield* relay.stalledFor(15 * 60_000)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names a time before the agent’s first tool call, from the last look that found none', () =>
    Effect.gen(function* () {
      const { fs, path, relay, source } = yield* relayedSession
      yield* TestClock.setTime(1_000)
      yield* relay.read(undefined)
      yield* TestClock.setTime(3_000)
      yield* appended(fs, path, lines(claude.said('thinking')))
      yield* relay.read(source)
      expect(yield* relay.beforeFirstCall).toBeUndefined()

      yield* TestClock.setTime(5_000)
      yield* appended(fs, path, lines(toolCall('call-1', 'Bash', { command: './measure' })))
      yield* relay.read(source)
      expect(yield* relay.beforeFirstCall).toBe(3_000)

      yield* TestClock.setTime(7_000)
      yield* appended(fs, path, lines(toolCall('call-2', 'Bash', { command: './measure' })))
      yield* relay.read(source)
      expect(yield* relay.beforeFirstCall).toBe(3_000)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('counts a line too long to read as progress, passes over it and reads on', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      yield* appended(fs, path, lines(claude.said('first')))
      yield* relay.read(source)
      yield* TestClock.adjust('10 minutes')

      yield* appended(fs, path, `${'x'.repeat(40 * 1024 ** 2)}\n`)
      yield* relay.read(source)
      yield* TestClock.adjust('10 minutes')
      expect(yield* relay.stalledFor(15 * 60_000)).toBe(false)

      yield* appended(fs, path, lines(claude.said('after')))
      yield* relay.read(source)
      expect(said(sent)).toEqual(['first', 'after'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  class Rejection extends Data.TaggedError('Rejection')<{
    readonly code: string
    readonly message: string
    readonly status: number
  }> {}

  /** A relay whose API refuses any batch holding `bad`, with `rejection`, and stores the rest. */
  const refusingRelay = (rejection: Rejection, bad: number) => {
    const stored: number[] = []
    const calls: number[] = []
    const logged: unknown[] = []

    const relay = transcriptRelay({
      harness: 'claude',
      send: entries =>
        Effect.suspend(() => {
          calls.push(entries.length)

          return entries.some(entry => entry.sequence === bad)
            ? Effect.fail(rejection)
            : Effect.sync(() => void stored.push(...entries.map(entry => entry.sequence)))
        })
    })

    return {
      relay,
      stored,
      calls,
      log: () => logged.flat().map(String).join('\n'),
      logging: Logger.layer([Logger.make<unknown, void>(({ message }) => void logged.push(message))])
    }
  }

  const messages = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      kind: 'message' as const,
      role: 'assistant' as const,
      text: `${index}`
    }))

  it.effect('gives up only the entry the API refuses, at once, so the rest of the batch and later ones arrive', () => {
    const rejection = new Rejection({ code: 'validation_failed', message: 'the token an agent read', status: 422 })
    const { relay, stored, log, logging } = refusingRelay(rejection, 3)

    return Effect.gen(function* () {
      yield* relay.record(messages(6))
      yield* relay.flush
      yield* relay.record(messages(1))
      yield* relay.flush

      expect(stored.sort((left, right) => left - right)).toEqual([1, 2, 4, 5, 6, 7])
      expect(log()).toContain('runner_transcript_entry_given_up')
      expect(log()).toContain('Entry 3: validation_failed')
      expect(log()).not.toContain('the token an agent read')
    }).pipe(Effect.provide(logging))
  })

  it.effect('keeps trying an entry that fails with a 500 for a while, then lets the ones behind it arrive', () => {
    const rejection = new Rejection({
      code: 'runner_internal_error',
      message: 'Kitman failed this Runner call',
      status: 500
    })

    const { relay, stored, calls, logging } = refusingRelay(rejection, 2)

    return Effect.gen(function* () {
      yield* relay.record(messages(4))
      yield* relay.flush

      expect(stored).toEqual([1])

      const tries = calls.length

      yield* TestClock.adjust('29 seconds')
      yield* relay.flush

      expect(stored).toEqual([1])
      expect(calls.length).toBe(tries + 1)
      expect(calls.at(-1)).toBe(1)

      yield* TestClock.adjust('1 second')
      yield* relay.flush

      expect(stored).toEqual([1, 3, 4])
    }).pipe(Effect.provide(logging))
  })

  it.effect('keeps every entry while Kitman cannot be reached, or the Runner must sign in again', () =>
    Effect.gen(function* () {
      for (const status of [401, 429, 503]) {
        const rejection = new Rejection({ code: 'unavailable', message: 'try later', status })
        const { relay, stored, calls } = refusingRelay(rejection, 1)

        yield* relay.record(messages(3))
        yield* relay.flush
        yield* TestClock.adjust('1 hour')
        yield* relay.flush

        expect(stored).toEqual([])
        expect(calls).toEqual([3, 3])
      }
    })
  )

  it.effect('keeps every entry on a refusal about the call, sending one batch a flush and blaming no entry', () =>
    Effect.gen(function* () {
      for (const status of [403, 404, 409, 426]) {
        const rejection = new Rejection({ code: 'not_yours', message: 'not about an entry', status })
        const { relay, stored, calls, log, logging } = refusingRelay(rejection, 1)

        yield* Effect.gen(function* () {
          yield* relay.record(messages(1000))
          yield* relay.flush
          yield* relay.flush
        }).pipe(Effect.provide(logging))

        expect(stored).toEqual([])
        expect(calls).toEqual([100, 100])
        expect(log()).not.toContain('runner_transcript_entry_given_up')
      }
    })
  )

  it.effect('costs one send an entry when the API refuses every one, not a halving of each', () => {
    const sent: number[] = []

    const relay = transcriptRelay({
      harness: 'claude',
      send: entries =>
        Effect.suspend(() => {
          sent.push(entries.length)

          return Effect.fail(new Rejection({ code: 'runner_entry_refused', message: 'refused', status: 422 }))
        })
    })

    return Effect.gen(function* () {
      yield* relay.record(messages(1000))
      yield* relay.flush

      expect(sent.length).toBeLessThan(1010)
    })
  })

  it.effect('does not count time Kitman could not be reached against an entry', () => {
    let reply: Rejection | undefined = new Rejection({ code: 'runner_internal_error', message: 'failed', status: 500 })
    const stored: number[] = []

    const relay = transcriptRelay({
      harness: 'claude',
      send: entries =>
        reply === undefined
          ? Effect.sync(() => void stored.push(...entries.map(entry => entry.sequence)))
          : Effect.fail(reply)
    })

    return Effect.gen(function* () {
      yield* relay.record(messages(1))
      yield* relay.flush

      reply = new Rejection({ code: 'runner_database_unavailable', message: 'down', status: 503 })
      yield* TestClock.adjust('2 minutes')
      yield* relay.flush

      reply = new Rejection({ code: 'runner_internal_error', message: 'failed', status: 500 })
      yield* relay.flush

      reply = undefined
      yield* relay.flush

      expect(stored).toEqual([1])
    })
  })

  it.effect("gives way at once on an attempt's last flush, so its closing entries arrive", () => {
    const rejection = new Rejection({ code: 'runner_internal_error', message: 'failed', status: 500 })
    const { relay, stored, logging } = refusingRelay(rejection, 2)

    return Effect.gen(function* () {
      yield* relay.record(messages(3))
      yield* relay.flush

      expect(stored).toEqual([1])

      yield* relay.record([{ kind: 'lifecycle', state: 'finished' }])
      yield* relay.lastFlush

      expect(stored).toEqual([1, 3, 4])
    }).pipe(Effect.provide(logging))
  })

  it.effect('keeps what the last flush cannot send for a reason that says nothing of the entries', () => {
    const rejection = new Rejection({ code: 'runner_database_unavailable', message: 'down', status: 503 })
    const { relay, stored, calls } = refusingRelay(rejection, 1)

    return Effect.gen(function* () {
      yield* relay.record(messages(3))
      yield* relay.lastFlush

      expect(stored).toEqual([])
      expect(calls).toEqual([3])
    })
  })

  describe('after the attempt', () => {
    const sendingAfter = (failure: () => Rejection | undefined) => {
      const stored: number[] = []

      const relay = transcriptRelay({
        harness: 'claude',
        send: entries =>
          Effect.suspend(() => {
            const rejection = failure()

            return rejection === undefined
              ? Effect.sync(() => void stored.push(...entries.map(entry => entry.sequence)))
              : Effect.fail(rejection)
          })
      })

      return { relay, stored }
    }

    it.effect('keeps sending through an outage of any length, and gives the last number used', () => {
      let reply: Rejection | undefined = new Rejection({
        code: 'runner_database_unavailable',
        message: 'down',
        status: 503
      })

      const { relay, stored } = sendingAfter(() => reply)

      return Effect.gen(function* () {
        yield* relay.record(messages(3))
        yield* relay.lastFlush
        const rest = yield* Effect.forkChild(relay.sendRest)
        yield* TestClock.adjust('6 hours')

        expect(stored).toEqual([])

        reply = undefined
        yield* TestClock.adjust('30 seconds')

        expect(yield* Fiber.join(rest)).toBe(3)
        expect(stored).toEqual([1, 2, 3])
      })
    })

    it.effect('stops when Kitman refuses the attempt itself', () => {
      const { relay, stored } = sendingAfter(
        () => new Rejection({ code: 'runner_call_refused', message: 'Another Runner', status: 403 })
      )

      return Effect.gen(function* () {
        yield* relay.record(messages(2))

        expect(yield* relay.sendRest).toBe(2)
        expect(stored).toEqual([])
      })
    })

    it.effect('gives up an entry that fails with a 500 only after its usual time', () => {
      const rejection = new Rejection({ code: 'runner_internal_error', message: 'failed', status: 500 })
      const { relay, stored, logging } = refusingRelay(rejection, 1)

      return Effect.gen(function* () {
        yield* relay.record(messages(2))
        const rest = yield* Effect.forkChild(relay.sendRest)
        yield* TestClock.adjust('10 seconds')

        expect(stored).toEqual([])

        yield* TestClock.adjust('1 minute')
        yield* Fiber.join(rest)

        expect(stored).toEqual([2])
      }).pipe(Effect.provide(logging))
    })
  })

  it.effect('says once, for the operator, that it passed over a line', () =>
    Effect.gen(function* () {
      const { fs, path, relay, source } = yield* relayedSession
      const logged: unknown[] = []

      const capture = Logger.make<unknown, void>(({ message }) => {
        logged.push(message)
      })

      yield* appended(fs, path, `${'x'.repeat(9 * 1024 ** 2)}\n${'x'.repeat(9 * 1024 ** 2)}\n`)
      yield* relay.read(source).pipe(Effect.provide(Logger.layer([capture])))

      expect(logged.flat().filter(message => message === 'runner_transcript_line_passed_over')).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a line of just under 8 MiB, longer than any real one', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      yield* appended(fs, path, lines(claude.said('x'.repeat(8 * 1024 ** 2 - 1024))))
      yield* relay.read(source)

      expect(said(sent)).toEqual(['x'.repeat(200_000)])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('sends a tool call whose numbers grow past the socket limit cut short, in its shape', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, frames, source } = yield* encodingRelay
      const numbers = `[${Array.from({ length: (4 * 1024 ** 2) / 5 }, () => '1e20').join(',')}]`
      const line = lines(toolCall('call-1', 'Write', 0)).replace('"input":0', `"input":${numbers}`)
      yield* appended(fs, path, line)
      yield* relay.read(source)

      const [entry] = sent

      expect(entry?.event).toMatchObject({ kind: 'tool_call', callId: 'call-1', name: 'Write' })
      const shown = entry?.event.kind === 'tool_call' ? entry.event.arguments : undefined

      expect(Array.isArray(shown) && shown.at(-1)).toBe('[The rest is left out]')
      expect(encodeUnknownJsonStringSync(shown).length).toBeLessThan(250_000)
      expect(Math.max(...frames)).toBeLessThan(socketFrameLimit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a tool call that fits as it is', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* encodingRelay
      yield* appended(fs, path, lines(toolCall('call-1', 'Bash', { command: 'ls', nested: [{ deep: true }] })))
      yield* relay.read(source)

      expect(sent[0]?.event).toMatchObject({ arguments: { command: 'ls', nested: [{ deep: true }] } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps arguments to a depth that encodes safely', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* encodingRelay

      for (const depth of [1000, 1_000_000])
        yield* appended(
          fs,
          path,
          lines(toolCall(`call-${depth}`, 'Bash', 0)).replace(
            '"input":0',
            `"input":${'['.repeat(depth)}${']'.repeat(depth)}`
          )
        )
      yield* relay.read(source)

      const depthOf = (value: JsonValue): number => (Array.isArray(value) ? 1 + depthOf(value[0] ?? null) : 0)

      expect(sent.map(({ event }) => (event.kind === 'tool_call' ? depthOf(event.arguments) : 0))).toEqual([64, 64])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('splits what built up while the connection was down, so no call passes the socket limit', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, frames, connection, source } = yield* encodingRelay
      const wide = 'é'.repeat(190_000)
      connection.up = false
      yield* appended(fs, path, lines(...Array.from({ length: 100 }, () => claude.said(wide))))
      yield* relay.read(source)

      connection.up = true
      yield* relay.read(source)
      yield* relay.read(source)

      expect(sent).toHaveLength(100)
      expect(Math.max(...frames)).toBeLessThan(socketFrameLimit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves a string too long to show out whole, so a Secret in the arguments can still be redacted', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* encodingRelay
      const key = '-----BEGIN KEY-----\nabc"def\n-----END KEY-----'
      const redact = redactSecretValues([['DEPLOY_KEY', key]])
      const padding = 'x'.repeat(250_000)
      yield* appended(
        fs,
        path,
        lines(
          toolCall('call-1', 'Write', { file_path: 'a.pem', content: key, padding }),
          toolCall('call-2', 'Write', { content: `${padding}${key}`, file_path: 'b.pem' })
        )
      )
      yield* relay.read(source)

      const [first, second] = sent.flatMap(({ event }) => (event.kind === 'tool_call' ? [event.arguments] : []))

      expect(redact(first ?? null)).toEqual({
        file_path: 'a.pem',
        content: '[Secret DEPLOY_KEY]',
        padding: '[250000 characters left out]'
      })
      expect(second).toEqual({ content: `[${250_000 + key.length} characters left out]`, file_path: 'b.pem' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('takes out what Postgres refuses, so one line cannot hold back the rest of the Transcript', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      yield* appended(
        fs,
        path,
        lines(
          claude.said('nul\u0000 here'),
          claude.said(`${'x'.repeat(199_999)}😀`),
          toolCall('call\u0000', 'Bash', { 'k\u0000': ['\ud83d'] }),
          claude.said('after')
        )
      )
      yield* relay.read(source)

      expect(said(sent)).toEqual(['nul here', 'x'.repeat(199_999), 'after'])
      expect(sent.flatMap(({ event }) => (event.kind === 'tool_call' ? [event] : []))).toEqual([
        { kind: 'tool_call', callId: 'call', name: 'Bash', arguments: { k: [''] } }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('stops reading while too much is unsent, and reads on from there once Kitman takes it', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, connection, source } = yield* encodingRelay
      connection.up = false
      yield* appended(fs, path, lines(...Array.from({ length: 200 }, () => claude.said('x'.repeat(190_000)))))
      yield* relay.read(source)
      yield* relay.read(source)

      connection.up = true
      yield* relay.flush

      expect(sent.length).toBeLessThan(100)

      yield* relay.read(source)
      yield* relay.read(source)

      expect(sent).toHaveLength(200)
      expect(sent.map(({ sequence }) => sequence)).toEqual(Array.from({ length: 200 }, (_, index) => index + 1))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('counts a session it has stopped reading as working only while the session grows', () =>
    Effect.gen(function* () {
      const { fs, path, relay, connection, source } = yield* encodingRelay
      connection.up = false
      yield* appended(fs, path, lines(...Array.from({ length: 100 }, () => claude.said('x'.repeat(190_000)))))
      yield* relay.read(source)

      yield* TestClock.adjust('10 minutes')
      yield* appended(fs, path, lines(claude.said('still working')))
      yield* relay.read(source)
      yield* TestClock.adjust('10 minutes')
      yield* relay.read(source)

      expect(yield* relay.stalledFor(15 * 60_000)).toBe(false)

      yield* TestClock.adjust('10 minutes')
      yield* relay.read(source)

      expect(yield* relay.stalledFor(15 * 60_000)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a limited number of ask calls, and still answers the latest', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      const ask = (id: string) => toolCall(id, 'mcp__kitman__ask', { prompt: 'Which?' })
      yield* appended(
        fs,
        path,
        lines(
          ...Array.from({ length: 1025 }, (_, index) => ask(`ask-${index}`)),
          claude.result('ask-0', 'late'),
          claude.result('ask-1024', 'main')
        )
      )
      yield* relay.read(source)

      expect(sent.flatMap(({ event }) => (event.kind === 'answer' ? [event.callId] : []))).toEqual(['ask-1024'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a limited number of open asks, so forgotten ones cannot hold off a stall for good', () =>
    Effect.gen(function* () {
      const { fs, path, relay, source } = yield* relayedSession
      const ids = Array.from({ length: 1025 }, (_, index) => `ask-${index}`)
      yield* appended(fs, path, lines(...ids.map(id => toolCall(id, 'mcp__kitman__ask', { prompt: 'Which?' }))))
      yield* relay.read(source)
      yield* appended(fs, path, lines(...ids.slice(1).map(id => claude.result(id, 'main'))))
      yield* relay.read(source)
      yield* TestClock.adjust('15 minutes')

      expect(yield* relay.stalledFor(15 * 60_000)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('sends a call of one entry however close to its limit, rather than holding it back', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, frames, source } = yield* encodingRelay
      const escaped = '\u0001'.repeat(200_000)
      yield* appended(fs, path, lines(...Array.from({ length: 3 }, () => claude.said(escaped))))
      yield* relay.read(source)

      expect(sent).toHaveLength(3)
      expect(Math.max(...frames)).toBeLessThan(socketFrameLimit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('survives a line whose fields the Transcript cannot hold, and reads on', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* encodingRelay
      yield* appended(
        fs,
        path,
        lines(
          toolCall('call-1', '', {}),
          toolCall('x'.repeat(10_000), 'y'.repeat(10_000), {}),
          toolCall('call-3', 'Read', { file_path: 'p'.repeat(5000) }),
          claude.said('after')
        ) + lines(toolCall('call-4', 'Bash', 0)).replace('"input":0', '"input":[1e999]')
      )
      yield* relay.read(source)

      const calls = sent.flatMap(({ event }) => (event.kind === 'tool_call' ? [event] : []))

      expect(calls.map(({ name }) => name.length)).toEqual([7, 240, 4])
      expect(calls[1]?.callId).toHaveLength(240)
      expect(sent.filter(({ event }) => event.kind === 'file')).toEqual([])
      expect(said(sent)).toEqual(['after'])
      expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a limited number of the events one line gives', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      const content = Array.from({ length: 5000 }, () => ({ type: 'text', text: 'a' }))
      yield* appended(fs, path, lines({ type: 'assistant', message: { role: 'assistant', content } }))
      yield* relay.read(source)

      expect(sent).toHaveLength(1024)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads a line longer than one read, once it is whole', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      const long = 'x'.repeat(3 * 1024 ** 2)
      const line = lines(claude.said(long))
      yield* appended(fs, path, line.slice(0, -1))
      yield* relay.read(source)
      expect(sent).toEqual([])

      yield* appended(fs, path, `\n${lines(claude.said('next'))}`)
      yield* relay.read(source)

      expect(said(sent)).toEqual([long.slice(0, 200_000), 'next'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("keeps the Runner's thread free while a session holds millions of lines", () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      yield* appended(fs, path, `${'{}\n'.repeat(1_500_000)}${lines(claude.said('after'))}`)

      expect(yield* longestFreeze(relay.read(source))).toBeLessThan(300)
      expect(said(sent)).toEqual(['after'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('neither repeats nor loses a line when an attempt ends in the middle of a read', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      const texts = Array.from({ length: 100_000 }, (_, index) => `line ${index}`)
      yield* appended(fs, path, lines(...texts.map(claude.said)))

      const reading = yield* Effect.forkChild(relay.read(source))
      yield* TestClock.withLive(Effect.sleep('50 millis'))
      yield* Fiber.interrupt(reading)
      yield* relay.read(source)

      // Kitman ignores a sequence number it already holds.
      const held = new Map(sent.map(entry => [entry.sequence, entry]))

      expect(said([...held.values()])).toEqual(texts)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('skips the lines another attempt already relayed, counted without reading the file at once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = `${yield* fs.makeTempDirectoryScoped()}/session.jsonl`
      const sent: TranscriptAppendEntry[] = []
      const padding = 'x'.repeat(1024 ** 2)
      yield* fs.writeFileString(path, lines(claude.said(padding), claude.said(padding)))
      const skipLines = yield* sessionLines({ path })

      const relay = transcriptRelay({
        harness: 'claude',
        skipLines,
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      yield* appended(fs, path, lines(claude.said('new')))
      yield* relay.read({ kind: 'file', path })

      expect(skipLines).toBe(2)
      expect(said(sent)).toEqual(['new'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('counts a session stalled once it gains nothing for the time given, never while an ask waits', () =>
    Effect.gen(function* () {
      const relay = transcriptRelay({ harness: 'claude', send: () => Effect.void })

      expect(yield* relay.stalledFor(1000)).toBe(false)
      yield* relay.record([
        { kind: 'tool_call', callId: 'call-1', name: 'mcp__kitman__ask', arguments: { prompt: 'Which branch?' } }
      ])
      yield* TestClock.adjust('1 hour')
      expect(yield* relay.stalledFor(1000)).toBe(false)
      yield* relay.record([{ kind: 'tool_result', callId: 'call-1', output: '{"answer":"main"}' }])
      expect(yield* relay.stalledFor(1000)).toBe(false)
      yield* TestClock.adjust('2 seconds')
      expect(yield* relay.stalledFor(1000)).toBe(true)
    })
  )

  it.effect('counts a submit_output waiting on a refusal’s Question as asking, so its Step can park', () =>
    Effect.gen(function* () {
      const relay = transcriptRelay({ harness: 'claude', send: () => Effect.void })

      yield* relay.record([
        { kind: 'tool_call', callId: 'call-1', name: 'mcp__kitman__submit_output', arguments: { output: {} } }
      ])
      expect(yield* relay.asking).toBe(true)
      yield* relay.record([{ kind: 'tool_result', callId: 'call-1', output: 'Output accepted.' }])
      expect(yield* relay.asking).toBe(false)
    })
  )

  describe('of a Claude Code session that asks from its REPL tool', () => {
    const replCall = (id: string, code: string) => toolCall(id, 'REPL', { code })
    const sleeps = "await sleep(560000); 'waited'"

    /** As Claude Code 2.1.358 writes a script that kept its ask: the call inside it after the script, with no result. */
    const askedUnawaited = [
      replCall('toolu_ask', "globalThis.askP = tools['mcp__kitman__ask']({ prompt: 'Which?' }); 'asked'"),
      claude.result('toolu_ask', '<repl-output>\n<result>asked</result>\n</repl-output>'),
      toolCall('repl_ask', 'mcp__kitman__ask', { prompt: 'Which?' }),
      claude.result('repl_ask', '')
    ]

    const ended = (task: string) => ({
      type: 'queue-operation',
      operation: 'enqueue',
      content: `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n</task-notification>`
    })

    const replayed = Effect.gen(function* () {
      const { fs, path, relay, source } = yield* relayedSession

      return {
        relay,
        replay: (...values: readonly JsonValue[]) =>
          Effect.andThen(appended(fs, path, lines(...values)), relay.read(source))
      }
    })

    it.effect('may wait while a script sleeps after an ask whose result is empty', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(...askedUnawaited)
        expect(yield* relay.asking).toBe(false)
        expect(yield* relay.onlyWaits).toBe(false)

        yield* replay(replCall('toolu_1', sleeps))
        expect(yield* relay.onlyWaits).toBe(true)

        yield* replay(claude.result('toolu_1', 'waited'))
        expect(yield* relay.onlyWaits).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('may wait while a script awaits its ask, which the session does not show yet', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(replCall('toolu_1', "const a = await tools.mcp__kitman__ask({ prompt: 'Which?' }); a"))

        expect(yield* relay.asking).toBe(false)
        expect(yield* relay.onlyWaits).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('does not wait while another call it made still works', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(...askedUnawaited, replCall('toolu_1', sleeps), replCall('toolu_2', 'await $`bun test`'))
        expect(yield* relay.onlyWaits).toBe(false)

        yield* replay(claude.result('toolu_2', 'passed'))
        expect(yield* relay.onlyWaits).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    /** Claude Code writes a script's own calls after its result, and what came of each beside the empty one. */
    const scriptCall = (id: string, name: string, args: JsonValue, came: JsonValue) => [
      toolCall(id, name, args),
      { ...claude.result(id, ''), toolUseResult: came }
    ]

    const movedAsk =
      'MCP tool "kitman/ask" is still running after 570s. It was moved to the background as task kq1 and keeps running'

    const testsInBackground = [
      toolCall('toolu_tests', 'Bash', { command: 'bun test', run_in_background: true }),
      { ...claude.result('toolu_tests', 'Command running in background'), toolUseResult: { backgroundTaskId: 'bg1' } }
    ]

    it.effect.each([
      ['a command started in the background', testsInBackground],
      [
        'a command a script left running',
        [
          replCall('toolu_1', "globalThis.tests = $`bun test`; await $`true`; 'started'"),
          claude.result('toolu_1', 'Bash ×2 were still running when the script ended'),
          ...scriptCall('repl_1', 'Bash', { command: 'true' }, { stdout: '' }),
          ...scriptCall('repl_2', 'Bash', { command: 'bun test' }, { stdout: '', backgroundTaskId: 'bg1' })
        ]
      ],
      [
        'a Monitor',
        [
          toolCall('toolu_1', 'Monitor', { command: 'bun run watch' }),
          { ...claude.result('toolu_1', 'Monitor started'), toolUseResult: { taskId: 'bg1', persistent: false } }
        ]
      ],
      [
        'a subagent',
        [
          toolCall('toolu_1', 'Agent', { prompt: 'Look' }),
          { ...claude.result('toolu_1', 'Launched'), toolUseResult: { status: 'async_launched', agentId: 'bg1' } }
        ]
      ]
    ] as const)('does not wait beside %s until its end is told', ([, started]) =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(...started, replCall('toolu_2', sleeps))
        expect(yield* relay.onlyWaits).toBe(false)

        yield* replay(ended('bg1'))
        expect(yield* relay.onlyWaits).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('waits once it stopped the command it had in the background', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(
          ...testsInBackground,
          toolCall('toolu_stop', 'TaskStop', { task_id: 'bg1' }),
          { ...claude.result('toolu_stop', 'Stopped'), toolUseResult: { task_id: 'bg1' } },
          replCall('toolu_2', sleeps)
        )

        expect(yield* relay.onlyWaits).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect.each([
      [
        'its own ask, moved to the background',
        [
          replCall('toolu_1', "await tools.mcp__kitman__ask({ prompt: 'Which?' })"),
          claude.result('toolu_1', movedAsk),
          ...scriptCall('repl_1', 'mcp__kitman__ask', { prompt: 'Which?' }, movedAsk)
        ]
      ],
      [
        'a background command that only waits',
        [
          toolCall('toolu_1', 'Bash', { command: 'sleep 900', run_in_background: true }),
          { ...claude.result('toolu_1', 'Running'), toolUseResult: { backgroundTaskId: 'bg1' } }
        ]
      ],
      [
        'a result that only quotes a background task',
        [
          toolCall('toolu_1', 'Bash', { command: 'bun run show-log' }),
          { ...claude.result('toolu_1', movedAsk), toolUseResult: { stdout: 'It went on as task bg1' } }
        ]
      ]
    ] as const)('waits beside %s', ([, before]) =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(...before, toolCall('toolu_2', 'Bash', { command: 'sleep 560' }))

        expect(yield* relay.onlyWaits).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const limit = 20 * 60_000

    it.effect('is idle after sleeps and looks in calls of their own, and not while it reads on', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        const call = (id: string, command: string) =>
          replay(toolCall(id, 'Bash', { command }), claude.result(id, 'done'))

        yield* replay(...askedUnawaited)

        for (const turn of [1, 2]) {
          yield* call(`sleep_${turn}`, 'sleep 540')
          yield* TestClock.adjust('10 minutes')
          yield* call(`look_${turn}`, 'kitman run show 01a2')
        }

        expect(yield* relay.idleFor(limit)).toBe(true)

        for (const file of ['a', 'b', 'c']) yield* call(`read_${file}`, `cat ${file}.ts`)
        expect(yield* relay.idleFor(limit)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('is idle beside work in the background only after three times as long', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(...askedUnawaited, ...testsInBackground, replCall('toolu_2', sleeps))
        yield* TestClock.adjust('59 minutes')
        expect(yield* relay.idleFor(limit)).toBe(false)

        yield* TestClock.adjust('1 minute')
        expect(yield* relay.idleFor(limit)).toBe(true)

        yield* replay(ended('bg1'))
        expect(yield* relay.idleFor(limit)).toBe(false)

        yield* TestClock.adjust('20 minutes')
        expect(yield* relay.idleFor(limit)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('is not idle while one call of its own still works', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed

        yield* replay(...askedUnawaited, toolCall('toolu_1', 'Agent', { prompt: 'Build it' }))
        yield* TestClock.adjust('30 minutes')

        expect(yield* relay.idleFor(limit)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('is idle once it only looked again for the time given, and not while it works', () =>
      Effect.gen(function* () {
        const { relay, replay } = yield* replayed
        const looks = 'await sleep(540000); await $`kitman run show 01a2`.text()'

        yield* replay(...askedUnawaited)

        for (const turn of [1, 2]) {
          yield* replay(replCall(`toolu_${turn}`, looks))
          yield* TestClock.adjust('10 minutes')
          yield* replay(
            claude.result(`toolu_${turn}`, 'Waiting'),
            toolCall(`repl_${turn}`, 'Bash', { command: 'kitman run show 01a2' }),
            claude.result(`repl_${turn}`, ''),
            claude.said('Still waiting.')
          )
        }

        expect(yield* relay.stalledFor(limit)).toBe(false)
        expect(yield* relay.idleFor(limit)).toBe(true)

        yield* replay(replCall('toolu_3', "await edit('a.ts', 'a', 'b')"))
        expect(yield* relay.idleFor(limit)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('is not idle while a subagent writes', () =>
      Effect.gen(function* () {
        const { fs, path, relay, source } = yield* relayedSession
        const subagents = `${path}-subagents`
        const read = relay.read({ ...source, subagents })
        yield* fs.makeDirectory(subagents)
        yield* appended(fs, path, lines(...askedUnawaited))
        yield* read
        yield* TestClock.adjust('20 minutes')
        expect(yield* relay.idleFor(20 * 60_000)).toBe(true)
        yield* appended(fs, `${subagents}/agent-a.jsonl`, lines(claude.said('Reading')))
        yield* read

        expect(yield* relay.idleFor(20 * 60_000)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.effect('sends nothing from a host file an agent linked as its session', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const host = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
      const sent: (readonly TranscriptAppendEntry[])[] = []

      const relay = transcriptRelay({
        harness: 'claude',
        send: entries => Effect.sync(() => void sent.push(entries))
      })

      yield* fs.writeFileString(`${host}/secret.jsonl`, lines(claude.said('host secret')))
      yield* fs.symlink(`${host}/secret.jsonl`, `${configDir}/session.jsonl`)
      yield* relay.read({ kind: 'file', path: `${configDir}/session.jsonl`, confinedTo: configDir })

      expect(sent).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("sends a session's events numbered in order, and after a reconnect resends only the unacknowledged", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = `${yield* fs.makeTempDirectoryScoped()}/session.jsonl`
      const sent: (readonly TranscriptAppendEntry[])[] = []
      let connected = true

      const relay = transcriptRelay({
        harness: 'claude',
        send: entries =>
          Effect.suspend(() => {
            sent.push(entries)

            return connected ? Effect.void : Effect.fail(new SocketClosed({ message: 'socket closed' }))
          })
      })

      yield* relay.record([{ kind: 'lifecycle', state: 'started' }])
      yield* fs.writeFileString(session, lines(claude.typed('the brief'), claude.said('Reading the brief')))
      yield* relay.read({ kind: 'file', path: session })

      connected = false
      yield* fs.writeFileString(
        session,
        lines(claude.edited('toolu_1', 'src/a.ts'), claude.result('toolu_1', 'edited')) +
          // Half a line the Harness is still writing.
          '{"type":"assistant"',
        { flag: 'a' }
      )
      yield* relay.read({ kind: 'file', path: session })

      connected = true
      yield* relay.read({ kind: 'file', path: session })
      yield* fs.writeFileString(
        session,
        ',"message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n',
        {
          flag: 'a'
        }
      )
      yield* relay.read({ kind: 'file', path: session })

      expect(sent.map(batch => batch.map(entry => entry.sequence))).toEqual([[1, 2], [3, 4, 5], [3, 4, 5], [6]])
      expect(sent.flat().slice(0, 2)).toEqual([
        { sequence: 1, event: { kind: 'lifecycle', state: 'started' } },
        {
          sequence: 2,
          event: {
            kind: 'message',
            role: 'assistant',
            text: 'Reading the brief'
          }
        }
      ])
      expect(sent.slice(2).flat()).toEqual([
        {
          sequence: 3,
          event: {
            kind: 'tool_call',
            callId: 'toolu_1',
            name: 'Edit',
            arguments: {
              file_path: 'src/a.ts',
              old_string: 'a',
              new_string: 'b'
            }
          }
        },
        {
          sequence: 4,
          event: { kind: 'file', path: 'src/a.ts', change: 'changed' }
        },
        {
          sequence: 5,
          event: { kind: 'tool_result', callId: 'toolu_1', output: 'edited' }
        },
        {
          sequence: 6,
          event: { kind: 'message', role: 'assistant', text: 'Done' }
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reads an Antigravity transcript's replies, its MCP calls with their answers, and its tokens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = `${yield* fs.makeTempDirectoryScoped()}/transcript_full.jsonl`
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'antigravity',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const model = { source: 'MODEL', status: 'DONE', model: 'gemini-4-neon-low' }

      yield* fs.writeFileString(
        session,
        lines(
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'the brief' },
          {
            ...model,
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            input_tokens: 10_110,
            cache_read_tokens: 0,
            output_tokens: 360,
            tool_calls: [
              {
                name: 'call_mcp_tool',
                args: { ServerName: 'kitman', ToolName: 'ask', Arguments: { prompt: 'Which branch?' } }
              }
            ]
          },
          {
            ...model,
            step_index: 2,
            type: 'GENERIC',
            content: 'Created At: 2026-11-28T16:46:09+01:00\nCompleted At: 2026-11-28T16:46:11+01:00\n{"answer":"main"}'
          },
          {
            ...model,
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            input_tokens: 2_219,
            cache_read_tokens: 8_543,
            output_tokens: 56,
            content: 'On main.'
          }
        )
      )
      yield* relay.read({ kind: 'file', path: session })

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'tool_call', callId: '1.0', name: 'mcp__kitman__ask', arguments: { prompt: 'Which branch?' } },
        { kind: 'question', text: 'Which branch?' },
        { kind: 'tool_result', callId: '1.0', output: '{"answer":"main"}' },
        { kind: 'answer', callId: '1.0', text: 'main' },
        { kind: 'message', role: 'assistant', text: 'On main.' }
      ])
      expect(yield* relay.tokens(undefined)).toEqual({ input: 12_329, output: 416, cached: 8_543 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('records no tokens for an Antigravity reply that reports none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = `${yield* fs.makeTempDirectoryScoped()}/transcript_full.jsonl`
      const relay = transcriptRelay({ harness: 'antigravity', send: () => Effect.void })

      yield* fs.writeFileString(
        session,
        lines({ step_index: 1, source: 'MODEL', status: 'DONE', type: 'PLANNER_RESPONSE', content: 'Done.' })
      )
      yield* relay.read({ kind: 'file', path: session })

      expect(yield* relay.tokens(undefined)).toBe('none')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it("reads Antigravity's quota error with the reset it names, and passes over a tool's error", () => {
    const failed = (type: string, content: string) => ({
      step_index: 4,
      source: 'MODEL',
      type,
      status: 'ERROR',
      created_at: '2026-11-28T15:00:00Z',
      content
    })

    expect(
      antigravityProviderRefusal(
        failed('ERROR_MESSAGE', 'RESOURCE_EXHAUSTED: quota exceeded. quotaResetDelay: "3600s"')
      )
    ).toEqual({
      summary: 'RESOURCE_EXHAUSTED: quota exceeded. quotaResetDelay: "3600s"',
      kind: 'out_of_quota',
      until: '2026-11-28T16:00:00.000Z'
    })
    expect(antigravityProviderRefusal(failed('ERROR_MESSAGE', 'Your quota will reset after 1h30m.'))?.until).toBe(
      '2026-11-28T16:30:00.000Z'
    )
    expect(antigravityProviderRefusal(failed('ERROR_MESSAGE', '401 UNAUTHENTICATED'))?.kind).toBe('login_refused')
    expect(antigravityProviderRefusal(failed('GENERIC', 'grep: quota: No such file'))).toBeUndefined()
  })

  it("reads what Antigravity's error step said, and not a tool's error", () => {
    const step = (type: string, content: string) => ({ step_index: 4, source: 'MODEL', type, status: 'ERROR', content })

    expect(antigravityError(step('ERROR_MESSAGE', ' INTERNAL: upstream connect error '))).toBe(
      'INTERNAL: upstream connect error'
    )
    expect(antigravityError(step('GENERIC', 'grep: No such file'))).toBeUndefined()
    expect(antigravityError({ ...step('ERROR_MESSAGE', 'stop'), source: 'USER_EXPLICIT' })).toBeUndefined()
    expect(antigravityError(step('ERROR_MESSAGE', ''))).toBeUndefined()
    expect(antigravityError({ ...step('ERROR_MESSAGE', 'UNAVAILABLE: 503'), error: '  ' })).toBe('UNAVAILABLE: 503')
  })

  it.effect("keeps Antigravity's last error step until its model answers again or a new turn begins", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = `${yield* fs.makeTempDirectoryScoped()}/transcript_full.jsonl`
      const relay = transcriptRelay({ harness: 'antigravity', send: () => Effect.void })

      const called = {
        step_index: 1,
        source: 'MODEL',
        status: 'DONE',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'grep', args: {} }]
      }

      const error = { step_index: 2, source: 'MODEL', type: 'ERROR_MESSAGE', status: 'ERROR', content: 'INTERNAL: 503' }
      const answered = { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'src/a.ts' }
      const user = { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Go on' }
      const said = { step_index: 5, source: 'MODEL', status: 'DONE', type: 'PLANNER_RESPONSE', content: 'Going on.' }

      const written: JsonValue[] = []

      const after = (...more: readonly JsonValue[]) =>
        Effect.gen(function* () {
          written.push(...more)
          yield* fs.writeFileString(session, lines(...written))
          yield* relay.read({ kind: 'file', path: session })

          return yield* relay.harnessError
        })

      expect(yield* after(called, error)).toBe('INTERNAL: 503')
      expect(yield* relay.refusal).toBeUndefined()
      // The answer to a call made before the error is no step past it.
      expect(yield* after(answered)).toBe('INTERNAL: 503')
      expect(yield* after(user)).toBeUndefined()
      expect(yield* after(error, said)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reads a codex rollout's Kitman questions, their answers and the files a patch changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = `${yield* fs.makeTempDirectoryScoped()}/rollout.jsonl`
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'codex',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const item = (payload: JsonValue) => ({ type: 'response_item', payload })

      yield* fs.writeFileString(
        session,
        lines(
          { type: 'session_meta', payload: { cwd: '/work' } },
          item({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'the brief' }]
          }),
          item({
            type: 'function_call',
            name: 'mcp__kitman__ask',
            arguments: encodeJsonStringSync({ prompt: 'Which branch?' }),
            call_id: 'call_1'
          }),
          item({
            type: 'function_call_output',
            call_id: 'call_1',
            output: '{"answer":"main","questionId":"question-1"}'
          }),
          item({
            type: 'custom_tool_call',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: src/b.ts\n+c\n*** End Patch',
            call_id: 'call_2'
          })
        )
      )
      yield* relay.read({ kind: 'file', path: session })

      expect(sent.map(entry => entry.event)).toEqual([
        {
          kind: 'tool_call',
          callId: 'call_1',
          name: 'mcp__kitman__ask',
          arguments: { prompt: 'Which branch?' }
        },
        { kind: 'question', text: 'Which branch?' },
        { kind: 'tool_result', callId: 'call_1', output: '{"answer":"main","questionId":"question-1"}' },
        { kind: 'answer', callId: 'call_1', questionId: 'question-1', text: 'main' },
        {
          kind: 'tool_call',
          callId: 'call_2',
          name: 'apply_patch',
          arguments: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: src/b.ts\n+c\n*** End Patch'
        },
        { kind: 'file', path: 'src/a.ts', change: 'changed' },
        { kind: 'file', path: 'src/b.ts', change: 'changed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names the Question an answer picked a drafted option of, in the words of the option', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = `${yield* fs.makeTempDirectoryScoped()}/rollout.jsonl`
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'codex',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const item = (payload: JsonValue) => ({ type: 'response_item', payload })
      const drafted = { optionId: 'draft-1', label: 'Behind a flag', consequence: 'Nobody sees it yet.' }

      yield* fs.writeFileString(
        session,
        lines(
          { type: 'session_meta', payload: { cwd: '/work' } },
          item({
            type: 'function_call',
            name: 'mcp__kitman__ask',
            arguments: encodeJsonStringSync({ prompt: 'Which path?' }),
            call_id: 'call_1'
          }),
          item({
            type: 'function_call_output',
            call_id: 'call_1',
            output: encodeJsonStringSync({ answer: { drafted }, questionId: 'question-1' })
          })
        )
      )
      yield* relay.read({ kind: 'file', path: session })

      expect(sent.at(-1)?.event).toEqual({
        kind: 'answer',
        callId: 'call_1',
        questionId: 'question-1',
        text: 'Behind a flag: Nobody sees it yet.'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    "reads a pi session's replies, Kitman questions and answers, failed tools and the files it reads and edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const session = `${yield* fs.makeTempDirectoryScoped()}/session.jsonl`
        const sent: TranscriptAppendEntry[] = []

        const relay = transcriptRelay({
          harness: 'pi',
          send: entries => Effect.sync(() => void sent.push(...entries))
        })

        const message = (value: JsonValue) => ({ type: 'message', id: 'm', parentId: null, message: value })

        const result = (toolCallId: string, text: string, isError = false) =>
          message({ role: 'toolResult', toolCallId, toolName: 'x', content: [{ type: 'text', text }], isError })

        yield* fs.writeFileString(
          session,
          lines(
            { type: 'session', version: 3, id: 's', cwd: '/work' },
            { type: 'model_change', provider: 'anthropic', modelId: 'm' },
            message({ role: 'user', content: [{ type: 'text', text: 'the brief' }] }),
            message({
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'hidden' },
                { type: 'text', text: 'Asking first' },
                { type: 'toolCall', id: 'c1', name: 'mcp__kitman__ask', arguments: { prompt: 'Which branch?' } }
              ]
            }),
            result('c1', 'main'),
            message({
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'src/a.ts' } },
                {
                  type: 'toolCall',
                  id: 'c3',
                  name: 'edit',
                  arguments: { path: 'src/b.ts', oldText: 'a', newText: 'b' }
                }
              ]
            }),
            result('c2', 'export const a = 1'),
            result('c3', 'No match', true)
          )
        )
        yield* relay.read({ kind: 'file', path: session })

        expect(sent.map(entry => entry.event)).toEqual([
          { kind: 'message', role: 'assistant', text: 'Asking first' },
          { kind: 'tool_call', callId: 'c1', name: 'mcp__kitman__ask', arguments: { prompt: 'Which branch?' } },
          { kind: 'question', text: 'Which branch?' },
          { kind: 'tool_result', callId: 'c1', output: 'main' },
          { kind: 'answer', callId: 'c1', text: 'main' },
          { kind: 'tool_call', callId: 'c2', name: 'read', arguments: { path: 'src/a.ts' } },
          { kind: 'file', path: 'src/a.ts', change: 'read' },
          {
            kind: 'tool_call',
            callId: 'c3',
            name: 'edit',
            arguments: { path: 'src/b.ts', oldText: 'a', newText: 'b' }
          },
          { kind: 'file', path: 'src/b.ts', change: 'changed' },
          { kind: 'tool_result', callId: 'c2', output: 'export const a = 1' },
          { kind: 'tool_result', callId: 'c3', output: 'No match', isError: true }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('stops reading an opencode session while too much is unsent, and picks up where it stopped', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const database = `${yield* fs.makeTempDirectoryScoped()}/opencode.db`
      const db = new DatabaseSync(database)
      db.exec(
        scratchDatabase +
          'create table message (id text primary key, session_id text, time_created integer, data text);' +
          'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
      )
      db.prepare('insert into message values (?, ?, ?, ?)').run(
        'msg_1',
        'ses_1',
        1,
        encodeJsonStringSync({ role: 'assistant' })
      )
      const part = db.prepare('insert into part values (?, ?, ?, ?, ?)')
      const parts = 100

      for (let index = 0; index < parts; index++)
        part.run(
          `prt_${index}`,
          'msg_1',
          'ses_1',
          index,
          encodeJsonStringSync({ type: 'text', text: 'x'.repeat(200_000), time: { start: 1, end: 2 } })
        )

      db.close()
      const store = { kind: 'opencode', database, sessionId: 'ses_1' } as const
      const sent: TranscriptAppendEntry[] = []
      let connected = false

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries =>
          connected
            ? Effect.sync(() => void sent.push(...entries))
            : Effect.fail(new SocketClosed({ message: 'socket closed' }))
      })

      yield* relay.read(store)
      connected = true
      yield* relay.read(store)

      expect(sent.length).toBeGreaterThan(0)
      expect(sent.length).toBeLessThan(parts)

      yield* relay.read(store)

      expect(sent.map(({ sequence }) => sequence)).toEqual(Array.from({ length: parts }, (_, index) => index + 1))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const legacySession = (parts: readonly string[], role: JsonValue = 'assistant') =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const database = `${yield* fs.makeTempDirectoryScoped()}/opencode.db`
      const db = new DatabaseSync(database)
      db.exec(
        'create table message (id text primary key, session_id text, time_created integer, data text);' +
          'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
      )
      db.prepare('insert into message values (?, ?, ?, ?)').run('msg_1', 'ses_1', 1, encodeJsonStringSync({ role }))
      const part = db.prepare('insert into part values (?, ?, ?, ?, ?)')

      for (const [index, data] of parts.entries()) part.run(`prt_${index}`, 'msg_1', 'ses_1', index, data)

      db.close()

      return { kind: 'opencode', database, sessionId: 'ses_1' } as const
    })

  it.effect('takes no more entries from a legacy opencode part than from any other line', () =>
    Effect.gen(function* () {
      const patch = `*** Begin Patch\n${'*** Add File: x\n'.repeat(5000)}*** End Patch`

      const store = yield* legacySession([
        encodeJsonStringSync({
          type: 'tool',
          callID: 'call-1',
          tool: 'apply_patch',
          state: { status: 'completed', input: { patchText: patch }, output: 'done' }
        })
      ])

      const sent: TranscriptAppendEntry[] = []

      yield* transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      }).read(store)

      expect(sent.length).toBeGreaterThan(0)
      expect(sent.length).toBeLessThanOrEqual(1024)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('passes over a legacy opencode part too long to read, and reads on past it', () =>
    Effect.gen(function* () {
      const store = yield* legacySession(
        [settledText('x'.repeat(9 * 1024 * 1024)), settledText('After it')].map(part => encodeJsonStringSync(part))
      )

      const sent: TranscriptAppendEntry[] = []

      yield* transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      }).read(store)

      expect(sent.map(({ event }) => event)).toEqual([{ kind: 'message', role: 'assistant', text: 'After it' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('holds no session line in memory behind an entry that waits to be sent', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = `${yield* fs.makeTempDirectoryScoped()}/session.jsonl`
      const lineCount = 48
      const lineChars = 2 * 1024 ** 2
      const line = lines(claude.said('x'.repeat(lineChars)))
      yield* fs.writeFileString(path, line.repeat(lineCount))

      const relay = transcriptRelay({
        harness: 'claude',
        send: () => Effect.fail(new SocketClosed({ message: 'socket closed' }))
      })

      const before = heapUsed()
      yield* relay.read({ kind: 'file', path })

      expect(heapUsed() - before).toBeLessThan((lineCount * lineChars) / 2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('holds no session line in memory behind a long id it remembers, under Bun as on a Runner', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fixture = new URL('../fixtures/relay-long-ids.ts', import.meta.url).pathname
      const handle = yield* spawner.spawn(ChildProcess.make('bun', [fixture], { stderr: 'inherit' }))
      const output = yield* Stream.mkString(Stream.decodeText(handle.stdout))

      expect(yield* handle.exitCode).toBe(0)
      expect(output).toMatch(/^-?\d+\n$/)
      expect(Number(output)).toBeLessThan(32 * 1024 ** 2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('counts a backed-up opencode session gaining parts as progress, and one gaining none as stalled', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSession

      const relay = transcriptRelay({
        harness: 'opencode',
        send: () => Effect.fail(new SocketClosed({ message: 'socket closed' }))
      })

      const parts = 100

      for (let index = 0; index < parts; index++) wrote(index, settledText('x'.repeat(200_000)))

      yield* relay.read(store)
      yield* relay.read(store)
      yield* TestClock.adjust('10 minutes')
      wrote(parts, settledText('more'))
      yield* relay.read(store)
      yield* TestClock.adjust('10 minutes')

      expect(yield* relay.stalledFor(15 * 60_000)).toBe(false)

      yield* relay.read(store)
      yield* TestClock.adjust('10 minutes')

      expect(yield* relay.stalledFor(15 * 60_000)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'reads a sandboxed earlier session one reader a poll, settling every open part, and none while unchanged',
    () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeSessionIn(walDatabase)
        const { counted, confinedTo, reading } = yield* sandboxedReads
        const sent: TranscriptAppendEntry[] = []

        const relay = transcriptRelay({
          harness: 'opencode',
          send: entries => Effect.sync(() => void sent.push(...entries))
        })

        const source = { ...store, confinedTo: confinedTo(store.database) }
        const long = { filePath: 'x'.repeat(1_200_000) }
        const short = { filePath: 'notes.txt' }
        const call = (id: string, tool: string) => ({ type: 'tool', callID: id, tool })

        const spawnsOver = (polls: number) =>
          Effect.gen(function* () {
            const before = counted.spawns

            for (let poll = 0; poll < polls; poll++) yield* reading(relay.read(source))

            return counted.spawns - before
          })

        wrote(0, { ...call('call-1', 'read'), state: { status: 'running', input: long } })
        wrote(1, { ...call('call-2', 'read'), state: { status: 'running', input: short } })

        expect(yield* spawnsOver(3)).toBe(1)

        wrote(0, { ...call('call-1', 'read'), state: { status: 'completed', input: long, output: 'alpha' } })

        expect(yield* spawnsOver(3)).toBe(1)

        wrote(1, { ...call('call-2', 'read'), state: { status: 'completed', input: short, output: 'beta' } })
        wrote(2, settledText('done'))

        expect(yield* spawnsOver(3)).toBe(1)
        expect(sent.flatMap(({ event }) => (event.kind === 'tool_result' ? [event.output] : []))).toEqual([
          'alpha',
          'beta'
        ])
        expect(said(sent)).toEqual(['done'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('relays a sandboxed earlier session’s parts though what its last message said cannot be read', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSessionIn(walDatabase)
      const { confinedTo, reading } = yield* sandboxedReads
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const db = new DatabaseSync(store.database)
      db.prepare('insert into message values (?, ?, ?, ?)').run('msg_2', 'ses_1', 2, '{')
      db.close()
      wrote(0, settledText('kept'))

      yield* reading(relay.read({ ...store, confinedTo: confinedTo(store.database) }))

      expect(said(sent)).toEqual(['kept'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('passes over a sandboxed earlier session’s parts it cannot read, without a reader to read them again', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSessionIn(walDatabase)
      const { counted, confinedTo, reading } = yield* sandboxedReads
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const source = { ...store, confinedTo: confinedTo(store.database) }
      const db = new DatabaseSync(store.database)
      const unnamed = db.prepare('insert into part values (?, ?, ?, ?, ?)')

      db.exec('begin')

      for (let index = 0; index < 1100; index++)
        unnamed.run(new Uint8Array([index % 256, index >> 8]), 'msg_1', 'ses_1', index, '{}')
      db.exec('commit')
      db.close()

      yield* reading(relay.read(source))
      yield* reading(relay.read(source))

      expect(counted.spawns).toBe(1)

      wrote(2000, settledText('after'))
      yield* reading(relay.read(source))

      expect(said(sent)).toEqual(['after'])
      expect(counted.spawns).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reads a sandboxed session again once an interrupted read left it part read, though nothing changed', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSessionIn(walDatabase)
      const { counted, confinedTo, reading } = yield* sandboxedReads
      const sent: TranscriptAppendEntry[] = []
      const sending = yield* Deferred.make<void>()
      let stuck = true

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries =>
          stuck
            ? Effect.andThen(Deferred.succeed(sending, undefined), Effect.never)
            : Effect.sync(() => void sent.push(...entries))
      })

      const source = { ...store, confinedTo: confinedTo(store.database) }
      const parts = 1100

      for (let index = 0; index < parts; index++) wrote(index, settledText(`p${index}`))

      const interrupted = yield* Effect.forkChild(reading(relay.read(source)))
      yield* Deferred.await(sending)
      yield* Fiber.interrupt(interrupted)
      stuck = false
      yield* reading(relay.read(source))
      yield* reading(relay.read(source))

      expect(said(sent)).toEqual(Array.from({ length: parts }, (_, index) => `p${index}`))
      expect(counted.spawns).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'starts no reader while too much is unsent, sees a sandboxed database change as progress, and reads on once sent',
    () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeSessionIn(walDatabase)
        const { counted, confinedTo, reading } = yield* sandboxedReads
        const sent: TranscriptAppendEntry[] = []
        let refusing = true

        const relay = transcriptRelay({
          harness: 'opencode',
          send: entries =>
            refusing
              ? Effect.fail(new SocketClosed({ message: 'socket closed' }))
              : Effect.sync(() => void sent.push(...entries))
        })

        const source = { ...store, confinedTo: confinedTo(store.database) }
        const parts = 100

        for (let index = 0; index < parts; index++) wrote(index, settledText(String(index).padEnd(200_000, 'x')))

        yield* reading(relay.read(source))
        yield* reading(relay.read(source))

        expect(counted.spawns).toBe(1)

        yield* Effect.sleep('50 millis')
        wrote(parts, settledText('more'))
        yield* reading(relay.read(source))

        expect(yield* relay.stalledFor(40)).toBe(false)
        expect(counted.spawns).toBe(1)

        refusing = false
        yield* reading(relay.read(source))
        yield* reading(relay.read(source))

        expect(said(sent)).toEqual([
          ...Array.from({ length: parts }, (_, index) => String(index).padEnd(200_000, 'x')),
          'more'
        ])
        expect(counted.spawns).toBe(2)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts a few readers for a sandboxed database they fail to read, then none until it changes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { wrote, store } = yield* opencodeSessionIn(walDatabase)
      const { counted, reading } = yield* sandboxedReads
      const relay = transcriptRelay({ harness: 'opencode', send: () => Effect.void })
      const source = { ...store, confinedTo: yield* fs.makeTempDirectoryScoped() }

      wrote(0, settledText('unreadable'))

      for (let poll = 0; poll < 5; poll++) yield* reading(relay.read(source))

      expect(counted.spawns).toBe(3)

      wrote(1, settledText('changed'))
      yield* reading(relay.read(source))

      expect(counted.spawns).toBe(4)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads again only the opencode parts past the last one recorded and those not settled', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSession
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      wrote(1, settledText('recorded'))
      wrote(2, { type: 'text', text: 'streaming', time: { start: 2 } })
      yield* relay.read(store)
      wrote(3, settledText('new'))

      const decoded = yield* decodedWhile(relay.read(store))

      expect(decoded.filter(text => text.includes('recorded'))).toEqual([])
      expect(decoded.filter(text => text.includes('streaming'))).toHaveLength(1)
      expect(decoded.filter(text => text.includes('new'))).toHaveLength(1)
      expect(said(sent)).toEqual(['recorded', 'new'])

      wrote(2, settledText('streamed'))
      yield* relay.read(store)

      expect(said(sent)).toEqual(['recorded', 'new', 'streamed'])
      expect(yield* decodedWhile(relay.read(store))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('only counts the parts of a backed-up opencode session', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSession

      const relay = transcriptRelay({
        harness: 'opencode',
        send: () => Effect.fail(new SocketClosed({ message: 'socket closed' }))
      })

      for (let index = 0; index < 100; index++) wrote(index, settledText('x'.repeat(200_000)))

      yield* relay.read(store)

      expect(yield* decodedWhile(relay.read(store))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('stops reading open opencode parts once too much is unsent', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSession

      const relay = transcriptRelay({
        harness: 'opencode',
        send: () => Effect.fail(new SocketClosed({ message: 'socket closed' }))
      })

      const parts = 100

      for (let index = 0; index < parts; index++) wrote(index, { type: 'text', text: 'typing', time: { start: 1 } })

      yield* relay.read(store)

      for (let index = 0; index < parts; index++) wrote(index, settledText('x'.repeat(200_000)))

      expect((yield* decodedWhile(relay.read(store))).length).toBeLessThan(parts)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('gives up on the oldest open opencode part past the limit, and says so once', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSession
      const sent: TranscriptAppendEntry[] = []
      const logged: unknown[] = []

      const capture = Logger.make<unknown, void>(({ message }) => {
        logged.push(message)
      })

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const openLimit = 1024

      for (let index = 0; index < openLimit + 2; index++)
        wrote(index, { type: 'text', text: 'typing', time: { start: 1 } })

      yield* relay.read(store).pipe(Effect.provide(Logger.layer([capture])))

      for (let index = 0; index < openLimit + 2; index++) wrote(index, settledText(`${index}`))

      yield* relay.read(store)

      expect(said(sent)).toEqual(Array.from({ length: openLimit }, (_, index) => `${index + 2}`))
      expect(logged.flat().filter(message => message === 'runner_transcript_part_given_up')).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads a whole opencode session in one read, however many parts it has gained', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeSession
      const sent: TranscriptAppendEntry[] = []

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      const parts = 2500

      for (let index = 0; index < parts; index++) wrote(index, settledText(`${index}`))

      yield* relay.read(store)

      expect(said(sent)).toEqual(Array.from({ length: parts }, (_, index) => `${index}`))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('opencode 2.2', () => {
    const relayFor = (sent: TranscriptAppendEntry[]) =>
      transcriptRelay({ harness: 'opencode', send: entries => Effect.sync(() => void sent.push(...entries)) })

    const kinds = (sent: readonly TranscriptAppendEntry[]) => sent.map(({ event }) => event.kind)

    it.effect('reads a live session, each call as it runs and its result as it settles', () =>
      Effect.gen(function* () {
        const { sessions, writesOf } = yield* liveOpencode
        const sessionId = sessions[0]
        const { replay, store } = yield* opencodeV2Session(sessionId)
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)

        for (const write of writesOf(sessionId)) {
          replay(write)
          yield* relay.read(store)
        }

        expect(sent.map(({ event }) => event)).toEqual([
          { kind: 'tool_call', callId: expect.any(String), name: 'read', arguments: { path: 'notes.txt' } },
          { kind: 'file', path: 'notes.txt', change: 'read' },
          { kind: 'tool_result', callId: expect.any(String), output: expect.stringContaining('alpha') },
          {
            kind: 'tool_call',
            callId: expect.any(String),
            name: 'edit',
            arguments: { newString: 'gamma', oldString: 'beta', path: 'notes.txt' }
          },
          { kind: 'file', path: 'notes.txt', change: 'changed' },
          { kind: 'tool_result', callId: expect.any(String), output: 'Edited notes.txt (1 replacement)' },
          {
            kind: 'tool_call',
            callId: expect.any(String),
            name: 'shell',
            arguments: { command: 'sleep 5 && echo done', timeout: 30000 }
          },
          { kind: 'tool_result', callId: expect.any(String), output: 'done\n' },
          { kind: 'tool_call', callId: expect.any(String), name: 'read', arguments: { path: 'missing.txt' } },
          { kind: 'file', path: 'missing.txt', change: 'read' },
          {
            kind: 'tool_result',
            callId: expect.any(String),
            output: 'File not found: missing.txt',
            isError: true
          },
          { kind: 'message', role: 'assistant', text: 'finished' }
        ])
        expect(sent.map(({ sequence }) => sequence)).toEqual(sent.map((_, index) => index + 1))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('gives the same Transcript however its reads fall across a live session', () =>
      Effect.gen(function* () {
        const { sessions, writesOf } = yield* liveOpencode
        const sessionId = sessions[1]
        const writes = writesOf(sessionId)

        const relayed = (readAfter: (index: number) => boolean) =>
          Effect.gen(function* () {
            const { replay, store } = yield* opencodeV2Session(sessionId)
            const sent: TranscriptAppendEntry[] = []
            const relay = relayFor(sent)

            for (const [index, write] of writes.entries()) {
              replay(write)

              if (readAfter(index)) yield* relay.read(store)
            }

            yield* relay.read(store)

            return sent.map(({ event }) => event)
          })

        const everyWrite = yield* relayed(() => true)

        expect(everyWrite.map(event => event.kind)).toEqual([
          'tool_call',
          'file',
          'message',
          'tool_result',
          'tool_call',
          'tool_result',
          'message'
        ])
        expect(everyWrite[2]).toMatchObject({ text: expect.stringContaining('log') })
        expect(new Set(everyWrite.map(event => encodeUnknownJsonStringSync(event))).size).toBe(everyWrite.length)

        for (const events of [yield* relayed(() => false), yield* relayed(index => index % 2 === 1)])
          expect(events.map(event => encodeUnknownJsonStringSync(event)).sort()).toEqual(
            everyWrite.map(event => encodeUnknownJsonStringSync(event)).sort()
          )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect("streams a message's session_part rows by ordinal, repeating and skipping none", () =>
      Effect.gen(function* () {
        const { wrote, wrotePart, store } = yield* opencodeV2Session()
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)

        wrote('msg_1', 5, { time: { created: 1 }, content: [] })
        wrotePart('msg_1', 0, v2Tool('a', 'running'))
        wrotePart('msg_1', 1, v2Done('b'))
        yield* relay.read(store)
        yield* relay.read(store)

        expect(
          sent.map(({ event }) =>
            event.kind === 'tool_call' || event.kind === 'tool_result' ? `${event.kind}:${event.callId}` : event.kind
          )
        ).toEqual(['tool_call:a', 'file', 'tool_call:b', 'file', 'tool_result:b'])

        wrotePart('msg_1', 0, v2Done('a'))
        wrotePart('msg_1', 2, { type: 'text', text: 'done' })
        wrote('msg_1', 5, { ...closedAt, content: [] })
        wrote('msg_2', 9, { ...closedAt, content: [{ type: 'text', text: 'next' }] })
        yield* relay.read(store)
        yield* relay.read(store)

        expect(kinds(sent).slice(5)).toEqual(['tool_result', 'message', 'message'])
        expect(sent.slice(6).map(({ event }) => (event.kind === 'message' ? event.text : ''))).toEqual(['done', 'next'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('reads on a database made before session_part existed', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const db = new DatabaseSync(store.database)
        db.exec('drop table session_part')
        db.close()
        const sent: TranscriptAppendEntry[] = []

        wrote('msg_1', 5, { ...closedAt, content: [{ type: 'text', text: 'hello' }] })
        yield* relayFor(sent).read(store)

        expect(kinds(sent)).toEqual(['message'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect("leaves out what a person typed, other sessions and a message's empty text", () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const sent: TranscriptAppendEntry[] = []

        wrote('msg_1', 4, { text: 'the brief' }, 'user')
        wrote('msg_2', 5, {
          ...closedAt,
          content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: '' }, v2Done('a')]
        })
        const other = new DatabaseSync(store.database, { enableForeignKeyConstraints: false })
        other
          .prepare("insert into session_message values ('msg_x', 'ses_other', 'assistant', 6, 1, 1, ?)")
          .run(encodeJsonStringSync({ ...closedAt, content: [{ type: 'text', text: 'not ours' }] }))
        other.close()
        yield* relayFor(sent).read(store)

        expect(kinds(sent)).toEqual(['tool_call', 'file', 'tool_result'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('moves past a message a killed agent never completed once a later one starts', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)

        wrote('msg_1', 5, {
          time: { created: 1 },
          content: [{ type: 'text', text: 'cut off' }, v2Tool('a', 'running')]
        })
        yield* relay.read(store)

        expect(kinds(sent)).toEqual(['message', 'tool_call', 'file'])

        wrote('msg_2', 9, { time: { created: 2 }, content: [v2Done('b')] })
        yield* relay.read(store)
        yield* relay.read(store)

        expect(kinds(sent)).toEqual(['message', 'tool_call', 'file', 'tool_call', 'file', 'tool_result'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('counts any write to the session as progress, though it gives the Transcript nothing yet', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)
        const thinking = (text: string) => ({ time: { created: 1 }, content: [{ type: 'reasoning', text }] })

        wrote('msg_1', 5, thinking('a'))
        yield* relay.read(store)
        yield* TestClock.adjust('15 minutes')
        wrote('msg_1', 5, thinking('ab'))
        yield* relay.read(store)
        yield* TestClock.adjust('15 minutes')

        expect(yield* relay.stalledFor(20 * 60_000)).toBe(false)
        expect(sent).toEqual([])

        yield* relay.read(store)
        yield* TestClock.adjust('15 minutes')

        expect(yield* relay.stalledFor(20 * 60_000)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reads a sandboxed attempt’s database through the reader process', () =>
      Effect.gen(function* () {
        const { sessions, writesOf } = yield* liveOpencode
        const sessionId = sessions[0]
        const { replay, store } = yield* opencodeV2Session(sessionId)
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)

        for (const write of writesOf(sessionId)) replay(write)
        yield* relay.read({ ...store, confinedTo: store.database.slice(0, store.database.lastIndexOf('/')) })

        expect(sent.length).toBeGreaterThan(0)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'finds and reads a sandboxed session one reader a poll, and starts none while its database and WAL stay as they were',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { began, wrote, store } = yield* opencodeV2Session('ses_1', walDatabase)
          const { counted, confinedTo, reading } = yield* sandboxedReads
          const sent: TranscriptAppendEntry[] = []
          const relay = relayFor(sent)
          const worktree = '/work/tree'

          const source = {
            kind: 'opencode_database',
            database: store.database,
            confinedTo: confinedTo(store.database),
            worktree,
            startedAt: 0
          } as const

          const spawnsOver = (polls: number) =>
            Effect.gen(function* () {
              const before = counted.spawns

              for (let poll = 0; poll < polls; poll++) yield* reading(relay.read(source))

              return counted.spawns - before
            })

          const written = Effect.map(fs.stat(store.database), ({ mtime, size }) => ({ mtime, size }))
          const before = yield* written

          expect(yield* spawnsOver(3)).toBe(1)

          began(worktree)
          wrote('msg_1', 1, { ...closedAt, content: [{ type: 'text', text: 'hello' }] })

          expect(yield* spawnsOver(1)).toBe(1)
          expect(said(sent)).toEqual(['hello'])
          expect(yield* spawnsOver(3)).toBe(0)

          wrote('msg_2', 2, { ...closedAt, content: [{ type: 'text', text: 'again' }] })

          expect(yield* spawnsOver(3)).toBe(1)
          expect(said(sent)).toEqual(['hello', 'again'])
          expect(yield* written).toEqual(before)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'relays a sandboxed session as a read in this process does, with its refusal and model, one reader a poll',
      () =>
        Effect.gen(function* () {
          const { sessions, writesOf } = yield* liveOpencode
          const sessionId = sessions[0]
          const { counted, confinedTo, reading } = yield* sandboxedReads

          const relayed = (sandboxed: boolean) =>
            Effect.gen(function* () {
              const { replay, store } = yield* opencodeV2Session(sessionId, walDatabase)
              const sent: TranscriptAppendEntry[] = []
              const relay = relayFor(sent)
              const source = sandboxed ? { ...store, confinedTo: confinedTo(store.database) } : store
              const spawns: number[] = []

              const poll = Effect.gen(function* () {
                const before = counted.spawns
                yield* reading(relay.read(source))
                spawns.push(counted.spawns - before)
              })

              for (const write of writesOf(sessionId)) {
                replay(write)
                yield* poll
              }

              replay({
                row: {
                  id: 'msg_refused',
                  session_id: sessionId ?? '',
                  type: 'assistant',
                  seq: 1_000_000,
                  time_created: Number.MAX_SAFE_INTEGER,
                  time_updated: Number.MAX_SAFE_INTEGER,
                  data: encodeJsonStringSync({
                    ...closedAt,
                    content: [],
                    finish: 'error',
                    model: { providerID: 'anthropic', id: 'claude-sonnet-4-5' },
                    error: { type: 'provider.quota', message: 'You exceeded your current quota', status: 429 }
                  })
                }
              })
              yield* poll
              yield* poll

              return {
                events: sent.map(({ event }) => event),
                refusal: yield* relay.refusal,
                model: yield* relay.ranModel,
                spawns
              }
            })

          const inProcess = yield* relayed(false)
          const isolated = yield* relayed(true)
          const writes = writesOf(sessionId).length

          expect(inProcess.events.map(event => event.kind)).toEqual([
            'tool_call',
            'file',
            'tool_result',
            'tool_call',
            'file',
            'tool_result',
            'tool_call',
            'tool_result',
            'tool_call',
            'file',
            'tool_result',
            'message'
          ])
          expect(inProcess.refusal).toEqual({ summary: 'You exceeded your current quota', kind: 'out_of_quota' })
          expect(inProcess.model).toBe('anthropic/claude-sonnet-4-5')
          expect(isolated).toEqual({ ...inProcess, spawns: [...Array.from({ length: writes + 1 }, () => 1), 0] })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reads all of a sandboxed backlog longer than one read in one reader, as an attempt’s last read must', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session('ses_1', walDatabase)
        const { counted, confinedTo, reading } = yield* sandboxedReads
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)
        const source = { ...store, confinedTo: confinedTo(store.database) }
        const messages = 2050

        for (let seq = 1; seq <= messages; seq++)
          wrote(`msg_${seq}`, seq, { ...closedAt, content: [{ type: 'text', text: `m${seq}` }] })

        yield* reading(relay.read(source))

        expect(said(sent)).toEqual(Array.from({ length: messages }, (_, index) => `m${index + 1}`))
        expect(counted.spawns).toBe(1)

        yield* reading(relay.read(source))

        expect(counted.spawns).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reads a sandboxed poll larger than one answer may be, a line of it at a time', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session('ses_1', walDatabase)
        const { confinedTo, reading } = yield* sandboxedReads
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)

        wrote('msg_1', 1, { ...closedAt, content: [{ type: 'text', text: 'a'.repeat(800_000) }] })
        wrote('msg_2', 2, { ...closedAt, content: [{ type: 'text', text: 'b'.repeat(8_100_000) }] })
        wrote('msg_3', 3, {
          ...closedAt,
          content: [],
          finish: 'error',
          error: { type: 'provider.quota', message: 'q'.repeat(8_100_000), status: 429 }
        })

        yield* reading(relay.read({ ...store, confinedTo: confinedTo(store.database) }))

        expect(said(sent).map(text => text[0])).toEqual(['a', 'b'])
        expect((yield* relay.refusal)?.kind).toBe('out_of_quota')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('relays a sandboxed session’s messages though what its last message said cannot be read', () =>
      Effect.gen(function* () {
        const { wrote, replay, store } = yield* opencodeV2Session('ses_1', walDatabase)
        const { reading } = yield* sandboxedReads
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)
        const source = { ...store, confinedTo: store.database.slice(0, store.database.lastIndexOf('/')) }

        wrote('msg_1', 1, { ...closedAt, content: [{ type: 'text', text: 'first' }] })
        yield* reading(relay.read(source))
        replay({
          row: {
            id: 'msg_1',
            session_id: 'ses_1',
            type: 'assistant',
            seq: 1,
            time_created: 1,
            time_updated: 50,
            data: '{'
          }
        })
        wrote('msg_2', 2, { ...closedAt, content: [{ type: 'text', text: 'second' }] })
        yield* reading(relay.read(source))

        expect(said(sent)).toEqual(['first', 'second'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('holds a sandboxed session’s refusal though the model it ran cannot be read', () =>
      Effect.gen(function* () {
        const { wrote, replay, store } = yield* opencodeV2Session('ses_1', walDatabase)
        const { confinedTo, reading } = yield* sandboxedReads
        const relay = relayFor([])
        const source = { ...store, confinedTo: confinedTo(store.database) }

        wrote('msg_1', 1, { ...closedAt, content: [{ type: 'text', text: 'first' }] })
        yield* reading(relay.read(source))
        replay({
          row: {
            id: 'msg_1',
            session_id: 'ses_1',
            type: 'assistant',
            seq: 1,
            time_created: 1,
            time_updated: 50,
            data: '{'
          }
        })
        wrote('msg_2', 2, {
          ...closedAt,
          content: [],
          finish: 'error',
          error: { type: 'provider.quota', message: 'You exceeded your current quota', status: 429 }
        })
        yield* reading(relay.read(source))

        expect((yield* relay.refusal)?.kind).toBe('out_of_quota')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('measures an opencode message in bytes, passing over one of many-byte characters', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        wrote('msg_long', 1, { content: [{ type: 'text', text: '界'.repeat(3_000_000) }] })

        const messages = yield* readOpencode(store, 'messagesPast', { seq: 0 })

        expect(messages).toMatchObject([{ id: 'msg_long', parts: null }])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('is not stalled while an ask waits on a person', () =>
      Effect.gen(function* () {
        const { sessions, writesOf } = yield* liveOpencode
        const sessionId = sessions[2]
        const { replay, store } = yield* opencodeV2Session(sessionId)
        const sent: TranscriptAppendEntry[] = []
        const relay = relayFor(sent)
        const writes = writesOf(sessionId)
        const running = writes.findIndex(({ row }) => /"name":"kitman_ask".*?"status":"running"/.test(String(row.data)))

        for (const write of writes.slice(0, running + 1)) replay(write)
        yield* relay.read(store)
        yield* TestClock.adjust('1 hour')
        yield* relay.read(store)

        expect(yield* relay.asking).toBe(true)
        expect(yield* relay.stalledFor(20 * 60_000)).toBe(false)
        expect(sent.map(({ event }) => event)).toContainEqual({
          kind: 'question',
          text: 'Which branch should the fix go on?'
        })

        for (const write of writes.slice(running + 1)) replay(write)
        yield* relay.read(store)

        expect(yield* relay.asking).toBe(false)
        expect(sent.map(({ event }) => event)).toContainEqual(
          expect.objectContaining({ kind: 'answer', questionId: 'q1', text: '42' })
        )
        expect(sent.map(({ event }) => event)).toContainEqual(
          expect.objectContaining({ kind: 'tool_call', name: 'kitman_execute' })
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    describe('in Code Mode', () => {
      // As OpenCode 2.6.7 writes an `execute` part: nothing of what a running script calls, then a list of it.
      const script = (code: string, state: Record<string, JsonValue> = { status: 'running', metadata: {} }) => ({
        type: 'tool',
        id: 'call_1',
        name: 'execute',
        executed: false,
        state: { input: { code }, ...state }
      })

      const ended = (toolCalls: JsonValue, output = 'Blue') =>
        script('return 1', {
          status: 'completed',
          content: [{ type: 'text', text: output }],
          metadata: { toolCalls, truncated: false }
        })

      const eventsOf = (part: JsonValue, sandbox = false) =>
        Effect.gen(function* () {
          const { wrote, wrotePart, store } = yield* opencodeV2Session()
          const sent: TranscriptAppendEntry[] = []
          const relay = relayFor(sent)

          wrote('msg_1', 1, { ...closedAt, content: [] })
          wrotePart('msg_1', 0, part)
          yield* relay.read(
            sandbox ? { ...store, confinedTo: store.database.slice(0, store.database.lastIndexOf('/')) } : store
          )

          return { relay, events: sent.map(({ event }) => event) }
        })

      it.effect('says a script runs until it ends, and never that it asks, whatever its text names', () =>
        Effect.gen(function* () {
          const { wrote, wrotePart, store } = yield* opencodeV2Session()
          const relay = relayFor([])

          expect(yield* relay.scriptRunning).toBe(false)

          wrote('msg_1', 1, { time: { created: 1 }, content: [] })
          wrotePart('msg_1', 0, script('// tools.kitman.ask\nawait tools.kitman.ask({ prompt: "Which?" })'))
          yield* relay.read(store)

          expect(yield* relay.scriptRunning).toBe(true)
          expect(yield* relay.asking).toBe(false)
          yield* TestClock.adjust('1 hour')
          expect(yield* relay.stalledFor(20 * 60_000)).toBe(true)

          wrotePart('msg_1', 0, ended([{ tool: 'kitman.ask', status: 'completed', input: { prompt: 'Which?' } }]))
          wrote('msg_1', 1, { time: { created: 1 }, content: [] })
          yield* relay.read(store)

          expect(yield* relay.scriptRunning).toBe(false)
          expect(yield* relay.asking).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('says no script runs once its message closed without its end, as a killed one leaves it', () =>
        Effect.gen(function* () {
          const { wrote, wrotePart, store } = yield* opencodeV2Session()
          const sent: TranscriptAppendEntry[] = []
          const relay = relayFor(sent)

          wrote('msg_1', 1, { time: { created: 1 }, content: [] })
          wrotePart('msg_1', 0, script('await tools.kitman.ask({ prompt: "Which?" })'))
          yield* relay.read(store)
          expect(yield* relay.scriptRunning).toBe(true)

          wrote('msg_2', 2, { ...closedAt, content: [{ type: 'text', text: 'On again' }] })
          yield* relay.read(store)

          expect(yield* relay.scriptRunning).toBe(false)
          expect(kinds(sent)).toEqual(['tool_call', 'message'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live.each([
        ['on the host', false],
        ['through the confined reader', true]
      ] as const)('records the Kitman calls a script made once it ends, %s', ([, sandbox]) =>
        Effect.gen(function* () {
          const { relay, events } = yield* eventsOf(
            ended([
              { tool: 'read', status: 'completed', input: { path: 'a.txt' } },
              { tool: 'kitman.ask', status: 'completed', input: { prompt: 'Which colour?' } },
              { tool: 'kitman.submit_output', status: 'error', input: { output: { x: 1 } } },
              { tool: 'kitman.step_brief', status: 'interrupted' }
            ]),
            sandbox
          )

          expect(events).toEqual([
            { kind: 'tool_call', callId: 'call_1', name: 'execute', arguments: { code: 'return 1' } },
            { kind: 'tool_call', callId: '1.call_1', name: 'kitman_ask', arguments: { prompt: 'Which colour?' } },
            { kind: 'question', text: 'Which colour?' },
            { kind: 'tool_result', callId: '1.call_1', output: '' },
            { kind: 'tool_call', callId: '2.call_1', name: 'kitman_submit_output', arguments: { output: { x: 1 } } },
            { kind: 'tool_result', callId: '2.call_1', output: 'error', isError: true },
            { kind: 'tool_call', callId: '3.call_1', name: 'kitman_step_brief', arguments: null },
            { kind: 'tool_result', callId: '3.call_1', output: 'interrupted', isError: true },
            { kind: 'tool_result', callId: 'call_1', output: 'Blue' }
          ])
          expect(yield* relay.asking).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('leaves out a listed call of another shape, and any list that is none', () =>
        Effect.gen(function* () {
          const { events } = yield* eventsOf(
            ended([
              null,
              'kitman.ask',
              { tool: 'kitman.ask' },
              { tool: 3, status: 'completed' },
              { tool: 'kitman.ask', status: 'waiting', input: { prompt: 'Forged' } },
              { tool: 'kitman.ask', status: 'completed', input: 'Forged' },
              { tool: 'kitman.ask', status: 'completed', input: { prompt: 'Which?' } }
            ])
          )

          expect(events.filter(event => event.kind === 'question')).toEqual([{ kind: 'question', text: 'Which?' }])
          expect(events.filter(event => event.kind === 'tool_call')).toHaveLength(2)

          for (const list of [null, 'kitman.ask', { tool: 'kitman.ask' }])
            expect((yield* eventsOf(ended(list))).events.map(event => event.kind)).toEqual(['tool_call', 'tool_result'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('takes no more from a long list of calls than from any line, each with its end, and the script’s', () =>
        Effect.gen(function* () {
          const { relay, events } = yield* eventsOf(
            ended(
              Array.from({ length: 5000 }, () => ({
                tool: 'kitman.ask',
                status: 'running',
                input: { prompt: 'Again?' }
              }))
            )
          )

          expect(events.length).toBeLessThanOrEqual(1024)
          expect(events.length).toBeGreaterThan(1000)
          expect(events.at(-1)).toEqual({ kind: 'tool_result', callId: 'call_1', output: 'Blue' })
          expect(events.filter(event => event.kind === 'tool_result')).toHaveLength(
            events.filter(event => event.kind === 'tool_call').length
          )
          expect(yield* relay.asking).toBe(false)
          expect(yield* relay.scriptRunning).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })

    it.effect('is not stalled while a subagent works, though its parent writes nothing until it returns', () =>
      Effect.gen(function* () {
        const { sessions, writesOf, rowOf } = yield* liveOpencode
        const [, , , sessionId, childId] = sessions
        const { replay, startedChild, store } = yield* opencodeV2Session(sessionId)
        const relay = relayFor([])
        const written = writesOf(sessionId)
        const running = written.findIndex(({ row }) => /"name":"subagent".*?"status":"running"/.test(String(row.data)))

        for (const write of written.slice(0, running + 1)) replay(write)
        startedChild(rowOf(childId))
        yield* relay.read(store)

        for (const write of writesOf(childId)) {
          yield* TestClock.adjust('15 minutes')
          replay(write)
          yield* relay.read(store)

          expect(yield* relay.stalledFor(20 * 60_000)).toBe(false)
        }

        yield* TestClock.adjust('30 minutes')
        yield* relay.read(store)

        expect(yield* relay.stalledFor(20 * 60_000)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('stops reading while too much is unsent, still sees progress, and picks up where it stopped', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const sent: TranscriptAppendEntry[] = []
        let refusing = true

        const relay = transcriptRelay({
          harness: 'opencode',
          send: entries =>
            refusing
              ? Effect.fail(new SocketClosed({ message: 'socket closed' }))
              : Effect.sync(() => void sent.push(...entries))
        })

        const messages = 120

        for (let index = 0; index < messages; index++)
          wrote(`msg_${index}`, index + 1, { ...closedAt, content: [{ type: 'text', text: 'x'.repeat(190_000) }] })

        yield* relay.read(store)
        wrote('msg_more', messages + 1, { ...closedAt, content: [{ type: 'text', text: 'more' }] })
        yield* TestClock.adjust('15 minutes')
        yield* relay.read(store)
        yield* TestClock.adjust('15 minutes')

        expect(yield* relay.stalledFor(20 * 60_000)).toBe(false)

        refusing = false
        yield* relay.read(store)
        yield* relay.read(store)

        expect(sent.map(({ sequence }) => sequence)).toEqual(
          Array.from({ length: messages + 1 }, (_, index) => index + 1)
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('passes over a message too long to read, and says so once', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const sent: TranscriptAppendEntry[] = []
        const warnings: unknown[] = []
        const relay = relayFor(sent)
        const huge = { ...closedAt, content: [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }] }

        wrote('msg_1', 5, huge)
        wrote('msg_2', 6, huge)
        wrote('msg_3', 7, { ...closedAt, content: [{ type: 'text', text: 'after' }] })
        yield* relay
          .read(store)
          .pipe(
            Effect.provide(
              Logger.layer([Logger.make(({ message }) => void warnings.push(message))], { mergeWithExisting: false })
            )
          )

        expect(sent.map(({ event }) => (event.kind === 'message' ? event.text : ''))).toEqual(['after'])
        expect(warnings.flat().filter(warning => warning === 'runner_transcript_line_passed_over')).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.effect('reads an opencode session from its database: each call once it runs, the rest once settled', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const database = `${yield* fs.makeTempDirectoryScoped()}/opencode.db`
      const sent: TranscriptAppendEntry[] = []
      const db = new DatabaseSync(database)
      db.exec(
        'create table message (id text primary key, session_id text, time_created integer, data text);' +
          'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
      )
      const said = db.prepare('insert into message values (?, ?, ?, ?)')
      const part = db.prepare(partWrite)
      const store = { kind: 'opencode', database, sessionId: 'ses_1' } as const

      const relay = transcriptRelay({
        harness: 'opencode',
        send: entries => Effect.sync(() => void sent.push(...entries))
      })

      said.run('msg_1', 'ses_1', 1, encodeJsonStringSync({ role: 'user' }))
      said.run('msg_2', 'ses_1', 2, encodeJsonStringSync({ role: 'assistant' }))
      said.run('msg_other', 'ses_2', 2, encodeJsonStringSync({ role: 'assistant' }))
      part.run('prt_1', 'msg_1', 'ses_1', 1, encodeJsonStringSync({ type: 'text', text: 'the brief' }))
      part.run('prt_2', 'msg_2', 'ses_1', 2, encodeJsonStringSync({ type: 'reasoning', text: 'hidden' }))
      part.run(
        'prt_3',
        'msg_2',
        'ses_1',
        3,
        encodeJsonStringSync({ type: 'text', text: 'Asking', time: { start: 3, end: 4 } })
      )
      part.run(
        'prt_4',
        'msg_2',
        'ses_1',
        4,
        encodeJsonStringSync({ type: 'text', text: 'Still typ', time: { start: 4 } })
      )
      part.run(
        'prt_5',
        'msg_2',
        'ses_1',
        5,
        encodeJsonStringSync({
          type: 'tool',
          tool: 'kitman_ask',
          callID: 'call_1',
          state: { status: 'running', input: { prompt: 'Which branch?' } }
        })
      )
      part.run(
        'prt_6',
        'msg_2',
        'ses_1',
        6,
        encodeJsonStringSync({
          type: 'tool',
          tool: 'read',
          callID: 'call_2',
          state: { status: 'completed', input: { filePath: 'src/a.ts' }, output: 'export const a = 1' }
        })
      )
      part.run(
        'prt_7',
        'msg_other',
        'ses_2',
        7,
        encodeJsonStringSync({ type: 'text', text: 'Another session', time: { start: 7, end: 7 } })
      )

      part.run(
        'prt_9',
        'msg_2',
        'ses_1',
        9,
        encodeJsonStringSync({
          type: 'tool',
          tool: 'bash',
          callID: 'call_4',
          state: { status: 'pending', input: {}, raw: '' }
        })
      )

      yield* relay.read(store)

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'message', role: 'assistant', text: 'Asking' },
        { kind: 'tool_call', callId: 'call_1', name: 'kitman_ask', arguments: { prompt: 'Which branch?' } },
        { kind: 'question', text: 'Which branch?' },
        { kind: 'tool_call', callId: 'call_2', name: 'read', arguments: { filePath: 'src/a.ts' } },
        { kind: 'file', path: 'src/a.ts', change: 'read' },
        { kind: 'tool_result', callId: 'call_2', output: 'export const a = 1' }
      ])

      part.run(
        'prt_4',
        'msg_2',
        'ses_1',
        4,
        encodeJsonStringSync({ type: 'text', text: 'Still typing', time: { start: 4, end: 8 } })
      )
      part.run(
        'prt_5',
        'msg_2',
        'ses_1',
        5,
        encodeJsonStringSync({
          type: 'tool',
          tool: 'kitman_ask',
          callID: 'call_1',
          state: { status: 'completed', input: { prompt: 'Which branch?' }, output: 'main' }
        })
      )
      part.run(
        'prt_8',
        'msg_2',
        'ses_1',
        8,
        encodeJsonStringSync({
          type: 'tool',
          tool: 'apply_patch',
          callID: 'call_3',
          state: {
            status: 'error',
            input: { patchText: '*** Begin Patch\n*** Update File: src/b.ts\n@@\n-a\n+b\n*** End Patch' },
            error: 'Patch failed'
          }
        })
      )
      db.close()

      yield* relay.read(store)
      yield* relay.read(store)

      expect(sent.slice(6).map(entry => entry.event)).toEqual([
        { kind: 'message', role: 'assistant', text: 'Still typing' },
        { kind: 'tool_result', callId: 'call_1', output: 'main' },
        { kind: 'answer', callId: 'call_1', text: 'main' },
        {
          kind: 'tool_call',
          callId: 'call_3',
          name: 'apply_patch',
          arguments: { patchText: '*** Begin Patch\n*** Update File: src/b.ts\n@@\n-a\n+b\n*** End Patch' }
        },
        { kind: 'file', path: 'src/b.ts', change: 'changed' },
        { kind: 'tool_result', callId: 'call_3', output: 'Patch failed', isError: true }
      ])
      expect(sent.map(entry => entry.sequence)).toEqual(sent.map((_, index) => index + 1))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('Claude Code out of quota', () => {
  const apiError = (text: string, fields: Record<string, JsonValue>) => ({
    type: 'assistant',
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
    isApiErrorMessage: true,
    ...fields
  })

  it('reads the usage limit and its reset from the error line', () => {
    expect(
      claudeOutOfQuota(
        apiError('You’ve hit your 5-hour limit · resets 4pm', {
          error: 'rate_limit',
          apiError: 'usage_limit_reached',
          apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1_794_668_400 } }
        })
      )
    ).toEqual({ summary: 'You’ve hit your 5-hour limit · resets 4pm', until: '2026-11-14T15:00:00.000Z' })
  })

  it('leaves the reset to Kitman when the line gives none', () => {
    expect(
      claudeOutOfQuota(apiError('You’ve hit your limit', { error: 'rate_limit', apiError: 'usage_limit_reached' }))
    ).toEqual({ summary: 'You’ve hit your limit' })
  })

  it('reads the reset an older Claude Code put in the text', () => {
    expect(claudeOutOfQuota(apiError('Claude AI usage limit reached|1794668400', {}))).toEqual({
      summary: 'Claude AI usage limit reached',
      until: '2026-11-14T15:00:00.000Z'
    })
  })

  it('passes over other API errors and ordinary messages', () => {
    expect(claudeOutOfQuota(apiError('API Error: Rate limit reached', { error: 'rate_limit' }))).toBeUndefined()
    expect(claudeOutOfQuota(claude.said('You’ve hit your limit'))).toBeUndefined()
  })

  it('reads a login the API refused, such as a token another session’s refresh revoked', () => {
    expect(
      claudeLoginLost(apiError('OAuth token revoked · Please run /login', { error: 'authentication_failed' }))
    ).toBe('OAuth token revoked · Please run /login')
    expect(claudeLoginLost(apiError('You’ve hit your limit', { error: 'rate_limit' }))).toBeUndefined()
    expect(claudeLoginLost(claude.said('OAuth token revoked · Please run /login'))).toBeUndefined()
  })
})

describe('Pi refused by its provider', () => {
  const failedReply = (errorMessage: string) => ({
    type: 'message',
    message: {
      role: 'assistant',
      content: [],
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      stopReason: 'error',
      errorMessage
    }
  })

  it('reads a usage limit or spent quota', () => {
    expect(piProviderRefusal(failedReply('Codex error: The usage limit has been reached'))).toEqual({
      summary: 'Codex error: The usage limit has been reached',
      kind: 'out_of_quota'
    })
    expect(piProviderRefusal(failedReply('429 You exceeded your current quota'))?.kind).toBe('out_of_quota')
  })

  it('reads ChatGPT’s plan limit as out of quota with no reset', () => {
    expect(
      piProviderRefusal(failedReply('You have hit your ChatGPT usage limit (prolite plan). Try again in ~5 min.'))
    ).toEqual({
      summary: 'You have hit your ChatGPT usage limit (prolite plan). Try again in ~5 min.',
      kind: 'out_of_quota'
    })
  })

  it('passes over errors that are not the usage limit', () => {
    for (const said of [
      'Your input exceeds the context window of this model. Please adjust your input and try again.',
      'WebSocket closed before the response completed (code 1006)',
      'Request timed out.',
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      '502 Bad Gateway',
      '503 Service Unavailable',
      'Model not found: gpt-6.2-sol'
    ])
      expect([said, piProviderRefusal(failedReply(said))]).toEqual([said, undefined])
  })

  it('reads a refused login', () => {
    expect(piProviderRefusal(failedReply('401 Unauthorized: invalid x-api-key'))?.kind).toBe('login_refused')
    expect(piProviderRefusal(failedReply('Your OAuth token has expired'))?.kind).toBe('login_refused')
    expect(piProviderRefusal(failedReply('API key not valid. Please pass a valid API key.'))?.kind).toBe(
      'login_refused'
    )
  })

  it('reads a per-minute quota as a rate limit Pi retries by itself', () => {
    const said =
      '429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric GenerateContent requests per minute. Please retry in 35 seconds.'

    expect(piProviderRefusal(failedReply(said))).toEqual({ summary: said, kind: 'rate_limited', retried: true })
    expect(piProviderRefusal(failedReply('429 Please retry in 2.5s'))?.kind).toBe('rate_limited')
  })

  it('reads a rate limit as one Pi retries by itself', () => {
    expect(piProviderRefusal(failedReply('429 Too Many Requests'))).toEqual({
      summary: '429 Too Many Requests',
      kind: 'rate_limited',
      retried: true
    })
  })

  it('passes over other errors, failed tools and ordinary replies', () => {
    expect(piProviderRefusal(failedReply('500 Internal Server Error'))).toBeUndefined()
    expect(piProviderRefusal(failedReply('prompt is too long: 210000 tokens'))).toBeUndefined()
    expect(
      piProviderRefusal({
        type: 'message',
        message: { role: 'toolResult', toolCallId: 'c1', content: 'usage limit', isError: true }
      })
    ).toBeUndefined()
    expect(
      piProviderRefusal({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'The usage limit has been reached' }] }
      })
    ).toBeUndefined()
  })
})

/** A relay reading a session file of `harness`. */
const fileRelay = (harness: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
    const path = `${configDir}/session.jsonl`
    const relay = transcriptRelay({ harness, send: () => Effect.void })
    yield* fs.writeFileString(path, '')

    return {
      relay,
      wrote: (...values: JsonValue[]) =>
        Effect.andThen(appended(fs, path, lines(...values)), relay.read({ kind: 'file', path, confinedTo: configDir }))
    }
  })

describe('Pi refused by its provider, in its session', () => {
  const reply = (fields: Record<string, JsonValue>) => ({
    type: 'message',
    message: { role: 'assistant', content: [], ...fields }
  })

  it.effect('keeps a refusal only until Pi replies again', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('pi')

      yield* wrote(reply({ stopReason: 'error', errorMessage: '429 Too Many Requests' }))
      expect((yield* relay.refusal)?.kind).toBe('rate_limited')

      yield* wrote(reply({ stopReason: 'stop', content: [{ type: 'text', text: 'Retried' }] }))
      expect(yield* relay.refusal).toBeUndefined()

      yield* wrote(reply({ stopReason: 'error', errorMessage: 'Codex error: The usage limit has been reached' }))
      expect(yield* relay.refusal).toEqual({
        summary: 'Codex error: The usage limit has been reached',
        kind: 'out_of_quota'
      })

      yield* wrote(reply({ stopReason: 'stop', content: [{ type: 'text', text: 'Later' }] }))
      expect(yield* relay.refusal).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('Claude Code refused by its provider', () => {
  const apiError = (text: string, fields: Record<string, JsonValue>) => ({
    type: 'assistant',
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
    isApiErrorMessage: true,
    ...fields
  })

  it('reads a usage limit, with its reset', () => {
    expect(
      claudeProviderRefusal(
        apiError('You’ve hit your limit', {
          error: 'rate_limit',
          apiError: 'usage_limit_reached',
          apiErrorParams: { rate_limit_info: { resetsAt: 1_794_668_400 } }
        })
      )
    ).toEqual({ summary: 'You’ve hit your limit', kind: 'out_of_quota', until: '2026-11-14T15:00:00.000Z' })
  })

  it('reads the weekly limit seen on 2026-11-07 as out of quota with no reset', () => {
    expect(
      claudeProviderRefusal(
        apiError('You’ve hit your weekly limit · resets 5pm (Europe/Copenhagen)', { error: 'rate_limit' })
      )
    ).toEqual({ summary: 'You’ve hit your weekly limit · resets 5pm (Europe/Copenhagen)', kind: 'out_of_quota' })
  })

  it('reads a billing error as out of quota with no reset (written by hand: no real sample)', () => {
    expect(claudeProviderRefusal(apiError('Credit balance is too low', { error: 'billing_error' }))).toEqual({
      summary: 'Credit balance is too low',
      kind: 'out_of_quota'
    })
  })

  it('passes over a lost login, other API errors and ordinary messages', () => {
    expect(claudeProviderRefusal(apiError('OAuth token revoked', { error: 'authentication_failed' }))).toBeUndefined()
    expect(claudeProviderRefusal(apiError('API Error: 500', { error: 'server_error' }))).toBeUndefined()
    expect(claudeProviderRefusal(claude.said('API Error: Rate limit reached'))).toBeUndefined()
  })
})

describe('Claude Code refused by its provider, in its session', () => {
  const limit = {
    type: 'assistant',
    message: {
      model: '<synthetic>',
      role: 'assistant',
      content: [{ type: 'text', text: 'You’ve hit your weekly limit · resets 5pm (Europe/Copenhagen)' }]
    },
    error: 'rate_limit',
    isApiErrorMessage: true
  }

  it.effect('holds the usage limit until the model answers again', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('claude')

      yield* wrote(limit)
      expect((yield* relay.refusal)?.kind).toBe('out_of_quota')

      yield* wrote(claude.said('Carrying on.'))
      expect(yield* relay.refusal).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('passes over a usage limit in the lines an earlier attempt restored', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const path = `${configDir}/session.jsonl`
      yield* fs.writeFileString(path, lines(claude.said('Working on it.'), limit))
      const relay = transcriptRelay({ harness: 'claude', send: () => Effect.void, skipLines: 2 })

      yield* relay.read({ kind: 'file', path, confinedTo: configDir })
      expect(yield* relay.refusal).toBeUndefined()

      yield* Effect.andThen(appended(fs, path, lines(limit)), relay.read({ kind: 'file', path, confinedTo: configDir }))
      expect((yield* relay.refusal)?.kind).toBe('out_of_quota')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('a message Claude Code is sent while a tool runs', () => {
  it.effect('leaves the result of that tool in the Transcript once, though the session repeats it for the model', () =>
    Effect.gen(function* () {
      const { fs, path, sent, relay, source } = yield* relayedSession
      const result = claude.result('edit-1', 'done')

      const repeated = {
        type: 'api-request-blob',
        message: {
          role: 'user',
          content: [...result.message.content, { type: 'text', text: 'The user sent a new message: keep the names' }]
        }
      }

      yield* appended(fs, path, lines(claude.edited('edit-1', 'a.ts'), result, repeated))
      yield* relay.read(source)
      yield* relay.flush

      expect(sent.map(({ event }) => event.kind)).toEqual(['tool_call', 'file', 'tool_result'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('a Transcript another process of the Runner goes on with', () => {
  const steer = (text: string) => ({ kind: 'steer', messageId: text, text }) as const
  const refused = { kind: 'secret_refused', host: 'evil.example.com', reason: 'Not allowed there.' } as const

  /** A session half of which an earlier attempt relayed, and what a Runner that then died sent and noted of the rest. */
  const interrupted = Effect.gen(function* () {
    const { fs, path, sent, source } = yield* relayedSession
    const journal = transcriptJournal(`${source.confinedTo}/notes/journal.json`)
    const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    yield* fs.writeFileString(path, lines(claude.said('earlier 1'), claude.said('earlier 2')))

    const relay = transcriptRelay({
      harness: 'claude',
      send: entries => Effect.sync(() => void sent.push(...entries)),
      skipLines: 2,
      sequence: 3,
      startedAt: 1_000,
      noted: noted => Effect.provide(journal.write(noted), files)
    })

    yield* relay.record([{ kind: 'lifecycle', state: 'started' }])
    yield* appended(fs, path, lines(claude.edited('edit-1', 'a.ts'), claude.result('edit-1', 'done')))
    yield* relay.read(source)
    yield* relay.record([steer('look at b.ts')])
    yield* relay.recordOnce(refused)
    yield* appended(fs, path, lines(claude.said('looking')))
    yield* relay.read(source)

    return { fs, path, sent, source, journal }
  })

  it.effect('has each entry once under its own number, wherever Kitman stopped taking them', () =>
    Effect.gen(function* () {
      const { fs, path, sent, source, journal } = yield* interrupted
      yield* appended(fs, path, lines(claude.said('while nobody watched')))
      const last = sent.at(-1)?.sequence ?? 0
      expect(sent.map(({ sequence }) => sequence)).toEqual(Array.from({ length: last - 3 }, (_, index) => index + 4))

      for (let taken = 3; taken <= last; taken += 1) {
        const again: TranscriptAppendEntry[] = []
        const continues = yield* journal.read

        const relay = transcriptRelay({
          harness: 'claude',
          send: entries => Effect.sync(() => void again.push(...entries)),
          sequence: taken,
          ...(continues === undefined ? undefined : { continues })
        })

        yield* relay.read(source)
        yield* relay.recordOnce(refused)
        yield* relay.record([steer('and now c.ts')])
        yield* relay.flush

        expect([...sent.filter(({ sequence }) => sequence <= taken), ...again]).toEqual([
          ...sent,
          { sequence: last + 1, event: { kind: 'message', role: 'assistant', text: 'while nobody watched' } },
          { sequence: last + 2, event: steer('and now c.ts') }
        ])
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is noted anew, so that a third process goes on from it as well', () =>
    Effect.gen(function* () {
      const { fs, path, sent, source, journal } = yield* interrupted
      const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
      const taken = 6

      const goesOn = (entries: TranscriptAppendEntry[], sequence: number) =>
        Effect.map(journal.read, continues =>
          transcriptRelay({
            harness: 'claude',
            send: batch => Effect.sync(() => void entries.push(...batch)),
            sequence,
            noted: noted => Effect.provide(journal.write(noted), files),
            ...(continues === undefined ? undefined : { continues })
          })
        )

      const second: TranscriptAppendEntry[] = []
      const relay = yield* goesOn(second, taken)
      yield* relay.read(source)
      yield* relay.record([steer('and now c.ts')])
      yield* relay.flush
      const last = second.at(-1)?.sequence ?? 0
      yield* appended(fs, path, lines(claude.said('at c.ts')))

      const third: TranscriptAppendEntry[] = []
      yield* (yield* goesOn(third, last)).read(source)

      expect(third).toEqual([{ sequence: last + 1, event: { kind: 'message', role: 'assistant', text: 'at c.ts' } }])
      expect([...sent.filter(({ sequence }) => sequence <= taken), ...second].slice(0, sent.length)).toEqual(sent)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('has no journal to go on from when that cannot be read, or was removed', () =>
    Effect.gen(function* () {
      const { fs, source, journal } = yield* interrupted
      expect(yield* journal.read).toMatchObject({ skipLines: 2, from: 3, startedAt: 1_000 })
      yield* journal.remove
      expect(yield* journal.read).toBeUndefined()
      yield* fs.writeFileString(`${source.confinedTo}/notes/journal.json`, '{"skipLines":')
      expect(yield* journal.read).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('Codex refused by its provider', () => {
  /** Codex 0.167's last line of a turn that ended on an error. */
  const ended = (message: string, codexErrorInfo: JsonValue) => ({
    timestamp: '2026-11-09T17:58:27.000Z',
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: 'turn_1',
      last_agent_message: null,
      error: { message, codex_error_info: codexErrorInfo }
    }
  })

  it('reads a usage limit or spent quota', () => {
    expect(codexProviderRefusal(ended('You’ve hit your usage limit.', 'usage_limit_exceeded'))).toEqual({
      summary: 'You’ve hit your usage limit.',
      kind: 'out_of_quota'
    })
    expect(codexProviderRefusal(ended('Spend limit', 'organization_spend_limit_exceeded'))?.kind).toBe('out_of_quota')
  })

  it('reads a refused login', () => {
    expect(
      codexProviderRefusal(
        ended('unexpected status 401 Unauthorized: Incorrect API key provided', {
          http_connection_failed: { http_status_code: 401 }
        })
      )?.kind
    ).toBe('login_refused')
    expect(codexProviderRefusal(ended('Sign in again', 'unauthorized'))?.kind).toBe('login_refused')
  })

  it('reads a reused, revoked or expired ChatGPT refresh token as login loss and refusal', () => {
    const cases = [
      'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
      'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
      'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
      'token refresh failed: refresh_token_reused',
      'token refresh failed: refresh_token_invalidated',
      'token refresh failed: refresh_token_expired'
    ]

    for (const message of cases) {
      expect(codexLoginLost(ended(message, 'invalid_grant'))).toBe(message)
      expect(codexProviderRefusal(ended(message, 'invalid_grant'))).toEqual({ summary: message, kind: 'login_refused' })
    }

    expect(codexLoginLost(ended('context window exceeded', 'context_window_exceeded'))).toBeUndefined()
  })

  it('reads the rate limit Codex stopped retrying', () => {
    expect(
      codexProviderRefusal(
        ended('exceeded retry limit, last status: 429 Too Many Requests', {
          response_too_many_failed_attempts: { http_status_code: 429 }
        })
      )
    ).toEqual({ summary: 'exceeded retry limit, last status: 429 Too Many Requests', kind: 'rate_limited' })
  })

  it('passes over other errors and turns that ended well', () => {
    expect(codexProviderRefusal(ended('context window exceeded', 'context_window_exceeded'))).toBeUndefined()
    expect(
      codexProviderRefusal(ended('stream disconnected', { http_connection_failed: { http_status_code: 500 } }))
    ).toBeUndefined()
    expect(
      codexProviderRefusal({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Done' } })
    ).toBeUndefined()
    expect(
      codexProviderRefusal({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'usage_limit_exceeded' }]
        }
      })
    ).toBeUndefined()
  })

  /** Codex 0.167's `token_count` line, trimmed: what its windows showed of the account's limits. */
  const counted = (limitId: string, primary: JsonValue, secondary: JsonValue) => ({
    timestamp: '2026-11-03T16:41:02.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: null,
      rate_limits: { limit_id: limitId, limit_name: null, primary, secondary, credits: null, plan_type: 'plus' }
    }
  })

  const window = (usedPercent: number, resetsAt: number, windowMinutes: number) => ({
    used_percent: usedPercent,
    window_minutes: windowMinutes,
    resets_at: resetsAt
  })

  it.effect('reads its real usage limit as held until the full window resets, past the premium line after it', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('codex')

      yield* wrote(
        counted('codex', window(100, 1_793_741_755, 300), window(42, 1_794_100_000, 10_080)),
        counted('premium', null, null),
        ended('You’ve hit your usage limit. Upgrade to Pro or try again at 9:35 PM.', 'usage_limit_exceeded')
      )

      expect(yield* relay.refusal).toEqual({
        summary: 'You’ve hit your usage limit. Upgrade to Pro or try again at 9:35 PM.',
        kind: 'out_of_quota',
        until: '2026-11-03T21:35:55.000Z'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads the later reset of two full windows, and none when no window is full', () =>
    Effect.gen(function* () {
      const both = yield* fileRelay('codex')

      yield* both.wrote(
        counted('codex', window(100, 1_794_100_000, 300), window(100, 1_793_741_755, 10_080)),
        ended('You’ve hit your usage limit.', 'usage_limit_exceeded')
      )
      expect((yield* both.relay.refusal)?.until).toBe('2026-11-08T01:06:40.000Z')

      const neither = yield* fileRelay('codex')

      yield* neither.wrote(
        counted('codex', window(80, 1_793_741_755, 300), window(42, 1_794_100_000, 10_080)),
        ended('You’ve hit your usage limit.', 'usage_limit_exceeded')
      )
      expect(yield* neither.relay.refusal).toEqual({ summary: 'You’ve hit your usage limit.', kind: 'out_of_quota' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('reads an error payload with its usage limit as out of quota (written by hand: no real sample)', () => {
    expect(
      codexProviderRefusal({
        type: 'event_msg',
        payload: { type: 'error', message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' }
      })
    ).toEqual({ summary: 'You’ve hit your usage limit.', kind: 'out_of_quota' })
  })

  it.effect('holds the refusal the session ended a turn on, until the model answers again', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('codex')

      yield* wrote({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_1' } })
      expect(yield* relay.refusal).toBeUndefined()

      yield* wrote(ended('You’ve hit your usage limit.', 'usage_limit_exceeded'))
      expect((yield* relay.refusal)?.kind).toBe('out_of_quota')

      yield* wrote({
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Carrying on.' }] }
      })
      expect(yield* relay.refusal).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('Harness usage readings', () => {
  const codexCounted = (primary: JsonValue, secondary: JsonValue, extra: Record<string, JsonValue> = {}) => ({
    timestamp: '2026-11-03T16:41:02.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: null,
      rate_limits: {
        limit_id: 'codex',
        limit_name: 'secret-plan-label',
        primary,
        secondary,
        credits: { balance: '999.99', has_credits: true },
        plan_type: 'pro',
        ...extra
      }
    }
  })

  it.effect('reads both windows from a recorded Codex session and ignores trailing null windows', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('codex')

      yield* wrote(
        codexCounted(
          { used_percent: 62.5, window_minutes: 300, resets_at: 1_793_741_755 },
          { used_percent: 18, window_minutes: 10_080, resets_at: 1_794_100_000 }
        ),
        codexCounted(null, null, { limit_id: 'premium' })
      )

      expect(yield* relay.usage).toEqual({
        readAt: '2026-11-03T16:41:02.000Z',
        windows: [
          { usedPercent: 62.5, windowMinutes: 300, resetsAt: '2026-11-03T21:35:55.000Z' },
          { usedPercent: 18, windowMinutes: 10_080, resetsAt: '2026-11-08T01:06:40.000Z' }
        ]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads both windows from a recorded Claude Code status line input via the config dir script', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-claude-usage-' })
      const scriptPath = `${configDir}/${claudeStatusLineScriptName}`
      const rateLimitsPath = `${configDir}/${claudeRateLimitsFileName}`
      yield* fs.writeFileString(scriptPath, claudeStatusLineScript)

      const recordedInput = {
        session_id: 'sess-should-not-leave',
        transcript_path: '/home/owner/.claude/projects/secret.jsonl',
        cwd: '/home/owner/private-repo',
        model: { id: 'claude-sonnet-4-6', display_name: 'Sonnet' },
        cost: { total_cost_usd: 1.23 },
        access_token: 'sk-ant-oat01-never-send',
        rate_limits: {
          five_hour: { used_percentage: 23.5, resets_at: 1_793_741_755 },
          seven_day: { used_percentage: 41.2, resets_at: 1_794_100_000 }
        }
      }

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const proc = yield* spawner.spawn(
        ChildProcess.make('sh', [scriptPath], {
          stdin: Stream.make(new TextEncoder().encode(encodeJsonStringSync(recordedInput)))
        })
      )

      expect(yield* proc.exitCode).toBe(0)

      const reading = yield* readClaudeStatusLineUsage(rateLimitsPath)

      expect(reading).toBeDefined()
      expect(reading?.windows).toEqual([
        { usedPercent: 23.5, windowMinutes: 300, resetsAt: '2026-11-03T21:35:55.000Z' },
        { usedPercent: 41.2, windowMinutes: 10_080, resetsAt: '2026-11-08T01:06:40.000Z' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('sends nothing but shares, windows and times for both Codex and Claude Code', () => {
    const codexReading = codexUsageReading(
      {
        limit_id: 'codex',
        plan_type: 'pro',
        credits: { balance: '42.00' },
        account_email: 'owner@example.com',
        primary: { used_percent: 55, window_minutes: 300, resets_at: 1_793_741_755, extra: 'drop-me' },
        secondary: { used_percent: 12, window_minutes: 10_080, resets_at: 1_794_100_000 }
      },
      Date.parse('2026-11-03T16:41:02.000Z')
    )

    const claudeReading = claudeStatusLineUsage(
      {
        session_id: 'sess-secret',
        account: { email: 'owner@example.com', org: 'private-org' },
        oauth_token: 'sk-ant-oat01-secret',
        cwd: '/tmp/secret',
        cost: { total_cost_usd: 9.99 },
        rate_limits: {
          five_hour: { used_percentage: 80, resets_at: 1_793_741_755, plan: 'max' },
          seven_day: { used_percentage: 30, resets_at: 1_794_100_000 }
        }
      },
      Date.parse('2026-11-03T16:41:02.000Z')
    )

    for (const reading of [codexReading, claudeReading]) {
      expect(reading).toBeDefined()

      if (reading === undefined) throw new Error('expected usage reading')
      expect(Object.keys(reading).toSorted()).toEqual(['readAt', 'windows'])

      for (const entry of reading.windows) {
        expect(Object.keys(entry).toSorted()).toEqual(['resetsAt', 'usedPercent', 'windowMinutes'])
      }

      const serialized = encodeUnknownJsonStringSync(reading)
      expect(serialized).not.toContain('owner@example.com')
      expect(serialized).not.toContain('secret')
      expect(serialized).not.toContain('plan')
      expect(serialized).not.toContain('credits')
      expect(serialized).not.toContain('cost')
      expect(serialized).not.toContain('session_id')
    }
  })

  it('enables the Claude status line helper for subscriptions only, not API keys', () => {
    expect(usesClaudeSubscription({ wayIn: 'subscription' })).toBe(true)
    expect(usesClaudeSubscription({ secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'ref' } })).toBe(true)
    expect(usesClaudeSubscription({ wayIn: 'api_key' })).toBe(false)
    expect(usesClaudeSubscription({ secrets: { ANTHROPIC_API_KEY: 'ref' } })).toBe(false)
    expect(usesClaudeSubscription({})).toBe(false)
  })

  it('merges statusLine into JSON object --settings and preserves non-JSON-object --settings', () => {
    const baseLaunch = {
      command: 'claude',
      binary: 'claude',
      env: {},
      files: []
    }

    const objectLaunch = { ...baseLaunch, args: ['--settings', '{"model":"sonnet"}'] }

    const updated = withClaudeStatusLine(objectLaunch, '/tmp/cfg')
    expect(JSON.parse(updated.args[1] ?? '{}')).toEqual({
      model: 'sonnet',
      statusLine: { type: 'command', command: "sh '/tmp/cfg/.kitman-statusline.sh'" }
    })
    expect(updated.files).toHaveLength(1)

    const filePathLaunch = { ...baseLaunch, args: ['--settings', '/etc/claude/settings.json'] }

    expect(withClaudeStatusLine(filePathLaunch, '/tmp/cfg')).toBe(filePathLaunch)

    const arrayLaunch = { ...baseLaunch, args: ['--settings', '[1,2]'] }

    expect(withClaudeStatusLine(arrayLaunch, '/tmp/cfg')).toBe(arrayLaunch)
  })
})

describe('OpenCode refused by its provider', () => {
  it('reads what OpenCode 2.2 ended a message with', () => {
    expect(
      opencodeProviderRefusal({
        type: 'provider.quota',
        message: 'You exceeded your current quota, please check your plan and billing details.',
        status: 429
      })
    ).toEqual({
      summary: 'You exceeded your current quota, please check your plan and billing details.',
      kind: 'out_of_quota'
    })
    expect(opencodeProviderRefusal({ type: 'provider.go-limit', message: 'Limit reached' })?.kind).toBe('out_of_quota')
    expect(
      opencodeProviderRefusal({ type: 'provider.auth', message: 'Incorrect API key provided', status: 401 })?.kind
    ).toBe('login_refused')
    expect(opencodeProviderRefusal({ type: 'provider.rate-limit', message: 'Rate limit reached' })?.kind).toBe(
      'rate_limited'
    )
  })

  it('reads what an earlier OpenCode ended a message with', () => {
    expect(
      opencodeProviderRefusal({ name: 'ProviderAuthError', data: { providerID: 'openai', message: 'No key' } })
    ).toEqual({ summary: 'No key', kind: 'login_refused' })
    expect(
      opencodeProviderRefusal({
        name: 'APIError',
        data: { message: 'Too Many Requests', statusCode: 429, responseBody: '{"code":"insufficient_quota"}' }
      })?.kind
    ).toBe('out_of_quota')
    expect(
      opencodeProviderRefusal({ name: 'APIError', data: { message: 'Too Many Requests', statusCode: 429 } })?.kind
    ).toBe('rate_limited')
  })

  it('passes over other errors', () => {
    expect(opencodeProviderRefusal({ type: 'provider.internal', message: 'Server error', status: 500 })).toBeUndefined()
    expect(opencodeProviderRefusal({ type: 'tool.execution', message: 'quota' })).toBeUndefined()
    expect(opencodeProviderRefusal({ name: 'MessageAbortedError', data: { message: 'Aborted' } })).toBeUndefined()
    expect(opencodeProviderRefusal(null)).toBeUndefined()
  })

  describe('on the Google AI Ultra plan, as OpenCode 2.6.7 writes it', () => {
    const completed = Date.parse('2026-12-20T10:00:00.000Z')

    const spent = (reset: string) =>
      `You've reached your monthly Google AI Ultra allowance in third-party apps.${reset} Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset. Learn more: https://ai.dev/connect`

    const quota = (message: string) => ({ type: 'provider.quota', message, status: 402 })
    const limited = { type: 'provider.rate-limit', message: 'Google is limiting requests right now. Retrying shortly.' }
    const unreachable = "Couldn't reach Google. Check your connection and try again."
    const expired = 'Your Google AI Ultra plan sign-in expired. Run /connect to sign in with Google again.'

    it.each([
      ['days and hours', ' It resets in 3d 4h.', '2026-12-23T14:00:00.000Z'],
      ['hours and minutes', ' It resets in 2h 5m.', '2026-12-20T12:05:00.000Z'],
      ['minutes', ' It resets in 45m.', '2026-12-20T10:45:00.000Z']
    ])('counts a spent allowance’s reset in %s from when the message was completed', (_, reset, until) => {
      expect(opencodeProviderRefusal(quota(spent(reset)), completed)).toEqual({
        summary: spent(reset),
        kind: 'out_of_quota',
        until
      })
    })

    it.each([
      ['no reset', spent(''), completed],
      ['a reset it cannot parse', spent(' It resets in a while.'), completed],
      ['a reset past any date', spent(` It resets in ${'9'.repeat(20)}d 0h.`), completed],
      ['no completion time', spent(' It resets in 3d 4h.'), undefined]
    ])('reads a spent allowance with %s as out of quota with no reset', (_, message, at) => {
      expect(opencodeProviderRefusal(quota(message), at)).toEqual({ summary: message, kind: 'out_of_quota' })
    })

    it('reads a rate limit with its retry time, where it has one', () => {
      expect(opencodeProviderRefusal({ ...limited, status: 429, retryAfterMs: 240_000 }, completed)).toEqual({
        summary: limited.message,
        kind: 'rate_limited',
        until: '2026-12-20T10:04:00.000Z'
      })

      for (const error of [
        limited,
        ...[0, '240000', Number.MAX_SAFE_INTEGER].map(ms => ({ ...limited, retryAfterMs: ms }))
      ])
        expect(opencodeProviderRefusal(error, completed)).toEqual({ summary: limited.message, kind: 'rate_limited' })
    })

    it.each([
      { type: 'provider.auth', message: expired },
      { type: 'provider.auth', message: 'Invalid credentials', status: 401 },
      quota(
        "Your Google account doesn't have an eligible Google AI Ultra plan. Upgrade to Google AI Ultra at https://ai.dev/ultra or use a Gemini API key."
      ),
      quota(
        "This model or feature isn't available on the Google AI Ultra plan. Switch to another Gemini model or use a Gemini API key."
      ),
      quota(
        "Gemini API access isn't available in your region. See https://ai.google.dev/gemini-api/docs/available-regions."
      )
    ])('reads what waiting does not fix as a refused login, in OpenCode’s words: $message', error => {
      expect(opencodeProviderRefusal(error, completed)).toEqual({ summary: error.message, kind: 'login_refused' })
    })

    it.each([unreachable, 'Could not reach Google', 'Google sign-in failed: HTTP 503'])(
      'holds nothing when the sign-in could not be checked: %s',
      message => {
        expect(opencodeProviderRefusal({ type: 'provider.auth', message }, completed)).toBeUndefined()
      }
    )

    const failed = (error: JsonValue) => ({ time: { created: completed }, outcome: 'failed', error })

    it.effect('holds a sign-in that failed before the reply began, which only the session’s idle message records', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const relay = transcriptRelay({ harness: 'opencode', send: () => Effect.void })

        wrote('msg_1', 1, { ...closedAt, content: [{ type: 'text', text: 'hello' }] })
        wrote('msg_2', 2, failed({ type: 'provider.auth', message: unreachable }), 'idle')
        yield* relay.read(store)
        expect(yield* relay.refusal).toBeUndefined()

        wrote('msg_3', 3, failed({ type: 'provider.auth', message: expired }), 'idle')
        yield* relay.read(store)
        expect(yield* relay.refusal).toEqual({ summary: expired, kind: 'login_refused' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('holds nothing for an error the session went on past', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session()
        const relay = transcriptRelay({ harness: 'opencode', send: () => Effect.void })

        wrote('msg_1', 1, failed({ type: 'provider.auth', message: expired }), 'idle')
        wrote('msg_2', 2, { ...closedAt, content: [{ type: 'text', text: 'hello' }] })
        wrote('msg_3', 3, { time: { created: completed }, outcome: 'succeeded' }, 'idle')
        yield* relay.read(store)
        expect(yield* relay.refusal).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live.each([
      [quota(spent(' It resets in 3d 4h.')), 'out_of_quota', '2026-12-23T14:00:00.000Z'],
      [{ ...limited, status: 429, retryAfterMs: 240_000 }, 'rate_limited', '2026-12-20T10:04:00.000Z']
    ] as const)('carries the completion and retry times through the confined reader: %j', ([error, kind, until]) =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeV2Session('ses_1', walDatabase)
        const { counted, confinedTo, reading } = yield* sandboxedReads
        const relay = transcriptRelay({ harness: 'opencode', send: () => Effect.void })

        wrote('msg_1', 1, {
          time: { created: completed - 60_000, completed },
          content: [],
          finish: 'error',
          error
        })
        wrote('msg_2', 2, { ...failed(error), time: { created: completed + 9 } }, 'idle')
        yield* reading(relay.read({ ...store, confinedTo: confinedTo(store.database) }))

        expect(yield* relay.refusal).toEqual({ summary: error.message, kind, until })
        expect(counted.spawns).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.effect('holds the refusal the newest assistant message of a 2.2 session ended with', () =>
    Effect.gen(function* () {
      const { wrote, store } = yield* opencodeV2Session()
      const relay = transcriptRelay({ harness: 'opencode', send: () => Effect.void })

      wrote('msg_1', 4, {
        ...closedAt,
        content: [],
        finish: 'error',
        error: { type: 'provider.internal', message: 'x' }
      })
      yield* relay.read(store)
      expect(yield* relay.refusal).toBeUndefined()

      wrote('msg_2', 6, {
        ...closedAt,
        content: [],
        finish: 'error',
        error: { type: 'provider.auth', message: 'Incorrect API key provided', status: 401 }
      })
      yield* relay.read(store)
      expect(yield* relay.refusal).toEqual({ summary: 'Incorrect API key provided', kind: 'login_refused' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('holds the refusal the newest assistant message of an earlier session ended with', () =>
    Effect.gen(function* () {
      const { store } = yield* opencodeSession
      const db = new DatabaseSync(store.database)
      db.prepare('insert into message values (?, ?, ?, ?)').run(
        'msg_2',
        'ses_1',
        2,
        encodeJsonStringSync({
          role: 'assistant',
          error: { name: 'APIError', data: { message: 'Slow down', statusCode: 429 } }
        })
      )
      db.close()
      const relay = transcriptRelay({ harness: 'opencode', send: () => Effect.void })

      yield* relay.read(store)
      expect(yield* relay.refusal).toEqual({ summary: 'Slow down', kind: 'rate_limited' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('tokens a session reports', () => {
  it.effect('reports none before the Harness wrote any usage', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('claude')

      yield* wrote(claude.said('hello'))
      expect(yield* relay.tokens(undefined)).toBe('none')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('counts each Claude Code message once, though it writes a line per block with its usage on each', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('claude')

      const block = (id: string, usage: JsonValue) => ({
        type: 'assistant',
        message: { id, role: 'assistant', content: [{ type: 'text', text: 'x' }], usage }
      })

      const first = {
        input_tokens: 2,
        cache_creation_input_tokens: 676,
        cache_read_input_tokens: 103_859,
        output_tokens: 390
      }

      const second = {
        input_tokens: 3,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 1_000,
        output_tokens: 50
      }

      yield* wrote(block('msg_1', first), block('msg_1', first))
      expect(yield* relay.tokens(undefined)).toEqual({ input: 678, output: 390, cached: 103_859 })

      yield* wrote(block('msg_2', second), claude.result('call', 'ok'), block('msg_2', second))
      expect(yield* relay.tokens(undefined)).toEqual({ input: 781, output: 440, cached: 104_859 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('adds each Codex turn once, though Codex writes the same token count twice', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('codex')

      const counted = (total: number, last: { input: number; cached: number; output: number }) => ({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0, total_tokens: total },
            last_token_usage: {
              input_tokens: last.input,
              cached_input_tokens: last.cached,
              output_tokens: last.output,
              reasoning_output_tokens: 117,
              total_tokens: last.input + last.output
            }
          }
        }
      })

      const turn = { input: 161_545, cached: 161_280, output: 190 }

      yield* wrote(counted(161_545, turn), counted(161_545, turn))
      expect(yield* relay.tokens(undefined)).toEqual({ input: 265, output: 190, cached: 161_280 })

      yield* wrote(counted(323_090, turn))
      expect(yield* relay.tokens(undefined)).toEqual({ input: 530, output: 380, cached: 322_560 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('adds the usage of each Pi reply', () =>
    Effect.gen(function* () {
      const { relay, wrote } = yield* fileRelay('pi')

      const reply = (usage: JsonValue) => ({ type: 'message', message: { role: 'assistant', content: [], usage } })

      yield* wrote(
        reply({ input: 11_170, output: 103, cacheRead: 0, cacheWrite: 0, totalTokens: 11_273 }),
        reply({ input: 2_910, output: 5, cacheRead: 400, cacheWrite: 20, totalTokens: 3_335 })
      )
      expect(yield* relay.tokens(undefined)).toEqual({ input: 14_100, output: 108, cached: 400 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names the model each Harness’s session last said it ran', () =>
    Effect.gen(function* () {
      const usage = { input_tokens: 1, output_tokens: 1 }

      const sessions = [
        {
          harness: 'claude',
          said: [
            {
              type: 'assistant',
              message: { id: 'msg_1', role: 'assistant', model: 'claude-opus-5-5', content: [], usage }
            },
            { type: 'assistant', message: { id: 'msg_2', role: 'assistant', model: '<synthetic>', content: [], usage } }
          ],
          model: 'claude-opus-5-5'
        },
        {
          harness: 'pi',
          said: [{ type: 'message', message: { role: 'assistant', model: 'glm-5', content: [], usage: { input: 1 } } }],
          model: 'glm-5'
        },
        { harness: 'codex', said: [{ type: 'turn_context', payload: { model: 'gpt-6.2' } }], model: 'gpt-6.2' }
      ]

      for (const session of sessions) {
        const { relay, wrote } = yield* fileRelay(session.harness)

        expect(yield* relay.ranModel).toBeUndefined()
        yield* wrote(...session.said)
        expect(yield* relay.ranModel).toBe(session.model)
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names the model an OpenCode session ran, in either layout', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const database = `${yield* fs.makeTempDirectoryScoped()}/opencode.db`
      const db = new DatabaseSync(database)
      db.exec(
        scratchDatabase +
          'create table message (id text primary key, session_id text, time_created integer, data text);' +
          'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))
      const said = db.prepare('insert into message values (?, ?, ?, ?)')
      said.run(
        'msg_1',
        'ses_1',
        1,
        encodeJsonStringSync({
          role: 'assistant',
          providerID: 'anthropic',
          modelID: 'old'
        })
      )
      said.run('msg_2', 'ses_1', 2, encodeJsonStringSync({ role: 'user', modelID: 'asked-for' }))
      said.run(
        'msg_3',
        'ses_1',
        3,
        encodeJsonStringSync({
          role: 'assistant',
          providerID: 'openai',
          modelID: 'gpt-6.2'
        })
      )

      const sqlite = transcriptRelay({
        harness: 'opencode',
        send: () => Effect.void
      })

      yield* sqlite.read({ kind: 'opencode', database, sessionId: 'ses_1' })

      expect(yield* sqlite.ranModel).toBe('openai/gpt-6.2')
      expect(yield* sqlite.tokens(undefined)).toBe('none')

      const v2 = yield* opencodeV2Session()

      const relay = transcriptRelay({
        harness: 'opencode',
        send: () => Effect.void
      })

      v2.wrote('msg_1', 1, {
        agent: 'build',
        content: [],
        model: { id: 'glm-5.3-flash-free', providerID: 'opencode' }
      })
      yield* relay.read(v2.store)

      expect(yield* relay.ranModel).toBe('opencode/glm-5.3-flash-free')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names no model a session gives as anything but a bare model identifier', () =>
    Effect.gen(function* () {
      const usage = { input_tokens: 1, output_tokens: 1 }
      const { relay, wrote } = yield* fileRelay('claude')

      yield* wrote(
        {
          type: 'assistant',
          message: {
            id: 'msg_1',
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [],
            usage
          }
        },
        {
          type: 'assistant',
          message: {
            id: 'msg_2',
            role: 'assistant',
            model: 'opus\u001b[2J\nforged',
            content: [],
            usage
          }
        },
        {
          type: 'assistant',
          message: {
            id: 'msg_3',
            role: 'assistant',
            model: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123',
            content: [],
            usage
          }
        }
      )

      expect(yield* relay.ranModel).toBe('claude-opus-5-5')
      expect(yield* relay.tokens(undefined)).toEqual({
        input: 3,
        output: 3,
        cached: 0
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves out the lines an earlier attempt already relayed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const path = `${configDir}/session.jsonl`
      const reply = (usage: JsonValue) => ({ type: 'message', message: { role: 'assistant', content: [], usage } })
      yield* fs.writeFileString(path, lines(reply({ input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0 })))

      const relay = transcriptRelay({ harness: 'pi', send: () => Effect.void, skipLines: 1 })
      yield* appended(fs, path, lines(reply({ input: 7, output: 3, cacheRead: 5, cacheWrite: 0 })))
      yield* relay.read({ kind: 'file', path, confinedTo: configDir })

      expect(yield* relay.tokens(undefined)).toEqual({ input: 7, output: 3, cached: 5 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('of an OpenCode session', () => {
    const startedAt = 1_000

    const usage = { input: 600, output: 30, reasoning: 20, cache: { read: 400, write: 0 } }

    const relayOf = () => transcriptRelay({ harness: 'opencode', send: () => Effect.void, startedAt })

    /** A session, and what writes a message to it or to another as OpenCode does. */
    const spendingSession = Effect.gen(function* () {
      const session = yield* opencodeV2Session('ses_1', walDatabase)
      let seq = 0

      const spent = (
        tokens: JsonValue | undefined,
        {
          sessionId = 'ses_1',
          createdAt = startedAt,
          type = 'assistant',
          state = closedAt
        }: {
          readonly sessionId?: string
          readonly createdAt?: number
          readonly type?: string
          readonly state?: Record<string, JsonValue>
        } = {}
      ) => {
        seq += 1
        session.replay({
          row: {
            id: `msg_${seq}`,
            session_id: sessionId,
            type,
            seq,
            time_created: createdAt,
            time_updated: createdAt,
            data: encodeJsonStringSync({ ...state, content: [], ...(tokens === undefined ? undefined : { tokens }) })
          }
        })
      }

      return { ...session, spent }
    })

    it.effect('counts cache writes as input, reasoning as output and cache reads as cached', () =>
      Effect.gen(function* () {
        const { spent, store } = yield* spendingSession
        const relay = relayOf()

        spent(usage)
        expect(yield* relay.tokens(store)).toEqual({ input: 600, output: 50, cached: 400 })

        spent({ input: 5, output: 1, reasoning: 0, cache: { read: 7, write: 70 } })
        expect(yield* relay.tokens(store)).toEqual({ input: 675, output: 51, cached: 407 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('counts a message once it is complete', () =>
      Effect.gen(function* () {
        const { spent, store } = yield* spendingSession

        spent(usage, { state: { time: { created: startedAt } } })
        expect(yield* relayOf().tokens(store)).toBe('none')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('counts a compaction, which names its status, once it is complete', () =>
      Effect.gen(function* () {
        const { spent, store } = yield* spendingSession
        const compaction = (status: string) => ({ type: 'compaction', state: { status, time: { created: startedAt } } })

        spent(usage, compaction('running'))
        spent(usage, { type: 'user' })
        expect(yield* relayOf().tokens(store)).toBe('none')

        spent({ ...usage, input: 2_732 }, compaction('completed'))
        expect(yield* relayOf().tokens(store)).toEqual({ input: 2_732, output: 50, cached: 400 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('adds its subagents’, and theirs, but no other session’s', () =>
      Effect.gen(function* () {
        const { spent, startedSession, store } = yield* spendingSession

        startedSession('ses_child', 'ses_1')
        startedSession('ses_grandchild', 'ses_child')
        startedSession('ses_other', null)
        spent(usage)
        spent({ ...usage, input: 1_000 }, { sessionId: 'ses_child' })
        spent({ ...usage, input: 20_000 }, { sessionId: 'ses_grandchild' })
        spent({ ...usage, input: 300_000 }, { sessionId: 'ses_other' })

        expect(yield* relayOf().tokens(store)).toEqual({ input: 21_600, output: 150, cached: 1_200 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('leaves out the messages it and its subagents held before the attempt', () =>
      Effect.gen(function* () {
        const { spent, startedSession, store } = yield* spendingSession
        const earlier = { createdAt: startedAt - 1 }

        startedSession('ses_child', 'ses_1')
        spent(usage, earlier)
        spent(usage, { ...earlier, sessionId: 'ses_child' })
        expect(yield* relayOf().tokens(store)).toBe('none')

        spent({ ...usage, input: 7 })
        spent({ ...usage, input: 80 }, { sessionId: 'ses_child' })
        expect(yield* relayOf().tokens(store)).toEqual({ input: 87, output: 100, cached: 800 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('reports none for messages with no usage, or with the zeros OpenCode writes in its place', () =>
      Effect.gen(function* () {
        const { spent, store } = yield* spendingSession

        spent(undefined)
        spent({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

        expect(yield* relayOf().tokens(store)).toBe('none')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('counts a sandboxed one through the reader process, dropping counts Kitman cannot store', () =>
      Effect.gen(function* () {
        const { began, spent, startedSession, store } = yield* spendingSession
        const { counted, confinedTo, reading } = yield* sandboxedReads
        const worktree = '/work/tree'

        const source = {
          kind: 'opencode_database',
          database: store.database,
          confinedTo: confinedTo(store.database),
          worktree,
          startedAt: 0
        } as const

        const relay = relayOf()

        expect(yield* reading(relay.tokens(source))).toBe('none')

        began(worktree)
        startedSession('ses_child', 'ses_1')
        spent(usage)
        spent({ ...usage, input: 1_000 }, { sessionId: 'ses_child' })
        spent({ input: -5, output: 1.5, reasoning: '9', cache: { read: 1e300, write: 3 } })
        spent({ input: Number.MAX_SAFE_INTEGER + 1, output: Number.MAX_SAFE_INTEGER + 1, cache: null })
        spent('forged')

        const spawnsBefore = counted.spawns

        expect(yield* reading(relay.tokens(source))).toEqual({ input: 1_603, output: 100, cached: 800 })
        expect(counted.spawns - spawnsBefore).toBe(1)

        yield* reading(relay.read(source))
        expect(yield* reading(relay.tokens(source))).toEqual({ input: 1_603, output: 100, cached: 800 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('keeps a total Kitman can store when each count could be stored alone', () =>
      Effect.gen(function* () {
        const { spent, store } = yield* spendingSession
        const forged = { input: Number.MAX_SAFE_INTEGER, output: 1, reasoning: 0, cache: { read: 0, write: 9 } }

        spent(forged)
        spent(forged)

        expect(yield* relayOf().tokens(store)).toEqual({ input: Number.MAX_SAFE_INTEGER, output: 2, cached: 0 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('adds up what a live session and its subagent wrote, each message once', () =>
      Effect.gen(function* () {
        const { sessions, rowOf, writesOf } = yield* liveOpencode
        const [parent, child] = sessions.slice(-2)
        const { replay, startedChild, store } = yield* opencodeV2Session(parent)

        startedChild(rowOf(child))

        for (const write of [...writesOf(parent), ...writesOf(child)]) replay(write)

        expect(yield* relayOf().tokens(store)).toEqual({ input: 11_960, output: 363, cached: 22_848 })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reports none for a sandboxed database it cannot read', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const confinedTo = yield* fs.makeTempDirectoryScoped()
        const database = `${confinedTo}/opencode.db`
        yield* fs.writeFileString(database, 'no database')

        const source = { kind: 'opencode_v2', database, sessionId: 'ses_1', confinedTo } as const

        expect(yield* relayOf().tokens(source)).toBe('none')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reports none for an OpenCode 1.x session', () =>
      Effect.gen(function* () {
        const { wrote, store } = yield* opencodeSession
        const { confinedTo } = yield* sandboxedReads

        wrote(1, settledText('hello'))

        expect(yield* relayOf().tokens(store)).toBe('none')
        expect(yield* relayOf().tokens({ ...store, confinedTo: confinedTo(store.database) })).toBe('none')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.effect("adds what Claude Code's subagents spent in this attempt, each message once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const path = `${configDir}/session.jsonl`
      const subagents = `${configDir}/session/subagents`
      const source = { kind: 'file', path, confinedTo: configDir, subagents } as const

      const block = (id: string, input: number) => ({
        type: 'assistant',
        message: { id, role: 'assistant', content: [], usage: { input_tokens: input, output_tokens: 1 } }
      })

      yield* fs.makeDirectory(subagents, { recursive: true })
      yield* fs.writeFileString(path, '')
      // An earlier attempt's subagent, which this attempt sends one more message.
      yield* fs.writeFileString(`${subagents}/agent-earlier.jsonl`, lines(block('msg_earlier', 1_000)))
      yield* fs.utimes(`${subagents}/agent-earlier.jsonl`, 1, 1)
      yield* fs.writeFileString(`${subagents}/agent-earlier.meta.json`, '{"agentType":"general-purpose"}')

      // After the earlier subagent's last write, at 1s past the epoch, and before the files written below.
      const relay = transcriptRelay({ harness: 'claude', send: () => Effect.void, startedAt: 2_000 })
      yield* relay.read(source)

      yield* appended(fs, `${subagents}/agent-earlier.jsonl`, lines(block('msg_again', 5)))
      yield* fs.writeFileString(
        `${subagents}/agent-new.jsonl`,
        lines(block('msg_a', 20), block('msg_a', 20), block('msg_b', 300))
      )
      yield* appended(fs, path, lines(block('msg_main', 4_000)))
      yield* relay.read(source)

      expect(yield* relay.tokens(source)).toEqual({ input: 4_325, output: 4, cached: 0 })
      expect(yield* relay.tokens(undefined)).toEqual({ input: 4_000, output: 1, cached: 0 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe("a refusal in a Harness's own log", () => {
  const quota =
    'generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 1h59m17s.'

  it('finds the newest refusal scanning from newest to oldest even when trailing errors follow it', () => {
    expect(loggedProviderRefusal([quota, 'skipping empty or temp file: /tmp/a'], 0)).toMatchObject({
      kind: 'out_of_quota',
      until: '1970-01-01T01:59:17.000Z'
    })
    expect(loggedProviderRefusal(['RPC error in StreamGenerate: UNAVAILABLE: 503', quota], 0)).toMatchObject({
      kind: 'out_of_quota',
      until: '1970-01-01T01:59:17.000Z'
    })
    expect(
      loggedProviderRefusal(
        [
          quota,
          'generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 30m.'
        ],
        0
      )
    ).toMatchObject({
      kind: 'out_of_quota',
      until: '1970-01-01T00:30:00.000Z'
    })
  })

  it('reads a missing login, and not a token source it could not reach', () => {
    expect(
      loggedProviderRefusal(['error getting token source: You are not logged into Antigravity.'], 0)
    ).toMatchObject({ kind: 'login_refused' })
    expect(
      loggedProviderRefusal(['error getting token source: dial tcp: lookup oauth2.googleapis.com: no such host'], 0)
    ).toBeUndefined()
  })
})

describe.skipIf(!unixSocketsAllowed)('the hosts Egress refuses a session', () => {
  it.live('are one entry each, however often they are refused, without path or query', () =>
    Effect.gen(function* () {
      const { fs, relay, sent } = yield* relayedSession
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
      const files = egressFilesIn(`${directory}/egress`)
      const vm = VmId.make('ab'.repeat(16))

      const { port, token } = yield* startEgress({
        files,
        authorities: `${directory}/authorities`,
        port: yield* freePort,
        report: () => Effect.void
      })

      const control = egressControl(files.socket)
      yield* control.setPolicy(vm, {
        allowed: [],
        blocked: [{ host: 'blocked.example', level: 'team' }],
        work: { kind: 'other' }
      })

      const refuse = (host: string) =>
        Effect.gen(function* () {
          yield* engineConnection(port, {
            token,
            vm,
            to: { address: '203.0.113.7', port: 80 },
            firstBytes: `GET /private/path?token=hidden HTTP/1.1\r\nHost: ${host}\r\n\r\n`
          })
          yield* relay.recordRefusedHosts(yield* control.refusedHosts(vm))
          yield* relay.flush
        })

      for (let nth = 0; nth < 10; nth += 1) yield* refuse('unlisted.example')
      yield* refuse('blocked.example')

      expect(sent).toEqual([
        { sequence: 1, event: { kind: 'network_host_refused', host: 'unlisted.example', reason: 'not_allowed' } },
        { sequence: 2, event: { kind: 'network_host_refused', host: 'blocked.example', reason: 'blocked_by_team' } }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
