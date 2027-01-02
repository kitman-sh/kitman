import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { prepareDockerHome } from './docker-home'
import { harnessAdapter, type HarnessAdapter } from './harness-adapters'

const adapter = (id: string): HarnessAdapter => {
  const found = harnessAdapter(id)

  if (found === undefined) throw new Error(`missing ${id}`)

  return found
}

const prepared = (id: string, environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-docker-home-' })

    yield* prepareDockerHome({
      adapter: adapter(id),
      home,
      workspace: '/runs/work',
      configDir: '/runs/config',
      environment
    })

    return { fs, home }
  })

describe('a docker attempt’s home', () => {
  it.effect('takes Claude Code past its first-run screens and trusts the workspace and the config directory', () =>
    Effect.gen(function* () {
      const { fs, home } = yield* prepared('claude', {})

      expect(decodeJsonStringSync(yield* fs.readFileString(`${home}/.claude.json`))).toEqual({
        hasCompletedOnboarding: true,
        codeModeCaveatsAcceptedV1: true,
        codeModeAutoModeCaveatAcceptedV1: true,
        projects: {
          '/runs/work': { hasTrustDialogAccepted: true },
          '/runs/config': { hasTrustDialogAccepted: true }
        }
      })
      expect((yield* fs.stat(`${home}/.claude.json`)).mode & 0o777).toBe(0o600)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('approves the Anthropic key the Step was given, by its last 20 characters', () =>
    Effect.gen(function* () {
      const { fs, home } = yield* prepared('claude', {
        ANTHROPIC_API_KEY: `sk-ant-${'a'.repeat(30)}12345678901234567890`
      })

      expect(decodeJsonStringSync(yield* fs.readFileString(`${home}/.claude.json`))).toMatchObject({
        customApiKeyResponses: { approved: ['12345678901234567890'], rejected: [] }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('signs Codex in with the OpenAI key the Step was given, readable only by its user', () =>
    Effect.gen(function* () {
      const { fs, home } = yield* prepared('codex', { OPENAI_API_KEY: 'sk-key' })
      const file = `${home}/.codex/auth.json`

      expect(decodeJsonStringSync(yield* fs.readFileString(file))).toEqual({
        auth_mode: 'apikey',
        OPENAI_API_KEY: 'sk-key'
      })
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('writes no Codex login without a key', () =>
    Effect.gen(function* () {
      const { fs, home } = yield* prepared('codex', {})

      expect(yield* fs.exists(`${home}/.codex/auth.json`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('trusts the workspace for Codex in vm without writing auth.json', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vm-home-' })

      yield* prepareDockerHome({
        adapter: adapter('codex'),
        home,
        workspace: '/runs/work',
        configDir: '/runs/config',
        environment: { OPENAI_API_KEY: 'secret://runner/OPENAI_API_KEY' },
        sandbox: 'vm'
      })

      expect(yield* fs.exists(`${home}/.codex/auth.json`)).toBe(false)
      expect(yield* fs.readFileString(`${home}/.codex/config.toml`)).toBe(
        '[projects."/runs/work"]\ntrust_level = "trusted"\n'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves a Harness that keeps its state elsewhere alone', () =>
    Effect.gen(function* () {
      const { fs, home } = yield* prepared('pi', { ANTHROPIC_API_KEY: 'key', OPENAI_API_KEY: 'key' })

      expect(yield* fs.readDirectory(home)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
