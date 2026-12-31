import { describe, expect, it } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { ChildProcessSpawner } from 'effect/process'
import { harnessKeysIn, lacksHarnessKey, loginOnlyProvidersIn } from './harness-keys'

const home = '/home/me'

const machine = (files: Readonly<Record<string, JsonObject>>, env: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(
    FileSystem.layerNoop({
      exists: path => Effect.succeed(path in files),
      readFileString: path => Effect.succeed(path in files ? encodeUnknownJsonStringSync(files[path]) : '')
    }),
    Path.layer,
    ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die('unused'))
    )
  )

const claudeKey = 'sk-ant-api03-a-key-that-is-long-enough'

const answered = (answer: 'approved' | 'rejected') => ({
  '/home/me/.claude.json': { customApiKeyResponses: { [answer]: [claudeKey.slice(-20)] } }
})

const chatGptLogin = { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: 'chatgpt' } }

const piLogin = {
  anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
  'openai-codex': { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
  groq: { type: 'api_key', key: 'gsk' }
}

describe('the Harnesses an API key signs in', () => {
  it.effect.each([
    [
      'none for subscriptions alone',
      { '/home/me/.claude/.credentials.json': {}, '/home/me/.codex/auth.json': chatGptLogin },
      { CLAUDE_CODE_OAUTH_TOKEN: 't' },
      {}
    ],
    [
      'Claude Code with a key in the environment its owner approved, beside its subscription',
      { '/home/me/.claude/.credentials.json': {}, ...answered('approved') },
      { ANTHROPIC_API_KEY: claudeKey, CLAUDE_CODE_OAUTH_TOKEN: 't' },
      { claude: [], pi: ['anthropic'] }
    ],
    [
      'no Claude Code whose owner refused it the key',
      answered('rejected'),
      { ANTHROPIC_API_KEY: claudeKey },
      { pi: ['anthropic'] }
    ],
    [
      'no Claude Code whose owner was never asked about the key',
      { '/home/me/.claude/.credentials.json': {} },
      { ANTHROPIC_API_KEY: claudeKey },
      { pi: ['anthropic'] }
    ],
    [
      'Codex logged in with a key',
      { '/home/me/.codex/auth.json': { auth_mode: 'apikey', OPENAI_API_KEY: 'sk', tokens: null } },
      {},
      { codex: [] }
    ],
    [
      'no Codex on a ChatGPT login, whatever key is in the environment',
      { '/home/me/.codex/auth.json': chatGptLogin },
      { OPENAI_API_KEY: 'sk' },
      { pi: ['openai'] }
    ],
    ['Codex with a key in the environment and no login', {}, { OPENAI_API_KEY: 'sk' }, { codex: [], pi: ['openai'] }],
    [
      'Pi with the providers it has a key of',
      {
        '/home/me/.pi/agent/auth.json': piLogin,
        '/home/me/.pi/agent/models.json': { providers: { local: { apiKey: 'k' }, bare: {} } }
      },
      { GEMINI_API_KEY: 'g' },
      { pi: ['google', 'groq', 'local'] }
    ]
  ] as const)('are %s', ([, files, env, keys]) =>
    harnessKeysIn('host', home).pipe(
      Effect.map(found => expect(found).toEqual(keys)),
      Effect.provide(machine(files, env))
    )
  )

  it.effect('are none in docker, which gives a Step its own Secrets alone', () =>
    harnessKeysIn('docker', home).pipe(
      Effect.map(found => expect(found).toEqual({})),
      Effect.provide(machine({}, { ANTHROPIC_API_KEY: claudeKey }))
    )
  )
})

describe('a Step while subscription logins are blocked', () => {
  const step = { level: 'team', harness: 'claude', backend: 'host', home, secrets: {} } as const

  it.effect('may not start on a machine without a key, and is told the policy and its level', () =>
    lacksHarnessKey(step).pipe(
      Effect.map(why =>
        expect(why).toBe(
          'Subscription logins are blocked by the Team (policy "subscriptions"), and there is no API key for claude here, so the agent was not started.'
        )
      ),
      Effect.provide(machine({}, { CLAUDE_CODE_OAUTH_TOKEN: 't' }))
    )
  )

  it.effect('starts on the machine’s key in every backend that passes one', () =>
    Effect.gen(function* () {
      for (const backend of ['host', 'srt', 'vm'] as const)
        expect(yield* lacksHarnessKey({ ...step, backend })).toBeUndefined()
    }).pipe(Effect.provide(machine(answered('approved'), { ANTHROPIC_API_KEY: claudeKey })))
  )

  it.effect('starts on its own key, unless the machine’s owner refused Claude Code that key', () => {
    const own = { ...step, secrets: { ANTHROPIC_API_KEY: claudeKey } }
    const approvedOther = 'sk-ant-api03-another-key-that-is-long'

    const refusedOwn = {
      '/home/me/.claude.json': {
        customApiKeyResponses: { approved: [approvedOther.slice(-20)], rejected: [claudeKey.slice(-20)] }
      }
    }

    return Effect.gen(function* () {
      expect(yield* lacksHarnessKey(own).pipe(Effect.provide(machine({})))).toBeUndefined()

      const refusing = machine(refusedOwn, { ANTHROPIC_API_KEY: approvedOther })

      expect(yield* lacksHarnessKey(own).pipe(Effect.provide(refusing))).toContain('no API key for claude')
      expect(yield* lacksHarnessKey({ ...own, backend: 'srt' }).pipe(Effect.provide(refusing))).toBeUndefined()
    })
  })

  it.effect('needs a key of its own in docker, which gives it none of the machine’s', () =>
    Effect.gen(function* () {
      const inDocker = { ...step, backend: 'docker' } as const

      expect(yield* lacksHarnessKey(inDocker)).toContain('no API key for claude')
      expect(yield* lacksHarnessKey({ ...inDocker, secrets: { ANTHROPIC_API_KEY: claudeKey } })).toBeUndefined()

      const codex = { ...inDocker, harness: 'codex', secrets: { OPENAI_API_KEY: 'sk' } }

      expect(yield* lacksHarnessKey(codex)).toBeUndefined()
      expect(yield* lacksHarnessKey({ ...codex, backend: 'host' })).toContain('no API key for codex')
    }).pipe(Effect.provide(machine({ '/home/me/.codex/auth.json': chatGptLogin }, { ANTHROPIC_API_KEY: claudeKey })))
  )

  it.effect('needs the key of the provider its model names', () =>
    Effect.gen(function* () {
      const onPi = { ...step, harness: 'pi' }

      expect(yield* lacksHarnessKey({ ...onPi, model: 'openai-codex/gpt-6' })).toContain('openai-codex on pi')
      expect(yield* lacksHarnessKey({ ...onPi, model: 'groq/llama' })).toBeUndefined()

      const withOpenAi = { ...onPi, secrets: { OPENAI_API_KEY: 'sk' } }

      expect(yield* lacksHarnessKey({ ...withOpenAi, model: 'openai/gpt-6' })).toBeUndefined()
      expect(yield* lacksHarnessKey({ ...withOpenAi, model: 'groq/llama' })).toBeUndefined()
      expect(yield* lacksHarnessKey({ ...withOpenAi, model: 'anthropic/claude-opus-5-6' })).toContain('anthropic on pi')
      expect(yield* lacksHarnessKey({ ...step, backend: 'vm' })).toContain('no API key for claude')
    }).pipe(Effect.provide(machine({ '/home/me/.pi/agent/auth.json': piLogin })))
  )

  it.effect('finds providers with only an OAuth login left out and named for Pi and OpenCode', () =>
    Effect.gen(function* () {
      const piLeftOut = yield* loginOnlyProvidersIn('pi', home, { OPENAI_API_KEY: 'sk' }).pipe(
        Effect.provide(
          machine({
            '/home/me/.pi/agent/auth.json': {
              anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
              openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
              'openai-codex': { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
              groq: { type: 'api_key', key: 'gsk' }
            }
          })
        )
      )

      expect(piLeftOut).toEqual(['anthropic', 'openai-codex'])

      const opencodeLeftOut = yield* loginOnlyProvidersIn('opencode', home, {}, 'opencode').pipe(
        Effect.provide(
          machine(
            {
              '/home/me/.local/share/opencode/auth.json': {
                anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
                'github-copilot': { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
                google: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
                openrouter: { type: 'api', key: 'or' }
              }
            },
            { ANTHROPIC_API_KEY: claudeKey }
          )
        )
      )

      expect(opencodeLeftOut).toEqual(['github-copilot', 'google'])
    })
  )

  it.effect('recognizes Pi and OpenCode API keys for vm when subscription logins are blocked', () =>
    Effect.gen(function* () {
      expect(yield* lacksHarnessKey({ ...step, harness: 'pi', backend: 'vm' })).toBeUndefined()
      expect(yield* lacksHarnessKey({ ...step, harness: 'opencode', backend: 'vm' })).toBeUndefined()
    }).pipe(Effect.provide(machine({}, { GEMINI_API_KEY: 'g' })))
  )
})
