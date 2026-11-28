import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { harnessesInSrt } from './srt-harness-probe'

/** Stub binaries under a temp directory: `failing/<name>` exits 1, `working/<name>` exits 0. */
const stubs = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-probe-' })

  yield* fs.makeDirectory(`${dir}/failing`)
  yield* fs.makeDirectory(`${dir}/working`)

  const write = (file: string, body: string) =>
    fs.writeFileString(file, `#!/bin/sh\n${body}\n`).pipe(Effect.andThen(fs.chmod(file, 0o755)))

  // Stands in for srt: skips `--settings <file> --` and runs the command.
  yield* write(`${dir}/srt`, 'shift 3; exec "$@"')

  return { dir, write }
})

const runner = {
  workRoot: '/runner/.kitman',
  bundleCache: '/runner/bundles',
  kitmanConfigDir: '/runner/config',
  authStore: '/runner/config/auth.json'
}

describe('harnessesInSrt', () => {
  it.effect(
    'launches each Harness from the first binary on PATH that starts in srt, and reports one that none does',
    () =>
      Effect.gen(function* () {
        const { dir, write } = yield* stubs

        yield* write(`${dir}/failing/claude`, 'exit 1')
        yield* write(`${dir}/working/claude`, 'exit 0')
        yield* write(`${dir}/failing/pi`, 'exit 1')

        const probed = yield* harnessesInSrt({
          detection: { harnesses: ['claude', 'pi', 'codex'], unavailable: [] },
          runner,
          srtCommand: ['sh', `${dir}/srt`]
        }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({ PATH: `${dir}/failing:${dir}/working:/usr/bin:/bin` })
          )
        )

        expect(probed.binaries).toEqual({ claude: `${dir}/working/claude` })
        // Codex is left to the Runner's own srt refusal.
        expect(probed.detection.harnesses).toEqual(['claude', 'codex'])
        expect(probed.detection.unavailable).toEqual([
          {
            harness: 'pi',
            missing: expect.arrayContaining([
              `tried ${dir}/failing/pi`,
              expect.stringContaining("set the Runner's sandbox to host")
            ])
          }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
