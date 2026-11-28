import { afterAll, describe, expect, it, vi } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { createRequire } from 'node:module'
import { createCodeModeExecutor } from './code-mode-executor'
import { McpPlatformLive } from './platform'

const installedSidecar: string = createRequire(
  createRequire(createRequire(import.meta.url).resolve('secure-exec')).resolve('@secure-exec/core')
)('@secure-exec/sidecar').getSidecarPath()

// The executor resolves its assets once per process, from the environment, so this file runs only this path.
vi.stubEnv('SECURE_EXEC_SIDECAR_BIN', installedSidecar)

// Where the executor and its sidecars see the temp directory, so this file sees all they leave there.
const temporary = await Effect.runPromise(
  FileSystem.FileSystem.pipe(
    Effect.flatMap(fs => fs.makeTempDirectory({ prefix: 'kitman-code-mode-test-' })),
    Effect.provide(McpPlatformLive)
  )
)

vi.stubEnv('TMPDIR', temporary)

afterAll(() =>
  Effect.runPromise(
    FileSystem.FileSystem.pipe(
      Effect.flatMap(fs => fs.remove(temporary, { recursive: true, force: true })),
      Effect.provide(McpPlatformLive)
    )
  )
)

/** Above Linux's highest pid, so no process has it. */
const deadPid = 2 ** 22 + 1

const hour = 60 * 60

/** Sidecar temp directories planted before the first guest boots: their age in seconds, and whether the sweep removes them. */
const planted = {
  'kitman-code-mode-sidecar-killed': { age: 24 * hour, removed: true },
  [`kitman-code-mode-sidecar-${deadPid}-a`]: { age: hour, removed: true },
  // Too young to tell from an owner in another PID namespace.
  [`kitman-code-mode-sidecar-${deadPid}-b`]: { age: 0, removed: false },
  // pid 1 always runs, so its owner may still use it.
  'kitman-code-mode-sidecar-1-a': { age: hour, removed: false },
  [`kitman-code-mode-sidecar-${process.pid}-planted`]: { age: hour, removed: false }
}

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)

    yield* Effect.forEach(Object.entries(planted), ([name, { age }]) =>
      fs
        .makeDirectory(`${temporary}/${name}/agentos-node-import-cache-roots-1`, { recursive: true })
        .pipe(Effect.andThen(fs.utimes(`${temporary}/${name}`, now - age, now - age)))
    )
  }).pipe(Effect.provide(McpPlatformLive))
)

const kept = Object.keys(planted).filter(name => !planted[name]?.removed)

const childrenRunning = (binary: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pids = (yield* fs.readDirectory('/proc')).filter(entry => /^\d+$/.test(entry))

    const matches = yield* Effect.forEach(pids, pid =>
      Effect.all([fs.readFileString(`/proc/${pid}/stat`), fs.readLink(`/proc/${pid}/exe`)]).pipe(
        Effect.map(([stat, exe]) => stat.split(') ')[1]?.split(' ')[1] === String(process.pid) && exe === binary),
        Effect.orElseSucceed(() => false)
      )
    )

    return pids.filter((_, index) => matches[index])
  })

describe.runIf(process.platform === 'linux')('Code Mode with an explicit sidecar', () => {
  it.live(
    'stops the sidecar it spawned once the guest that used it is disposed',
    () =>
      Effect.gen(function* () {
        const binary = yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.realPath(installedSidecar)))

        const result = yield* createCodeModeExecutor().execute({
          code: 'async () => 1 + 1',
          operations: [],
          dispatch: () => Effect.succeed(null)
        })

        expect(result.value).toBe(2)

        // The guest that ran is disposed in the background; only the warm guest for the next execution remains.
        const remaining = yield* childrenRunning(binary).pipe(
          Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: pids => pids.length <= 1, times: 100 })
        )

        expect(remaining).toHaveLength(1)
      }).pipe(Effect.provide(McpPlatformLive)),
    30_000
  )

  it.live(
    'leaves in the temp directory only what the warm guest and running owners still use, once the guest that ran is disposed',
    () =>
      Effect.gen(function* () {
        const binary = yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.realPath(installedSidecar)))

        yield* createCodeModeExecutor().execute({
          code: "async () => (await import('node:path')).join('a', 'b')",
          operations: [],
          dispatch: () => Effect.succeed(null)
        })

        yield* childrenRunning(binary).pipe(
          Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: pids => pids.length <= 1, times: 100 })
        )

        const left = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap(fs => fs.readDirectory(temporary)),
          Effect.map(entries => entries.filter(entry => !kept.includes(entry))),
          Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: entries => entries.length <= 1, times: 50 })
        )

        expect(left).toHaveLength(1)
        expect(left[0]).toMatch(new RegExp(`^kitman-code-mode-sidecar-${process.pid}-`))
        expect(yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.readDirectory(temporary)))).toEqual(
          expect.arrayContaining(kept)
        )
      }).pipe(Effect.provide(McpPlatformLive)),
    30_000
  )
})
