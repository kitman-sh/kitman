import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { detectHarnesses } from './harness-detection'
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
          srtCommand: ['/bin/sh', `${dir}/srt`]
        }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({ PATH: `${dir}/failing:${dir}/working`, ANTHROPIC_API_KEY: 'k' })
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

  const lacksLogin = {
    harness: 'claude',
    missing: [
      'Claude Code has no login it can use in srt: run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for the Runner, or set ANTHROPIC_API_KEY'
    ]
  }

  it.effect.each([
    ['only a subscription login file on Linux', 'linux', {}, '{"oauthAccount":{}}', [lacksLogin]],
    ['a subscription token on Linux', 'linux', { CLAUDE_CODE_OAUTH_TOKEN: 't' }, '{}', []],
    ['an auth token on Linux', 'linux', { ANTHROPIC_AUTH_TOKEN: 't' }, '{}', []],
    ['a stored Console API key on Linux', 'linux', {}, '{"primaryApiKey":"k"}', []],
    ['a login macOS keeps in the Keychain', 'darwin', {}, '{"oauthAccount":{}}', []]
  ] as const)('offers Claude Code with %s only where a Step gets a login', ([, platform, env, config, unavailable]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { dir, write } = yield* stubs

      yield* write(`${dir}/working/claude`, 'exit 0')
      yield* fs.makeDirectory(`${dir}/.claude`)
      yield* fs.writeFileString(`${dir}/.claude/.credentials.json`, '{"claudeAiOauth":{"accessToken":"a"}}')
      yield* fs.writeFileString(`${dir}/.claude.json`, config)

      const probed = yield* harnessesInSrt({
        detection: { harnesses: ['claude'], unavailable: [] },
        runner,
        srtCommand: ['/bin/sh', `${dir}/srt`],
        platform
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({ HOME: dir, PATH: `${dir}/working`, ...env })
        )
      )

      expect(probed.detection).toEqual({ harnesses: unavailable.length === 0 ? ['claude'] : [], unavailable })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect.each([
    ['installed with no login at all', true, [lacksLogin]],
    ['not installed', false, [{ harness: 'claude', missing: ['`claude` is not installed'] }]]
  ] as const)('says on Linux what a Claude Code that is %s lacks in srt', ([, installed, expected]) =>
    Effect.gen(function* () {
      const { dir, write } = yield* stubs

      if (installed) yield* write(`${dir}/working/claude`, 'exit 0')

      const probed = yield* Effect.gen(function* () {
        return yield* harnessesInSrt({
          detection: yield* detectHarnesses,
          runner,
          srtCommand: ['/bin/sh', `${dir}/srt`],
          platform: 'linux'
        })
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({ HOME: dir, PATH: `${dir}/working` })
        )
      )

      expect(probed.detection.harnesses).toEqual([])
      expect(probed.detection.unavailable.filter(entry => entry.harness === 'claude')).toEqual(expected)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
