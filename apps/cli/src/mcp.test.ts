import { tmpdir } from 'node:os'
import { KitmanAgentCapabilityNames } from '@kitman/core'
import type { LoadedMcpConfig, StepToolsInput } from '@kitman/mcp'
import type { JsonObject } from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore, type AuthStore } from './auth'
import { writeUserConfig, type CliConfig } from './config'
import { McpServerStarter, runMcpServerCommand, StepMcpServerStarter } from './mcp'
import { cliTest, fakeFetch, failureMessage, jsonBody, logged, loggedErrors } from './test-support'

const apiUrl = 'https://api.kitman.test'

const scopedConfig: CliConfig = {
  apiUrl,
  activeWorkspaceId: 'ws-2',
  activeTeamId: 'team-1',
  mcpCredentialName: 'OpenCode'
}

/** Runs the MCP command against `config` and `auth`, recording each server start instead of serving stdio. */
function startMcp(
  root: string,
  setup: { readonly config: CliConfig; readonly auth: AuthStore },
  input: Omit<Parameters<typeof runMcpServerCommand>[0], 'cwd'> = {}
) {
  return Effect.gen(function* () {
    const started: LoadedMcpConfig[] = []

    yield* writeUserConfig(setup.config)
    yield* writeAuthStore(setup.auth)

    yield* runMcpServerCommand({ ...input, cwd: root }).pipe(
      Effect.provideService(McpServerStarter, config => Effect.sync(() => void started.push(config)))
    )

    return started
  })
}

/** A delegated-tool-credential endpoint that records each request body. */
function grantEndpoint(requests: Array<{ readonly url: string; readonly body: JsonObject | undefined }>) {
  return fakeFetch((url, init) => {
    requests.push({ url, body: jsonBody(init) })

    return Response.json({
      delegatedToolCredential: {
        credentialId: 'agent-1',
        hostId: 'host-1',
        status: 'active',
        capabilityNames: [...KitmanAgentCapabilityNames]
      }
    })
  })
}

// The grant endpoint never answers; a request ends only when the refresh timeout aborts it.
const stalled = fakeFetch((_url, init) =>
  Effect.runPromise(Effect.never, init?.signal ? { signal: init.signal } : undefined)
)

describe('CLI MCP runner', () => {
  it.live('starts MCP with active Workspace but without pinning persisted active Team defaults', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const started = yield* startMcp(root, {
          config: scopedConfig,
          auth: { sessions: {}, agentCredentials: { [apiUrl]: { OpenCode: agentCredential() } } }
        })

        expect(yield* logged).toBe('')
        expect(started).toHaveLength(1)
        expect(started[0]).toMatchObject({
          apiUrl,
          credentialName: 'OpenCode',
          workspaceId: 'ws-2',
          credential: { agentId: 'agent-1', hostId: 'host-1' }
        })
        expect(started[0]).not.toHaveProperty('teamId')
      })
    )
  )

  it.live('gives a Step agent its step credential alone, never the person’s session or MCP credential', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const requests: Array<{ readonly url: string; readonly body: JsonObject | undefined }> = []
          const steps: StepToolsInput[] = []

          const started = yield* startMcp(
            root,
            {
              config: scopedConfig,
              auth: {
                sessions: { [apiUrl]: { accessToken: 'human-token' } },
                agentCredentials: { [apiUrl]: { OpenCode: agentCredential() } }
              }
            },
            { fetch: grantEndpoint(requests) }
          ).pipe(Effect.provideService(StepMcpServerStarter, input => Effect.sync(() => void steps.push(input))))

          expect(started).toEqual([])
          expect(requests).toEqual([])
          expect(steps).toEqual([
            {
              apiUrl,
              stepCredential: 'step-credential',
              fileRoots: ['/runs/step', tmpdir()],
              logDir: '/runs/home/tmp',
              skillsDir: '/runs/home/kitman-skills',
              sandbox: 'vm',
              loginFile: '/opt/kitman-login/claude.json'
            }
          ])
        }),
      {
        KITMAN_STEP_CREDENTIAL: 'step-credential',
        KITMAN_STEP_WORKSPACE: '/runs/step',
        KITMAN_STEP_LOG_DIR: '/runs/home/tmp',
        KITMAN_STEP_SKILLS_DIR: '/runs/home/kitman-skills',
        KITMAN_STEP_SANDBOX: 'vm',
        KITMAN_STEP_LOGIN_FILE: '/opt/kitman-login/claude.json'
      }
    )
  )

  it.live('fails before starting stdio when credentials are missing', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const failure = yield* failureMessage(
          startMcp(root, { config: { apiUrl, mcpCredentialName: 'OpenCode' }, auth: { sessions: {} } })
        )

        expect(failure).toBe('MCP AgentCredential not found. Run kitman mcp setup --name OpenCode.')
      })
    )
  )

  it.live('passes explicit team defaults to MCP startup for fresh human-scoped credentials', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const started = yield* startMcp(
          root,
          {
            config: { apiUrl, mcpCredentialName: 'OpenCode' },
            auth: {
              sessions: {},
              agentCredentials: { [apiUrl]: { OpenCode: unscopedAgentCredential('credential-1') } }
            }
          },
          { flags: { team: 'team-explicit' } }
        )

        expect(started).toHaveLength(1)
        expect(started[0]).toMatchObject({ apiUrl, credentialName: 'OpenCode', teamId: 'team-explicit' })
        expect(started[0]).not.toHaveProperty('workspaceId')
      })
    )
  )

  it.live('refreshes delegated MCP grants before starting when a human session is available', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: Array<{ readonly url: string; readonly body: JsonObject | undefined }> = []

        const started = yield* startMcp(
          root,
          {
            config: scopedConfig,
            auth: {
              sessions: { [apiUrl]: { accessToken: 'human-token' } },
              agentCredentials: { [apiUrl]: { OpenCode: agentCredential() } }
            }
          },
          { fetch: grantEndpoint(requests) }
        )

        expect(started).toHaveLength(1)
        expect(requests).toHaveLength(1)
        expect(requests[0]?.url).toBe(`${apiUrl}/v1/delegated-tool-credentials`)
        expect(requests[0]?.body).toMatchObject({
          toolName: 'OpenCode',
          publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' },
          capabilityNames: expect.arrayContaining(['kitman_get_context_pack'])
        })
        expect(requests[0]?.body).not.toHaveProperty('privateKey')
      })
    )
  )

  it.live('starts MCP with an explicit team flag when provided', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const started = yield* startMcp(
          root,
          {
            config: scopedConfig,
            auth: { sessions: {}, agentCredentials: { [apiUrl]: { OpenCode: agentCredential() } } }
          },
          { flags: { team: 'team-flag' } }
        )

        expect(started[0]).toMatchObject({ workspaceId: 'ws-2', teamId: 'team-flag' })
      })
    )
  )

  it.live('starts stdio with the stored credential when opportunistic grant refresh stalls', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const started = yield* startMcp(
          root,
          {
            config: scopedConfig,
            auth: {
              sessions: { [apiUrl]: { accessToken: 'human-token' } },
              agentCredentials: { [apiUrl]: { OpenCode: agentCredential() } }
            }
          },
          { fetch: stalled, credentialRefreshTimeoutMs: 25 }
        ).pipe(Effect.timeout('250 millis'))

        expect(started).toHaveLength(1)
        expect(started[0]).toMatchObject({ credential: { agentId: 'agent-1', hostId: 'host-1' } })
        expect(yield* loggedErrors).toContain('MCP AgentCredential refresh failed')
        expect(yield* loggedErrors).not.toContain('private-key')
      })
    )
  )

  it.live('refreshes delegated MCP grants with explicit Team and no stored Workspace scope', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: Array<{ readonly url: string; readonly body: JsonObject | undefined }> = []

        const started = yield* startMcp(
          root,
          {
            config: { apiUrl, mcpCredentialName: 'OpenCode' },
            auth: {
              sessions: { [apiUrl]: { accessToken: 'human-token' } },
              agentCredentials: { [apiUrl]: { OpenCode: unscopedAgentCredential('agent-1') } }
            }
          },
          { flags: { team: 'team-explicit' }, fetch: grantEndpoint(requests) }
        )

        expect(started).toHaveLength(1)
        expect(requests).toHaveLength(1)
        expect(requests[0]?.url).toBe(`${apiUrl}/v1/delegated-tool-credentials`)
        expect(requests[0]?.body).toMatchObject({
          toolName: 'OpenCode',
          capabilityNames: expect.arrayContaining(['kitman_get_task'])
        })
        expect(started[0]).toMatchObject({ teamId: 'team-explicit' })
        expect(started[0]).not.toHaveProperty('workspaceId')
      })
    )
  )
})

function agentCredential() {
  return { ...unscopedAgentCredential('agent-1'), workspaceId: 'credential-ws', teamId: 'credential-team' }
}

function unscopedAgentCredential(agentId: string) {
  return {
    agentId,
    hostId: 'host-1',
    privateKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key', d: 'private-key' },
    publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' }
  }
}
