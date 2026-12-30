import { describe, expect, it } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { harnessKeysIn, lacksHarnessKey } from './harness-keys'

const home = '/home/me'

const machine = (files: Readonly<Record<string, JsonObject>>, env: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(
    FileSystem.layerNoop({
      exists: path => Effect.succeed(path in files),
      readFileString: path => Effect.succeed(path in files ? encodeUnknownJsonStringSync(files[path]) : '')
    }),
    Path.layer,
    ConfigProvider.layer(ConfigProvider.fromUnknown(env))
  )

const claudeKey = 'sk-ant-api03-a-key-that-is-long-enough'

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
      'Claude Code with a key in the environment beside its subscription',
      { '/home/me/.claude/.credentials.json': {} },
      { ANTHROPIC_API_KEY: claudeKey, CLAUDE_CODE_OAUTH_TOKEN: 't' },
      { claude: [], pi: ['anthropic'] }
    ],
    [
      'no Claude Code whose owner refused it the key',
      { '/home/me/.claude.json': { customApiKeyResponses: { rejected: [claudeKey.slice(-20)] } } },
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
  const step = { level: 'team', harness: 'claude', backend: 'host', home, secrets: [] } as const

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

  it.effect('starts on the machine’s key in every backend that passes one, and on its own Secret', () =>
    Effect.gen(function* () {
      for (const backend of ['host', 'srt', 'vm'] as const)
        expect(yield* lacksHarnessKey({ ...step, backend })).toBeUndefined()
    }).pipe(Effect.provide(machine({}, { ANTHROPIC_API_KEY: claudeKey })))
  )

  it.effect('needs the key of the provider its model names', () =>
    Effect.gen(function* () {
      const onPi = { ...step, harness: 'pi' }

      expect(yield* lacksHarnessKey({ ...onPi, model: 'openai-codex/gpt-6' })).toContain('openai-codex on pi')
      expect(yield* lacksHarnessKey({ ...onPi, model: 'groq/llama' })).toBeUndefined()
      expect(yield* lacksHarnessKey({ ...step, secrets: ['ANTHROPIC_API_KEY'] })).toBeUndefined()
      expect(yield* lacksHarnessKey({ ...step, backend: 'vm' })).toContain('no API key for claude')
    }).pipe(Effect.provide(machine({ '/home/me/.pi/agent/auth.json': piLogin })))
  )
})
