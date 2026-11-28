import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { loadMcpConfig } from './config'
import { McpPlatformLive } from './platform'

const privateKeyJwk = { kty: 'OKP', crv: 'Ed25519', x: 'public-key', d: 'private-key' }

const publicKeyJwk = { kty: 'OKP', crv: 'Ed25519', x: 'public-key' }

/** Runs a test with an empty process environment and a scratch auth file path. */
function withAuthPath<A, E>(
  test: (authPath: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  env: Record<string, string> = {}
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-mcp-config-' })

    return yield* test(path.join(root, 'kitman', 'auth.json'))
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(McpPlatformLive, ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))))
  )
}

const writeAuth = Effect.fnUntraced(function* (authPath: string, value: JsonValue | string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  yield* fs.makeDirectory(path.dirname(authPath), { recursive: true })
  yield* fs.writeFileString(authPath, RuntimeType.isString(value) ? value : encodeJsonStringSync(value))
})

describe('MCP config loading', () => {
  it.effect('loads the named AgentCredential for the resolved API URL', () =>
    withAuthPath(authPath =>
      Effect.gen(function* () {
        yield* writeAuth(authPath, {
          sessions: { 'https://api.kitman.test': { accessToken: 'human-token' } },
          agentCredentials: {
            'https://api.kitman.test': {
              OpenCode: {
                agentId: 'agent-1',
                hostId: 'host-1',
                privateKeyJwk,
                publicKeyJwk,
                workspaceId: 'ws-1',
                teamId: 'team-1'
              }
            }
          }
        })

        expect(
          yield* loadMcpConfig({
            apiUrl: 'https://api.kitman.test/',
            credentialName: 'OpenCode',
            workspaceId: 'ws-1',
            teamId: 'team-1',
            authPath
          })
        ).toEqual({
          apiUrl: 'https://api.kitman.test',
          credentialName: 'OpenCode',
          workspaceId: 'ws-1',
          teamId: 'team-1',
          credential: {
            agentId: 'agent-1',
            hostId: 'host-1',
            privateKeyJwk,
            publicKeyJwk,
            workspaceId: 'ws-1',
            teamId: 'team-1'
          }
        })
      })
    )
  )

  it.effect('uses environment fallbacks for CLI-provided config values', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-mcp-config-' })
      const authPath = path.join(root, 'kitman', 'auth.json')

      yield* writeAuth(authPath, {
        sessions: {},
        agentCredentials: {
          'https://api.kitman.test': {
            OpenCode: { agentId: 'agent-1', privateKeyJwk, publicKeyJwk }
          }
        }
      })

      const config = yield* loadMcpConfig().pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              KITMAN_API_URL: 'https://api.kitman.test',
              KITMAN_MCP_CREDENTIAL_NAME: 'OpenCode',
              KITMAN_WORKSPACE_ID: 'ws-env',
              KITMAN_TEAM_ID: 'team-env',
              KITMAN_AUTH_PATH: authPath
            })
          )
        )
      )

      expect(config).toMatchObject({
        apiUrl: 'https://api.kitman.test',
        credentialName: 'OpenCode',
        workspaceId: 'ws-env',
        teamId: 'team-env',
        credential: { agentId: 'agent-1' }
      })
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('does not treat stored AgentCredential scope as active MCP defaults', () =>
    withAuthPath(authPath =>
      Effect.gen(function* () {
        yield* writeAuth(authPath, {
          sessions: {},
          agentCredentials: {
            'https://api.kitman.test': {
              OpenCode: {
                agentId: 'agent-1',
                privateKeyJwk,
                publicKeyJwk,
                workspaceId: 'credential-ws',
                teamId: 'credential-team'
              }
            }
          }
        })

        const config = yield* loadMcpConfig({
          apiUrl: 'https://api.kitman.test',
          credentialName: 'OpenCode',
          authPath
        })

        expect(config.credential).toMatchObject({ workspaceId: 'credential-ws', teamId: 'credential-team' })
        expect(config).not.toHaveProperty('workspaceId')
        expect(config).not.toHaveProperty('teamId')
      })
    )
  )

  it.effect('fails closed with setup guidance when credentials are missing or under a different API URL', () =>
    withAuthPath(authPath =>
      Effect.gen(function* () {
        yield* writeAuth(authPath, {
          sessions: {},
          agentCredentials: {
            'https://other.kitman.test': {
              OpenCode: { agentId: 'agent-1', privateKeyJwk, publicKeyJwk }
            }
          }
        })

        const error = yield* Effect.flip(
          loadMcpConfig({ apiUrl: 'https://api.kitman.test', credentialName: 'OpenCode', authPath })
        )

        expect(error).toMatchObject({ code: 'missing_credentials' })
        expect(error.message).toContain('Run kitman mcp setup --name OpenCode')
      })
    )
  )

  it.effect('fails closed for malformed auth files and malformed credential entries', () =>
    withAuthPath(authPath =>
      Effect.gen(function* () {
        const load = loadMcpConfig({ apiUrl: 'https://api.kitman.test', credentialName: 'OpenCode', authPath })

        yield* writeAuth(authPath, '{ not json')
        expect(yield* Effect.flip(load)).toMatchObject({ code: 'malformed_credentials' })

        yield* writeAuth(authPath, {
          sessions: {},
          agentCredentials: {
            'https://api.kitman.test': {
              OpenCode: { agentId: 'agent-1', privateKeyJwk: { kty: 'OKP' }, publicKeyJwk }
            }
          }
        })

        expect(yield* Effect.flip(load)).toMatchObject({ code: 'malformed_credentials' })
      })
    )
  )
})
