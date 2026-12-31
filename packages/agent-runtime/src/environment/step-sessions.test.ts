import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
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
})
