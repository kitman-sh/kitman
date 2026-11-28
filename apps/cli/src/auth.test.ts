import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { agentCredentialForApi, readAuthStore } from './auth'
import { cliTest, join, makeDir, writeText } from './test-support'

describe('CLI AgentCredential storage', () => {
  it.live('fails closed for missing or malformed AgentCredential files', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const path = join(root, 'kitman', 'auth.json')

        expect(agentCredentialForApi(yield* readAuthStore(path), 'https://api.kitman.test', 'OpenCode')).toBeUndefined()

        yield* makeDir(join(root, 'kitman'), { recursive: true, mode: 0o700 })
        yield* writeText(path, '{ not json', { mode: 0o600 })

        expect(yield* readAuthStore(path)).toEqual({ sessions: {} })

        yield* writeText(
          path,
          '{"sessions":{},"agentCredentials":{"https://api.kitman.test":{"OpenCode":{"agentId":123,"privateKeyJwk":null}}}}',
          { mode: 0o600 }
        )

        expect(agentCredentialForApi(yield* readAuthStore(path), 'https://api.kitman.test', 'OpenCode')).toBeUndefined()
      })
    )
  )
})
