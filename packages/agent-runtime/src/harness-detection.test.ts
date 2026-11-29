import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { detectHarnesses } from './harness-detection'

const machine = (files: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(
    FileSystem.layerNoop({
      exists: path => Effect.succeed(path in files),
      readFileString: path => Effect.succeed(files[path] ?? '')
    }),
    Path.layer,
    ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: '/home/me', PATH: '/usr/bin:/home/me/.local/bin', ...env }))
  )

describe('detectHarnesses', () => {
  it.effect(
    'offers each Harness installed and logged in with its own login, in the order Pi, Claude Code, Codex, Antigravity',
    () =>
      detectHarnesses.pipe(
        Effect.map(detected =>
          expect(detected).toEqual({ harnesses: ['pi', 'claude', 'codex', 'antigravity'], unavailable: [] })
        ),
        Effect.provide(
          machine({
            '/usr/bin/codex': '',
            '/usr/bin/claude': '',
            '/usr/bin/agy': '',
            '/home/me/.local/bin/pi': '',
            '/home/me/.codex/auth.json': '{}',
            '/home/me/.claude/.credentials.json': '{}',
            '/home/me/.pi/agent/auth.json': '{}',
            '/home/me/.gemini/antigravity-cli/cache/onboarding.json': '{\n  "onboardingComplete": true\n}'
          })
        )
      )
  )

  it.effect('counts a Claude Code login kept in the macOS keychain', () =>
    detectHarnesses.pipe(
      Effect.map(detected => expect(detected.harnesses).toEqual(['claude'])),
      Effect.provide(
        machine({
          '/usr/bin/claude': '',
          '/home/me/.claude.json': '{"oauthAccount":{"emailAddress":"me@example.com"}}'
        })
      )
    )
  )

  it.effect('counts a provider key in the environment as a login', () =>
    detectHarnesses.pipe(
      Effect.map(detected => expect(detected.harnesses).toEqual(['claude', 'codex'])),
      Effect.provide(
        machine({ '/usr/bin/claude': '', '/usr/bin/codex': '' }, { ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk' })
      )
    )
  )

  it.effect('says what each missing Harness lacks', () =>
    detectHarnesses.pipe(
      Effect.map(detected =>
        expect(detected).toEqual({
          harnesses: [],
          unavailable: [
            { harness: 'pi', missing: ['`pi` is not installed'] },
            {
              harness: 'claude',
              missing: ['Claude Code is not logged in: run `claude` and log in, or set ANTHROPIC_API_KEY']
            },
            {
              harness: 'codex',
              missing: ['Codex is not logged in: run `codex login`, or set OPENAI_API_KEY']
            },
            {
              harness: 'antigravity',
              missing: ['Antigravity is not logged in: run `agy` and sign in with Google']
            }
          ]
        })
      ),
      Effect.provide(
        machine({
          '/usr/bin/claude': '',
          '/usr/bin/codex': '',
          '/usr/bin/agy': '',
          '/home/me/.claude.json': '{}',
          '/home/me/.gemini/antigravity-cli/cache/onboarding.json': '{"onboardingComplete": false}'
        })
      )
    )
  )
})
