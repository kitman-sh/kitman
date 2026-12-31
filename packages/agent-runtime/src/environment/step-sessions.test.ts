import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import { DatabaseSync } from 'node:sqlite'
import { runOpencodeBackup } from '../opencode-store'
import { engineFilesIn, engineProgram } from './engine-files'
import { pinnedEngine } from './engine-release'
import { followSessions } from './step-sessions'

/** An Environment whose commands run on this machine, with a session in its home. `said` has what the last one printed. */
const environmentHere = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sessions-' })
  const files = engineFilesIn(`${directory}/engine`)
  const program = engineProgram(files, pinnedEngine.version)
  const sessions = `${directory}/guest/.claude/projects/project`
  yield* fs.makeDirectory(program.slice(0, program.lastIndexOf('/')), { recursive: true })
  yield* fs.writeFileString(program, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\n"$@" | tee "$0.said"\n')
  yield* fs.chmod(program, 0o755)
  yield* fs.makeDirectory(sessions, { recursive: true })
  yield* fs.writeFileString(`${sessions}/first.jsonl`, '{"line":1}\n')

  const follow = followSessions({
    files,
    environment: 'environment-1',
    guestHome: `${directory}/guest`,
    home: `${directory}/home`
  })

  return { fs, sessions, said: `${program}.said`, copies: `${directory}/home/.claude/projects/project`, follow }
})

describe('the sessions a Harness writes in an Environment', () => {
  it.live('are on this machine once they were last brought up to date', () =>
    Effect.gen(function* () {
      const { fs, sessions, copies, follow } = yield* environmentHere
      const { lastUpdate } = yield* follow
      yield* lastUpdate
      yield* fs.writeFileString(`${sessions}/first.jsonl`, '{"line":2}\n', { flag: 'a' })
      yield* fs.writeFileString(`${sessions}/second.jsonl`, '{}\n')
      yield* lastUpdate

      expect(yield* fs.readFileString(`${copies}/first.jsonl`)).toBe('{"line":1}\n{"line":2}\n')
      expect(yield* fs.readFileString(`${copies}/second.jsonl`)).toBe('{}\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are listed only so far, however many files the agent makes', () =>
    Effect.gen(function* () {
      const { fs, sessions, said, follow } = yield* environmentHere
      const longName = 'x'.repeat(240)

      // None is named as a session, so nothing is copied and the listing alone bounds them.
      yield* Effect.forEach(
        Array.from({ length: 6_000 }, (_, at) => `${sessions}/ ${longName}${at}.jsonl`),
        name => fs.writeFileString(name, ''),
        { concurrency: 50, discard: true }
      )

      const { lastUpdate } = yield* follow
      yield* lastUpdate
      yield* lastUpdate

      expect(Number((yield* fs.stat(said)).size)).toBe(1024 ** 2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('copies Codex rollout files by date without copying auth.json', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-codex-sessions-' })
      const files = engineFilesIn(`${directory}/engine`)
      const program = engineProgram(files, pinnedEngine.version)
      const rolloutDir = `${directory}/guest/.codex/sessions/2026/12/30`
      const rolloutName = 'rollout-2026-12-30T18-00-00-0192b123-4567-7890-abcd-ef0123456789.jsonl'

      yield* fs.makeDirectory(program.slice(0, program.lastIndexOf('/')), { recursive: true })
      yield* fs.writeFileString(program, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\n"$@"\n')
      yield* fs.chmod(program, 0o755)
      yield* fs.makeDirectory(rolloutDir, { recursive: true })
      yield* fs.writeFileString(`${rolloutDir}/${rolloutName}`, '{"type":"session_meta"}\n')
      yield* fs.writeFileString(`${directory}/guest/.codex/auth.json`, '{"OPENAI_API_KEY":"secret"}')

      const { lastUpdate } = yield* followSessions({
        files,
        environment: 'environment-1',
        guestHome: `${directory}/guest`,
        home: `${directory}/home`,
        sessions: '.codex/sessions'
      })

      yield* lastUpdate

      expect(yield* fs.readFileString(`${directory}/home/.codex/sessions/2026/12/30/${rolloutName}`)).toBe(
        '{"type":"session_meta"}\n'
      )
      expect(yield* fs.exists(`${directory}/home/.codex/auth.json`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('copies rate limits with mode 0o600 and does not bump host mtime when bytes are unchanged', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-rate-limits-' })
      const files = engineFilesIn(`${directory}/engine`)
      const program = engineProgram(files, pinnedEngine.version)
      const guestFile = `${directory}/guest/.kitman-rate-limits.json`
      const hostFile = `${directory}/host/.kitman-rate-limits.json`

      yield* fs.makeDirectory(program.slice(0, program.lastIndexOf('/')), { recursive: true })
      yield* fs.writeFileString(program, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\n"$@"\n')
      yield* fs.chmod(program, 0o755)
      yield* fs.makeDirectory(`${directory}/guest`, { recursive: true })
      yield* fs.writeFileString(guestFile, '{"rate_limits":{"five_hour":{"used_percentage":10}}}')

      const { lastUpdate } = yield* followSessions({
        files,
        environment: 'environment-1',
        guestHome: `${directory}/guest`,
        home: `${directory}/home`,
        rateLimits: { guestFile, hostFile }
      })

      yield* lastUpdate

      const firstStat = yield* fs.stat(hostFile)
      expect(firstStat.mode & 0o777).toBe(0o600)
      const firstMtime = Option.getOrUndefined(firstStat.mtime)?.getTime()
      expect(firstMtime).toBeDefined()

      yield* Effect.sleep('25 millis')
      yield* lastUpdate

      const secondStat = yield* fs.stat(hostFile)
      expect(Option.getOrUndefined(secondStat.mtime)?.getTime()).toBe(firstMtime)

      yield* Effect.sleep('25 millis')
      yield* fs.writeFileString(guestFile, '{"rate_limits":{"five_hour":{"used_percentage":25}}}')
      yield* lastUpdate

      const thirdStat = yield* fs.stat(hostFile)
      expect(yield* fs.readFileString(hostFile)).toBe('{"rate_limits":{"five_hour":{"used_percentage":25}}}')
      expect((Option.getOrUndefined(thirdStat.mtime)?.getTime() ?? 0) > (firstMtime ?? 0)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('copies OpenCode opencode.db consistently from WAL mode without WAL files or auth rows', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-opencode-sessions-' })
      const files = engineFilesIn(`${directory}/engine`)
      const program = engineProgram(files, pinnedEngine.version)
      const guestDbDir = `${directory}/guest/data/opencode`
      const guestDb = `${guestDbDir}/opencode.db`
      const backupScript = `${directory}/backup.sh`

      yield* fs.makeDirectory(program.slice(0, program.lastIndexOf('/')), { recursive: true })
      yield* fs.writeFileString(program, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\n"$@"\n')
      yield* fs.chmod(program, 0o755)
      yield* fs.makeDirectory(guestDbDir, { recursive: true })

      const db = new DatabaseSync(guestDb)
      db.exec(`
        pragma journal_mode = WAL;
        create table session_v2 (id text primary key, directory text, parent_id text, time_created integer);
        create table credential (id text primary key, secret text);
        create table account (id text primary key, token text);
        insert into session_v2 values ('ses_1', '/tmp/kitman-env/work', null, 1);
        insert into credential values ('c1', 'should-never-copy');
        insert into account values ('a1', 'oauth-never-copy');
      `)

      const backupTarget = `${directory}/backup-test.db`
      runOpencodeBackup(guestDb, backupTarget)
      expect(yield* fs.exists(`${backupTarget}-wal`)).toBe(false)
      expect(yield* fs.exists(`${backupTarget}-shm`)).toBe(false)

      // Exercise the shell script path used by followSessions with a small wrapper invoking runOpencodeBackup.
      const storeModule = `${import.meta.dirname}/../opencode-store.ts`
      yield* fs.writeFileString(
        backupScript,
        `#!/bin/sh
if [ "$1" = opencode-backup ]; then
  exec bun -e "import { runOpencodeBackup } from '${storeModule}'; runOpencodeBackup(process.argv[1], process.argv[2]);" "$2" "$3"
fi
exit 1
`
      )
      yield* fs.chmod(backupScript, 0o755)

      const { lastUpdate } = yield* followSessions({
        files,
        environment: 'environment-1',
        guestHome: `${directory}/guest`,
        home: `${directory}/home`,
        sessions: 'data/opencode',
        database: 'data/opencode/opencode.db',
        backupProgram: backupScript
      })

      yield* lastUpdate
      db.close()

      const hostDb = `${directory}/home/data/opencode/opencode.db`
      expect(yield* fs.exists(hostDb)).toBe(true)
      expect(yield* fs.exists(`${hostDb}-wal`)).toBe(false)
      expect(yield* fs.exists(`${hostDb}-shm`)).toBe(false)

      const copied = new DatabaseSync(hostDb, { readOnly: true })

      try {
        expect(copied.prepare('select id from session_v2').all()).toEqual([{ id: 'ses_1' }])
        expect(copied.prepare('select count(*) as c from credential').get()).toEqual({ c: 0 })
        expect(copied.prepare('select count(*) as c from account').get()).toEqual({ c: 0 })
      } finally {
        copied.close()
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('copies Pi session files directly under PI_CODING_AGENT_SESSION_DIR without copying auth.json', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pi-sessions-' })
      const files = engineFilesIn(`${directory}/engine`)
      const program = engineProgram(files, pinnedEngine.version)
      const sessionDir = `${directory}/guest/agent/sessions`
      const sessionName = '2026-12-30T18-00-00-000Z_0192b123-4567-7890-abcd-ef0123456789.jsonl'

      yield* fs.makeDirectory(program.slice(0, program.lastIndexOf('/')), { recursive: true })
      yield* fs.writeFileString(program, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\n"$@"\n')
      yield* fs.chmod(program, 0o755)
      yield* fs.makeDirectory(sessionDir, { recursive: true })
      yield* fs.writeFileString(`${sessionDir}/${sessionName}`, '{"type":"session"}\n')
      yield* fs.writeFileString(`${directory}/guest/agent/auth.json`, '{"openai":{"type":"oauth"}}')

      const { lastUpdate } = yield* followSessions({
        files,
        environment: 'environment-1',
        guestHome: `${directory}/guest`,
        home: `${directory}/home`,
        sessions: 'agent/sessions'
      })

      yield* lastUpdate

      expect(yield* fs.readFileString(`${directory}/home/agent/sessions/${sessionName}`)).toBe('{"type":"session"}\n')
      expect(yield* fs.exists(`${directory}/home/agent/auth.json`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
