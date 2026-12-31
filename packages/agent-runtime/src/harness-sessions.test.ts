import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { Compression, sniffCompression } from '@kitman/core/compression'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import { runCommand } from './command'
import { harnessAdapter, type HarnessAdapter } from './harness-adapters'
import { DatabaseSync } from 'node:sqlite'
import {
  conversationSessionName,
  findSession,
  packConversation,
  packSession,
  pruneClaudeWorktreeProjectDir,
  readSessionRange,
  restoreSession,
  sessionExtent,
  transcriptSource
} from './harness-sessions'
import { lookAtOpencode, readOpencode } from './opencode-store'

const services = Layer.merge(BunServices.layer, Compression.layer)

const incompressible = (bytes: number) => {
  const words = new Uint32Array(bytes / 4)
  let state = 1

  for (let index = 0; index < words.length; index++) {
    state = Math.imul(state, 1_664_525) + 1_013_904_223
    words[index] = state
  }

  return new Uint8Array(words.buffer)
}

const adapter = (id: string): HarnessAdapter => {
  const found = harnessAdapter(id)

  if (found === undefined) throw new Error(`missing ${id}`)

  return found
}

const machine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return {
    home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' }),
    worktree: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-run.attempt-' })
  }
})

describe('harness sessions', () => {
  it.effect('moves a claude session to another machine, where it is found again by its id', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const claude = adapter('claude')
      const first = yield* machine
      const project = `${first.home}/.claude/projects/${first.worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
      yield* fs.makeDirectory(project, { recursive: true })
      yield* fs.writeFileString(`${project}/s-1.jsonl`, '{"type":"user"}\n')

      const found = yield* findSession(claude, { ...first, id: 's-1' })

      expect(found).toEqual({ id: 's-1', name: 's-1.jsonl', path: `${project}/s-1.jsonl` })

      if (found === undefined) return
      const second = yield* machine

      const restored = yield* restoreSession(claude, {
        ...second,
        session: { id: found.id, name: found.name, content: yield* packSession(found) }
      })

      expect(restored.path).toBe(
        `${second.home}/.claude/projects/${second.worktree.replace(/[^a-zA-Z0-9]/g, '-')}/s-1.jsonl`
      )
      expect(yield* fs.readFileString(restored.path)).toBe('{"type":"user"}\n')
      expect(yield* findSession(claude, { ...second, id: 's-1' })).toEqual(restored)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('finds the codex rollout its working directory started, and the restored one by its id', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const codex = adapter('codex')
      const first = yield* machine
      const day = `${first.home}/.codex/sessions/2026/10/08`
      const name = 'rollout-2026-10-08T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl'
      yield* fs.makeDirectory(day, { recursive: true })
      yield* fs.writeFileString(`${day}/rollout-2026-10-08T09-00-00-other.jsonl`, '{"payload":{"cwd":"/elsewhere"}}\n')
      yield* fs.writeFileString(
        `${day}/${name}`,
        `${encodeJsonStringSync({ type: 'session_meta', payload: { id: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', cwd: first.worktree } })}\n`
      )

      const found = yield* findSession(codex, first)

      expect(found).toEqual({ id: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', name, path: `${day}/${name}` })

      if (found === undefined) return
      const second = yield* machine

      const restored = yield* restoreSession(codex, {
        ...second,
        session: { id: found.id, name: found.name, content: yield* packSession(found) }
      })

      expect(restored.path).toMatch(new RegExp(`^${second.home}/\\.codex/sessions/\\d{4}/\\d{2}/\\d{2}/${name}$`))
      expect(yield* findSession(codex, { ...second, id: found.id })).toEqual(restored)
      expect(yield* findSession(codex, second)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  describe('in a home the agent can write', () => {
    const rolloutName = 'rollout-2026-10-08T10-00-00-0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b.jsonl'

    const codexDay = (home: string) => `${home}/.codex/sessions/2026/10/08`

    const sessionMeta = (cwd: string) => `${encodeJsonStringSync({ payload: { cwd } })}\n`

    it.effect('finds a codex session by its worktree and confines it to the home', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        yield* fs.makeDirectory(codexDay(place.home), { recursive: true })
        yield* fs.writeFileString(`${codexDay(place.home)}/${rolloutName}`, sessionMeta(place.worktree))

        expect(yield* findSession(adapter('codex'), { ...place, confinedTo: place.home })).toEqual({
          id: '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b',
          name: rolloutName,
          path: `${codexDay(place.home)}/${rolloutName}`,
          confinedTo: place.home
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a claude session it knows by id, in any project, and confines it to the home', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const project = `${place.home}/.claude/projects/elsewhere`
        yield* fs.makeDirectory(project, { recursive: true })
        yield* fs.writeFileString(`${project}/s-1.jsonl`, '{}\n')

        expect(yield* findSession(adapter('claude'), { ...place, confinedTo: place.home, id: 's-1' })).toEqual({
          id: 's-1',
          name: 's-1.jsonl',
          path: `${project}/s-1.jsonl`,
          confinedTo: place.home
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('restores a session confined to the home', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const content = yield* (yield* Compression).zstd.compress(new TextEncoder().encode('{}\n'))

        const restored = yield* restoreSession(adapter('claude'), {
          ...place,
          confinedTo: place.home,
          session: { id: 's-1', name: 's-1.jsonl', content }
        })

        expect(restored.confinedTo).toBe(place.home)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('restores a session stored as gzip, one member a slice, before sessions were zstd', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const compression = yield* Compression
        const place = yield* machine
        const first = yield* compression.gzip.compress(new TextEncoder().encode('{"turn":1}\n'))
        const second = yield* compression.gzip.compress(new TextEncoder().encode('{"turn":2}\n'))

        const restored = yield* restoreSession(adapter('claude'), {
          ...place,
          session: { id: 's-1', name: 's-1.jsonl', content: new Uint8Array([...first, ...second]) }
        })

        expect(yield* fs.readFileString(restored.path)).toBe('{"turn":1}\n{"turn":2}\n')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('passes over a rollout linked out of the home, and still finds the real one', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
        const planted = 'rollout-2026-10-08T11-00-00-0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5c.jsonl'
        yield* fs.makeDirectory(codexDay(place.home), { recursive: true })
        yield* fs.writeFileString(`${outside}/secret`, sessionMeta(place.worktree))
        yield* fs.symlink(`${outside}/secret`, `${codexDay(place.home)}/${planted}`)
        yield* fs.writeFileString(`${codexDay(place.home)}/${rolloutName}`, sessionMeta(place.worktree))

        expect(yield* findSession(adapter('codex'), { ...place, confinedTo: place.home })).toMatchObject({
          name: rolloutName
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('does not wait on a FIFO left in a rollout’s place', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        yield* fs.makeDirectory(codexDay(place.home), { recursive: true })
        yield* runCommand('mkfifo', [`${codexDay(place.home)}/${rolloutName}`])

        const found = yield* findSession(adapter('codex'), { ...place, confinedTo: place.home }).pipe(
          Effect.timeoutOption('5 seconds')
        )

        expect(found).toEqual(Option.some(undefined))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('does not walk through links, however many the agent left', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const sessions = `${place.home}/.codex/sessions`
        yield* fs.makeDirectory(sessions, { recursive: true })
        yield* Effect.forEach(
          Array.from({ length: 200 }, (_, link) => `${sessions}/loop-${link}`),
          link => fs.symlink(sessions, link)
        )

        const found = yield* findSession(adapter('codex'), { ...place, confinedTo: place.home }).pipe(
          Effect.timeoutOption('5 seconds')
        )

        expect(found).toEqual(Option.some(undefined))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('stops a walk at its limit of entries', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const sessions = `${place.home}/.codex/sessions`
        yield* fs.makeDirectory(codexDay(place.home), { recursive: true })
        yield* fs.writeFileString(`${codexDay(place.home)}/${rolloutName}`, sessionMeta(place.worktree))

        expect(yield* findSession(adapter('codex'), { ...place, confinedTo: place.home })).toBeDefined()

        yield* Effect.forEach(
          Array.from({ length: 1100 }, (_, directory) => `${sessions}/${directory}`),
          directory => fs.makeDirectory(directory)
        )

        expect(yield* findSession(adapter('codex'), { ...place, confinedTo: place.home })).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('does not walk a session root linked out of the home', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
        yield* fs.makeDirectory(`${outside}/2026/10/08`, { recursive: true })
        yield* fs.writeFileString(`${outside}/2026/10/08/${rolloutName}`, sessionMeta(place.worktree))
        yield* fs.makeDirectory(`${place.home}/.codex`)
        yield* fs.symlink(outside, `${place.home}/.codex/sessions`)

        expect(yield* findSession(adapter('codex'), { ...place, confinedTo: place.home })).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('counts no subagents linked out of the home', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
        yield* fs.writeFileString(`${outside}/agent.jsonl`, 'x'.repeat(5000))
        const path = `${place.home}/session.jsonl`
        yield* fs.writeFileString(path, 'abc')
        yield* fs.symlink(outside, `${place.home}/subagents`)

        expect(yield* sessionExtent({ path, confinedTo: place.home, subagents: `${place.home}/subagents` })).toEqual({
          own: 3,
          subagents: 0
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('does not follow a home the agent replaced with a link', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        yield* fs.makeDirectory(codexDay(place.home), { recursive: true })
        yield* fs.writeFileString(`${codexDay(place.home)}/${rolloutName}`, sessionMeta(place.worktree))
        yield* fs.symlink(place.home, `${configDir}/home`)

        expect(
          yield* findSession(adapter('codex'), { ...place, home: `${configDir}/home`, confinedTo: configDir })
        ).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  it.effect('moves a pi session to another machine, where it is found again by the id Kitman started it with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const pi = adapter('pi')
      const first = yield* machine

      const project = (place: { readonly home: string; readonly worktree: string }) =>
        `${place.home}/agent/sessions/--${place.worktree.slice(1).replaceAll('/', '-')}--`

      const id = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const name = `2026-10-25T10-00-00-000Z_${id}.jsonl`
      yield* fs.makeDirectory(project(first), { recursive: true })
      yield* fs.writeFileString(`${project(first)}/2026-10-25T09-00-00-000Z_other.jsonl`, '{"type":"session"}\n')
      yield* fs.writeFileString(`${project(first)}/${name}`, '{"type":"session"}\n')

      const found = yield* findSession(pi, { ...first, id })

      expect(found).toEqual({ id, name, path: `${project(first)}/${name}`, confinedTo: first.home })

      if (found === undefined) return
      const second = yield* machine

      const restored = yield* restoreSession(pi, {
        ...second,
        session: { id, name, content: yield* packSession(found) }
      })

      expect(restored.path).toBe(`${project(second)}/${name}`)
      expect(yield* findSession(pi, { ...second, id })).toEqual(restored)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect("finds the newest Antigravity conversation in the attempt's home, by its transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const place = yield* machine
      const brain = `${place.home}/.gemini/antigravity-cli/brain`
      const transcript = '.system_generated/logs/transcript_full.jsonl'
      const older = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5a'
      const newer = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'

      for (const [id, at] of [
        [older, 1_795_860_000],
        [newer, 1_795_863_600]
      ] as const) {
        yield* fs.makeDirectory(`${brain}/${id}/.system_generated/logs`, { recursive: true })
        yield* fs.writeFileString(`${brain}/${id}/${transcript}`, '{"step_index":0}\n')
        yield* fs.utimes(`${brain}/${id}/${transcript}`, at, at)
      }

      // Not a conversation of its own.
      yield* fs.makeDirectory(`${brain}/notes`)

      expect(yield* findSession(adapter('antigravity'), place)).toEqual({
        id: newer,
        name: transcript,
        path: `${brain}/${newer}/${transcript}`,
        confinedTo: place.home
      })
      expect((yield* findSession(adapter('antigravity'), { ...place, id: older }))?.id).toBe(older)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  describe('an Antigravity conversation', () => {
    const id = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
    const cli = (home: string) => `${home}/.gemini/antigravity-cli`
    const brain = (home: string) => `${cli(home)}/brain/${id}`
    const transcript = '.system_generated/logs/transcript_full.jsonl'

    /** What a stopped agy leaves: its transcript, and its conversation's database with commits still in the WAL. */
    const stoppedConversation = (home: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${brain(home)}/.system_generated/logs`, { recursive: true })
        yield* fs.makeDirectory(`${brain(home)}/scratch`, { recursive: true })
        yield* fs.makeDirectory(`${cli(home)}/conversations`, { recursive: true })
        yield* fs.writeFileString(`${brain(home)}/${transcript}`, '{"step_index":0}\n')
        yield* fs.writeFileString(`${brain(home)}/scratch/notes.md`, 'notes')
        yield* fs.writeFileString(`${cli(home)}/conversations/0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5c.db`, 'another')

        const written = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-agy-' })
        const db = new DatabaseSync(`${written}/conversation.db`)
        db.exec('pragma journal_mode = wal; pragma wal_autocheckpoint = 0')
        db.exec("create table steps (text text); insert into steps values ('read the brief'), ('ran the tests')")
        // Copied while it is open, as a killed agy leaves them: the rows are only in the WAL.
        yield* fs.copyFile(`${written}/conversation.db`, `${cli(home)}/conversations/${id}.db`)
        yield* fs.copyFile(`${written}/conversation.db-wal`, `${cli(home)}/conversations/${id}.db-wal`)
        db.close()

        const summaries = new DatabaseSync(`${cli(home)}/conversation_summaries.db`)
        summaries.exec("create table summaries (text text); insert into summaries values ('a summary')")
        summaries.close()
      })

    it.effect('moves to another home with its database, WAL and brain, to resume by its id', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const agy = adapter('antigravity')
        const first = yield* machine
        yield* stoppedConversation(first.home)

        const packed = yield* packConversation(agy, { home: first.home, confinedTo: first.home, id })
        const second = yield* machine

        const restored = yield* restoreSession(agy, {
          ...second,
          session: { id, name: conversationSessionName, content: packed }
        })

        expect(restored).toEqual({
          id,
          name: transcript,
          path: `${brain(second.home)}/${transcript}`,
          confinedTo: second.home
        })
        expect(yield* findSession(agy, { ...second, id })).toEqual(restored)
        expect(yield* fs.readFileString(restored.path)).toBe('{"step_index":0}\n')
        expect(yield* fs.readFileString(`${brain(second.home)}/scratch/notes.md`)).toBe('notes')
        expect(yield* fs.readDirectory(`${cli(second.home)}/conversations`)).toEqual(
          expect.arrayContaining([`${id}.db`, `${id}.db-wal`])
        )
        expect(yield* fs.readDirectory(`${cli(second.home)}/conversations`)).toHaveLength(2)

        const db = new DatabaseSync(`${cli(second.home)}/conversations/${id}.db`)
        expect(db.prepare('select text from steps').all()).toEqual([
          { text: 'read the brief' },
          { text: 'ran the tests' }
        ])
        db.close()
        const summaries = new DatabaseSync(`${cli(second.home)}/conversation_summaries.db`)
        expect(summaries.prepare('select text from summaries').all()).toEqual([{ text: 'a summary' }])
        summaries.close()
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('leaves out a large output of a command it ran, and a link the agent left in its brain', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const agy = adapter('antigravity')
        const first = yield* machine
        const host = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
        yield* stoppedConversation(first.home)
        yield* fs.writeFileString(`${host}/id_ed25519`, 'host secret')
        yield* fs.symlink(`${host}/id_ed25519`, `${brain(first.home)}/scratch/key`)
        yield* fs.makeDirectory(`${brain(first.home)}/.system_generated/steps/3`, { recursive: true })
        yield* fs.writeFile(
          `${brain(first.home)}/.system_generated/steps/3/output.txt`,
          incompressible(4 * 1024 * 1024)
        )

        const packed = yield* packConversation(agy, { home: first.home, confinedTo: first.home, id })
        const second = yield* machine
        yield* restoreSession(agy, { ...second, session: { id, name: conversationSessionName, content: packed } })

        expect(yield* fs.exists(`${brain(second.home)}/scratch/key`)).toBe(false)
        expect(yield* fs.exists(`${brain(second.home)}/.system_generated/steps/3/output.txt`)).toBe(false)
        expect(yield* fs.exists(`${brain(second.home)}/scratch/notes.md`)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is not packed without its database', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const first = yield* machine
        yield* stoppedConversation(first.home)
        yield* fs.remove(`${cli(first.home)}/conversations/${id}.db`)

        const packed = yield* Effect.result(
          packConversation(adapter('antigravity'), { home: first.home, confinedTo: first.home, id })
        )

        expect(Result.isFailure(packed)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is not packed when its brain holds more files than the Runner reads', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const first = yield* machine
        yield* stoppedConversation(first.home)
        const maxEntries = (yield* fs.readDirectory(brain(first.home), { recursive: true })).length

        const pack = packConversation(adapter('antigravity'), {
          home: first.home,
          confinedTo: first.home,
          id,
          maxEntries
        })

        expect((yield* pack).length).toBeGreaterThan(0)

        yield* fs.writeFileString(`${brain(first.home)}/scratch/one-more.md`, '')
        const packed = yield* Effect.flip(pack)

        expect(packed.reason).toContain('could not be walked whole')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is not packed when its brain nests deeper than the Runner walks', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const first = yield* machine
        yield* stoppedConversation(first.home)
        const deep = `${brain(first.home)}/${Array.from({ length: 9 }, (_, level) => `level-${level}`).join('/')}`
        yield* fs.makeDirectory(deep, { recursive: true })
        yield* fs.writeFileString(`${deep}/plan.md`, 'the plan')

        const packed = yield* Effect.flip(
          packConversation(adapter('antigravity'), { home: first.home, confinedTo: first.home, id })
        )

        expect(packed.reason).toContain('could not be walked whole')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reads no database larger than a session Kitman keeps', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const first = yield* machine
        yield* stoppedConversation(first.home)
        yield* fs.truncate(`${cli(first.home)}/conversation_summaries.db`, 257 * 1024 * 1024)

        const packed = yield* Effect.flip(
          packConversation(adapter('antigravity'), { home: first.home, confinedTo: first.home, id })
        )

        expect(packed.reason).toBe('it is larger than a session Kitman keeps')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is not restored from a stored transcript alone, so the retry starts afresh', () =>
      Effect.gen(function* () {
        const first = yield* machine
        yield* stoppedConversation(first.home)
        const found = yield* findSession(adapter('antigravity'), { ...first, confinedTo: first.home })
        expect(found?.id).toBe(id)

        if (found === undefined) return
        const second = yield* machine

        const restored = yield* Effect.result(
          restoreSession(adapter('antigravity'), {
            ...second,
            session: { id, name: found.name, content: yield* packSession(found) }
          })
        )

        expect(Result.isFailure(restored)).toBe(true)
        expect(yield* findSession(adapter('antigravity'), second)).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  describe('opencode 2.2', () => {
    const sessionTable = (table: string) =>
      `create table ${table} (id text primary key, directory text, parent_id text, time_created integer)`

    const opencodeDatabase = (place: { readonly home: string }, tables: readonly string[]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const database = `${place.home}/.local/share/opencode/opencode.db`
        yield* fs.makeDirectory(`${place.home}/.local/share/opencode`, { recursive: true })
        const db = new DatabaseSync(database)

        for (const table of tables) db.exec(sessionTable(table))

        yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))

        return {
          database,
          started: (table: string, id: string, directory: string, createdAt: number, parent: string | null = null) =>
            db.prepare(`insert into ${table} values (?, ?, ?, ?)`).run(id, directory, parent, createdAt)
        }
      })

    const sandboxedDatabase = (configDir: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${configDir}/data/opencode`, { recursive: true })

        return `${configDir}/data/opencode/opencode.db`
      })

    const sandboxedSession = (database: string, worktree: string) => {
      const db = new DatabaseSync(database)
      db.exec(sessionTable('session_v2'))
      db.prepare('insert into session_v2 values (?, ?, ?, ?)').run('ses_sandboxed', worktree, null, 2000)
      db.close()
    }

    it.effect(
      'leaves a sandboxed attempt’s database to the relay’s reader process, and reads the home’s until that exists',
      () =>
        Effect.gen(function* () {
          const place = yield* machine
          const fs = yield* FileSystem.FileSystem
          const opencode = adapter('opencode')
          const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-' })
          const { database, started } = yield* opencodeDatabase(place, ['session_v2'])
          started('session_v2', 'ses_home', place.worktree, 1000)

          expect(yield* transcriptSource(opencode, { ...place, configDir })).toEqual({
            kind: 'opencode_v2',
            database,
            sessionId: 'ses_home'
          })

          const sandboxed = yield* sandboxedDatabase(configDir)
          sandboxedSession(sandboxed, place.worktree)

          expect(yield* transcriptSource(opencode, { ...place, configDir })).toEqual({
            kind: 'opencode_database',
            database: sandboxed,
            confinedTo: configDir,
            worktree: place.worktree,
            startedAt: 0
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('refuses a link the agent left in place of its database', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const fs = yield* FileSystem.FileSystem
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-' })
        const { database, started } = yield* opencodeDatabase(place, ['session_v2'])
        started('session_v2', 'ses_home', place.worktree, 1000)
        const sandboxed = yield* sandboxedDatabase(configDir)
        yield* fs.symlink(database, sandboxed)

        const look = {
          find: { worktree: place.worktree, startedAt: 0 },
          backedUp: false,
          closedTo: 0,
          saidAt: null,
          open: [],
          recordedTo: 0
        }

        const read = yield* lookAtOpencode({ database: sandboxed, confinedTo: configDir }, look, () =>
          Effect.succeed(true)
        ).pipe(Effect.flip)

        expect(read.reason).toContain('exited')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('reads no database from a home the agent can write', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const place = yield* machine
        const opencode = adapter('opencode')
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        const attempt = { ...place, configDir, confinedTo: configDir }
        const database = `${place.home}/${opencode.sessionDatabase}`
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
        yield* fs.makeDirectory(database.slice(0, database.lastIndexOf('/')), { recursive: true })

        yield* runCommand('mkfifo', [database])
        expect(yield* transcriptSource(opencode, attempt).pipe(Effect.timeoutOption('5 seconds'))).toEqual(
          Option.some(undefined)
        )

        yield* fs.remove(database)
        sandboxedSession(`${outside}/opencode.db`, place.worktree)
        yield* fs.symlink(`${outside}/opencode.db`, database)
        expect(yield* transcriptSource(opencode, attempt)).toBeUndefined()

        const sandboxed = yield* sandboxedDatabase(configDir)
        sandboxedSession(sandboxed, place.worktree)
        expect(yield* transcriptSource(opencode, attempt)).toMatchObject({ database: sandboxed, confinedTo: configDir })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('refuses a FIFO the agent left in place of its database', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-' })
        const database = yield* sandboxedDatabase(configDir)
        yield* runCommand('mkfifo', [database])

        const read = yield* readOpencode({ database, confinedTo: configDir }, 'extent', {}).pipe(Effect.result)

        expect(Result.isFailure(read)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('refuses a FIFO the agent left in place of the database’s journal, without waiting on it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-' })
        const database = yield* sandboxedDatabase(configDir)
        new DatabaseSync(database).close()
        yield* runCommand('mkfifo', [`${database}-journal`])

        const read = yield* readOpencode({ database, confinedTo: configDir }, 'extent', {}).pipe(Effect.flip)

        expect(read.reason).toContain('exited')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live(
      'kills a reader whose query never ends, while the Runner’s thread keeps turning',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-' })
          const database = yield* sandboxedDatabase(configDir)
          const db = new DatabaseSync(database)
          db.exec(`create table session_v2 (id text, parent_id text);
            create view session_message as with recursive forever(time_updated, session_id) as
              (select 1, 'ses' union all select time_updated + 1, session_id from forever) select * from forever;`)
          db.close()

          let turns = 0

          const ticking = yield* Effect.forkScoped(
            Effect.forever(
              Effect.andThen(
                Effect.sleep('50 millis'),
                Effect.sync(() => (turns += 1))
              )
            )
          )

          const read = yield* readOpencode({ database, confinedTo: configDir, sessionId: 'ses' }, 'extent', {}).pipe(
            Effect.result
          )

          yield* Fiber.interrupt(ticking)
          expect(Result.isFailure(read)).toBe(true)
          expect(turns).toBeGreaterThan(20)
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 10_000 }
    )

    it.effect('passes over the session an earlier attempt left in the worktree until its own appears', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const opencode = adapter('opencode')
        const { database, started } = yield* opencodeDatabase(place, ['session_v2'])
        const attempt = { ...place, startedAt: 2000 }
        started('session_v2', 'ses_earlier', place.worktree, 1000)

        expect(yield* transcriptSource(opencode, attempt)).toBeUndefined()

        started('session_v2', 'ses_own', place.worktree, 2500)

        expect(yield* transcriptSource(opencode, attempt)).toEqual({
          kind: 'opencode_v2',
          database,
          sessionId: 'ses_own'
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a session on a database 2.2 created, which has no V1 tables', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const { database, started } = yield* opencodeDatabase(place, ['session_v2'])

        started('session_v2', 'ses_old', place.worktree, 1)
        started('session_v2', 'ses_ours', place.worktree, 2)
        started('session_v2', 'ses_subagent', place.worktree, 3, 'ses_ours')
        started('session_v2', 'ses_elsewhere', `${place.worktree}-other`, 4)

        expect(yield* transcriptSource(adapter('opencode'), place)).toEqual({
          kind: 'opencode_v2',
          database,
          sessionId: 'ses_ours'
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reads a session copied to session_v2 there, on a database holding both', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const { database, started } = yield* opencodeDatabase(place, ['session', 'session_v2'])

        started('session', 'ses_copied', place.worktree, 5)
        started('session_v2', 'ses_copied', place.worktree, 5)

        expect(yield* transcriptSource(adapter('opencode'), place)).toEqual({
          kind: 'opencode_v2',
          database,
          sessionId: 'ses_copied'
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('takes whichever table holds the newest session, on a database holding both', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const { database, started } = yield* opencodeDatabase(place, ['session', 'session_v2'])

        started('session_v2', 'ses_older', place.worktree, 5)
        started('session', 'ses_newer', place.worktree, 6)

        expect(yield* transcriptSource(adapter('opencode'), place)).toEqual({
          kind: 'opencode',
          database,
          sessionId: 'ses_newer'
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds nothing when no session started in the worktree', () =>
      Effect.gen(function* () {
        const place = yield* machine
        const { started } = yield* opencodeDatabase(place, ['session_v2'])

        started('session_v2', 'ses_elsewhere', `${place.worktree}-other`, 1)

        expect(yield* transcriptSource(adapter('opencode'), place)).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  it.effect('reads an opencode session from its database: the newest top-level one its worktree started', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const opencode = adapter('opencode')
      const place = yield* machine
      const database = `${place.home}/.local/share/opencode/opencode.db`

      expect(yield* findSession(opencode, place)).toBeUndefined()
      expect(yield* transcriptSource(opencode, place)).toBeUndefined()

      yield* fs.makeDirectory(`${place.home}/.local/share/opencode`, { recursive: true })
      const db = new DatabaseSync(database)
      db.exec(
        'create table session (id text primary key, parent_id text, directory text not null, time_created integer not null)'
      )
      const insert = db.prepare('insert into session values (?, ?, ?, ?)')
      insert.run('ses_older', null, place.worktree, 1)
      insert.run('ses_ours', null, place.worktree, 2)
      insert.run('ses_subagent', 'ses_ours', place.worktree, 3)
      insert.run('ses_elsewhere', null, '/elsewhere', 4)
      db.close()

      expect(yield* transcriptSource(opencode, place)).toEqual({ kind: 'opencode', database, sessionId: 'ses_ours' })
      expect(yield* findSession(opencode, place)).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  describe('a session in a directory the agent can write', () => {
    const id = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
    const name = `2026-10-25T10-00-00-000Z_${id}.jsonl`

    const planted = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const place = yield* machine
      const sessions = `${place.home}/agent/sessions`
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
      yield* fs.makeDirectory(sessions, { recursive: true })
      yield* fs.writeFileString(`${outside}/${name}`, 'host secret\n')

      return { fs, place, sessions, outside }
    })

    const refused = (place: { readonly home: string; readonly worktree: string }) =>
      Effect.gen(function* () {
        const found = yield* findSession(adapter('pi'), { ...place, id })

        if (found === undefined) return expect.unreachable()
        const packed = yield* Effect.exit(packSession(found))

        expect(packed._tag).toBe('Failure')
      })

    it.effect('is read when it is a plain file', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        yield* fs.writeFileString(`${sessions}/${name}`, '{"type":"session"}\n')
        const found = yield* findSession(adapter('pi'), { ...place, id })

        if (found === undefined) return expect.unreachable()

        const packed = yield* packSession(found)

        expect(sniffCompression(packed)).toBe('zstd')
        expect(new TextDecoder().decode(yield* (yield* Compression).decompress(packed))).toBe('{"type":"session"}\n')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused when it is too large to read, however little disk it uses', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        yield* fs.writeFileString(`${sessions}/${name}`, '')
        yield* fs.truncate(`${sessions}/${name}`, 1024 ** 3)

        yield* refused(place)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused when it packs to more than a Step should hold', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        yield* fs.writeFile(`${sessions}/${name}`, incompressible(33 * 1024 ** 2))

        yield* refused(place)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('packs an empty session and restores it', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        yield* fs.writeFileString(`${sessions}/${name}`, '')
        const found = yield* findSession(adapter('pi'), { ...place, id })

        if (found === undefined) return expect.unreachable()

        expect(yield* (yield* Compression).decompress(yield* packSession(found))).toHaveLength(0)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('packs a session larger than one slice whole', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        const content = '{"type":"session"}\n'.repeat(200_000)
        yield* fs.writeFileString(`${sessions}/${name}`, content)
        const found = yield* findSession(adapter('pi'), { ...place, id })

        if (found === undefined) return expect.unreachable()

        const unpacked = yield* (yield* Compression).decompress(yield* packSession(found))

        expect(new TextDecoder().decode(unpacked)).toBe(content)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('gives a range of itself, however large, and nothing past its end', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        const file = { path: `${sessions}/${name}`, confinedTo: place.home }
        yield* fs.writeFileString(file.path, '')
        yield* fs.truncate(file.path, 1024 ** 3)
        yield* fs.writeFile(file.path, new TextEncoder().encode('tail'), { flag: 'a' })

        expect(new TextDecoder().decode(yield* readSessionRange(file, 1024 ** 3, 1024))).toBe('tail')
        expect((yield* readSessionRange(file, 0, 1024)).length).toBe(1024)
        expect((yield* readSessionRange(file, 1024 ** 3 + 4, 1024)).length).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('gives no range of a host file it links to', () =>
      Effect.gen(function* () {
        const { fs, place, sessions, outside } = yield* planted
        yield* fs.symlink(`${outside}/${name}`, `${sessions}/${name}`)
        const read = readSessionRange({ path: `${sessions}/${name}`, confinedTo: place.home }, 0, 1024)

        expect((yield* Effect.exit(read))._tag).toBe('Failure')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is still found when the agent leaves a link loop beside it', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        const stamped = `${sessions}/--${place.worktree.replace(/^\//, '').replaceAll('/', '-')}--`
        yield* fs.writeFileString(`${sessions}/${name}`, '{"type":"session"}\n')
        yield* fs.symlink(sessions, `${sessions}/loop`)
        yield* fs.makeDirectory(stamped)
        yield* fs.symlink(stamped, `${stamped}/loop`)

        // Under Bun a recursive listing follows the loop and fails; these tests run on Node, where it does not.
        const asOnBun: FileSystem.FileSystem = {
          ...fs,
          readDirectory: (path, options) =>
            options?.recursive === true
              ? Effect.die(`a recursive walk of ${path} follows the loop`)
              : fs.readDirectory(path)
        }

        const found = yield* findSession(adapter('pi'), { ...place, id }).pipe(
          Effect.provideService(FileSystem.FileSystem, asOnBun)
        )

        expect(found?.path).toBe(`${sessions}/${name}`)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused when it links to a host file', () =>
      Effect.gen(function* () {
        const { fs, place, sessions, outside } = yield* planted
        yield* fs.symlink(`${outside}/${name}`, `${sessions}/${name}`)

        yield* refused(place)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused when a directory on its way links out of the config directory', () =>
      Effect.gen(function* () {
        const { fs, place, sessions, outside } = yield* planted
        yield* fs.symlink(outside, `${sessions}/linked`)

        const packed = yield* Effect.exit(packSession({ path: `${sessions}/linked/${name}`, confinedTo: place.home }))

        expect(packed._tag).toBe('Failure')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused when the session root itself is moved out of the config directory', () =>
      Effect.gen(function* () {
        const { fs, place, sessions, outside } = yield* planted
        yield* fs.remove(sessions, { recursive: true })
        yield* fs.symlink(outside, sessions)

        const packed = yield* Effect.exit(packSession({ path: `${sessions}/${name}`, confinedTo: place.home }))

        expect(packed._tag).toBe('Failure')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused when it is a second name for a file', () =>
      Effect.gen(function* () {
        const { fs, place, sessions } = yield* planted
        yield* fs.writeFileString(`${place.home}/elsewhere`, 'host secret\n')
        yield* fs.link(`${place.home}/elsewhere`, `${sessions}/${name}`)

        yield* refused(place)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('is refused, without waiting, when it is a FIFO', () =>
      Effect.gen(function* () {
        const { place, sessions } = yield* planted
        yield* runCommand('mkfifo', [`${sessions}/${name}`])

        yield* refused(place)
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  it.effect('reads a file-session harness from the session file it finds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const place = yield* machine
      const project = `${place.home}/.claude/projects/${place.worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
      yield* fs.makeDirectory(project, { recursive: true })
      yield* fs.writeFileString(`${project}/s-2.jsonl`, '{"type":"user"}\n')

      expect(yield* transcriptSource(adapter('claude'), { ...place, id: 's-2' })).toEqual({
        kind: 'file',
        path: `${project}/s-2.jsonl`,
        subagents: `${project}/s-2/subagents`
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('does not walk all host ~/.claude/projects subdirectories when own session file does not exist yet', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const place = yield* machine
      const other = `${place.home}/.claude/projects/other-worktree`
      yield* fs.makeDirectory(other, { recursive: true })
      yield* fs.writeFileString(`${other}/s-missing.jsonl`, '{"type":"user"}\n')

      expect(yield* findSession(adapter('claude'), { ...place, id: 's-missing' })).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('prunes Claude project directory for a removed worktree without failing when missing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const place = yield* machine
      const project = `${place.home}/.claude/projects/${place.worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
      yield* fs.makeDirectory(project, { recursive: true })
      yield* fs.writeFileString(`${project}/s-1.jsonl`, '{"type":"user"}\n')

      yield* pruneClaudeWorktreeProjectDir(place.worktree, place.home)
      expect(yield* fs.exists(project)).toBe(false)

      // Best-effort when already missing.
      yield* pruneClaudeWorktreeProjectDir(place.worktree, place.home)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect(
    'finds and restores an OpenCode database session only in a vm config directory, keeping host/srt on ~/.local/share/opencode/opencode.db',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const compression = yield* Compression
        const place = yield* machine
        const dbDir = `${place.home}/data/opencode`
        const dbPath = `${dbDir}/opencode.db`
        yield* fs.makeDirectory(dbDir, { recursive: true })
        const db = new DatabaseSync(dbPath)
        db.exec(`
        create table session_v2 (id text primary key, directory text, parent_id text, time_created integer);
        insert into session_v2 values ('ses_abc123', '${place.worktree}', null, 100);
      `)
        db.close()

        // Without inConfigDir (host/srt/docker), findSession ignores data/opencode/opencode.db.
        expect(yield* findSession(adapter('opencode'), place)).toBeUndefined()

        // Host OpenCode still resolves its transcript database at ~/.local/share/opencode/opencode.db.
        const hostDbDir = `${place.home}/.local/share/opencode`
        const hostDbPath = `${hostDbDir}/opencode.db`
        yield* fs.makeDirectory(hostDbDir, { recursive: true })
        const hostDb = new DatabaseSync(hostDbPath)
        hostDb.exec(`
        create table session_v2 (id text primary key, directory text, parent_id text, time_created integer);
        insert into session_v2 values ('ses_host1', '${place.worktree}', null, 200);
      `)
        hostDb.close()
        expect(yield* transcriptSource(adapter('opencode'), place)).toEqual({
          kind: 'opencode_v2',
          database: hostDbPath,
          sessionId: 'ses_host1'
        })

        // In vm (inConfigDir: true), OpenCode resolves data/opencode/opencode.db.
        const found = yield* findSession(adapter('opencode'), { ...place, inConfigDir: true })
        expect(found).toEqual({
          id: 'ses_abc123',
          name: 'opencode.db',
          path: dbPath,
          confinedTo: place.home
        })

        const target = yield* machine
        const targetDbDir = `${target.home}/data/opencode`
        const targetDbPath = `${targetDbDir}/opencode.db`
        yield* fs.makeDirectory(targetDbDir, { recursive: true })
        yield* fs.writeFileString(`${targetDbPath}-wal`, 'stale-wal')
        yield* fs.writeFileString(`${targetDbPath}-shm`, 'stale-shm')
        yield* fs.writeFileString(`${targetDbPath}-journal`, 'stale-journal')

        const content = yield* compression.zstd.compress(yield* fs.readFile(dbPath))

        // Outside vm (without inConfigDir), restoreSession refuses to write data/opencode/opencode.db.
        const refused = yield* restoreSession(adapter('opencode'), {
          ...target,
          session: { id: 'ses_abc123', name: 'opencode.db', content }
        }).pipe(Effect.result)

        expect(Result.isFailure(refused)).toBe(true)

        const restored = yield* restoreSession(adapter('opencode'), {
          ...target,
          inConfigDir: true,
          session: { id: 'ses_abc123', name: 'opencode.db', content }
        })

        expect(restored).toEqual({
          id: 'ses_abc123',
          name: 'opencode.db',
          path: targetDbPath,
          confinedTo: target.home
        })
        expect(yield* fs.exists(`${targetDbPath}-wal`)).toBe(false)
        expect(yield* fs.exists(`${targetDbPath}-shm`)).toBe(false)
        expect(yield* fs.exists(`${targetDbPath}-journal`)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(services))
  )
})
