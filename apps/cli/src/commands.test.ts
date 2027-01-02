import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { describe, expect, it, test } from '@effect/vitest'
import {
  defaultRunnerSettings,
  KitmanAgentCapabilityNames,
  feedbackPayloadText,
  type RepoBinding,
  runnerSettingChanges,
  type RunnerSettingName,
  RunnerSettingsUpdate,
  SimilarInput,
  SimilarKinds,
  WorkspaceEmbedderUsage
} from '@kitman/core'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import { agentCredentialForApi, readAuthStore, storeAgentCredential, writeAuthStore } from './auth'
import { readUserConfig, writeUserConfig } from './config'
import {
  agentStepRan,
  agentStepRunOutcome,
  deferredStalledVerification,
  deferredUnfetchedVerification,
  deferredWithoutEnvironment,
  herdrRunnerRootDir,
  loopRunnerCapabilities,
  parseCommand,
  runEffect,
  RunnerKvmDevice,
  TuiLauncher
} from './commands'
import { generatedOpenApiSchemas } from '@kitman-sh/sdk'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as TestClock from 'effect/testing/TestClock'
import { CheckStalled, herdrRunnerCapabilities } from '@kitman/agent-runtime'
import { Engine, EngineRefused, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import { environmentLostOutcome } from '@kitman/agent-runtime/environment/step-environment'
import { CheckEnvironmentLost } from '@kitman/agent-runtime/environment-shell'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { HerdrCore, HerdrCoreIncompatible, HerdrCoreMissing } from '@kitman/agent-runtime/herdr-core-connection'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { CliError } from './errors'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { OpenHerdrCore } from './runner-startup'
import { ServiceManager } from './init'
import { McpServerStarter } from './mcp'
import { generateAgentKeyPair } from './mcp-auth'
import { Git } from './repo-binding-setup'
import type { LoadedMcpConfig } from '@kitman/mcp'
import * as Schema from 'effect/Schema'
import * as Stdio from 'effect/Stdio'
import * as Terminal from 'effect/Terminal'
import {
  chdirScoped,
  cliTest,
  failureMessage,
  fakeFetch,
  fakeServiceManager,
  join,
  jsonBody,
  withBody,
  logged,
  loggedErrors,
  loggedErrorLines,
  loggedLines,
  unconnectable,
  readText,
  withFetch,
  makeDir,
  writeText
} from './test-support'

const cannedGitOutput = new Map([
  ['remote get-url origin', 'git@gitlab.com:acme/kitman/platform.git'],
  ['branch --show-current', 'task/setup'],
  ['rev-parse HEAD', 'abc123'],
  ['symbolic-ref --quiet --short refs/remotes/origin/HEAD', 'origin/master']
])

const cannedGit = (args: readonly string[]) => Effect.succeed(cannedGitOutput.get(args.join(' ')) ?? '')

const run = (args: readonly string[], fetch?: typeof globalThis.fetch) => runEffect(args).pipe(withFetch(fetch))

type CliFixtureOverrides = {
  readonly [field: string]: RuntimeType.JsonValue
}

describe('command parser', () => {
  test('local loop runner advertises host execution and no SandboxBackend', () => {
    expect(loopRunnerCapabilities()).toMatchObject({
      runs: { supported: true, executionBackends: ['host'], sandboxBackends: [] },
      harnesses: ['opencode', 'claude-code', 'codex', 'pi'],
      executionBackends: ['host'],
      sandboxBackends: []
    })
  })

  test('lists mission Proposals by target type', () => {
    expect(parseCommand(['proposal', 'list', '--target-type', 'mission'])).toEqual({
      group: 'proposal',
      action: 'list',
      args: [],
      flags: { targetType: 'mission' }
    })
  })

  test('parses workspace and team commands', () => {
    expect(parseCommand(['workspace', 'create', 'Demo Team'])).toEqual({
      group: 'workspace',
      action: 'create',
      args: ['Demo Team'],
      flags: {}
    })
    expect(parseCommand(['team', 'use', 'platform'])).toEqual({
      group: 'team',
      action: 'use',
      args: ['platform'],
      flags: {}
    })
    expect(parseCommand(['runner', 'heartbeat', '--runner', 'runner-1'])).toEqual({
      group: 'runner',
      action: 'heartbeat',
      args: [],
      flags: { runnerId: 'runner-1' }
    })
    expect(parseCommand(['runner', 'start', '--runner', 'runner-1'])).toEqual({
      group: 'runner',
      action: 'start',
      args: [],
      flags: { runnerId: 'runner-1' }
    })
    expect(() => parseCommand(['runner', 'start', '--runner', 'runner-1', '--backend', 'herdr'])).toThrow(
      'runner start accepts only a Runner identity'
    )
    expect(
      parseCommand([
        'runner',
        'rescope',
        '--runner',
        'runner-1',
        '--scope-type',
        'workspace',
        '--team-access',
        'selected'
      ])
    ).toEqual({
      group: 'runner',
      action: 'rescope',
      args: [],
      flags: { runnerId: 'runner-1', scopeType: 'workspace', teamAccess: 'selected' }
    })
    expect(parseCommand(['runner', 'grant', 'add', '--runner', 'runner-1', '--team', 'team-1'])).toEqual({
      group: 'runner',
      action: 'grant',
      args: ['add'],
      flags: { runnerId: 'runner-1', team: 'team-1' }
    })
    expect(parseCommand(['mcp', 'setup', '--name', 'OpenCode'])).toEqual({
      group: 'mcp',
      action: 'setup',
      args: [],
      flags: { name: 'OpenCode' }
    })
    expect(parseCommand(['team', 'list', '--json'])).toEqual({
      group: 'team',
      action: 'list',
      args: [],
      flags: { json: true }
    })
    expect(parseCommand(['team', 'repo-bindings', 'platform'])).toEqual({
      group: 'team',
      action: 'repo-bindings',
      args: ['platform'],
      flags: {}
    })
    expect(parseCommand(['team', 'add-repo-binding', '--from-current-repo'])).toEqual({
      group: 'team',
      action: 'add-repo-binding',
      args: [],
      flags: { fromCurrentRepo: true }
    })
    expect(
      parseCommand([
        'team',
        'add-repo-binding',
        'platform',
        '--provider',
        'gitlab',
        '--host',
        'gitlab.com',
        '--owner',
        'acme',
        '--name',
        'acme',
        '--repository-url',
        'https://gitlab.com/acme/acme.git',
        '--default-branch',
        'main',
        '--expected-branch',
        'feature/auth',
        '--expected-commit-sha',
        'abc123',
        '--credential',
        'runner-secret:GITLAB_TOKEN:env'
      ])
    ).toEqual({
      group: 'team',
      action: 'add-repo-binding',
      args: ['platform'],
      flags: {
        provider: 'gitlab',
        host: 'gitlab.com',
        hosts: ['gitlab.com'],
        owner: 'acme',
        name: 'acme',
        repositoryUrl: 'https://gitlab.com/acme/acme.git',
        defaultBranch: 'main',
        expectedBranch: 'feature/auth',
        expectedCommitSha: 'abc123',
        credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }]
      }
    })
    expect(parseCommand(['config', 'show'])).toEqual({ group: 'config', action: 'show', args: [], flags: {} })
    expect(parseCommand(['config', 'show', '--json'])).toEqual({
      group: 'config',
      action: 'show',
      args: [],
      flags: { json: true }
    })
  })

  test('parses task/work commands', () => {
    expect(parseCommand(['task', 'thread', 'task-1', '--limit', '10'])).toEqual({
      group: 'task',
      action: 'thread',
      args: ['task-1'],
      flags: { limit: 10 }
    })
    expect(parseCommand(['task', 'note', 'task-1', 'Started', 'investigation', '--session', 'session-1'])).toEqual({
      group: 'task',
      action: 'note',
      args: ['task-1', 'Started', 'investigation'],
      flags: { sessionId: 'session-1' }
    })
    expect(parseCommand(['task', 'decision', 'task-1', '--content', 'Use the existing route'])).toEqual({
      group: 'task',
      action: 'decision',
      args: ['task-1'],
      flags: { content: 'Use the existing route' }
    })
    expect(parseCommand(['task', 'sessions', 'task-1'])).toEqual({
      group: 'task',
      action: 'sessions',
      args: ['task-1'],
      flags: {}
    })
    expect(parseCommand(['task', 'session-updates', 'session-1'])).toEqual({
      group: 'task',
      action: 'session-updates',
      args: ['session-1'],
      flags: {}
    })
    expect(
      parseCommand([
        'task',
        'upload-asset',
        'task-1',
        './report.txt',
        '--content-type',
        'text/plain',
        '--filename',
        'report.txt',
        '--session',
        'session-1'
      ])
    ).toEqual({
      group: 'task',
      action: 'upload-asset',
      args: ['task-1', './report.txt'],
      flags: { contentType: 'text/plain', filename: 'report.txt', sessionId: 'session-1' }
    })
  })

  test('parses Memory command flags', () => {
    expect(
      parseCommand([
        'memory',
        'list',
        '--status',
        'proposed',
        '--scope-type',
        'team',
        '--scope-id',
        'team-1',
        '--limit',
        '25'
      ])
    ).toEqual({
      group: 'memory',
      action: 'list',
      args: [],
      flags: { status: 'proposed', scopeType: 'team', scopeId: 'team-1', limit: 25 }
    })
    expect(
      parseCommand(['memory', 'propose', '--scope-type', 'task', '--scope-id', 'task-1', '--content', 'Remember this'])
    ).toEqual({
      group: 'memory',
      action: 'propose',
      args: [],
      flags: { scopeType: 'task', scopeId: 'task-1', content: 'Remember this' }
    })
    expect(parseCommand(['memory', 'propose', '--scope-type', 'kit', '--scope-id', 'kit-1', '--stdin'])).toEqual({
      group: 'memory',
      action: 'propose',
      args: [],
      flags: { scopeType: 'kit', scopeId: 'kit-1', stdin: true }
    })
    expect(parseCommand(['memory', 'add', 'Remember this', '--vision', 'growth'])).toEqual({
      group: 'memory',
      action: 'add',
      args: ['Remember this'],
      flags: { vision: 'growth' }
    })
    expect(parseCommand(['memory', 'list', '--mission', 'launch'])).toEqual({
      group: 'memory',
      action: 'list',
      args: [],
      flags: { mission: 'launch' }
    })
    expect(() => parseCommand(['memory', 'list', '--limit', '0'])).toThrow('Invalid limit: 0')
    expect(() => parseCommand(['memory', 'list', '--limit', '101'])).toThrow('Invalid limit: 101')
  })

  test('parses ContextPack command flags', () => {
    expect(parseCommand(['context', 'task-1'])).toEqual({ group: 'context', action: 'task-1', args: [], flags: {} })
    expect(parseCommand(['context', 'task-1', '--mode', 'planning', '--json'])).toEqual({
      group: 'context',
      action: 'task-1',
      args: [],
      flags: { mode: 'planning', json: true }
    })
    expect(() => parseCommand(['context', 'task-1', '--mode', 'invalid'])).toThrow('Invalid context mode: invalid')
  })

  test('parses Loop runner command flags', () => {
    expect(
      parseCommand([
        'loop',
        'runner',
        '--runner',
        'runner-1',
        '--iterations',
        '2',
        '--poll-interval-ms',
        '250',
        '--verbose'
      ])
    ).toEqual({
      group: 'loop',
      action: 'runner',
      args: [],
      flags: {
        runnerId: 'runner-1',
        iterations: 2,
        pollIntervalMs: 250,
        verbose: true
      }
    })
  })

  test('parses operational Loop lifecycle command flags', () => {
    expect(
      parseCommand([
        'loop',
        'run',
        'start',
        'loop-1',
        '--task',
        'task-1',
        '--input',
        '{"mode":"safe"}',
        '--await',
        '--idempotency-key',
        'start-1',
        '--json'
      ])
    ).toEqual({
      group: 'loop',
      action: 'run',
      args: ['start', 'loop-1'],
      flags: {
        taskId: 'task-1',
        input: '{"mode":"safe"}',
        inputs: ['{"mode":"safe"}'],
        awaitResult: true,
        idempotencyKey: 'start-1',
        json: true
      }
    })
    expect(
      parseCommand([
        'loop',
        'run',
        'watch',
        'run-1',
        '--after',
        'cursor-1',
        '--wait-seconds',
        '25',
        '--include-descendants',
        '--limit',
        '10'
      ])
    ).toEqual({
      group: 'loop',
      action: 'run',
      args: ['watch', 'run-1'],
      flags: { after: 'cursor-1', waitSeconds: 25, includeDescendants: true, limit: 10 }
    })
    expect(parseCommand(['runner', 'bootstrap', '--local', '--profile', 'local-fast'])).toEqual({
      group: 'runner',
      action: 'bootstrap',
      args: [],
      flags: { local: true, profile: 'local-fast' }
    })
    expect(
      parseCommand(['delivery', 'reconcile', 'delivery-1', '--input', '{}', '--idempotency-key', 'delivery-1'])
    ).toEqual({
      group: 'delivery',
      action: 'reconcile',
      args: ['delivery-1'],
      flags: { input: '{}', inputs: ['{}'], idempotencyKey: 'delivery-1' }
    })
  })
})

/** Kitman keeping runner-1's settings and the history of their changes; one from before the setting `unknown`, if given. */
const fakeRunnerSettings = (unknown?: RunnerSettingName) => {
  let settings = { ...defaultRunnerSettings(true) }

  const view = () => ({
    ...runner(),
    settings: Object.fromEntries(Object.entries(settings).filter(([setting]) => setting !== unknown))
  })

  const changes: object[] = []

  const fetch = fakeFetch((input, init) => {
    const pathname = new URL(input.toString()).pathname

    if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

    if (pathname === '/v1/runners/runner-1/settings' && init?.method === 'PATCH') {
      const update = jsonBody(init)

      if (!Schema.is(RunnerSettingsUpdate)(update)) return new Response(null, { status: 400 })
      const after = { ...settings, ...update }

      for (const change of runnerSettingChanges(settings, after))
        changes.unshift({
          id: `change-${changes.length}`,
          ...change,
          actorType: 'human',
          actorId: 'user-1',
          source: 'person',
          changedAt: '2026-12-25T10:00:00.000Z'
        })
      settings = after

      return Response.json(view())
    }

    if (pathname === '/v1/runners/runner-1/state') return Response.json(view())

    if (pathname === '/v1/runners/runner-1/settings/history') return Response.json({ items: changes })

    return new Response(null, { status: 404 })
  })

  return { fetch }
}

describe('CLI commands', () => {
  it.live('top-level help leads with kitman init and mentions MCP commands', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* run(['--help'])

        expect(yield* logged).toContain('kitman init [--yes]')
        expect(yield* logged).not.toContain('login|')
        expect(yield* logged).toContain('mcp')
      })
    )
  )

  test('parses governed Fix Flow actions for Task and run recovery', () => {
    expect(parseCommand(['task', 'fix-flow', 'task-1', '--action', 'refresh_context', '--json'])).toEqual({
      group: 'task',
      action: 'fix-flow',
      args: ['task-1'],
      flags: { fixFlowAction: 'refresh_context', json: true }
    })
    expect(parseCommand(['run', 'fix-flow', 'run-1', '--action', 'retry', '--step-key', 'verify'])).toEqual({
      group: 'run',
      action: 'fix-flow',
      args: ['run-1'],
      flags: { fixFlowAction: 'retry', stepKey: 'verify' }
    })
    expect(() => parseCommand(['task', 'fix-flow', 'task-1', '--action', 'not-a-fix-flow-action'])).toThrow(
      'Invalid Fix Flow action'
    )
  })

  it.live('no-args launches the TUI only for interactive TTYs', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let launchCount = 0
        const launcher = Effect.sync(() => (launchCount += 1))

        const terminal = (isTerminal: boolean) =>
          Stdio.layerTest({ stdinIsTerminal: Effect.succeed(isTerminal), stdoutIsTerminal: Effect.succeed(isTerminal) })

        yield* run([]).pipe(Effect.provide(terminal(false)), Effect.provideService(TuiLauncher, launcher))
        yield* run([]).pipe(Effect.provide(terminal(true)), Effect.provideService(TuiLauncher, launcher))

        yield* run(['--help'])

        expect(launchCount).toBe(1)
        expect((yield* loggedLines).filter(entry => entry.includes('Usage: kitman'))).toHaveLength(2)
      })
    )
  )

  it.live('config show prints resolved non-secret config and active sources', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* chdirScoped(root)

        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'user-ws',
          activeTeamId: 'user-team'
        })
        yield* writeUserConfig(
          { activeWorkspaceId: 'local-ws', activeTeamId: 'local-team' },
          join(root, '.kitman/config.json')
        )
        yield* writeAuthStore({
          sessions: { 'https://api.kitman.test': { accessToken: 'secret-access', refreshToken: 'secret-refresh' } }
        })

        yield* run(['config', 'show'])
        yield* run(['config', 'show', '--json'])

        const textOutput = (yield* loggedLines)[0] ?? ''
        expect(textOutput).toContain('API URL')
        expect(textOutput).toContain('https://api.kitman.test')
        expect(textOutput).toContain('Active workspace')
        expect(textOutput).toContain('local-ws')
        expect(textOutput).toContain('Active team')
        expect(textOutput).toContain('local-team')
        expect(textOutput).toContain(join(root, 'kitman/config.json'))
        expect(textOutput).toContain(join(root, '.kitman/config.json'))
        expect(textOutput).toContain('localConfig')
        expect(textOutput).not.toContain('accessToken')
        expect(textOutput).not.toContain('refreshToken')
        expect(textOutput).not.toContain('secret-access')
        expect(textOutput).not.toContain('secret-refresh')

        const jsonOutput = decodeJsonStringSync((yield* loggedLines)[1] ?? '{}')
        expect(jsonOutput).toMatchObject({
          apiUrl: 'https://api.kitman.test',
          activeWorkspace: 'local-ws',
          activeTeam: 'local-team',
          sources: {
            apiUrl: 'userConfig',
            activeWorkspace: 'localConfig',
            activeTeam: 'localConfig'
          },
          userConfigPath: join(root, 'kitman/config.json'),
          localConfigPath: join(root, '.kitman/config.json')
        })
        expect(encodeUnknownJsonStringSync(jsonOutput)).not.toContain('accessToken')
        expect(encodeUnknownJsonStringSync(jsonOutput)).not.toContain('refreshToken')
        expect(encodeUnknownJsonStringSync(jsonOutput)).not.toContain('secret-access')
        expect(encodeUnknownJsonStringSync(jsonOutput)).not.toContain('secret-refresh')
      })
    )
  )

  it.live('commands use the same local config precedence reported by config show', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: string[] = []

        yield* chdirScoped(root)

        const fetch = fakeFetch(input => {
          requests.push(input.toString())

          if (input.toString().endsWith('/v1/workspaces/local-ws/teams')) return Response.json({ items: [] })

          if (input.toString().includes('/v1/teams/local-team/tasks')) return Response.json({ items: [] })

          return new Response(null, { status: 404 })
        })

        yield* writeUserConfig({
          apiUrl: 'https://user.kitman.test',
          activeWorkspaceId: 'user-ws',
          activeTeamId: 'user-team'
        })
        yield* writeUserConfig(
          { apiUrl: 'https://local.kitman.test', activeWorkspaceId: 'local-ws', activeTeamId: 'local-team' },
          join(root, '.kitman/config.json')
        )
        yield* writeAuthStore({ sessions: { 'https://local.kitman.test': { accessToken: 'token' } } })

        yield* run(['team', 'list'], fetch)
        yield* run(['task', 'list'], fetch)

        expect(requests).toEqual([
          'https://local.kitman.test/v1/workspaces/local-ws/teams',
          'https://local.kitman.test/v1/teams/local-team/tasks'
        ])
      })
    )
  )

  it.live('task list --status filters every page of the Team, not only the first', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch(input => {
          const url = new URL(input.toString())

          requests.push(`${url.pathname}${url.search}`)

          if (url.pathname !== '/v1/teams/team-1/tasks') return new Response(null, { status: 404 })

          return url.searchParams.get('cursor') === 'page-2'
            ? Response.json({ items: [task('task-2', 'Later', 'Done')] })
            : Response.json({ items: [task('task-1', 'Recent', 'Todo')], nextCursor: 'page-2' })
        })

        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })
        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })

        yield* run(['task', 'list', '--status', 'done', '--json'], fetch)

        expect(requests).toEqual(['/v1/teams/team-1/tasks', '/v1/teams/team-1/tasks?limit=100&cursor=page-2'])
        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({ items: [{ id: 'task-2' }] })
      })
    )
  )

  it.live('task list and show give each projected status whole in JSON, and leave it out of the table', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const projectedStatus = {
          entity: 'task',
          kind: 'needs-you',
          role: 'attention',
          word: 'Needs you',
          reason: 'Ship it?',
          since: '2026-10-09T11:00:00.000Z',
          action: { kind: 'answer' },
          facts: { openQuestions: 1 }
        }

        const asking = task('asking-task', 'Ship', 'In Progress', { projectedStatus })

        const fetch = fakeFetch(input => {
          const pathname = new URL(input).pathname

          if (pathname === '/v1/teams/team-1/tasks') return Response.json({ items: [asking] })

          if (pathname === '/v1/tasks/asking-task') return Response.json(asking)

          return pathname === '/v1/workspaces/ws-2/tasks/asking-task'
            ? Response.json({ waitingOn: { keys: ['KIT-158'], hidden: 0 } })
            : new Response(null, { status: 404 })
        })

        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })
        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })

        yield* run(['task', 'list', '--json'], fetch)
        yield* run(['task', 'show', 'asking-task', '--json'], fetch)
        yield* run(['task', 'list'], fetch)
        yield* run(['task', 'show', 'asking-task'], fetch)

        const [listed = '', shown = '', ...tables] = yield* loggedLines

        expect(decodeJsonStringSync(listed)).toMatchObject({ items: [{ id: 'asking-task', projectedStatus }] })
        expect(decodeJsonStringSync(shown)).toMatchObject({
          items: [{ id: 'asking-task', waitingOn: 'KIT-158', projectedStatus }]
        })
        expect(tables).toHaveLength(2)

        for (const table of tables) {
          expect(table).toContain('asking-task')
          expect(table).not.toContain('projectedStatus')
        }

        expect(tables[1]).toContain('KIT-158')
      })
    )
  )

  it.live('workspace and team use --local writes active selection to local config only', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* chdirScoped(root)

        const fetch = fakeFetch(input => {
          const url = input.toString()

          if (url.endsWith('/v1/workspaces')) return Response.json({ items: [workspace('ws-2', 'Demo Team')] })

          if (url.endsWith('/v1/workspaces/ws-2/use')) return Response.json({ ok: true })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'global-ws',
          activeTeamId: 'global-team'
        })

        yield* run(['workspace', 'use', 'ws-2', '--api-url', 'https://api.kitman.test', '--local'], fetch)
        yield* run(['team', 'use', 'team-1', '--api-url', 'https://api.kitman.test', '--local'], fetch)

        expect(yield* readUserConfig()).toMatchObject({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'global-ws',
          activeTeamId: 'global-team'
        })
        expect(yield* readUserConfig(join(root, '.kitman/config.json'))).toMatchObject({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })
      })
    )
  )

  it.live("workspace channel shows the active Workspace's release channel, and sets it", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ route: string; body?: unknown }> = []
        let releaseChannel = 'stable'

        const fetch = fakeFetch((input, init) => {
          const method = init?.method ?? 'GET'
          const route = `${method} ${new URL(input.toString()).pathname}`
          requests.push({ route, ...withBody(init) })

          if (route === 'GET /v1/workspaces')
            return Response.json({ items: [{ ...workspace('ws-2', 'Demo Team'), releaseChannel }] })

          if (route === 'PATCH /v1/workspaces/ws-2') {
            releaseChannel = 'next'

            return Response.json({ ...workspace('ws-2', 'Demo Team'), releaseChannel })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['workspace', 'channel'], fetch)
        yield* run(['workspace', 'channel', 'next'], fetch)

        expect(yield* Effect.flip(run(['workspace', 'channel', 'nightly'], fetch))).toMatchObject({
          message: 'The release channel is stable or next, not nightly'
        })
        expect(requests.filter(request => request.route.startsWith('PATCH'))).toEqual([
          { route: 'PATCH /v1/workspaces/ws-2', body: { releaseChannel: 'next' } }
        ])

        const output = yield* logged

        expect(output).toContain('Demo Team follows the stable release channel')
        expect(output).toContain('Demo Team now follows the next release channel')
      })
    )
  )

  it.live("workspace decision-limits shows the active Workspace's decision limits, and sets the ones it names", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ route: string; body?: unknown }> = []

        let decisionLimits = {
          optionsPerQuestion: 9,
          blocksPerBody: 12,
          tableRows: 50,
          chartSeries: 6,
          pointsPerSeries: 60,
          artifactHeight: 480
        }

        const fetch = fakeFetch((input, init) => {
          const method = init?.method ?? 'GET'
          const route = `${method} ${new URL(input.toString()).pathname}`
          requests.push({ route, ...withBody(init) })

          if (route === 'GET /v1/workspaces')
            return Response.json({ items: [{ ...workspace('ws-2', 'Demo Team'), decisionLimits }] })

          if (route === 'PATCH /v1/workspaces/ws-2') {
            decisionLimits = { ...decisionLimits, optionsPerQuestion: 12, artifactHeight: 600 }

            return Response.json({ ...workspace('ws-2', 'Demo Team'), decisionLimits })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['workspace', 'decision-limits'], fetch)
        yield* run(['workspace', 'decision-limits', 'optionsPerQuestion=12', 'artifactHeight=600'], fetch)

        for (const arg of ['optionsPerQuestion=', 'artifactHeight=1=2', 'chartSeries=0', 'tableRows=-2'])
          expect(yield* Effect.flip(run(['workspace', 'decision-limits', arg], fetch))).toMatchObject({
            message: expect.stringContaining('<limit>=<whole number>')
          })
        expect(yield* Effect.flip(run(['workspace', 'decision-limits', 'options=12'], fetch))).toMatchObject({
          message:
            'Set a decision limit as <limit>=<whole number>, with a limit of optionsPerQuestion, blocksPerBody, tableRows, chartSeries, pointsPerSeries, artifactHeight, not options=12'
        })
        expect(requests.filter(request => request.route.startsWith('PATCH'))).toEqual([
          {
            route: 'PATCH /v1/workspaces/ws-2',
            body: { decisionLimits: { optionsPerQuestion: 12, artifactHeight: 600 } }
          }
        ])

        const output = yield* logged

        expect(output).toContain("Demo Team's decision limits:\n  optionsPerQuestion: 9")
        expect(output).toContain("Demo Team's decision limits are now:\n  optionsPerQuestion: 12")
        expect(output).toContain('  artifactHeight: 600')
      })
    )
  )

  it.live("feedback agents shows whether the Workspace's agents send Kitman Feedback bugs, and sets it", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ route: string; body?: unknown }> = []
        let stored: string | null = null

        const fetch = fakeFetch((input, init) => {
          const method = init?.method ?? 'GET'
          const route = `${method} ${new URL(input.toString()).pathname}`
          requests.push({ route, ...withBody(init) })

          if (route === 'GET /v1/workspaces/ws-2/feedback/agents')
            return Response.json({ hosting: 'cloud', stored, agentFeedbackBugs: stored ?? 'on' })

          if (route === 'PUT /v1/workspaces/ws-2/feedback/agents') {
            stored = 'off'

            return Response.json({ hosting: 'cloud', stored, agentFeedbackBugs: stored })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['feedback', 'agents'], fetch)
        yield* run(['feedback', 'agents', 'off'], fetch)

        expect(yield* Effect.flip(run(['feedback', 'agents', 'ideas'], fetch))).toMatchObject({
          message: "Agents' Kitman Feedback bugs are on or off, not ideas"
        })
        expect(requests.filter(request => request.route.startsWith('PUT'))).toEqual([
          { route: 'PUT /v1/workspaces/ws-2/feedback/agents', body: { agentFeedbackBugs: 'off' } }
        ])

        const output = yield* logged

        expect(output).toContain(
          "Agents in this Workspace send Kitman Feedback bugs, the default when on Kitman's cloud"
        )
        expect(output).toContain('Agents in this Workspace do not send Kitman Feedback bugs')
      })
    )
  )

  it.live('feedback send shows the exact preview and sends only after confirmation', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ route: string; body?: unknown }> = []
        const payload = { kind: 'bug', text: 'Sync hangs', kitmanVersion: '0.12.3', hosting: 'cloud' } as const

        const fetch = fakeFetch((input, init) => {
          const route = `${init?.method ?? 'GET'} ${new URL(input.toString()).pathname}`
          requests.push({ route, ...withBody(init) })

          if (route === 'POST /v1/workspaces/ws-2/feedback/preview')
            return Response.json({ payload, previewToken: 'tok' })

          if (route === 'POST /v1/workspaces/ws-2/feedback')
            return Response.json({ id: 'fb-1', kind: 'bug', status: 'received' })

          return new Response(null, { status: 404 })
        })

        const replies = ['n', 'y']
        const prompts: string[] = []

        const terminal = Terminal.make({
          columns: Effect.succeed(80),
          rows: Effect.succeed(24),
          size: Effect.die('not interactive'),
          readInput: Effect.die('not interactive'),
          readLine: Effect.sync(() => replies.shift() ?? ''),
          display: text => Effect.sync(() => void prompts.push(text))
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const send = run(['feedback', 'send', 'bug', 'Sync hangs', '--run', 'run-1'], fetch).pipe(
          Effect.provideService(Terminal.Terminal, terminal)
        )

        yield* send

        expect(requests).toEqual([
          {
            route: 'POST /v1/workspaces/ws-2/feedback/preview',
            body: { kind: 'bug', text: 'Sync hangs', runIds: ['run-1'] }
          }
        ])
        expect(yield* logged).toContain(feedbackPayloadText(payload))
        expect(yield* logged).toContain('Nothing sent')

        yield* send

        expect(requests.at(-1)).toEqual({ route: 'POST /v1/workspaces/ws-2/feedback', body: { previewToken: 'tok' } })
        expect(prompts).toEqual(['Send it to Kitman? [y/N] ', 'Send it to Kitman? [y/N] '])
        expect(yield* logged).toContain('Sent your bug to Kitman (fb-1)')
      })
    )
  )

  it.live("feedback list shows the Workspace's Feedback with its status and resolution, as text", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const routes: string[] = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const route = `${init?.method ?? 'GET'} ${url.pathname}`
          routes.push(`${route}${url.search}`)

          if (route === 'GET /v1/workspaces/ws-2/feedback')
            return Response.json({
              items: [
                {
                  id: 'fb-1',
                  kind: 'bug',
                  payload: { kind: 'bug', text: 'Sync hangs\nafter login', kitmanVersion: '0.12.3', hosting: 'cloud' },
                  status: 'resolved',
                  resolution: 'Sync no longer hangs\nfb-9  declined\u001b[2J',
                  fixReleaseTag: '0.12.4',
                  createdAt: '2026-12-06T10:00:00.000Z'
                },
                { id: 'fb-2', kind: 'idea', status: 'triaged', createdAt: '2026-12-05T10:00:00.000Z' },
                {
                  id: 'fb-3',
                  kind: 'idea',
                  status: 'failed',
                  failureReason: 'Field text is missing or invalid',
                  createdAt: '2026-12-04T10:00:00.000Z'
                }
              ],
              ...(url.searchParams.has('cursor') ? undefined : { nextCursor: 'page-2' })
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['feedback', 'list', '--limit', '2'], fetch)

        const output = yield* logged

        expect(output).toContain(
          [
            'bug  resolved  2026-12-06  fb-1',
            '    Sync hangs',
            '    after login',
            '  Resolution:',
            '    Sync no longer hangs',
            '    fb-9  declined\\u{1b}[2J',
            '  Fixed in:',
            '    0.12.4'
          ].join('\n')
        )
        expect(output).not.toContain('\u001b')
        expect(output).toContain(
          [
            'idea  triaged  2026-12-05  fb-2',
            '  Sent by someone else in this Workspace; only its sender sees what it said'
          ].join('\n')
        )
        expect(output).toContain(
          [
            'idea  failed  2026-12-04  fb-3',
            '  Sent by someone else in this Workspace; only its sender sees what it said',
            '  Not sent:',
            '    Field text is missing or invalid'
          ].join('\n')
        )
        expect(output).toContain('More: kitman feedback list --workspace ws-2 --limit 2 --cursor page-2')

        yield* run(['feedback', 'list', '--cursor', 'page-2'], fetch)
        expect(routes).toEqual([
          'GET /v1/workspaces/ws-2/feedback?limit=2',
          'GET /v1/workspaces/ws-2/feedback?cursor=page-2'
        ])
        expect(yield* Effect.flip(run(['feedback', 'list', '--team', 't'], fetch))).toMatchObject({
          message: 'Usage: kitman feedback list [--limit <n>] [--cursor <cursor>] [--workspace <id>]'
        })
        expect(yield* Effect.flip(run(['feedback', 'list', '--limit', '500'], fetch))).toMatchObject({
          message: '--limit takes a whole number from 1 to 100, not 500'
        })
      })
    )
  )

  it.live(
    "feedback list's continuation keeps the chosen Workspace and API, and never prints a remote value as commands",
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          let nextCursor = 'page-2'

          const fetch = fakeFetch((input, init) => {
            const url = new URL(input.toString())

            if (
              `${init?.method ?? 'GET'} ${url.origin}${url.pathname}` !==
              'GET https://other.kitman.test/v1/workspaces/ws-3/feedback'
            )
              return new Response(null, { status: 404 })

            return Response.json({
              items: [{ id: 'fb-1\u001b[2J\nfb-9', kind: 'idea', status: 'triaged', createdAt: '2026-12\u001b]8;;' }],
              nextCursor
            })
          })

          yield* writeAuthStore({
            sessions: {
              'https://api.kitman.test': { accessToken: 'token' },
              'https://other.kitman.test': { accessToken: 'other' }
            }
          })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(['feedback', 'list', '--workspace', 'ws-3', '--api-url', 'https://other.kitman.test'], fetch)

          const output = yield* logged

          expect(output).toContain('idea  triaged  2026-12\\u{1b}]8  fb-1\\u{1b}[2J\\u{a}fb-9')
          expect(output).not.toContain('\u001b')
          expect(output).toContain(
            'More: kitman feedback list --api-url https://other.kitman.test --workspace ws-3 --cursor page-2'
          )

          nextCursor = 'page-2; rm -rf ~'

          expect(
            yield* Effect.flip(
              run(['feedback', 'list', '--workspace', 'ws-3', '--api-url', 'https://other.kitman.test'], fetch)
            )
          ).toMatchObject({ message: 'The API sent a next-page cursor that is not base64url; not printing it' })
          expect(yield* logged).not.toContain('rm -rf')
        })
      )
  )

  it.live('feedback list prints no copyable continuation for a Workspace id that is not one printable line', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch(() =>
          Response.json({
            items: [{ id: 'fb-1', kind: 'idea', status: 'triaged', createdAt: '2026-12-05T10:00:00.000Z' }],
            nextCursor: 'page-2'
          })
        )

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2\nkitman feedback list\u001b[2J'
        })

        yield* run(['feedback', 'list'], fetch)

        const output = yield* logged

        expect(output).not.toContain('\u001b')
        expect(output).not.toContain('More: kitman')
        expect(output).toContain('More: repeat this command with --cursor page-2')
      })
    )
  )

  it.live('feedback agents refuses surplus arguments before it writes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch((input, init) => {
          requests.push(`${init?.method ?? 'GET'} ${new URL(input.toString()).pathname}`)

          return Response.json({ hosting: 'cloud', stored: 'on', agentFeedbackBugs: 'on' })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        for (const surplus of [
          ['on', 'other-workspace'],
          ['on', 'off']
        ])
          expect(yield* Effect.flip(run(['feedback', 'agents', ...surplus], fetch))).toMatchObject({
            message: 'Usage: kitman feedback agents [on|off] [--workspace <id>]'
          })
        expect(requests).toEqual([])
      })
    )
  )

  it.live('feedback agents refuses a scope or dry-run option and a repeated target before it writes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch((input, init) => {
          requests.push(`${init?.method ?? 'GET'} ${new URL(input.toString()).pathname}`)

          return Response.json({ hosting: 'cloud', stored: 'off', agentFeedbackBugs: 'off' })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        for (const [options, message] of [
          [['--team', 'team-1'], 'kitman feedback agents does not take --team'],
          [['--plan'], 'kitman feedback agents does not take --plan'],
          [['--workspace', 'ws-1', '--workspace', 'ws-2'], 'kitman feedback agents takes --workspace once'],
          [
            ['--api-url', 'https://api.kitman.test', '--api-url', 'https://other.kitman.test'],
            'kitman feedback agents takes --api-url once'
          ]
        ] as const)
          expect(yield* Effect.flip(run(['feedback', 'agents', 'off', ...options], fetch))).toMatchObject({ message })
        expect(requests).toEqual([])
      })
    )
  )

  it.live('feedback agents refuses a selector without a value, or a malformed API URL, before it writes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch((input, init) => {
          requests.push(`${init?.method ?? 'GET'} ${new URL(input.toString()).href}`)

          return Response.json({ hosting: 'cloud', stored: 'off', agentFeedbackBugs: 'off' })
        })

        yield* writeAuthStore({
          sessions: {
            'https://api.kitman.test': { accessToken: 'token' },
            'https://api.kitman.sh': { accessToken: 'cloud' }
          }
        })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        for (const [options, message] of [
          [['--workspace', '--json'], '--workspace requires a value'],
          [['--workspace', '--api-url', 'https://api.kitman.test'], '--workspace requires a value'],
          [['--api-url', '--workspace', 'ws-2'], '--api-url requires a value'],
          [['--api-url', '--json'], '--api-url requires a value'],
          [['--api-url', '/'], '--api-url takes an http or https URL, not /'],
          [['--api-url', '///'], '--api-url takes an http or https URL, not ///'],
          [['--api-url', 'api.kitman.test'], '--api-url takes an http or https URL, not api.kitman.test'],
          [['--api-url', 'ftp://api.kitman.test'], '--api-url takes an http or https URL, not ftp://api.kitman.test']
        ] as const)
          expect(yield* Effect.flip(run(['feedback', 'agents', 'off', ...options], fetch))).toMatchObject({ message })
        expect(requests).toEqual([])
      })
    )
  )

  it.live("feedback agents refuses an agent in a Run even where the owner's login is stored", () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const requests: string[] = []

          const fetch = fakeFetch((input, init) => {
            requests.push(`${init?.method ?? 'GET'} ${new URL(input.toString()).pathname}`)

            return Response.json({ hosting: 'cloud', stored: 'off', agentFeedbackBugs: 'off' })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'owner-token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          expect(yield* Effect.flip(run(['feedback', 'agents', 'off'], fetch))).toMatchObject({
            message: 'An agent in a Run cannot change whether agents send Kitman Feedback bugs; an owner or admin can.'
          })
          expect(requests).toEqual([])
        }),
      { KITMAN_STEP_CREDENTIAL: 'ksa1.step' }
    )
  )

  it.live('feedback agents changes nothing for a member, whom the API refuses', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const puts: string[] = []

        const fetch = fakeFetch((_input, init) => {
          const token = new Headers(init?.headers).get('authorization')

          if (init?.method === 'PUT' && token === 'Bearer member-token')
            return Response.json(
              { error: { code: 'forbidden', message: 'Workspace owner/admin approval required' } },
              { status: 403 }
            )

          if (init?.method === 'PUT') puts.push(String(token))

          return Response.json({ hosting: 'cloud', stored: 'on', agentFeedbackBugs: 'on' })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'member-token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const failure = yield* Effect.flip(run(['feedback', 'agents', 'on'], fetch))

        expect(String(failure.message)).toContain('Workspace owner/admin approval required')
        expect(puts).toEqual([])
        expect(yield* logged).not.toContain('Agents in this Workspace send')
      })
    )
  )

  it.live('workspace and team commands call the SDK and update active config', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown; idempotencyKey: string | null }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({
            url,
            method,
            idempotencyKey: new Headers(init?.headers).get('idempotency-key'),
            ...withBody(init)
          })

          if (url.endsWith('/v1/workspaces') && method === 'GET') {
            return Response.json({ items: [workspace('ws-2', 'Demo Team')] })
          }

          if (url.endsWith('/v1/workspaces') && method === 'POST') {
            return Response.json(workspace('ws-1', 'Demo Team'))
          }

          if (url.endsWith('/v1/workspaces/ws-2/use')) return Response.json({ ok: true })

          if (url.endsWith('/v1/workspaces/ws-2/teams') && method === 'GET')
            return Response.json({
              items: [teamItem('team-1', 'PLT', 'Platform'), teamItem('team-2', 'MOB', 'Mobile')]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })

        yield* run(['workspace', 'create', 'Demo Team', '--api-url', 'https://api.kitman.test'], fetch)
        expect(yield* readUserConfig()).toMatchObject({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-1' })

        yield* run(['workspace', 'use', 'ws-2', '--api-url', 'https://api.kitman.test'], fetch)
        expect(yield* readUserConfig()).toMatchObject({ activeWorkspaceId: 'ws-2' })

        yield* run(['team', 'list', '--api-url', 'https://api.kitman.test', '--json'], fetch)
        yield* run(['team', 'use', 'mob', '--api-url', 'https://api.kitman.test'], fetch)
        expect(yield* readUserConfig()).toMatchObject({ activeWorkspaceId: 'ws-2', activeTeamId: 'team-2' })
        expect(
          yield* Effect.flip(run(['team', 'use', 'ops', '--api-url', 'https://api.kitman.test'], fetch))
        ).toMatchObject({
          message: 'No Team ops in the Workspace'
        })

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'POST /v1/workspaces',
          'GET /v1/workspaces',
          'POST /v1/workspaces/ws-2/use',
          'GET /v1/workspaces/ws-2/teams',
          'GET /v1/workspaces/ws-2/teams',
          'GET /v1/workspaces/ws-2/teams'
        ])
        expect(requests[0]?.body).toEqual({ name: 'Demo Team' })
        expect(yield* logged).toContain('MOB')
      })
    )
  )

  it.live('team private, open and invite close a Team to its members, open it again, and let someone in', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (method === 'GET') return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          return Response.json(teamItem('team-1', 'PLT', 'Platform'))
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        for (const change of [
          ['team', 'private', 'plt'],
          ['team', 'open', 'PLT'],
          ['team', 'invite', 'plt', 'user-2']
        ])
          yield* run([...change, '--api-url', 'https://api.kitman.test'], fetch)

        expect(
          requests.flatMap(request =>
            request.method === 'GET' ? [] : [[request.method, new URL(request.url).pathname, request.body]]
          )
        ).toEqual([
          ['PATCH', '/v1/workspaces/ws-2/teams/team-1', { visibility: 'private' }],
          ['PATCH', '/v1/workspaces/ws-2/teams/team-1', { visibility: 'workspace' }],
          ['POST', '/v1/workspaces/ws-2/teams/team-1/members', { userId: 'user-2' }]
        ])
        expect(yield* logged).toContain('PLT is private: only its members see it')
        expect(yield* logged).toContain('PLT is open to the Workspace')
        expect(yield* logged).toContain('Invited user-2 to PLT')
      })
    )
  )

  it.live('team delivery switches a Team between gated and full auto at its current revision', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          return Response.json({
            defaultRepoBindingId: null,
            standardBranchTemplate: 'feature/{taskKey}',
            epicBranchTemplate: 'feature/{epicTaskKey}',
            isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
            delivery: 'gated',
            revision: 4
          })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['team', 'delivery', 'plt', 'auto', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.filter(request => request.method === 'PATCH')).toMatchObject([
          {
            url: 'https://api.kitman.test/v1/teams/team-1/delivery-settings',
            body: { delivery: 'auto', expectedRevision: 4 }
          }
        ])
        expect(yield* logged).toContain('PLT delivers in full auto')
      })
    )
  )

  it.live("team scope switches whether a Team's agents must state a Task's scope", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          requests.push({ url, method: init?.method ?? 'GET', ...withBody(init) })

          return url.endsWith('/v1/workspaces/ws-2/teams')
            ? Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })
            : Response.json({ ...deliverySettings('gated'), revision: 4 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['team', 'scope', 'plt', 'required', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['team', 'scope', 'plt', 'optional', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.filter(request => request.method === 'PATCH')).toMatchObject([
          {
            url: 'https://api.kitman.test/v1/teams/team-1/delivery-settings',
            body: { agentsStateScope: true, expectedRevision: 4 }
          },
          { body: { agentsStateScope: false, expectedRevision: 4 } }
        ])
        expect(yield* logged).toContain("PLT's agents must state a Task's scope")
        expect(yield* logged).toContain("PLT's agents may leave out a Task's scope")

        const refused = yield* Effect.flip(
          run(['team', 'scope', 'plt', 'on', '--api-url', 'https://api.kitman.test'], fetch)
        )

        expect(String(refused)).toContain('team scope requires <team> required|optional')
      })
    )
  )

  it.live('team milestones reads, sets and clears where a milestone moves a Task', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ method: string; body?: unknown }> = []

        const team = {
          ...teamItem('team-1', 'PLT', 'Platform'),
          states: [
            { id: 's-triage', name: 'Triage', category: 'triage', position: 0, color: '#000000', agentPickup: false },
            { id: 's-done', name: 'Done', category: 'completed', position: 0, color: '#000000', agentPickup: false },
            { id: 's-out', name: 'Released', category: 'completed', position: 1, color: '#000000', agentPickup: false },
            { id: 's-twin', name: 'Done', category: 'completed', position: 2, color: '#000000', agentPickup: false }
          ]
        }

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'

          if (url.endsWith('/v1/workspaces/ws-2/teams')) return Response.json({ items: [team] })

          if (url.endsWith('/v1/workspaces/ws-2/teams/team-1/milestone-mapping')) {
            const { body } = withBody(init) ?? {}
            requests.push({ method, body })
          }

          return Response.json({ ...team, milestoneMapping: requests.at(-1)?.body ?? { merged: 's-done' } })
        })

        const cli = (...args: readonly string[]) =>
          run(['team', 'milestones', 'plt', ...args, '--api-url', 'https://api.kitman.test'], fetch)

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* cli()
        expect(yield* logged).toMatch(/merged +Done/u)
        expect(yield* logged).toMatch(/released +nothing/u)

        yield* cli('released', 'released')
        yield* cli('released', 'none')

        expect(requests).toEqual([
          { method: 'PUT', body: { merged: 's-done', released: 's-out' } },
          { method: 'PUT', body: { merged: 's-done' } }
        ])
        expect(yield* logged).toContain("PLT's Tasks move to Released on released")
        expect(yield* logged).toContain("PLT's Tasks move nowhere on released")

        yield* cli('merged', 's-twin')
        expect(requests.at(-1)).toEqual({ method: 'PUT', body: { merged: 's-twin' } })

        yield* cli('merged', '--json')
        expect(decodeJsonStringSync((yield* loggedLines).at(-1) ?? '{}')).toEqual({
          items: [{ milestone: 'merged', state: 'Done', stateId: 's-twin' }]
        })
        yield* cli('released', '--json')
        expect(decodeJsonStringSync((yield* loggedLines).at(-1) ?? '{}')).toEqual({
          items: [{ milestone: 'released' }]
        })

        expect(String(yield* Effect.flip(cli('released', 'done')))).toContain('2 states named done')
        expect(String(yield* Effect.flip(cli('shipped', 'Released')))).toContain('No milestone shipped')
        expect(String(yield* Effect.flip(cli('released', 'Nope')))).toContain('PLT has no state Nope')
        expect(String(yield* Effect.flip(cli('released', 'Triage')))).toContain('PLT has no state Triage')
      })
    )
  )

  it.live('release reads and sets when Release runs for the Workspace, a Team and a Project', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          if (url.endsWith('/v1/workspaces/ws-2/missions'))
            return Response.json({ items: [{ id: 'project-1', name: '0.11.0' }] })

          if (url.endsWith('/v1/workspaces/ws-2/release-trigger'))
            return Response.json({ trigger: 'merge', resolved: { trigger: 'merge', layer: 'workspace' } })

          if (url.endsWith('/v1/teams/team-1/release-trigger'))
            return Response.json({ trigger: null, resolved: { trigger: 'merge', layer: 'workspace' } })

          return Response.json({ trigger: 'milestone' })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['release', 'workspace', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['release', 'team', 'plt', 'inherit', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['release', 'mission', '0.11.0', 'milestone', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.flatMap(request => (request.method === 'PUT' ? [[request.url, request.body]] : []))).toEqual([
          ['https://api.kitman.test/v1/teams/team-1/release-trigger', { trigger: null }],
          ['https://api.kitman.test/v1/workspaces/ws-2/missions/project-1/release-trigger', { trigger: 'milestone' }]
        ])
        expect(yield* logged).toContain('The Workspace releases on each merge')
        expect(yield* logged).toContain('PLT inherits: it releases on each merge, from the Workspace')
        expect(yield* logged).toContain('0.11.0 releases when each Milestone is done')
      })
    )
  )

  it.live('release sets a Team to release once its line drains, with the longest a merge waits', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const updates: unknown[] = []

        const fetch = fakeFetch((input, init) => {
          if (input.toString().endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          updates.push(withBody(init)?.body)

          return Response.json({
            trigger: 'drain',
            resolved: { trigger: 'drain', layer: 'team' },
            maxWaitMinutes: 45
          })
        })

        const release = (...args: readonly string[]) =>
          run(['release', 'team', 'plt', ...args, '--api-url', 'https://api.kitman.test'], fetch)

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* release('drain', '--max-wait', '45')

        const refused = yield* Effect.flip(release('merge', '--max-wait', '45'))

        expect(updates).toEqual([{ trigger: 'drain', maxWaitMinutes: 45 }])
        expect(yield* logged).toContain('PLT releases once its line of merges drains; a merge waits 45 minutes at most')
        expect(refused).toMatchObject({ message: '--max-wait is for the drain trigger' })
      })
    )
  )

  it.live('release sets a Team to release only when a person, a Schedule or a Loop starts it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          return Response.json({ trigger: 'manual', resolved: { trigger: 'manual', layer: 'team' } })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['release', 'team', 'plt', 'manual', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.flatMap(request => (request.method === 'PUT' ? [[request.url, request.body]] : []))).toEqual([
          ['https://api.kitman.test/v1/teams/team-1/release-trigger', { trigger: 'manual' }]
        ])
        expect(yield* logged).toContain('PLT releases only when a person, a Schedule or a Loop starts it')
      })
    )
  )

  it.live('release list and release show read the Releases a repository has, and what one contains', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []
        let unreadable = false

        const changeRequest = {
          id: 'cr-1',
          provider: 'gitlab',
          number: '42',
          title: 'Faster totals',
          url: 'https://gitlab.com/acme/platform/-/merge_requests/42',
          sourceBranch: 'KIT-7',
          targetBranch: 'main',
          mergeRevision: '1234567890abcdef',
          tasks: [{ id: 'task-7', key: 'KIT-7', title: 'Faster totals' }]
        }

        const deploy = (target: string, status: string, deployedAt: string) => ({
          id: `deploy-${target}`,
          workspaceId: 'ws-2',
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          target,
          tag: 'v1.3.0-rc.2',
          status,
          source: 'run',
          runId: 'run-9',
          deployedAt
        })

        const release = {
          id: 'release-1',
          workspaceId: 'ws-2',
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          tag: 'v1.3.0-rc.2',
          version: '1.3.0-rc.2',
          prerelease: true,
          revision: 'abcdef1234567890',
          branch: 'main',
          previousTag: 'v1.2.0',
          notes: 'Faster totals',
          url: 'https://gitlab.com/acme/platform/-/releases/v1.3.0-rc.2',
          runId: 'run-9',
          source: 'run',
          state: 'read',
          publishedAt: '2026-11-20T10:00:00.000Z',
          createdAt: '2026-11-20T10:00:00.000Z',
          changeRequests: [changeRequest],
          deployTargets: [
            {
              target: 'staging',
              since: '2026-11-20T11:00:00.000Z',
              latest: deploy('staging', 'deployed', '2026-11-20T11:00:00.000Z')
            },
            { target: 'production', latest: deploy('production', 'failed', '2026-11-20T12:00:00.000Z') }
          ]
        }

        const earlier = {
          ...release,
          id: 'release-0',
          tag: 'v1.2.0',
          version: '1.2.0',
          prerelease: false,
          deployTargets: []
        }

        const fetch = fakeFetch(input => {
          const url = input.toString()
          requests.push(url)

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings'))
            return Response.json({ items: [{ id: 'repo-1', owner: 'acme', name: 'platform' }] })

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings/repo-1/unreleased'))
            return Response.json({
              repoBindingId: 'repo-1',
              repository: 'acme/platform',
              branches: [
                {
                  branch: 'main',
                  default: true,
                  since: 'v1.3.0-rc.2',
                  sinceHidden: false,
                  truncated: false,
                  mayBeReleased: true,
                  changeRequests: [{ ...changeRequest, id: 'cr-2', number: '43', title: 'Waiting', mergeRevision: '' }]
                },
                {
                  branch: 'hotfix',
                  default: false,
                  sinceHidden: true,
                  truncated: false,
                  mayBeReleased: false,
                  changeRequests: []
                },
                {
                  branch: 'release/1.x',
                  default: false,
                  sinceHidden: false,
                  truncated: false,
                  mayBeReleased: false,
                  changeRequests: []
                }
              ]
            })

          if (url.includes('tag=v1.2.0')) return Response.json({ items: [earlier] })

          if (url.includes('/v1/workspaces/ws-2/releases?'))
            return Response.json(
              url.includes('cursor=') ? { items: [earlier] } : { items: [release], nextCursor: 'older-page' }
            )

          if (url.endsWith('/releases/release-2026-11'))
            return Response.json({ error: 'not_found', message: 'Release not found' }, { status: 404 })

          if (url.endsWith('/releases/release-1/since/release-0'))
            return Response.json({
              from: earlier,
              to: release,
              changeRequests: [
                {
                  ...changeRequest,
                  reverted: {
                    at: '2026-11-22T10:00:00.000Z',
                    release: { id: 'release-3', tag: 'v1.4.0', version: '1.4.0' }
                  }
                }
              ],
              incomplete: false
            })

          if (unreadable) return Response.json({ ...release, state: 'unreadable', changeRequests: [] })

          return Response.json({ ...release, previousPrerelease: 'v1.3.0-rc.1', sincePrerelease: ['cr-1'] })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['release', 'list', 'platform', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['release', 'show', 'acme/platform', 'v1.3.0-rc.2', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests).toContain('https://api.kitman.test/v1/workspaces/ws-2/releases?repoBindingId=repo-1')
        expect(requests).toContain(
          'https://api.kitman.test/v1/workspaces/ws-2/releases?repoBindingId=repo-1&tag=v1.3.0-rc.2&limit=1'
        )
        expect(requests).toContain('https://api.kitman.test/v1/workspaces/ws-2/releases/release-1')
        expect(yield* logged).toContain(
          'v1.3.0-rc.2  prerelease  acme/platform  abcdef123456  from main  since v1.2.0  by Run run-9'
        )
        expect(yield* logged).toContain('  https://gitlab.com/acme/platform/-/releases/v1.3.0-rc.2')
        expect(yield* logged).toContain('  Tasks: KIT-7 Faster totals')
        // Listed, then shown.
        expect((yield* logged).match(/^ *Deploy Targets:$/gm)).toEqual(['  Deploy Targets:', 'Deploy Targets:'])
        expect((yield* logged).match(/^ *staging .*$/gm)).toEqual([
          '    staging  runs it since 2026-11-20T11:00:00.000Z',
          '  staging  runs it since 2026-11-20T11:00:00.000Z'
        ])
        expect((yield* logged).match(/^ *production .*$/gm)).toEqual([
          '    production  failed, latest deploy 2026-11-20T12:00:00.000Z',
          '  production  failed, latest deploy 2026-11-20T12:00:00.000Z'
        ])
        expect(yield* logged).toContain('Merged, not in a Release:')
        expect(yield* logged).toContain(
          'main (default)  since v1.3.0-rc.2, the last Release cut from it  1 ChangeRequests'
        )
        expect(yield* logged).toContain('  !43  Waiting  merged into main  KIT-7')
        expect((yield* logged).match(/^  Some may already be released: .*$/gm)).toEqual([
          '  Some may already be released: Kitman lacks what a Release published after they merged contains, or which commit they merged as.'
        ])
        expect(yield* logged).toContain('hotfix  since a Release you may not see  0 ChangeRequests')
        expect(yield* logged).toContain('release/1.x  no Release cut from it yet  0 ChangeRequests')
        expect(yield* logged).toContain('Older Releases follow: add --after older-page')
        expect(yield* logged).toContain('Adds 1 ChangeRequests to v1.3.0-rc.1')
        expect(yield* logged).toContain('!42  Faster totals  merged as 1234567890ab into main  KIT-7')

        yield* run(
          ['release', 'list', 'platform', '--after', 'older-page', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        expect(requests).toContain(
          'https://api.kitman.test/v1/workspaces/ws-2/releases?repoBindingId=repo-1&cursor=older-page'
        )

        yield* run(['release', 'list', '--no-prereleases', '--api-url', 'https://api.kitman.test'], fetch)
        expect(requests).toContain('https://api.kitman.test/v1/workspaces/ws-2/releases?prereleases=false')

        // A tag alone names the Release of whichever repository has it, and --since compares it with an earlier one.
        yield* run(
          ['release', 'show', 'v1.3.0-rc.2', '--since', 'v1.2.0', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        expect(requests).toContain('https://api.kitman.test/v1/workspaces/ws-2/releases?tag=v1.3.0-rc.2&limit=10')
        expect(requests).toContain('https://api.kitman.test/v1/workspaces/ws-2/releases/release-1/since/release-0')
        expect(yield* logged).toContain('v1.3.0-rc.2 since v1.2.0  acme/platform  1 ChangeRequests')
        expect(yield* logged).toContain(
          '!42  Faster totals  merged as 1234567890ab into main  KIT-7  reverted in v1.4.0'
        )

        // A tag that looks like a Release id is still found by its tag.
        yield* run(['release', 'show', 'release-2026-11', '--api-url', 'https://api.kitman.test'], fetch)
        expect(requests).toContain('https://api.kitman.test/v1/workspaces/ws-2/releases?tag=release-2026-11&limit=10')

        unreadable = true
        yield* run(['release', 'show', 'release-1', '--api-url', 'https://api.kitman.test'], fetch)
        expect(yield* logged).toContain('Kitman could not read what it contains from the forge.')
      })
    )
  )

  it.live('release list --json gives the Releases and what waits per branch, as the page reads them', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const unreleased = { repoBindingId: 'repo-1', repository: 'acme/platform', branches: [] }

        const fetch = fakeFetch(input => {
          const url = input.toString()

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings'))
            return Response.json({ items: [{ id: 'repo-1', owner: 'acme', name: 'platform' }] })

          if (url.endsWith('/unreleased')) return Response.json(unreleased)

          return Response.json({ items: [] })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['release', 'list', 'acme/platform', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(decodeJsonStringSync(yield* logged)).toEqual({ items: [], unreleased })
      })
    )
  )

  it.live('a repository named by owner/name is its active binding, or its removed one where none is active', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const removed = { id: 'repo-removed', owner: 'acme', name: 'platform', status: 'disabled' }
        const active = { id: 'repo-active', owner: 'acme', name: 'platform', status: 'active' }
        let items = [removed, active]
        const read: string[] = []

        const fetch = fakeFetch(input => {
          const url = input.toString()

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings')) return Response.json({ items })

          const repoBindingId = /\/repo-bindings\/([^/]+)\/unreleased$/u.exec(url)?.[1]

          if (repoBindingId === undefined) return Response.json({ items: [] })

          read.push(repoBindingId)

          return Response.json({ repoBindingId, repository: 'acme/platform', branches: [] })
        })

        const list = run(['release', 'list', 'acme/platform', '--api-url', 'https://api.kitman.test'], fetch)

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* list
        items = [removed]
        yield* list

        expect(read).toEqual(['repo-active', 'repo-removed'])
      })
    )
  )

  it.live("deploy-target reads and sets a repository's Deploy Targets, and lists its Deploys", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []
        const bodies: string[] = []

        const deploy = {
          id: 'deploy-1',
          workspaceId: 'ws-2',
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          target: 'production',
          tag: 'v1.3.0',
          revision: 'abcdef1234567890',
          status: 'rolled_back',
          detail: 'Health check failed',
          source: 'run',
          runId: 'run-9',
          deployedAt: '2026-11-20T10:00:00.000Z'
        }

        const targets = {
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          order: ['staging', 'production'],
          targets: [
            { target: 'staging', listed: true },
            {
              target: 'production',
              listed: true,
              running: { tag: 'v1.3.0', revision: 'abcdef1234567890', since: '2026-11-20T10:00:00.000Z' },
              latest: deploy
            },
            { target: 'eu', listed: false, latest: { ...deploy, target: 'eu', status: 'failed' } }
          ]
        }

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          requests.push(`${init?.method ?? 'GET'} ${url}`)

          if (RuntimeType.isString(init?.body)) bodies.push(init.body)

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings'))
            return Response.json({ items: [{ id: 'repo-1', owner: 'acme', name: 'platform' }] })

          if (url.includes('/v1/workspaces/ws-2/deploys')) return Response.json({ items: [deploy] })

          return Response.json(targets)
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['deploy-target', 'list', 'acme/platform', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(
          ['deploy-target', 'set', 'platform', 'staging', 'production', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        yield* run(
          [
            'deploy-target',
            'history',
            'platform',
            'production',
            '--limit',
            '5',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )

        expect(requests).toContain('GET https://api.kitman.test/v1/workspaces/ws-2/repo-bindings/repo-1/deploy-targets')
        expect(requests).toContain('PUT https://api.kitman.test/v1/workspaces/ws-2/repo-bindings/repo-1/deploy-targets')
        yield* run(['deploy-target', 'set', 'platform', 'none', '--api-url', 'https://api.kitman.test'], fetch)
        expect(
          yield* Effect.flip(run(['deploy-target', 'set', 'platform', '--api-url', 'https://api.kitman.test'], fetch))
        ).toMatchObject({ message: 'deploy-target set takes the targets in order, or none to clear the list' })
        expect(bodies).toEqual(['{"targets":["staging","production"]}', '{"targets":[]}'])
        expect(requests).toContain(
          'GET https://api.kitman.test/v1/workspaces/ws-2/deploys?repoBindingId=repo-1&target=production&limit=5'
        )
        expect(yield* logged).toContain('acme/platform  order: staging, production')
        expect(yield* logged).toContain('staging  runs nothing Kitman knows')
        expect(yield* logged).toContain(
          'production  runs v1.3.0 at abcdef123456 since 2026-11-20T10:00:00.000Z  latest: v1.3.0 rolled_back'
        )
        expect(yield* logged).toContain('eu  (not listed)  runs nothing Kitman knows  latest: v1.3.0 failed')
        expect(yield* logged).toContain(
          '2026-11-20T10:00:00.000Z  production  v1.3.0  rolled_back  acme/platform  abcdef123456  by Run run-9  Health check failed'
        )
      })
    )
  )

  it.live('release status shows what waits in each repository and how to release it, and --json the read itself', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []
        const missions = [{ id: 'mission-1', name: 'Launch' }]

        const row = {
          changeRequests: [],
          latestReleaseHidden: false,
          truncated: false,
          missions: []
        }

        const statuses = {
          items: [
            {
              ...row,
              repoBindingId: 'repo-1',
              repository: 'acme/docs',
              latestRelease: {
                id: 'release-1',
                tag: 'v1.0.0',
                version: '1.0.0',
                publishedAt: '2026-11-20T10:00:00.000Z'
              },
              projectedStatus: {
                entity: 'repository',
                kind: 'up-to-date',
                role: 'success',
                word: 'Up to date',
                since: '2026-11-20T10:00:00.000Z',
                facts: { changesWaiting: 0 }
              }
            },
            {
              ...row,
              repoBindingId: 'repo-2',
              repository: 'acme/platform',
              missions,
              projectedStatus: {
                entity: 'repository',
                kind: 'never-released',
                role: 'stopped',
                word: 'Never released',
                reason: '6 changes waiting',
                since: null,
                action: { kind: 'release-now', repoBindingId: 'repo-2', missions },
                facts: { changesWaiting: 6 }
              }
            },
            {
              ...row,
              latestReleaseHidden: true,
              repoBindingId: 'repo-3',
              repository: 'acme/vault',
              projectedStatus: {
                entity: 'repository',
                kind: 'up-to-date',
                role: 'success',
                word: 'Up to date',
                since: '2026-11-20T10:00:00.000Z',
                facts: { changesWaiting: 0 }
              }
            }
          ]
        }

        const fetch = fakeFetch(input => {
          requests.push(input.toString())

          return Response.json(statuses)
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['release', 'status', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests).toEqual(['https://api.kitman.test/v1/workspaces/ws-2/release-statuses'])
        const printed = yield* logged

        expect(printed.trimEnd().split('\n')).toEqual([
          'acme/docs  Up to date  latest v1.0.0 published 2026-11-20T10:00:00.000Z',
          'acme/platform  Never released  6 changes waiting',
          '  Missions: Launch',
          "  Release Launch now: kitman mission release mission-1 --repository 'acme/platform'",
          'acme/vault  Up to date  latest is a Release you may not see'
        ])

        yield* run(['release', 'status', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        expect(decodeJsonStringSync((yield* logged).slice(printed.length))).toEqual(statuses)
      })
    )
  )

  it.live('release targets shows what each Deploy Target runs, what waits to reach it, and its Deploys', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const deploy = (tag: string, status: string, deployedAt: string, runId?: string) => ({
          id: `deploy-${tag}-${status}`,
          workspaceId: 'ws-2',
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          target: 'production',
          tag,
          status,
          source: 'run',
          ...(runId === undefined ? undefined : { runId }),
          deployedAt
        })

        const release = (tag: string, publishedAt: string) => ({
          id: `release-${tag}`,
          workspaceId: 'ws-2',
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          tag,
          version: tag.slice(1),
          prerelease: tag.includes('-'),
          revision: 'abcdef1234567890',
          notes: '',
          source: 'run',
          state: 'read',
          publishedAt,
          createdAt: publishedAt
        })

        const view = {
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          teamId: 'team-1',
          targets: [
            {
              target: 'staging',
              listed: true,
              waiting: [{ ...release('v1.3.0', '2026-11-21T10:00:00.000Z'), changeRequests: [] }],
              waitingTruncated: true,
              history: [],
              historyTruncated: false
            },
            {
              target: 'production',
              listed: true,
              running: { tag: 'v1.2.0', revision: 'abcdef1234567890', since: '2026-11-20T11:00:00.000Z' },
              runningRelease: release('v1.2.0', '2026-11-20T10:00:00.000Z'),
              waiting: [
                {
                  ...release('v1.3.0', '2026-11-21T10:00:00.000Z'),
                  changeRequests: [
                    {
                      id: 'cr-1',
                      provider: 'gitlab',
                      number: '42',
                      title: 'Faster totals',
                      url: 'https://gitlab.com/acme/platform/-/merge_requests/42',
                      sourceBranch: 'KIT-7',
                      targetBranch: 'main',
                      mergeRevision: '1234567890abcdef',
                      tasks: [{ id: 'task-7', key: 'KIT-7', title: 'Faster totals' }]
                    }
                  ],
                  latestDeploy: deploy('v1.3.0', 'failed', '2026-11-21T11:00:00.000Z', 'run-9')
                }
              ],
              waitingTruncated: false,
              history: [
                deploy('v1.3.0', 'failed', '2026-11-21T11:00:00.000Z', 'run-9'),
                { ...deploy('v1.2.0', 'rolled_back', '2026-11-20T11:00:00.000Z'), scriptTag: 'v1.3.0' }
              ],
              historyTruncated: true
            }
          ]
        }

        const workspaceView = {
          repoBindingId: 'repo-2',
          repository: 'acme/docs',
          targets: [
            {
              target: 'docs',
              listed: true,
              waiting: [
                { ...release("v0.2.0-it's", '2026-11-21T10:00:00.000Z'), repoBindingId: 'repo-2', changeRequests: [] }
              ],
              waitingTruncated: false,
              history: [],
              historyTruncated: false
            }
          ]
        }

        const fetch = fakeFetch(input => {
          const url = input.toString()
          requests.push(url)

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings'))
            return Response.json({
              items: [
                { id: 'repo-1', owner: 'acme', name: 'platform' },
                { id: 'repo-2', owner: 'acme', name: 'docs' }
              ]
            })

          if (url.endsWith('/repo-bindings/repo-2/deploy-targets/view')) return Response.json(workspaceView)

          return Response.json(view)
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['release', 'targets', 'acme/platform', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['release', 'targets', 'acme/docs', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests).toContain(
          'https://api.kitman.test/v1/workspaces/ws-2/repo-bindings/repo-1/deploy-targets/view'
        )

        const printed = yield* logged

        expect(printed).toContain('staging  runs nothing Kitman knows')
        expect(printed).toContain('  Waiting to reach it, newest first:')
        expect(printed).toContain('  and older Releases')
        expect(printed).toContain('production  runs v1.2.0 at abcdef123456 since 2026-11-20T11:00:00.000Z')
        expect(printed).toContain(
          '  v1.3.0  release  published 2026-11-21T10:00:00.000Z  latest deploy failed 2026-11-21T11:00:00.000Z'
        )
        expect(printed).toContain('    !42  Faster totals')
        expect(printed).toContain('    Tasks: KIT-7 Faster totals')
        expect(printed).toContain(
          `    Deploy: kitman run start deploy --team team-1 --input '{"tag":"v1.3.0","target":"production","promote":false,"repoBindingId":"repo-1"}'`
        )
        expect(printed).toContain('  2026-11-21T11:00:00.000Z  v1.3.0  failed  by Run run-9')
        expect(printed).toContain('  2026-11-20T11:00:00.000Z  v1.2.0  rolled back  with the script of v1.3.0')
        expect(printed).toContain('  and older Deploys: kitman deploy-target history acme/platform production')
        expect(printed).toContain(
          `    Deploy: kitman run start deploy --no-team --input '{"tag":"v0.2.0-it'\\''s","target":"docs","promote":false,"repoBindingId":"repo-2"}'`
        )

        yield* run(['release', 'targets', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        expect(requests).toContain(
          'https://api.kitman.test/v1/workspaces/ws-2/repo-bindings/repo-2/deploy-targets/view'
        )
        expect(decodeJsonStringSync((yield* logged).slice(printed.length))).toEqual({
          items: [view, workspaceView]
        })
      })
    )
  )

  it.live('release targets names, by name or id, and clears the Runners of a Deploy Target', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const sets: unknown[] = []
        const eu = { ...runner(), id: 'runner-eu', name: 'fleet-eu' }
        const twins = ['twin-1', 'twin-2'].map(id => ({ ...runner(), id, name: 'twin' }))

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings'))
            return Response.json({ items: [{ id: 'repo-1', owner: 'acme', name: 'platform' }] })

          if (url.endsWith('/v1/workspaces/ws-2/runners')) return Response.json({ items: [eu, ...twins] })

          // SAFETY: the one request with a body sets the Runners.
          const { body } = withBody(init) as { body?: { target: string; runners: string[] } }

          if (init?.method !== 'PUT' || !url.endsWith('/repo-bindings/repo-1/deploy-target-runners'))
            return new Response(null, { status: 404 })
          sets.push(body)
          const named = (body?.runners ?? []).map(id => ({ id, name: id === eu.id ? eu.name : id }))

          return Response.json({
            repoBindingId: 'repo-1',
            repository: 'acme/platform',
            order: ['production'],
            targets: [{ target: 'production', listed: true, ...(named.length === 0 ? undefined : { runners: named }) }]
          })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const setting = (...args: string[]) =>
          run(['release', 'targets', 'acme/platform', ...args, '--api-url', 'https://api.kitman.test'], fetch)

        yield* setting('production', '--runners', 'fleet-eu, runner-unlisted')
        expect(yield* logged).toContain('production  deployed to only by fleet-eu, runner-unlisted')
        yield* setting('production', '--runners', 'none')
        expect(yield* logged).toContain('production  names no Runners')

        expect(sets).toEqual([
          { target: 'production', runners: ['runner-eu', 'runner-unlisted'] },
          { target: 'production', runners: [] }
        ])

        expect(yield* failureMessage(setting('production', '--runners', 'twin'))).toContain('twin-1, twin-2')
        expect(yield* failureMessage(setting('production', '--runners', ','))).toContain('at least one Runner')
        expect(yield* failureMessage(setting('--runners', 'fleet-eu'))).toContain('<repository> <target>')
        expect(sets).toHaveLength(2)
      })
    )
  )

  it.live('land reads and sets where delivery lands for the Workspace, a Team and a Project', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          if (url.endsWith('/v1/workspaces/ws-2/missions'))
            return Response.json({ items: [{ id: 'project-1', name: '0.11.0' }] })

          if (url.endsWith('/v1/workspaces/ws-2/delivery-target'))
            return Response.json({
              target: 'default_branch',
              resolved: { target: 'default_branch', layer: 'workspace' }
            })

          if (url.endsWith('/v1/teams/team-1/delivery-target'))
            return Response.json({ target: null, resolved: { target: 'default_branch', layer: 'workspace' } })

          return Response.json({ target: 'epic_branch' })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* run(['land', 'workspace', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['land', 'team', 'plt', 'inherit', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['land', 'mission', '0.11.0', 'epic', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.flatMap(request => (request.method === 'PUT' ? [[request.url, request.body]] : []))).toEqual([
          ['https://api.kitman.test/v1/teams/team-1/delivery-target', { target: null }],
          ['https://api.kitman.test/v1/workspaces/ws-2/missions/project-1/delivery-target', { target: 'epic_branch' }]
        ])
        expect(yield* logged).toContain(
          "The Workspace lands each Task on its own, its Milestone's or its Mission's target branch, else the default branch"
        )
        expect(yield* logged).toContain(
          "PLT inherits: each Task lands on its own, its Milestone's or its Mission's target branch, else the default branch, from the Workspace"
        )
        expect(yield* logged).toContain("0.11.0 lands each Task on its epic's branch")
      })
    )
  )

  it.live("release project branch reads, sets and clears the branch a Project's work merges into", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/missions'))
            return Response.json({ items: [{ id: 'project-1', name: '0.14.0' }] })

          return Response.json(method === 'PUT' ? withBody(init)?.body : { targetBranch: 'release/next' })
        })

        const cli = (...args: string[]) =>
          run(['release', 'mission', '0.14.0', 'branch', ...args, '--api-url', 'https://api.kitman.test'], fetch)

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* cli()
        yield* cli('release/next')
        yield* cli('none')

        expect(requests.flatMap(request => (request.method === 'PUT' ? [[request.url, request.body]] : []))).toEqual([
          [
            'https://api.kitman.test/v1/workspaces/ws-2/missions/project-1/target-branch',
            { targetBranch: 'release/next' }
          ],
          ['https://api.kitman.test/v1/workspaces/ws-2/missions/project-1/target-branch', { targetBranch: null }]
        ])
        expect(yield* logged).toContain("0.14.0's work merges into release/next")
        expect(yield* logged).toContain("0.14.0's work merges into each repository's default branch")

        const refused = yield* Effect.flip(cli('two words'))

        expect(String(refused)).toContain('a branch name git accepts')
      })
    )
  )

  it.live("release milestone and release task branch read, set and clear a Milestone's and a Task's own branch", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/missions'))
            return Response.json({
              items: [{ id: 'project-1', name: '0.15.0', milestones: [{ id: 'milestone-1', name: 'First cut' }] }]
            })

          if (url.endsWith('/v1/workspaces/ws-2/tasks/KIT-12')) return Response.json({ id: 'task-12', key: 'KIT-12' })

          return Response.json(method === 'PUT' ? withBody(init)?.body : { targetBranch: null })
        })

        const cli = (...args: string[]) => run(['release', ...args, '--api-url', 'https://api.kitman.test'], fetch)

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* cli('milestone', '0.15.0', 'First cut', 'branch')
        yield* cli('milestone', '0.15.0', 'first cut', 'branch', 'release/0.15-m1')
        yield* cli('milestone', '0.15.0', 'First cut', 'branch', 'none')
        yield* cli('task', 'KIT-12', 'branch', 'release/1.x')
        yield* cli('task', 'KIT-12', 'branch', 'none')

        expect(requests.flatMap(request => (request.method === 'PUT' ? [[request.url, request.body]] : []))).toEqual([
          [
            'https://api.kitman.test/v1/workspaces/ws-2/missions/project-1/milestones/milestone-1/target-branch',
            { targetBranch: 'release/0.15-m1' }
          ],
          [
            'https://api.kitman.test/v1/workspaces/ws-2/missions/project-1/milestones/milestone-1/target-branch',
            { targetBranch: null }
          ],
          ['https://api.kitman.test/v1/tasks/task-12/target-branch', { targetBranch: 'release/1.x' }],
          ['https://api.kitman.test/v1/tasks/task-12/target-branch', { targetBranch: null }]
        ])
        expect(yield* logged).toContain(
          "First cut's work merges into release/0.15-m1, made from and delivering into its Mission's target branch"
        )
        expect(yield* logged).toContain("First cut's work merges into its Mission's target branch")
        expect(yield* logged).toContain("KIT-12's work merges into release/1.x, whatever its Milestone and Mission say")

        expect(String(yield* Effect.flip(cli('task', 'KIT-12', 'branch', 'two words')))).toContain(
          'a branch name git accepts'
        )
        expect(String(yield* Effect.flip(cli('milestone', '0.15.0', 'Nope', 'branch')))).toContain(
          '0.15.0 has no Milestone named Nope'
        )
      })
    )
  )

  it.live('move commands give a repository, a Memory, a Decision or a Secret to a Team or to the Workspace', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          if (method === 'PATCH') {
            const [, kind = '', id = ''] =
              /\/(repo-bindings|memories|decisions|secrets)\/([^/]+)\/owner/u.exec(url) ?? []

            return Response.json({ kind, id, team: null })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        for (const move of [
          ['repo', 'move', 'repo-binding-1', '--to', 'plt'],
          ['memory', 'move', 'memory-1', '--to', 'workspace'],
          ['decision', 'move', 'decision-1', '--to', 'PLT'],
          ['secret', 'move', 'GRAFANA_TOKEN', '--team', 'plt', '--to', 'workspace']
        ])
          yield* run([...move, '--api-url', 'https://api.kitman.test'], fetch)

        expect(
          yield* Effect.flip(run(['memory', 'move', 'memory-1', '--api-url', 'https://api.kitman.test'], fetch))
        ).toMatchObject({ message: 'memory move requires --to <team> or --to workspace' })

        const moves = requests.filter(request => request.method === 'PATCH')

        expect(
          moves.map(request => [new URL(request.url).pathname + new URL(request.url).search, request.body])
        ).toEqual([
          ['/v1/workspaces/ws-2/repo-bindings/repo-binding-1/owner', { team: 'team-1' }],
          ['/v1/workspaces/ws-2/memories/memory-1/owner', { team: null }],
          ['/v1/workspaces/ws-2/decisions/decision-1/owner', { team: 'team-1' }],
          ['/v1/workspaces/ws-2/secrets/GRAFANA_TOKEN/owner?teamId=team-1', { team: null }]
        ])
        expect(yield* logged).toContain('Moved memory-1 to the Workspace')
        expect(yield* logged).toContain('Moved repo-binding-1 to PLT')
      })
    )
  )

  it.live('decision list accepts --mission, --vision, --cursor, and prints the full response with --json', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const decisionRecord = {
          id: 'decision-1',
          workspaceId: 'ws-2',
          scopeType: 'mission',
          scopeId: 'mission-1',
          title: 'Merge it?',
          status: 'active',
          decision: 'Merge it',
          rationale: 'Matches policy.',
          alternatives: [],
          consequences: [],
          questionId: 'question-1',
          choice: { optionId: 'merge', label: 'Merge it' },
          chosenBy: { person: 'user-1' },
          writeBacks: [],
          approvedByActorType: 'human',
          approvedByActorId: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'
          requests.push(`${method} ${url.pathname}${url.search}`)

          if (url.pathname === '/v1/missions/mission-1/decisions')
            return Response.json({ items: [decisionRecord], nextCursor: 'cur-2' })

          if (url.pathname === '/v1/visions/vision-1/decisions')
            return Response.json({ items: [{ ...decisionRecord, scopeType: 'vision', scopeId: 'vision-1' }] })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'decision',
            'list',
            '--mission',
            'mission-1',
            '--cursor',
            'cur-1',
            '--json',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          ['decision', 'list', '--vision', 'vision-1', '--json', '--api-url', 'https://api.kitman.test'],
          fetch
        )

        expect(
          yield* Effect.flip(
            run(
              [
                'decision',
                'list',
                '--mission',
                'mission-1',
                '--vision',
                'vision-1',
                '--api-url',
                'https://api.kitman.test'
              ],
              fetch
            )
          )
        ).toMatchObject({ message: 'decision list takes at most one of --team, --mission, or --vision' })

        expect(requests).toEqual([
          'GET /v1/missions/mission-1/decisions?status=active&cursor=cur-1',
          'GET /v1/visions/vision-1/decisions?status=active'
        ])
        expect(yield* logged).toContain('"nextCursor": "cur-2"')
        expect(yield* logged).toContain('"chosenBy"')
      })
    )
  )

  it.live('memory list and propose take the kind of Memory', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const taste = {
          id: 'memory-1',
          workspaceId: 'ws-2',
          scopeType: 'workspace',
          scopeId: 'ws-2',
          kind: 'taste',
          content: 'Plain words over icons.',
          status: 'proposed',
          confidence: 'medium',
          createdByActorType: 'human',
          createdByActorId: 'user-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/memories/propose')) return Response.json(taste)

          if (url.includes('/v1/workspaces/ws-2/memories?')) return Response.json({ items: [taste] })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'memory',
            'propose',
            'Plain words over icons.',
            '--scope-type',
            'workspace',
            '--scope-id',
            'ws-2',
            '--kind',
            'taste',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(['memory', 'list', '--kind', 'taste', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests).toEqual([
          {
            url: 'https://api.kitman.test/v1/workspaces/ws-2/memories/propose',
            method: 'POST',
            body: { scopeType: 'workspace', scopeId: 'ws-2', kind: 'taste', content: 'Plain words over icons.' }
          },
          { url: 'https://api.kitman.test/v1/workspaces/ws-2/memories?kind=taste', method: 'GET' }
        ])
        expect(yield* logged).toContain('taste')
        expect(() => parseCommand(['memory', 'list', '--kind', 'fact'])).toThrow('Invalid memory kind: fact')
      })
    )
  )

  it.live('memory add writes Memory about a Vision or a Mission named by id or name', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({ url, method, ...withBody(init) })

          if (url.endsWith('/v1/workspaces/ws-2/visions'))
            return Response.json({
              items: [
                { id: 'vision-1', name: 'Growth' },
                { id: 'vision-2', name: 'Twin' },
                { id: 'vision-3', name: 'twin' },
                { id: 'vision-4', name: 'vision-1' }
              ]
            })

          if (url.endsWith('/v1/workspaces/ws-2/missions'))
            return Response.json({ items: [{ id: 'mission-1', name: 'Launch' }] })

          if (url.endsWith('/v1/workspaces/ws-2/memories'))
            return Response.json({
              id: 'memory-1',
              workspaceId: 'ws-2',
              scopeType: 'vision',
              scopeId: 'vision-1',
              content: 'Grow by referral.',
              status: 'proposed',
              confidence: 'medium',
              createdByActorType: 'human',
              createdByActorId: 'user-1',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z'
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          ['memory', 'add', 'Grow by referral.', '--vision', 'growth', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        yield* run(
          ['memory', 'add', 'Ship behind a flag.', '--mission', 'mission-1', '--api-url', 'https://api.kitman.test'],
          fetch
        )

        expect(
          yield* Effect.flip(run(['memory', 'add', 'Nowhere.', '--api-url', 'https://api.kitman.test'], fetch))
        ).toMatchObject({ message: 'memory add requires --vision <vision> or --mission <mission>' })
        expect(
          yield* Effect.flip(
            run(['memory', 'add', 'Lost.', '--vision', 'Nope', '--api-url', 'https://api.kitman.test'], fetch)
          )
        ).toMatchObject({ message: 'No Vision named Nope' })
        expect(
          yield* Effect.flip(
            run(['memory', 'add', 'Which?', '--vision', 'twin', '--api-url', 'https://api.kitman.test'], fetch)
          )
        ).toMatchObject({ message: '2 Visions are named twin; name one by its id' })
        expect(
          yield* Effect.flip(
            run(
              [
                'memory',
                'add',
                'Old flags.',
                '--mission',
                'Launch',
                '--scope-type',
                'team',
                '--scope-id',
                'team-1'
              ].concat(['--api-url', 'https://api.kitman.test']),
              fetch
            )
          )
        ).toMatchObject({ message: expect.stringContaining('memory add takes --vision or --mission') })
        expect(
          yield* Effect.flip(
            run(
              [
                'memory',
                'propose',
                'New flags.',
                '--vision',
                'Growth',
                '--scope-type',
                'team',
                '--scope-id',
                'team-1'
              ].concat(['--api-url', 'https://api.kitman.test']),
              fetch
            )
          )
        ).toMatchObject({ message: expect.stringContaining('memory propose takes --scope-type and --scope-id') })
        yield* run(
          ['memory', 'add', 'By id, not name.', '--vision', 'vision-1', '--api-url', 'https://api.kitman.test'],
          fetch
        )

        expect(
          requests.flatMap(request =>
            request.method === 'POST' ? [[new URL(request.url).pathname, request.body]] : []
          )
        ).toEqual([
          ['/v1/workspaces/ws-2/memories', { visionId: 'vision-1', content: 'Grow by referral.' }],
          ['/v1/workspaces/ws-2/memories', { missionId: 'mission-1', content: 'Ship behind a flag.' }],
          ['/v1/workspaces/ws-2/memories', { visionId: 'vision-1', content: 'By id, not name.' }]
        ])
      })
    )
  )

  it.live('memory add says when the same Memory is already proposed', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch(input =>
          input.toString().endsWith('/v1/workspaces/ws-2/memories')
            ? Response.json({ status: 'already_proposed' })
            : Response.json({ items: [{ id: 'mission-1', name: 'Launch' }] })
        )

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          ['memory', 'add', 'Ship it.', '--mission', 'mission-1', '--api-url', 'https://api.kitman.test'],
          fetch
        )

        expect(yield* logged).toContain('Already proposed')
      })
    )
  )

  it.live('repo commands list the Workspace repositories with their owners and bind one, to a Team if named', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({
            url,
            method,
            ...withBody(init)
          })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings') && method === 'GET') {
            const { teamId: _owner, ...workspaceRepo } = repoBinding({ id: 'repo-binding-2', name: 'docs' })

            return Response.json({ items: [repoBinding(), workspaceRepo] })
          }

          if (url.endsWith('/v1/workspaces/ws-2/repo-bindings') && method === 'POST')
            return Response.json(
              repoBinding({
                provider: 'gitlab',
                host: 'gitlab.com',
                repositoryUrl: 'https://gitlab.com/acme/acme.git',
                expectedBranch: 'feature/auth',
                expectedCommitSha: 'abc123',
                credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }]
              })
            )

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2', activeTeamId: 'team-1' })

        yield* run(['repo', 'list', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(
          [
            'repo',
            'add',
            '--provider',
            'gitlab',
            '--host',
            'gitlab.com',
            '--owner',
            'acme',
            '--name',
            'acme',
            '--repository-url',
            'https://gitlab.com/acme/acme.git',
            '--default-branch',
            'main',
            '--expected-branch',
            'feature/auth',
            '--expected-commit-sha',
            'abc123',
            '--credential',
            'runner-secret:GITLAB_TOKEN:env',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          ['repo', 'add', '--from-current-repo', '--team', 'plt', '--api-url', 'https://api.kitman.test'],
          fetch
        ).pipe(Effect.provideService(Git, cannedGit))

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/workspaces/ws-2/teams',
          'GET /v1/workspaces/ws-2/repo-bindings',
          'GET /v1/workspaces/ws-2/teams',
          'POST /v1/workspaces/ws-2/repo-bindings',
          'GET /v1/workspaces/ws-2/teams',
          'POST /v1/workspaces/ws-2/repo-bindings'
        ])
        expect(yield* logged).toMatch(/acme\s+acme.*PLT/u)
        expect(yield* logged).toMatch(/docs.*Workspace/u)
        expect(requests[3]?.body).toEqual({
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme',
          name: 'acme',
          repositoryUrl: 'https://gitlab.com/acme/acme.git',
          defaultTargetBranch: 'main',
          expectedBranch: 'feature/auth',
          expectedCommitSha: 'abc123',
          credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }]
        })
        expect(yield* logged).toContain('repo-binding-1')
        expect(yield* logged).toContain('feature/auth')
        expect(yield* logged).toContain('abc123')
        expect(yield* logged).toContain('runner-secret:GITLAB_TOKEN:env')
        expect(requests[5]?.body).toMatchObject({
          teamId: 'team-1',
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme/kitman',
          name: 'platform',
          repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git',
          defaultTargetBranch: 'master',
          credentialRefs: [{ kind: 'none' }]
        })
      })
    )
  )

  it.live('runner doctor shows each Runner’s Harnesses and SandboxBackends, and what the others are missing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch(input =>
          new URL(input.toString()).pathname === '/v1/workspaces/ws-2/runners'
            ? Response.json({
                items: [
                  runner({
                    capabilities: herdrRunnerCapabilities({
                      harnesses: { harnesses: ['claude', 'codex'], unavailable: [] },
                      shared: true,
                      sandbox: { backends: ['host', 'srt'], unavailable: [] }
                    })
                  }),
                  runner({
                    id: 'runner-2',
                    capabilities: herdrRunnerCapabilities({
                      harnesses: {
                        harnesses: [],
                        unavailable: [
                          { harness: 'pi', missing: ['`pi` is not installed'] },
                          { harness: 'claude', missing: ['Claude Code is not logged in'] }
                        ]
                      },
                      shared: true,
                      sandbox: {
                        backends: ['host'],
                        unavailable: [{ backend: 'srt', missing: ['socat is not installed'] }]
                      }
                    })
                  })
                ]
              })
            : new Response(null, { status: 404 })
        )

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'doctor', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [
            {
              id: 'runner-1',
              harnesses: 'claude,codex',
              defaultHarness: 'claude',
              unavailableHarnesses: '',
              sandboxes: 'srt',
              agentSteps: true,
              unavailableSandboxes: ''
            },
            {
              id: 'runner-2',
              harnesses: '',
              defaultHarness: '',
              unavailableHarnesses: 'pi: `pi` is not installed; claude: Claude Code is not logged in',
              sandboxes: '',
              agentSteps: false,
              unavailableSandboxes: 'srt: socat is not installed'
            }
          ]
        })
      })
    )
  )

  it.live(
    "runner doctor says whether a Runner's Team delivers gated or in full auto, and what that makes its provider actions",
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const fullAccess = herdrRunnerCapabilities({
            harnesses: { harnesses: ['pi'], unavailable: [] },
            fullAccess: true
          })

          const fetch = fakeFetch(input => {
            const { pathname } = new URL(input.toString())

            if (pathname === '/v1/workspaces/ws-2/runners')
              return Response.json({
                items: [
                  runner({ ownership: { kind: 'team', teamId: 'team-gated' }, capabilities: fullAccess }),
                  runner({
                    id: 'runner-2',
                    ownership: { kind: 'team', teamId: 'team-auto' },
                    capabilities: fullAccess
                  }),
                  runner({ id: 'runner-3', capabilities: fullAccess })
                ]
              })

            if (pathname === '/v1/teams/team-gated/delivery-settings') return Response.json(deliverySettings('gated'))

            if (pathname === '/v1/teams/team-auto/delivery-settings') return Response.json(deliverySettings('auto'))

            return new Response(null, { status: 404 })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(['runner', 'doctor', '--json', '--api-url', 'https://api.kitman.test'], fetch)

          expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
            items: [
              {
                id: 'runner-1',
                delivery: 'gated',
                providerActions: 'comment=allowed,requestChanges=allowed,approve=gated,merge=gated,release=gated'
              },
              {
                id: 'runner-2',
                delivery: 'auto',
                providerActions: 'comment=allowed,requestChanges=allowed,approve=allowed,merge=allowed,release=allowed'
              },
              {
                id: 'runner-3',
                delivery: 'per_team',
                providerActions:
                  'comment=allowed,requestChanges=allowed,approve=per_team,merge=per_team,release=per_team'
              }
            ]
          })
        })
      )
  )

  it.live(
    'runner doctor --team decides delivery only for Runners that serve several Teams, and says why delivery is unknown',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const fullAccess = herdrRunnerCapabilities({
            harnesses: { harnesses: ['pi'], unavailable: [] },
            fullAccess: true
          })

          const fetch = fakeFetch(input => {
            const { pathname } = new URL(input.toString())

            if (pathname === '/v1/workspaces/ws-2/teams')
              return Response.json({ items: [teamItem('team-1', 'PLT', 'Platform')] })

            if (pathname === '/v1/workspaces/ws-2/runners')
              return Response.json({
                items: [
                  runner({ capabilities: fullAccess }),
                  runner({
                    id: 'runner-2',
                    ownership: { kind: 'team', teamId: 'team-auto' },
                    capabilities: fullAccess
                  }),
                  runner({
                    id: 'runner-3',
                    ownership: { kind: 'team', teamId: 'team-hidden' },
                    capabilities: fullAccess
                  })
                ]
              })

            if (pathname === '/v1/teams/team-1/delivery-settings') return Response.json(deliverySettings('gated'))

            if (pathname === '/v1/teams/team-auto/delivery-settings') return Response.json(deliverySettings('auto'))

            return Response.json({ message: 'Forbidden' }, { status: 403 })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(['runner', 'doctor', '--team', 'plt', '--json', '--api-url', 'https://api.kitman.test'], fetch)

          expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
            items: [
              {
                id: 'runner-1',
                delivery: 'gated',
                providerActions: 'comment=allowed,requestChanges=allowed,approve=gated,merge=gated,release=gated'
              },
              {
                id: 'runner-2',
                delivery: 'auto',
                providerActions: 'comment=allowed,requestChanges=allowed,approve=allowed,merge=allowed,release=allowed'
              },
              {
                id: 'runner-3',
                delivery: 'unknown',
                deliveryUnknownBecause: expect.any(String),
                providerActions: 'comment=allowed,requestChanges=allowed,approve=unknown,merge=unknown,release=unknown'
              }
            ]
          })
        })
      )
  )

  it.live(
    'runner doctor on macOS reports the launchd agent of each Runner on this machine, not one only named like it',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const services = fakeServiceManager('darwin')

          const fetch = fakeFetch(input =>
            new URL(input.toString()).pathname === '/v1/workspaces/ws-2/runners'
              ? Response.json({ items: [runner(), runner({ id: 'runner-2' }), runner({ id: 'runner-3' })] })
              : new Response(null, { status: 404 })
          )

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
          yield* makeDir(`${home}/Library/LaunchAgents`, { recursive: true })
          yield* writeText(
            `${home}/Library/LaunchAgents/dev.kitman.kitman-runner-runner-3.plist`,
            '<key>ProgramArguments</key><array><string>/usr/bin/ssh-agent</string></array>'
          )
          yield* services.manager.run('launchctl', [
            'bootstrap',
            'gui/501',
            '/x/dev.kitman.kitman-runner-runner-1.plist'
          ])

          yield* run(['runner', 'doctor', '--json', '--api-url', 'https://api.kitman.test'], fetch).pipe(
            Effect.provideService(ServiceManager, services.manager)
          )

          expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
            items: [
              { id: 'runner-1', service: 'launchd: running' },
              { id: 'runner-2', service: 'launchd: not installed' },
              { id: 'runner-3', service: 'not a Kitman Runner service' }
            ]
          })
        })
      )
  )

  for (const json of [true, false])
    it.live(`runner doctor shows the state of each Runner’s SSH agent${json ? ' in JSON' : ''}`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const withAgent = (id: string, sshAgent: 'ready' | 'empty' | 'not_set') =>
            runner({
              id,
              capabilities: herdrRunnerCapabilities({ harnesses: { harnesses: [], unavailable: [] }, sshAgent })
            })

          const fetch = fakeFetch(input =>
            new URL(input.toString()).pathname === '/v1/workspaces/ws-2/runners'
              ? Response.json({
                  items: [
                    withAgent('runner-1', 'ready'),
                    withAgent('runner-2', 'empty'),
                    withAgent('runner-3', 'not_set')
                  ]
                })
              : new Response(null, { status: 404 })
          )

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
          yield* run(['runner', 'doctor', ...(json ? ['--json'] : []), '--api-url', 'https://api.kitman.test'], fetch)

          const printed = yield* logged

          if (json)
            expect(decodeJsonStringSync(printed)).toMatchObject({
              items: [
                { id: 'runner-1', sshAgent: 'ready' },
                { id: 'runner-2', sshAgent: 'empty', sshAgentFix: expect.stringContaining('ssh-add') },
                { id: 'runner-3', sshAgent: 'not_set' }
              ]
            })
          else {
            expect(printed).toMatch(/runner-2\): ssh_agent_unusable: .*holds no keys/u)
            expect(printed.match(/ssh_agent_unusable/gu)).toHaveLength(1)
          }
        })
      )
    )

  describe('runner doctor on a Linux machine that runs runner-1', () => {
    const doctor = (options: {
      readonly json: boolean
      /** Whether access disappears once a VM stopped. */
      readonly losesAccess?: boolean
      readonly engine?: boolean | 'unreadable' | 'broken'
      readonly egress?: 'down'
      readonly backend?: 'herdr'
      readonly env?: Readonly<Record<string, string>>
    }) =>
      Effect.gen(function* () {
        const cliConfig = yield* ConfigProvider.ConfigProvider
        let access: KvmAccess = { kind: 'open' }
        const inMemory = yield* Effect.provide(Effect.service(Engine), makeInMemoryEngine().layer)
        const asked: string[] = []

        const engine: EngineValue = {
          ...inMemory,
          ...(options.engine === 'broken'
            ? { start: () => Effect.fail(new EngineRefused({ operation: 'start an Environment', reason: 'no' })) }
            : undefined),
          remove: id =>
            Effect.tap(inMemory.remove(id), () =>
              Effect.sync(() => {
                if (options.losesAccess === true)
                  access = { kind: 'refused', holder: { owner: 'root', group: 'root', mode: '0600' } }
              })
            )
        }

        const fetch = fakeFetch(input =>
          new URL(input.toString()).pathname === '/v1/workspaces/ws-2/runners'
            ? Response.json({ items: [runner({ id: 'runner-2' }), runner()] })
            : new Response(null, { status: 404 })
        )

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* storeAgentCredential('https://api.kitman.test', 'herdr-runner:runner-1', {
          agentId: 'agent-1',
          hostId: 'host-1',
          ...(yield* generateAgentKeyPair)
        })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'runner',
            'doctor',
            ...(options.backend === undefined ? [] : ['runner-1', '--backend', options.backend]),
            ...(options.json ? ['--json'] : []),
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        ).pipe(
          Effect.provideService(OpenHerdrCore, () =>
            Effect.provide(Effect.service(HerdrCore), makeFakeHerdrCore().layer)
          ),
          Effect.provideService(ServiceManager, fakeServiceManager('linux').manager),
          Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.sync(() => access) })),
          Effect.provideService(RunnerEgressProblem, () =>
            Effect.succeed(
              options.egress === 'down'
                ? { code: 'egress_down', message: 'Egress does not run.', fix: 'Restart it.' }
                : undefined
            )
          ),
          Effect.provideService(OpenRunnerEngine, runnerId => {
            asked.push(runnerId)

            if (options.engine === 'unreadable')
              return Effect.fail(new CliError({ message: 'its files are unreadable' }))

            return Effect.succeed(options.engine === false ? undefined : engine)
          }),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            options.env === undefined ? cliConfig : ConfigProvider.fromEnvRecord(options.env)
          )
        )

        // Another machine's Runner says nothing of this one.
        expect(asked).toEqual(['runner-1'])

        return yield* logged
      })

    it.live('prints no_kvm and its fix when access is lost after a VM started', () =>
      cliTest(() =>
        Effect.gen(function* () {
          const printed = yield* doctor({ json: false, losesAccess: true })

          expect(printed).toMatch(/runner-1\): no_kvm: This user could open \/dev\/kvm and no longer can/u)
          expect(printed).toMatch(/fix: Add a udev rule: `echo 'KERNEL=="kvm", GROUP="kvm", MODE="0660"'/u)
        })
      )
    )

    it.live('gives no_kvm and its fix in JSON', () =>
      cliTest(() =>
        Effect.gen(function* () {
          expect(decodeJsonStringSync(yield* doctor({ json: true, losesAccess: true }))).toMatchObject({
            items: [
              { id: 'runner-2', vms: '' },
              {
                id: 'runner-1',
                vms: 'no_kvm',
                vmsMessage: expect.stringContaining('no longer'),
                vmsFix: expect.stringContaining('KERNEL=="kvm", GROUP="kvm", MODE="0660"')
              }
            ]
          })
        })
      )
    )

    it.live('gives no_kvm and its fix beside the readiness of one backend', () =>
      cliTest(() =>
        Effect.gen(function* () {
          expect(
            decodeJsonStringSync(yield* doctor({ json: true, losesAccess: true, backend: 'herdr' }))
          ).toMatchObject({
            items: [
              { backend: 'herdr', status: 'ready', vms: 'no_kvm', vmsFix: expect.stringContaining('KERNEL=="kvm"') }
            ]
          })
        })
      )
    )

    it.live('still checks its own Runner when HOME is unset', () =>
      cliTest(root =>
        Effect.gen(function* () {
          expect(
            decodeJsonStringSync(yield* doctor({ json: true, engine: true, env: { XDG_CONFIG_HOME: root } }))
          ).toMatchObject({
            items: [
              { id: 'runner-2', vms: '' },
              { id: 'runner-1', vms: 'ready' }
            ]
          })
        })
      )
    )

    it.live('prints egress_down and its fix, rather than blame KVM', () =>
      cliTest(() =>
        Effect.gen(function* () {
          const printed = yield* doctor({ json: false, engine: 'broken', egress: 'down' })

          expect(printed).toContain('runner-1): egress_down: Egress does not run.\n  fix: Restart it.')
          expect(printed).not.toContain('no_kvm')
        })
      )
    )

    it.live("points at the Runner's Engine when that did not start a VM", () =>
      cliTest(() =>
        Effect.gen(function* () {
          const printed = yield* doctor({ json: false, engine: 'broken' })

          expect(printed).toContain('kitman runner engine status --runner runner-1')
          expect(printed).toContain('journalctl --user --unit kitman-engine-runner-1.service')
        })
      )
    )

    for (const { machine, engine, vms } of [
      {
        machine: 'could not look up the Engine',
        engine: 'unreadable',
        vms: 'not tried: its files are unreadable'
      },
      { machine: 'started and stopped a VM', engine: true, vms: 'ready' },
      { machine: 'opened the device but has no Engine to start a VM with', engine: false, vms: 'not tried: no Engine' }
    ] as const)
      it.live(`says so when it ${machine}`, () =>
        cliTest(() =>
          Effect.gen(function* () {
            expect(decodeJsonStringSync(yield* doctor({ json: true, engine }))).toMatchObject({
              items: [{ id: 'runner-2' }, { id: 'runner-1', vms }]
            })
          })
        )
      )
  })

  it.live('runner list shows the version each Runner reported beside the one this control plane serves', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch(input =>
          new URL(input.toString()).pathname === '/v1/workspaces/ws-2/runners'
            ? Response.json({ items: [runner({ version: '0.10.51-112-g3fbb44e6', latestVersion: '0.10.52' })] })
            : new Response(null, { status: 404 })
        )

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'list', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [{ id: 'runner-1', version: '0.10.51-112-g3fbb44e6', latestVersion: '0.10.52' }]
        })
      })
    )
  )

  it.live('runner show counts lost Environments since a time, and says when Kitman cannot', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const counted = {
          since: '2026-12-18T00:00:00.000Z',
          runs: 250,
          environments: 310,
          lost: 3,
          losses: { engine: 2, vm_exited: 0, out_of_memory: 1, machine_restarted: 0, unknown: 0 }
        }

        let counts = true

        const fetch = fakeFetch(input => {
          const { pathname, searchParams } = new URL(input.toString())

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (pathname === '/v1/runners/runner-1/state') return Response.json(runner())

          return counts &&
            pathname === '/v1/runners/runner-1/environments' &&
            searchParams.get('since') === counted.since
            ? Response.json(counted)
            : new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const show = (...flags: readonly string[]) =>
          run(['runner', 'show', 'runner-1', ...flags, '--json', '--api-url', 'https://api.kitman.test'], fetch)

        yield* show('--since', '2026-12-18')
        counts = false
        yield* show()

        const [since, without] = yield* loggedLines

        expect(decodeJsonStringSync(since ?? '')).toMatchObject({
          items: [
            {
              vmSince: counted.since,
              vmRuns: 250,
              environments: 310,
              environmentsLost: 3,
              environmentsLostTo: 'engine: 2, out_of_memory: 1'
            }
          ]
        })
        expect(without).not.toContain('environmentsLost')
        expect(yield* failureMessage(show('--since', '2026-12-18'))).toContain('does not count Environments')
        expect(yield* failureMessage(show('--since', 'yesterday'))).toContain('ISO timestamp')
      })
    )
  )

  it.live('runner show reports when a Runner started draining to update, and the Runs it waits on', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const updateDrain = {
          version: '0.126.12',
          since: '2026-12-17T09:20:00.000Z',
          until: '2026-12-17T09:25:00.000Z',
          waitingFor: [{ runId: 'run-1', loopId: 'build', taskKey: 'KIT-756' }],
          othersWaitingFor: 1
        }

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          return pathname === '/v1/runners/runner-1/state'
            ? Response.json(runner({ updateDrain }))
            : new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'show', 'Kitman Loop runner', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [
            {
              id: 'runner-1',
              drainingTo: '0.126.12',
              drainingSince: '2026-12-17T09:20:00.000Z',
              drainingUntil: '2026-12-17T09:25:00.000Z',
              drainWaitingOn: 'KIT-756 build, 1 other Run'
            }
          ]
        })
      })
    )
  )

  const replicaDrainState = {
    active: 'accepting',
    draining: 'draining',
    stopped: 'drained'
  } as const

  const runnerReplica = (status: 'active' | 'draining' | 'stopped') => ({
    id: 'replica-1',
    workspaceId: 'ws-2',
    runnerId: 'runner-1',
    name: 'pod:0',
    status,
    healthStatus: 'unknown',
    drainState: replicaDrainState[status],
    capacity: { ioConcurrency: 1 },
    cacheHints: [],
    telemetry: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  })

  it.live('runner drain with --no-wait starts the drain and returns without polling', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'
          requests.push(`${method} ${url.pathname}`)

          if (url.pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (url.pathname === '/v1/runners/runner-1/replicas')
            return Response.json({ items: [runnerReplica('active')] })

          if (url.pathname === '/v1/runners/runner-1/drain' && method === 'POST')
            return Response.json({ version: '0.126.12' })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          ['runner', 'drain', 'Kitman Loop runner', '--no-wait', '--json', '--api-url', 'https://api.kitman.test'],
          fetch
        )

        expect(requests).toEqual([
          'GET /v1/workspaces/ws-2/runners',
          'GET /v1/runners/runner-1/replicas',
          'POST /v1/runners/runner-1/drain'
        ])
        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toEqual({
          id: 'runner-1',
          name: 'Kitman Loop runner',
          version: '0.126.12',
          status: 'draining'
        })
      })
    )
  )

  it.live('runner drain reports offline immediately when no live replica remains', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'
          requests.push(`${method} ${url.pathname}`)

          if (url.pathname === '/v1/workspaces/ws-2/runners')
            return Response.json({ items: [runner({ state: { kind: 'offline' } })] })

          if (url.pathname === '/v1/runners/runner-1/replicas')
            return Response.json({ items: [runnerReplica('stopped')] })

          if (url.pathname === '/v1/runners/runner-1/drain' && method === 'POST')
            return Response.json({ version: '0.126.12' })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'drain', 'Kitman Loop runner', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests).toEqual([
          'GET /v1/workspaces/ws-2/runners',
          'GET /v1/runners/runner-1/replicas',
          'POST /v1/runners/runner-1/drain'
        ])
        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toEqual({
          id: 'runner-1',
          name: 'Kitman Loop runner',
          version: '0.126.12',
          status: 'offline'
        })
      })
    )
  )

  it.effect('runner drain waits until its live replica stops and prints JSON output', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let replicaReads = 0
        let drainPosts = 0
        const statuses = ['active', 'draining', 'stopped'] as const

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          if (url.pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (url.pathname === '/v1/runners/runner-1/drain' && method === 'POST') {
            drainPosts += 1

            return Response.json({ version: '0.126.12' })
          }

          if (url.pathname === '/v1/runners/runner-1/state') return Response.json(runner())

          if (url.pathname === '/v1/runners/runner-1/replicas') {
            const status = statuses[replicaReads] ?? 'stopped'
            replicaReads += 1

            return Response.json({ items: [runnerReplica(status)] })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const fiber = yield* Effect.forkChild(
          run(['runner', 'drain', 'Kitman Loop runner', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        )

        for (let attempt = 0; attempt < 50 && replicaReads < 3; attempt += 1) {
          yield* TestClock.withLive(Effect.sleep('10 millis'))
          yield* TestClock.adjust('2 seconds')
        }

        yield* Fiber.join(fiber)

        expect(drainPosts).toBe(1)
        expect(replicaReads).toBe(3)
        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toEqual({
          id: 'runner-1',
          name: 'Kitman Loop runner',
          version: '0.126.12',
          status: 'drained'
        })
      })
    )
  )

  it.effect('runner drain exits its wait loop when the Runner goes offline', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let stateReads = 0

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          if (url.pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (url.pathname === '/v1/runners/runner-1/drain' && method === 'POST')
            return Response.json({ version: '0.126.12' })

          if (url.pathname === '/v1/runners/runner-1/replicas')
            return Response.json({ items: [runnerReplica(stateReads === 0 ? 'active' : 'draining')] })

          if (url.pathname === '/v1/runners/runner-1/state') {
            stateReads += 1

            return Response.json(runner({ state: { kind: stateReads >= 2 ? 'offline' : 'online' } }))
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const fiber = yield* Effect.forkChild(
          run(['runner', 'drain', 'Kitman Loop runner', '--api-url', 'https://api.kitman.test'], fetch)
        )

        for (let attempt = 0; attempt < 50 && stateReads < 2; attempt += 1) {
          yield* TestClock.withLive(Effect.sleep('10 millis'))
          yield* TestClock.adjust('2 seconds')
        }

        yield* Fiber.join(fiber)

        expect(stateReads).toBe(2)
        expect(yield* logged).toContain('Kitman Loop runner has drained and stopped.')
      })
    )
  )

  it.live(
    'runner show reports the update of its Engine and Egress a Runner waits to make, and the Runs it waits on',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const servicesUpdate = {
            engine: '1.46.0',
            egress: '0.126.12',
            since: '2026-12-17T09:20:00.000Z',
            claimsUntil: '2026-12-18T09:20:00.000Z',
            waitingFor: [{ runId: 'run-1', loopId: 'build', taskKey: 'KIT-756' }],
            othersWaitingFor: 1
          }

          const fetch = fakeFetch(input => {
            const pathname = new URL(input.toString()).pathname

            if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

            return pathname === '/v1/runners/runner-1/state'
              ? Response.json(runner({ servicesUpdate }))
              : new Response(null, { status: 404 })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(['runner', 'show', 'Kitman Loop runner', '--json', '--api-url', 'https://api.kitman.test'], fetch)

          expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
            items: [
              {
                id: 'runner-1',
                updatingEngineTo: '1.46.0',
                updatingEgressTo: '0.126.12',
                servicesUpdateSince: '2026-12-17T09:20:00.000Z',
                claimsChecksUntil: '2026-12-18T09:20:00.000Z',
                servicesUpdateWaitingOn: 'KIT-756 build, 1 other Run'
              }
            ]
          })
        })
      )
  )

  it.live('runner show reports what host pressure makes the Runner hold back, and the throttle it applies', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const message =
          'The host CPU is saturated (load 46.00 / 40.00 on 24 cores); the Runner holds new agent Steps until load subsides and runs checks 1 at a time instead of 2; a check held 10 minutes runs next.'

        const state = {
          kind: 'needs_attention',
          problems: [
            { code: 'host_overloaded', message, fix: 'Wait.', startedAt: '2026-12-17T18:00:00.000Z' },
            { code: 'disk_low', message: 'The disk is low.', fix: 'Free space.', startedAt: '2026-12-17T18:00:00.000Z' }
          ],
          online: true
        }

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          return pathname === '/v1/runners/runner-1/state'
            ? Response.json(runner({ state }))
            : new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'show', 'Kitman Loop runner', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [{ id: 'runner-1', state: 'needs_attention', hostThrottle: message }]
        })
      })
    )
  )

  it.live('runner list, show and rescope give each projected status whole in JSON, and its words in the table', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const projectedStatus = {
          entity: 'runner',
          kind: 'slowed',
          role: 'warning',
          word: 'Slowed',
          reason: 'Other processes use 89% of the CPU',
          since: null,
          action: { kind: 'see-load' },
          facts: { openProblems: 1, otherProcessesCpuPercent: 89 }
        }

        const state = {
          kind: 'needs_attention',
          problems: [
            { code: 'host_overloaded', message: 'Busy.', fix: 'Wait.', startedAt: '2026-12-17T18:00:00.000Z' }
          ],
          online: true
        }

        const slowed = { ...runner({ state }), projectedStatus }

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [slowed] })

          return pathname === '/v1/runners/runner-1/state' || pathname === '/v1/runners/runner-1/scope'
            ? Response.json(slowed)
            : new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const api = ['--api-url', 'https://api.kitman.test']

        yield* run(['runner', 'list', '--json', ...api], fetch)
        yield* run(['runner', 'show', 'runner-1', '--json', ...api], fetch)
        yield* run(['runner', 'rescope', 'runner-1', '--scope-type', 'workspace', '--json', ...api], fetch)
        yield* run(['runner', 'list', ...api], fetch)
        yield* run(['runner', 'show', 'runner-1', ...api], fetch)

        const lines = yield* loggedLines

        for (const line of lines.slice(0, 3))
          expect(decodeJsonStringSync(line)).toMatchObject({ items: [{ id: 'runner-1', projectedStatus }] })

        const tables = lines.slice(3).join('\n')

        expect(tables.match(/Slowed +Other processes use 89% of the CPU +1 /gu)).toHaveLength(2)
        expect(tables).not.toMatch(/needs_attention|projectedStatus/u)
      })
    )
  )

  it.live('runner show prints what the Runner may use now and what others use, once it reports them', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let appliedSettings: object | undefined

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          return pathname === '/v1/runners/runner-1/state'
            ? Response.json({ ...runner(), appliedSettings })
            : new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const show = run(['runner', 'show', 'runner-1', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        yield* show
        expect(yield* loggedErrors).toBe('')
        appliedSettings = { memoryGib: 47.6, cpuCores: 18, othersUse: { memoryGib: 10, cpuCores: 6 } }
        yield* show
        appliedSettings = { memoryGib: 57.6, cpuCores: 24, othersUse: {} }
        yield* show

        const [before, told, untold] = yield* loggedLines

        expect(before).not.toContain('mayUse')
        expect(decodeJsonStringSync(told ?? '')).toMatchObject({
          items: [{ mayUseMemoryGib: 47.6, mayUseCpuCores: 18, othersUseMemoryGib: 10, othersUseCpuCores: 6 }]
        })
        expect(decodeJsonStringSync(untold ?? '')).toMatchObject({
          items: [{ mayUseMemoryGib: 57.6, othersUseMemoryGib: 'unknown', othersUseCpuCores: 'unknown' }]
        })
        expect(yield* loggedErrors).toContain('change nothing about what this Runner starts yet')
      })
    )
  )

  it.live('runner show lists the Environments a Runner wants or runs without a claim, once Kitman says them', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let unclaimedEnvironments: object | undefined

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          return pathname === '/v1/runners/runner-1/state'
            ? Response.json({ ...runner(), unclaimedEnvironments })
            : new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const show = run(['runner', 'show', 'runner-1', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        const since = '2026-12-28T10:00:00.000Z'
        const repository = { repoBindingId: 'repo-1', host: 'github.com', owner: 'acme', name: 'platform' }

        yield* show
        unclaimedEnvironments = {
          items: [
            { kind: 'after_merge', repository: { ...repository, pathPrefix: 'web' }, state: 'wanted', since },
            { kind: 'preparation', repository, state: 'running', since }
          ],
          hidden: 2
        }
        yield* show

        const [before, listed] = yield* loggedLines

        expect(before).not.toContain('unclaimedEnvironments')
        expect(decodeJsonStringSync(listed ?? '')).toMatchObject({
          items: [
            {
              unclaimedEnvironments: `after-merge for acme/platform/web wanted since ${since}, preparation for acme/platform running since ${since}, 2 in repositories you may not see`
            }
          ]
        })
      })
    )
  )

  it.live('runner settings sets memory and processor, says they start nothing yet, and reads them back', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { fetch } = fakeRunnerSettings()

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const api = ['--json', '--api-url', 'https://api.kitman.test']

        yield* run(['runner', 'settings', 'runner-1', '--memory', '24', '--cpu', '6', ...api], fetch)
        expect(yield* loggedErrors).toContain('change nothing about what this Runner starts yet')
        yield* run(['runner', 'settings', 'runner-1', '--memory', 'auto', ...api], fetch)
        yield* run(['runner', 'settings', 'runner-1', ...api], fetch)
        yield* run(['runner', 'settings', 'history', 'runner-1', ...api], fetch)

        const [set, , shown, history] = (yield* loggedLines).map(line => decodeJsonStringSync(line))

        expect(set).toMatchObject({
          items: expect.arrayContaining([
            { setting: 'memoryGib', value: '24' },
            { setting: 'cpuCores', value: '6' }
          ])
        })
        expect(shown).toMatchObject({
          items: expect.arrayContaining([
            { setting: 'memoryGib', value: 'auto' },
            { setting: 'cpuCores', value: '6' }
          ])
        })
        expect(history).toMatchObject({
          items: [
            { setting: 'memoryGib', from: '24', to: 'auto', by: 'human:user-1' },
            { setting: 'cpuCores', from: 'auto', to: '6', by: 'human:user-1' },
            { setting: 'memoryGib', from: 'auto', to: '24', by: 'human:user-1' }
          ]
        })
      })
    )
  )

  it.live('runner settings puts one Harness back to its previous version, and keeps the others where they are', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { fetch } = fakeRunnerSettings()

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const set = (...flags: string[]) =>
          run(['runner', 'settings', 'runner-1', ...flags, '--json', '--api-url', 'https://api.kitman.test'], fetch)

        yield* set('--harness-version', 'pi=previous', '--harness-version', 'codex=previous')
        yield* set('--harness-version', 'pi=current', '--memory', '24')
        yield* set()

        const [first, second, shown] = (yield* loggedLines).map(line => decodeJsonStringSync(line))

        const row = (value: string) => ({
          items: expect.arrayContaining([{ setting: 'previousHarnesses', value }])
        })

        expect(first).toMatchObject(row('codex,pi'))
        expect(second).toMatchObject(row('codex'))
        expect(shown).toMatchObject(row('codex'))
      })
    )
  )

  it.live('runner settings says to update a control plane from before Harness versions, and shows the others', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { fetch } = fakeRunnerSettings('previousHarnesses')

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const settings = (...flags: string[]) =>
          run(['runner', 'settings', 'runner-1', ...flags, '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(yield* Effect.flip(settings('--harness-version', 'pi=previous'))).toMatchObject({
          message: 'https://api.kitman.test does not keep the versions of Harnesses; update Kitman there first.'
        })

        yield* settings()
        const [shown] = (yield* loggedLines).map(line => decodeJsonStringSync(line))
        expect(shown).toMatchObject({ items: expect.arrayContaining([{ setting: 'priority', value: 'normal' }]) })
        expect(shown).not.toMatchObject({
          items: expect.arrayContaining([expect.objectContaining({ setting: 'previousHarnesses' })])
        })
      })
    )
  )

  it.live('runner settings sets the checks alone to vm, and reads it back with its change', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { fetch } = fakeRunnerSettings()

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const api = ['--json', '--api-url', 'https://api.kitman.test']

        yield* run(['runner', 'settings', 'runner-1', '--check-sandbox', 'vm', ...api], fetch)
        yield* run(['runner', 'settings', 'runner-1', ...api], fetch)
        yield* run(['runner', 'settings', 'history', 'runner-1', ...api], fetch)

        const [changed, shown, history] = (yield* loggedLines).map(line => decodeJsonStringSync(line))

        for (const printed of [changed, shown])
          expect(printed).toMatchObject({
            items: expect.arrayContaining([
              { setting: 'sandbox', value: 'srt' },
              { setting: 'checkSandbox', value: 'vm' }
            ])
          })
        expect(history).toEqual({
          items: [
            {
              changedAt: '2026-12-25T10:00:00.000Z',
              setting: 'checkSandbox',
              from: 'none',
              to: 'vm',
              by: 'human:user-1'
            }
          ]
        })
      })
    )
  )

  it.live(
    'runner sizes prints what each check of a repository is expected to need, and only what Kitman lets the person read',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const seen = { memoryMib: 2048, cores: 2.71, durationMillis: 90_000 }

          const sizeOf = (name: string, check: string, memoryMib: number) => ({
            repository: { repoBindingId: `binding-${name}`, host: 'github.com', owner: 'acme', name },
            work: { kind: 'check', check },
            sizes: 20,
            expected: { ...seen, memoryMib },
            highest: { memoryMib: 7000, cores: 4, durationMillis: 3_720_000 }
          })

          const platform = [sizeOf('platform', 'lint', 512), sizeOf('platform', 'test', 5427)]
          const secret = sizeOf('secret', 'audit', 1024)

          // Kitman answers each person with the repositories they may read.
          const sizesFor = (token: string | null) => (token === 'Bearer member' ? [...platform, secret] : platform)

          const fetch = fakeFetch((input, init) => {
            const { pathname } = new URL(input)

            if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

            if (pathname === '/v1/runners/runner-1/sizes')
              return Response.json({ items: sizesFor(new Headers(init?.headers).get('authorization')) })

            return new Response(null, { status: 404 })
          })

          const sizes = (accessToken: string, ...flags: readonly string[]) =>
            Effect.gen(function* () {
              yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken } } })
              const before = (yield* loggedLines).length
              yield* run(['runner', 'sizes', 'runner-1', ...flags, '--api-url', 'https://api.kitman.test'], fetch)

              return (yield* loggedLines).slice(before).join('\n')
            })

          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          const printed = yield* sizes('outsider')

          expect(printed).toMatch(
            /acme\/platform +check lint +20 +512 MiB, 2\.71 cores, 1 min 30 s +6\.8 GiB, 4 cores, 1 h 2 min/
          )
          expect(printed).toMatch(/acme\/platform +check test +20 +5\.3 GiB, 2\.71 cores, 1 min 30 s/)
          expect(printed).not.toContain('secret')
          expect(yield* sizes('member')).toMatch(/acme\/secret +check audit/)
          expect(decodeJsonStringSync(yield* sizes('outsider', '--json'))).toEqual({ items: platform })
        })
      )
  )

  it.live('runner room prints the auto comparison and only a count for work the reader may not see', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let requestedUrl = ''

        const roomResponse = {
          days: 14,
          since: '2026-12-17T00:00:00.000Z',
          note: 'This comparison does not play on what would have followed from starting earlier.',
          items: [
            {
              id: 'wu-visible-1',
              kind: 'verification',
              workUnitId: 'wu-visible-1',
              runId: 'run-1',
              step: 'verify-test',
              backend: 'vm',
              autoStartedAt: '2026-12-30T10:00:00.000Z',
              startedAt: '2026-12-30T10:02:00.000Z',
              differenceMillis: -120_000
            },
            {
              id: 'wu-held-2',
              kind: 'agent',
              workUnitId: 'wu-held-2',
              runId: 'run-2',
              step: 'build-api',
              backend: 'vm',
              startedAt: '2026-12-30T11:00:00.000Z',
              waitedFor: 'memory',
              heldReason: 'memory'
            }
          ],
          hidden: 2,
          earlierOrLaterMedianMillis: -120_000,
          earlierOrLaterTotalMillis: -120_000,
          heldCount: 1,
          usedMoreThanReserved: 1,
          highestExpected: { memoryMib: 14_336, mayUseMemoryMib: 16_384 },
          highestReal: { memoryMib: 9_216, mayUseMemoryMib: 16_384 },
          otherBackendCount: 1
        }

        const fetch = fakeFetch(input => {
          const url = new URL(input)

          if (url.pathname === '/v1/workspaces/ws-2/runners')
            return Response.json({
              items: [
                {
                  id: 'runner-1',
                  workspaceId: 'ws-2',
                  name: 'vm-runner',
                  scopeKind: 'workspace',
                  status: 'active'
                }
              ]
            })

          if (url.pathname === '/v1/runners/runner-1/room') {
            requestedUrl = url.toString()

            return Response.json(roomResponse)
          }

          return new Response(null, { status: 404 })
        })

        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })
        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'outsider' } } })

        const before = (yield* loggedLines).length
        yield* run(['runner', 'room', 'runner-1', '--days', '14', '--api-url', 'https://api.kitman.test'], fetch)
        const printed = (yield* loggedLines).slice(before).join('\n')

        expect(requestedUrl).toContain('days=14')
        expect(printed).toContain('does not play on what would have followed from starting earlier')
        expect(printed).toContain('Median: 2.0 min earlier')
        expect(printed).toContain('Total: 2.0 min earlier')
        expect(printed).toContain('Held by auto: 1')
        expect(printed).toContain('Used more than reserved: 1')
        expect(printed).toContain('Highest expected sum: 14.0 GiB / 16.0 GiB')
        expect(printed).toContain('Highest real sum: 9.0 GiB / 16.0 GiB')
        expect(printed).toContain('Other backends left out of real sum: 1 Work Unit')
        expect(printed).toContain('2 items in work you may not see')
        expect(printed).toContain('verify-test')
        expect(printed).toContain('held: memory')
        expect(printed).not.toContain('secret')

        const jsonBefore = (yield* loggedLines).length
        yield* run(
          ['runner', 'room', 'runner-1', '--days', '14', '--json', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        expect(decodeJsonStringSync((yield* loggedLines).slice(jsonBefore).join('\n'))).toEqual(roomResponse)
      })
    )
  )

  it.live('runner settings shows, changes and lists the history of a Runner’s settings', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ route: string; body?: unknown }> = []

        const projectedStatus = {
          entity: 'runner',
          kind: 'online',
          role: 'success',
          word: 'Online',
          since: null,
          facts: { openProblems: 0 }
        }

        const settings = {
          ioConcurrency: 1,
          sandbox: 'srt',
          dockerImage: null,
          checkHosts: [],
          checkDockerImage: null,
          checkRegistryImage: null
        }

        const fetch = fakeFetch((input, init) => {
          const method = init?.method ?? 'GET'
          const pathname = new URL(input.toString()).pathname
          const body = jsonBody(init)
          requests.push({ route: `${method} ${pathname}`, ...(body === undefined ? undefined : { body }) })

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (pathname === '/v1/runners/runner-1/state')
            return Response.json({
              ...runner(),
              projectedStatus,
              settings,
              appliedSettings: { ...settings, ioConcurrency: 2, fullAccessAllowed: false }
            })

          if (pathname === '/v1/runners/runner-1/settings' && method === 'PATCH')
            return Response.json({
              ...runner(),
              projectedStatus,
              settings: { ...settings, ioConcurrency: 3, checkHosts: ['registry.npmjs.org'] }
            })

          if (pathname === '/v1/runners/runner-1/settings/history')
            return Response.json({
              items: [
                {
                  id: 'change-1',
                  setting: 'ioConcurrency',
                  from: 1,
                  to: 3,
                  actorType: 'human',
                  actorId: 'user-1',
                  source: 'person',
                  changedAt: '2026-11-15T10:00:00.000Z'
                }
              ]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const api = ['--json', '--api-url', 'https://api.kitman.test']

        yield* run(['runner', 'settings', 'runner-1', ...api], fetch)
        yield* run(
          [
            'runner',
            'settings',
            'runner-1',
            '--io-concurrency',
            '3',
            '--priority',
            'background',
            '--check-hosts',
            'registry.npmjs.org',
            ...api
          ],
          fetch
        )
        yield* run(['runner', 'settings', 'history', 'runner-1', ...api], fetch)

        expect(requests.find(request => request.route === 'PATCH /v1/runners/runner-1/settings')?.body).toEqual({
          ioConcurrency: 3,
          priority: 'background',
          checkHosts: ['registry.npmjs.org']
        })

        const [shown, changed, history] = (yield* loggedLines).map(line => decodeJsonStringSync(line))

        expect(shown).toMatchObject({
          items: expect.arrayContaining([{ setting: 'ioConcurrency', value: '1', applied: '2' }]),
          projectedStatus
        })
        expect(changed).toMatchObject({
          items: expect.arrayContaining([
            { setting: 'ioConcurrency', value: '3' },
            { setting: 'checkHosts', value: 'registry.npmjs.org' }
          ]),
          projectedStatus
        })
        expect(history).toEqual({
          items: [
            { changedAt: '2026-11-15T10:00:00.000Z', setting: 'ioConcurrency', from: '1', to: '3', by: 'human:user-1' }
          ]
        })

        expect(
          yield* failureMessage(run(['runner', 'settings', 'runner-1', '--io-concurrency', '0', ...api], fetch))
        ).toContain('--io-concurrency takes auto or a whole number from 1 up')
      })
    )
  )

  it.live('runner embedders shows each replica’s embedder status, reason, route, and online state without keys', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const spaceKey = 'a'.repeat(64)

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (pathname === '/v1/runners/runner-1/embedders')
            return Response.json({
              runnerId: 'runner-1',
              replicas: [
                {
                  replicaId: 'rep-1',
                  replicaName: 'replica-1',
                  online: true,
                  lastHeartbeatAt: '2026-12-30T12:00:00.000Z',
                  embedders: [
                    {
                      spaceKey,
                      model: 'nomic-embed-text',
                      revision: 'sha256:abc123',
                      dimensions: 768,
                      maxInputs: 128,
                      route: { kind: 'runner_host', host: '127.0.0.1' },
                      status: 'available',
                      reportedAt: '2026-12-30T12:00:00.000Z'
                    },
                    {
                      spaceKey: 'b'.repeat(64),
                      model: 'too-wide',
                      revision: 'v1',
                      dimensions: 4096,
                      maxInputs: 32,
                      route: { kind: 'network', host: 'embed.example.com' },
                      status: 'unavailable',
                      reason: 'Dimensions 4096 exceed the HNSW halfvec limit of 4000',
                      reportedAt: '2026-12-30T12:00:00.000Z'
                    }
                  ]
                }
              ]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'embedders', 'runner-1', '--api-url', 'https://api.kitman.test'], fetch)

        const output = (yield* loggedLines).join('\n')

        expect(output).toContain('nomic-embed-text')
        expect(output).toContain('runner_host:127.0.0.1')
        expect(output).toContain('available')
        expect(output).toContain('network:embed.example.com')
        expect(output).toContain('unavailable')
        expect(output).toContain('Dimensions 4096 exceed the HNSW halfvec limit of 4000')
        expect(output).not.toContain('apiKey')
        expect(output).not.toContain('sk-')
      })
    )
  )

  it.live('profile set, list, history, and restore round-trip and print validation warnings', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const revisions: Array<{
          id: string
          profileId: string
          owner: { workspaceId: string }
          name: string
          revision: number
          action: 'created' | 'updated' | 'deleted' | 'restored'
          harness: string
          model: string
          effort?: string
          restoredFromRevision?: number
          createdBy: string
          createdAt: string
        }> = []

        type ProfileState = {
          id: string
          owner: { workspaceId: string }
          name: string
          harness: string
          model: string
          effort: string | undefined
          revision: number
          createdBy: string
          createdAt: string
        }

        const current: ProfileState = {
          id: 'mp-1',
          owner: { workspaceId: 'ws-2' },
          name: 'neon',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'medium',
          revision: 0,
          createdBy: 'u-1',
          createdAt: '2026-12-31T12:00:00.000Z'
        }

        const decodeProfileBody = Schema.decodeUnknownOption(
          Schema.fromJsonString(
            Schema.Struct({
              harness: Schema.optionalKey(Schema.String),
              model: Schema.optionalKey(Schema.String),
              effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
              revision: Schema.optionalKey(Schema.Finite)
            })
          )
        )

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          const body = RuntimeType.isString(init?.body)
            ? Option.getOrUndefined(decodeProfileBody(init.body))
            : undefined

          if (url.pathname === '/v1/workspaces/ws-2/model-profiles' && method === 'POST') {
            if (current.revision > 0)
              return Response.json(
                { error: { code: 'model_profile_name_taken', message: 'Already exists' } },
                { status: 409 }
              )

            current.revision = 1
            current.harness = body?.harness ?? ''
            current.model = body?.model ?? ''
            current.effort = body?.effort ?? undefined
            revisions.push({
              id: `rev-${current.revision}`,
              profileId: current.id,
              owner: current.owner,
              name: current.name,
              revision: current.revision,
              action: 'created',
              harness: current.harness,
              model: current.model,
              ...(current.effort === undefined ? undefined : { effort: current.effort }),
              createdBy: current.createdBy,
              createdAt: current.createdAt
            })

            return Response.json({ profile: { ...current }, warnings: [] })
          }

          if (url.pathname === '/v1/workspaces/ws-2/model-profiles/neon' && method === 'PATCH') {
            current.revision += 1
            current.harness = body?.harness ?? current.harness
            current.model = body?.model ?? current.model
            current.effort = body?.effort === null ? undefined : (body?.effort ?? current.effort)
            revisions.push({
              id: `rev-${current.revision}`,
              profileId: current.id,
              owner: current.owner,
              name: current.name,
              revision: current.revision,
              action: 'updated',
              harness: current.harness,
              model: current.model,
              ...(current.effort === undefined ? undefined : { effort: current.effort }),
              createdBy: current.createdBy,
              createdAt: current.createdAt
            })

            return Response.json({
              profile: { ...current },
              warnings: [
                {
                  code: 'model_not_offered',
                  launchModel: 'gemini-4-neon-xhigh',
                  matchingModels: ['gemini-4-neon-low', 'gemini-4-neon-medium'],
                  message:
                    'No counted Runner offers "gemini-4-neon-xhigh" for Harness "antigravity". Listed models sharing prefix "gemini-4-neon": gemini-4-neon-low, gemini-4-neon-medium.'
                }
              ]
            })
          }

          if (url.pathname === '/v1/workspaces/ws-2/model-profiles' && method === 'GET')
            return Response.json({ workspaceId: 'ws-2', items: current.revision > 0 ? [{ ...current }] : [] })

          if (url.pathname === '/v1/workspaces/ws-2/model-profiles/neon/history' && method === 'GET')
            return Response.json({
              profileId: current.id,
              owner: current.owner,
              name: current.name,
              deleted: false,
              items: revisions
            })

          if (url.pathname === '/v1/workspaces/ws-2/model-profiles/neon/restore' && method === 'POST') {
            const targetRev = Number(body?.revision)
            const target = revisions.find(r => r.revision === targetRev)

            if (target === undefined) return new Response(null, { status: 404 })
            current.revision += 1
            current.harness = target.harness
            current.model = target.model
            current.effort = target.effort
            revisions.push({
              id: `rev-${current.revision}`,
              profileId: current.id,
              owner: current.owner,
              name: current.name,
              revision: current.revision,
              action: 'restored',
              harness: current.harness,
              model: current.model,
              ...(current.effort === undefined ? undefined : { effort: current.effort }),
              restoredFromRevision: targetRev,
              createdBy: current.createdBy,
              createdAt: current.createdAt
            })

            return Response.json({ profile: { ...current }, warnings: [] })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'profile',
            'set',
            'neon',
            '--harness',
            'antigravity',
            '--model',
            'gemini-4-neon',
            '--effort',
            'medium',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )

        yield* run(
          [
            'profile',
            'set',
            'neon',
            '--harness',
            'antigravity',
            '--model',
            'gemini-4-neon',
            '--effort',
            'xhigh',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )

        const errorsOut = (yield* loggedErrorLines).join('\n')

        expect(errorsOut).toContain('Warning:')
        expect(errorsOut).toContain('gemini-4-neon-xhigh')
        expect(errorsOut).toContain('gemini-4-neon-medium')

        yield* run(['profile', 'list', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['profile', 'history', 'neon', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['profile', 'restore', 'neon', '--revision', '1', '--api-url', 'https://api.kitman.test'], fetch)

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('neon (rev 1, workspace): antigravity/gemini-4-neon effort=medium')
        expect(textOut).toContain('neon (rev 2, workspace): antigravity/gemini-4-neon effort=xhigh')
        expect(textOut).toContain('created')
        expect(textOut).toContain('updated')
        expect(textOut).toContain('neon (rev 3, workspace): antigravity/gemini-4-neon effort=medium')
      })
    )
  )

  it.live('classifier set from JSON file, show, list, history, restore, and delete round-trip', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-classifier-cli-' })
        const filePath = `${dir}/area.json`

        const baseDefinition = {
          description: 'Primary engineering area.',
          cardinality: 'one' as const,
          tags: [
            { name: 'frontend', description: 'Web UI' },
            { name: 'backend', description: 'API and DB' }
          ],
          stages: [
            { kind: 'human' as const },
            {
              kind: 'static' as const,
              entries: [{ when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] }]
            }
          ]
        }

        yield* fs.writeFileString(filePath, encodeUnknownJsonStringSync(baseDefinition))

        type ClassifierState = {
          id: string
          owner: { workspaceId: string }
          name: string
          description: string
          cardinality: 'one' | 'many'
          tags: readonly { name: string; description: string }[]
          stages: readonly unknown[]
          revision: number
          createdBy: string
          createdAt: string
        }

        const decodeClassifierBody = Schema.decodeUnknownOption(
          Schema.fromJsonString(
            Schema.Struct({
              name: Schema.optionalKey(Schema.String),
              description: Schema.optionalKey(Schema.String),
              cardinality: Schema.optionalKey(Schema.Literals(['one', 'many'])),
              tags: Schema.optionalKey(
                Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String }))
              ),
              stages: Schema.optionalKey(Schema.Array(Schema.Unknown)),
              revision: Schema.optionalKey(Schema.Finite)
            })
          )
        )

        let current: ClassifierState | undefined

        const revisions: Array<
          ClassifierState & {
            classifierId: string
            action: 'created' | 'updated' | 'deleted' | 'restored'
            restoredFromRevision?: number
          }
        > = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          const body = RuntimeType.isString(init?.body)
            ? Option.getOrUndefined(decodeClassifierBody(init.body))
            : undefined

          if (url.pathname === '/v1/me')
            return Response.json({
              user: { id: 'u-1', name: 'Ada', email: 'ada@example.com' },
              workspaces: [{ id: 'ws-2', name: 'Beta', slug: 'beta', role: 'owner', teamCount: 0, runnerCount: 0 }]
            })

          if (url.pathname === '/v1/workspaces/ws-2/classifiers' && method === 'POST') {
            if (current !== undefined)
              return Response.json(
                { error: { code: 'classifier_name_taken', message: 'Already exists' } },
                { status: 409 }
              )

            if (
              body?.name === undefined ||
              body.description === undefined ||
              body.cardinality === undefined ||
              body.tags === undefined ||
              body.stages === undefined
            )
              return Response.json({ error: { code: 'validation_failed', message: 'Missing fields' } }, { status: 400 })

            current = {
              id: 'clf-1',
              owner: { workspaceId: 'ws-2' },
              name: body.name,
              description: body.description,
              cardinality: body.cardinality,
              tags: body.tags,
              stages: body.stages,
              revision: 1,
              createdBy: 'u-1',
              createdAt: '2026-12-31T00:00:00.000Z'
            }
            revisions.push({
              ...current,
              id: 'rev-1',
              classifierId: current.id,
              action: 'created'
            })

            return Response.json(current)
          }

          if (url.pathname === '/v1/workspaces/ws-2/classifiers/area' && method === 'PATCH') {
            if (current === undefined)
              return Response.json({ error: { code: 'not_found', message: 'Missing' } }, { status: 404 })

            current = {
              ...current,
              description: body?.description ?? current.description,
              cardinality: body?.cardinality ?? current.cardinality,
              tags: body?.tags ?? current.tags,
              stages: body?.stages ?? current.stages,
              revision: current.revision + 1
            }
            revisions.push({
              ...current,
              id: `rev-${current.revision}`,
              classifierId: current.id,
              action: 'updated'
            })

            return Response.json(current)
          }

          if (url.pathname === '/v1/workspaces/ws-2/classifiers/area' && method === 'GET') return Response.json(current)

          if (url.pathname === '/v1/workspaces/ws-2/classifiers' && method === 'GET')
            return Response.json({ workspaceId: 'ws-2', items: current === undefined ? [] : [current] })

          if (url.pathname === '/v1/workspaces/ws-2/classifiers/area/history' && method === 'GET')
            return Response.json({
              classifierId: current?.id ?? 'clf-1',
              owner: { workspaceId: 'ws-2' },
              name: 'area',
              deleted: false,
              items: revisions
            })

          if (url.pathname === '/v1/workspaces/ws-2/classifiers/area/restore' && method === 'POST') {
            const target = revisions.find(item => item.revision === body?.revision)

            if (current === undefined || target === undefined)
              return Response.json({ error: { code: 'not_found', message: 'Missing' } }, { status: 404 })

            current = {
              ...current,
              description: target.description,
              cardinality: target.cardinality,
              tags: target.tags,
              stages: target.stages,
              revision: current.revision + 1
            }
            revisions.push({
              ...current,
              id: `rev-${current.revision}`,
              classifierId: current.id,
              action: 'restored',
              restoredFromRevision: target.revision
            })

            return Response.json(current)
          }

          if (url.pathname === '/v1/workspaces/ws-2/classifiers/area' && method === 'DELETE') {
            if (current === undefined)
              return Response.json({ error: { code: 'not_found', message: 'Missing' } }, { status: 404 })

            const rev = current.revision + 1

            return Response.json({
              id: current.id,
              owner: { workspaceId: 'ws-2' },
              name: 'area',
              revision: rev,
              deleted: true,
              createdBy: 'u-1',
              createdAt: '2026-12-31T00:00:00.000Z'
            })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['classifier', 'set', 'area', '--file', filePath, '--api-url', 'https://api.kitman.test'], fetch)

        yield* fs.writeFileString(
          filePath,
          encodeUnknownJsonStringSync({ ...baseDefinition, description: 'Updated engineering area.' })
        )

        yield* run(['classifier', 'set', 'area', '--file', filePath, '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['classifier', 'show', 'area', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['classifier', 'list', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['classifier', 'history', 'area', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['classifier', 'restore', 'area', '--revision', '1', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['classifier', 'delete', 'area', '--api-url', 'https://api.kitman.test'], fetch)

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('area (rev 1, workspace, one): tags=[frontend, backend] stages=[human -> static]')
        expect(textOut).toContain('area (rev 2, workspace, one): tags=[frontend, backend] stages=[human -> static]')
        expect(textOut).toContain('created')
        expect(textOut).toContain('updated')
        expect(textOut).toContain('area (rev 3, workspace, one): tags=[frontend, backend] stages=[human -> static]')
        expect(textOut).toContain('Deleted area (rev 4, workspace)')
      })
    )
  )

  it.live('agent set, rules, and unset round-trip a rule and keep omitted fields', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const decodeRuleBody = Schema.decodeUnknownOption(
          Schema.fromJsonString(
            Schema.Struct({
              match: Schema.optionalKey(
                Schema.Struct({
                  agent: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
                  role: Schema.optionalKey(Schema.String),
                  loop: Schema.optionalKey(Schema.String)
                })
              ),
              set: Schema.Struct({
                candidates: Schema.optionalKey(
                  Schema.NullOr(Schema.Array(Schema.Union([Schema.String, Schema.Struct({ harness: Schema.String })])))
                ),
                effort: Schema.optionalKey(Schema.NullOr(Schema.String))
              })
            })
          )
        )

        const stringCandidates = (candidates: readonly (string | { readonly harness: string })[] | null | undefined) =>
          candidates === undefined || candidates === null
            ? undefined
            : candidates.filter(candidate => RuntimeType.isString(candidate))

        type StoredRule = {
          id: string
          owner: { workspaceId: string }
          match: { agent?: string | readonly string[]; role?: string; loop?: string }
          set: { candidates?: readonly string[]; effort?: string }
          position: number
          revision: number
          flags: readonly { kind: 'agent_missing' | 'skill_missing'; name: string; since: string }[]
          createdBy: string
          createdAt: string
        }

        const rules: StoredRule[] = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'
          const body = RuntimeType.isString(init?.body) ? Option.getOrUndefined(decodeRuleBody(init.body)) : undefined

          if (url.pathname === '/v1/workspaces/ws-2/agent-rules' && method === 'GET')
            return Response.json({ workspaceId: 'ws-2', items: rules })

          if (url.pathname === '/v1/workspaces/ws-2/agent-rules' && method === 'POST') {
            if (body === undefined) return new Response(null, { status: 400 })
            const candidates = stringCandidates(body.set.candidates)

            const created: StoredRule = {
              id: `rule-${rules.length + 1}`,
              owner: { workspaceId: 'ws-2' },
              match: body.match ?? {},
              set: {
                ...(candidates === undefined ? undefined : { candidates }),
                ...(body.set.effort === undefined || body.set.effort === null ? undefined : { effort: body.set.effort })
              },
              position: rules.length,
              revision: 1,
              flags: [],
              createdBy: 'u-1',
              createdAt: '2026-12-31T12:00:00.000Z'
            }

            rules.push(created)

            return Response.json(created)
          }

          const matchRule = /^\/v1\/workspaces\/ws-2\/agent-rules\/([^/]+)$/.exec(url.pathname)

          if (matchRule !== null && method === 'PATCH') {
            const target = rules.find(r => r.id === matchRule[1])

            if (target === undefined || body === undefined) return new Response(null, { status: 404 })
            const nextSet = { ...target.set }

            if (body.set.candidates === null) delete nextSet.candidates
            else if (body.set.candidates !== undefined) {
              const nextCandidates = stringCandidates(body.set.candidates)

              if (nextCandidates !== undefined) nextSet.candidates = nextCandidates
            }

            if (body.set.effort === null) delete nextSet.effort
            else if (body.set.effort !== undefined) nextSet.effort = body.set.effort

            target.set = nextSet
            target.revision += 1

            return Response.json(target)
          }

          if (matchRule !== null && method === 'DELETE') {
            const index = rules.findIndex(r => r.id === matchRule[1])

            if (index === -1) return new Response(null, { status: 404 })
            const [removed] = rules.splice(index, 1)

            if (removed === undefined) return new Response(null, { status: 404 })

            return Response.json({
              id: removed.id,
              owner: removed.owner,
              revision: removed.revision + 1,
              deleted: true,
              createdBy: 'u-1',
              createdAt: '2026-12-31T12:02:00.000Z'
            })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        // 1. Create with candidates and medium effort
        yield* run(
          [
            'agent',
            'set',
            'code-reviewer',
            '--profile',
            'opus,sonnet',
            '--effort',
            'medium',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(rules[0]?.set).toEqual({ candidates: ['opus', 'sonnet'], effort: 'medium' })
        expect(rules[0]?.revision).toBe(1)

        // 2. Update only effort -> keeps candidates!
        yield* run(['agent', 'set', 'code-reviewer', '--effort', 'high', '--api-url', 'https://api.kitman.test'], fetch)
        expect(rules[0]?.set).toEqual({ candidates: ['opus', 'sonnet'], effort: 'high' })
        expect(rules[0]?.revision).toBe(2)

        // 3. Clear candidates -> removes candidates, keeps effort, increments revision!
        yield* run(
          ['agent', 'set', 'code-reviewer', '--clear', 'candidates', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        expect(rules[0]?.set).toEqual({ effort: 'high' })
        expect(rules[0]?.revision).toBe(3)

        // 4. List rules
        yield* run(['agent', 'rules', '--api-url', 'https://api.kitman.test'], fetch)

        // 5. Unset rule
        yield* run(['agent', 'unset', 'code-reviewer', '--api-url', 'https://api.kitman.test'], fetch)
        expect(rules).toHaveLength(0)

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('candidates=opus,sonnet effort=medium')
        expect(textOut).toContain('candidates=opus,sonnet effort=high')
        expect(textOut).toContain('Deleted Agent Rule rule-1')
      })
    )
  )

  it.live('agent rules marks flagged rules with their reason', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch(input => {
          const url = new URL(input.toString())

          if (url.pathname === '/v1/workspaces/ws-2/agent-rules')
            return Response.json({
              workspaceId: 'ws-2',
              items: [
                {
                  id: 'rule-ok',
                  owner: { workspaceId: 'ws-2' },
                  match: { agent: 'reviewer' },
                  set: { effort: 'high' },
                  position: 0,
                  revision: 1,
                  flags: [],
                  createdBy: 'u-1',
                  createdAt: '2026-12-31T12:00:00.000Z'
                },
                {
                  id: 'rule-flagged',
                  owner: { workspaceId: 'ws-2' },
                  match: { agent: 'removed-agent' },
                  set: { effort: 'xhigh', skills: { add: ['gone-skill'] } },
                  position: 1,
                  revision: 2,
                  flags: [
                    { kind: 'agent_missing', name: 'removed-agent', since: '2026-12-31T12:30:00.000Z' },
                    { kind: 'skill_missing', name: 'gone-skill', since: '2026-12-31T12:30:00.000Z' }
                  ],
                  createdBy: 'u-1',
                  createdAt: '2026-12-31T12:00:00.000Z'
                }
              ]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['agent', 'rules', '--api-url', 'https://api.kitman.test'], fetch)

        const output = (yield* loggedLines).join('\n')

        expect(output).toContain('rule-ok')
        expect(output).toContain('rule-flagged')
        expect(output).toContain('FLAGGED: agent_missing: removed-agent, skill_missing: gone-skill')
      })
    )
  )

  it.live('agent set patches skills and instruction sections independently and clears them', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-agent-set-' })
        const rulesFile = `${dir}/house-rules.md`
        const findingsFile = `${dir}/findings.md`
        const findingsReplaceFile = `${dir}/findings-replace.md`

        yield* fs.writeFileString(rulesFile, 'Keep diffs minimal.')
        yield* fs.writeFileString(findingsFile, 'Cite line numbers.')
        yield* fs.writeFileString(findingsReplaceFile, 'Blockers only.')

        type SkillsPatch = { add?: readonly string[]; remove?: readonly string[] }

        type InstructionPatch = { section: string; mode: 'append' | 'replace'; text: string }

        const decodeRuleBody = Schema.decodeUnknownOption(
          Schema.fromJsonString(
            Schema.Struct({
              match: Schema.optionalKey(
                Schema.Struct({
                  agent: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
                  role: Schema.optionalKey(Schema.String),
                  loop: Schema.optionalKey(Schema.String)
                })
              ),
              set: Schema.Struct({
                candidates: Schema.optionalKey(
                  Schema.NullOr(Schema.Array(Schema.Union([Schema.String, Schema.Struct({ harness: Schema.String })])))
                ),
                effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
                skills: Schema.optionalKey(
                  Schema.NullOr(
                    Schema.Struct({
                      add: Schema.optionalKey(Schema.Array(Schema.String)),
                      remove: Schema.optionalKey(Schema.Array(Schema.String))
                    })
                  )
                ),
                instructions: Schema.optionalKey(
                  Schema.NullOr(
                    Schema.Array(
                      Schema.Struct({
                        section: Schema.String,
                        mode: Schema.Literals(['append', 'replace']),
                        text: Schema.String
                      })
                    )
                  )
                )
              })
            })
          )
        )

        type RuleSetPayload = {
          readonly candidates?: readonly (string | { readonly harness: string })[] | null
          readonly effort?: string | null
          readonly skills?: SkillsPatch | null
          readonly instructions?: readonly InstructionPatch[] | null
        }

        type StoredRule = {
          id: string
          owner: { workspaceId: string }
          match: { agent?: string | readonly string[]; role?: string; loop?: string }
          set: {
            candidates?: readonly string[]
            effort?: string
            skills?: SkillsPatch
            instructions?: readonly InstructionPatch[]
          }
          position: number
          revision: number
          flags: readonly { kind: 'agent_missing' | 'skill_missing'; name: string; since: string }[]
          createdBy: string
          createdAt: string
        }

        const rules: StoredRule[] = []
        const patchBodies: RuleSetPayload[] = []

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'
          const body = RuntimeType.isString(init?.body) ? Option.getOrUndefined(decodeRuleBody(init.body)) : undefined

          if (url.pathname === '/v1/workspaces/ws-2/agent-rules' && method === 'GET')
            return Response.json({ workspaceId: 'ws-2', items: rules })

          if (url.pathname === '/v1/workspaces/ws-2/agent-rules' && method === 'POST') {
            if (body === undefined) return new Response(null, { status: 400 })

            const created: StoredRule = {
              id: `rule-${rules.length + 1}`,
              owner: { workspaceId: 'ws-2' },
              match: body.match ?? {},
              set: {
                ...(body.set.effort === undefined || body.set.effort === null
                  ? undefined
                  : { effort: body.set.effort }),
                ...(body.set.skills === undefined || body.set.skills === null
                  ? undefined
                  : { skills: body.set.skills }),
                ...(body.set.instructions === undefined || body.set.instructions === null
                  ? undefined
                  : { instructions: body.set.instructions })
              },
              position: rules.length,
              revision: 1,
              flags: [],
              createdBy: 'u-1',
              createdAt: '2026-12-31T12:00:00.000Z'
            }

            rules.push(created)

            return Response.json(created)
          }

          const matchRule = /^\/v1\/workspaces\/ws-2\/agent-rules\/([^/]+)$/.exec(url.pathname)

          if (matchRule !== null && method === 'PATCH') {
            const target = rules.find(r => r.id === matchRule[1])

            if (target === undefined || body === undefined) return new Response(null, { status: 404 })
            patchBodies.push(body.set)
            const nextSet = { ...target.set }

            if (body.set.effort === null) delete nextSet.effort
            else if (body.set.effort !== undefined) nextSet.effort = body.set.effort

            if (body.set.skills === null) delete nextSet.skills
            else if (body.set.skills !== undefined) nextSet.skills = body.set.skills

            if (body.set.instructions === null) delete nextSet.instructions
            else if (body.set.instructions !== undefined) nextSet.instructions = body.set.instructions

            target.set = nextSet
            target.revision += 1

            return Response.json(target)
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        // 1. Create with --add-skill and --remove-skill
        yield* run(
          [
            'agent',
            'set',
            'code-reviewer',
            '--add-skill',
            'tdd',
            '--remove-skill',
            'legacy',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(rules[0]?.set).toEqual({ skills: { add: ['tdd'], remove: ['legacy'] } })

        // 2. Add ## House rules patch (default mode: append) — leaves skills untouched
        yield* run(
          [
            'agent',
            'set',
            'code-reviewer',
            '--instructions-section',
            '## House rules',
            '--instructions-file',
            rulesFile,
            '--append',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(patchBodies.at(-1)).toEqual({
          instructions: [{ section: '## House rules', mode: 'append', text: 'Keep diffs minimal.' }]
        })
        expect(rules[0]?.set.skills).toEqual({ add: ['tdd'], remove: ['legacy'] })

        // 3. Add ## Findings patch — preserves ## House rules
        yield* run(
          [
            'agent',
            'set',
            'code-reviewer',
            '--instructions-section',
            '## Findings',
            '--instructions-file',
            findingsFile,
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(rules[0]?.set.instructions).toEqual([
          { section: '## House rules', mode: 'append', text: 'Keep diffs minimal.' },
          { section: '## Findings', mode: 'append', text: 'Cite line numbers.' }
        ])

        // 4. Replace ## Findings patch with --replace — preserves ## House rules
        yield* run(
          [
            'agent',
            'set',
            'code-reviewer',
            '--instructions-section',
            '## Findings',
            '--instructions-file',
            findingsReplaceFile,
            '--replace',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(rules[0]?.set.instructions).toEqual([
          { section: '## House rules', mode: 'append', text: 'Keep diffs minimal.' },
          { section: '## Findings', mode: 'replace', text: 'Blockers only.' }
        ])

        // 4b. Replace removes ALL existing entries for that heading (e.g. API-created duplicate entries)
        if (rules[0] !== undefined) {
          rules[0] = {
            ...rules[0],
            set: {
              ...rules[0].set,
              instructions: [
                { section: '## House rules', mode: 'append', text: 'Keep diffs minimal.' },
                { section: '## Findings', mode: 'replace', text: 'Old findings.' },
                { section: '## Findings', mode: 'append', text: 'Old trailing append.' }
              ]
            }
          }
        }

        yield* run(
          [
            'agent',
            'set',
            'code-reviewer',
            '--instructions-section',
            '## Findings',
            '--instructions-file',
            findingsReplaceFile,
            '--replace',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(rules[0]?.set.instructions).toEqual([
          { section: '## House rules', mode: 'append', text: 'Keep diffs minimal.' },
          { section: '## Findings', mode: 'replace', text: 'Blockers only.' }
        ])

        // 5. --clear skills leaves instructions intact
        yield* run(
          ['agent', 'set', 'code-reviewer', '--clear', 'skills', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        expect(patchBodies.at(-1)).toEqual({ skills: null })
        expect(rules[0]?.set).toEqual({
          instructions: [
            { section: '## House rules', mode: 'append', text: 'Keep diffs minimal.' },
            { section: '## Findings', mode: 'replace', text: 'Blockers only.' }
          ]
        })

        // 6. --clear instructions clears instructions
        yield* run(
          ['agent', 'set', 'code-reviewer', '--clear', 'instructions', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        expect(patchBodies.at(-1)).toEqual({ instructions: null })
        expect(rules[0]?.set).toEqual({})

        // 7. Reject mismatched --instructions-section without --instructions-file
        const missingFile = yield* Effect.flip(
          run(['agent', 'set', 'code-reviewer', '--instructions-section', '## House rules'], fetch)
        )

        expect(missingFile.message).toMatch(/must be passed together/i)

        // 8. Reject invalid heading without `## `
        const badHeading = yield* Effect.flip(
          run(
            [
              'agent',
              'set',
              'code-reviewer',
              '--instructions-section',
              '# Wrong level',
              '--instructions-file',
              rulesFile
            ],
            fetch
          )
        )

        expect(badHeading.message).toMatch(/Expected a "## Heading"/i)

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('skills=+tdd,-legacy')
        expect(textOut).toContain('instructions=## House rules (append), ## Findings (replace)')
      })
    )
  )

  it.live(
    'agent set --all-agents --when supports inline JSON and @file, rules displays predicates, and unset matches them',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-agent-when-' })
          const predFile = `${dir}/backend.json`

          yield* fs.writeFileString(predFile, '{"fact":"tag.area","in":["backend","systems","devops"]}')

          const decodeRuleBody = Schema.decodeUnknownOption(
            Schema.fromJsonString(
              Schema.Struct({
                match: Schema.optionalKey(
                  Schema.Struct({
                    agent: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
                    role: Schema.optionalKey(Schema.String),
                    loop: Schema.optionalKey(Schema.String),
                    facts: Schema.optionalKey(Schema.Unknown)
                  })
                ),
                set: Schema.Struct({
                  candidates: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)))
                })
              })
            )
          )

          type StoredRule = {
            id: string
            owner: { workspaceId: string }
            match: {
              agent?: string | readonly string[]
              role?: string
              loop?: string
              facts?: unknown
            }
            set: { candidates?: readonly string[] }
            position: number
            revision: number
            flags: readonly []
            createdBy: string
            createdAt: string
          }

          const rules: StoredRule[] = []

          const fetch = fakeFetch((input, init) => {
            const url = new URL(input.toString())
            const method = init?.method ?? 'GET'
            const body = RuntimeType.isString(init?.body) ? Option.getOrUndefined(decodeRuleBody(init.body)) : undefined

            if (url.pathname === '/v1/workspaces/ws-2/agent-rules' && method === 'GET')
              return Response.json({ workspaceId: 'ws-2', items: rules })

            if (url.pathname === '/v1/workspaces/ws-2/agent-rules' && method === 'POST') {
              if (body === undefined) return new Response(null, { status: 400 })

              const created: StoredRule = {
                id: `rule-${rules.length + 1}`,
                owner: { workspaceId: 'ws-2' },
                match: body.match ?? {},
                set:
                  body.set.candidates === undefined || body.set.candidates === null
                    ? {}
                    : { candidates: body.set.candidates },
                position: rules.length,
                revision: 1,
                flags: [],
                createdBy: 'u-1',
                createdAt: '2026-12-31T12:00:00.000Z'
              }

              rules.push(created)

              return Response.json(created)
            }

            const matchRule = /^\/v1\/workspaces\/ws-2\/agent-rules\/([^/]+)$/.exec(url.pathname)

            if (matchRule !== null && method === 'DELETE') {
              const index = rules.findIndex(r => r.id === matchRule[1])

              if (index === -1) return new Response(null, { status: 404 })
              const [removed] = rules.splice(index, 1)

              if (removed === undefined) return new Response(null, { status: 404 })

              return Response.json({
                id: removed.id,
                owner: removed.owner,
                revision: removed.revision + 1,
                deleted: true,
                createdBy: 'u-1',
                createdAt: '2026-12-31T12:05:00.000Z'
              })
            }

            return new Response(null, { status: 404 })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          // 1. Inline JSON predicate with --all-agents
          yield* run(
            [
              'agent',
              'set',
              '--all-agents',
              '--when',
              '{"fact":"tag.area","in":["frontend","design"]}',
              '--profile',
              'opus',
              '--api-url',
              'https://api.kitman.test'
            ],
            fetch
          )

          expect(rules[0]?.match).toEqual({
            facts: { fact: 'tag.area', in: ['frontend', 'design'] }
          })
          expect(rules[0]?.set).toEqual({ candidates: ['opus'] })

          // 2. @file predicate with --all-agents
          yield* run(
            [
              'agent',
              'set',
              '--all-agents',
              '--when',
              `@${predFile}`,
              '--profile',
              'neon',
              '--api-url',
              'https://api.kitman.test'
            ],
            fetch
          )

          expect(rules[1]?.match).toEqual({
            facts: { fact: 'tag.area', in: ['backend', 'systems', 'devops'] }
          })

          // 3. agent rules shows predicates
          yield* run(['agent', 'rules', '--api-url', 'https://api.kitman.test'], fetch)

          // 4. unset matches predicate regardless of JSON key order
          yield* run(
            [
              'agent',
              'unset',
              '--all-agents',
              '--when',
              '{"in":["frontend","design"],"fact":"tag.area"}',
              '--api-url',
              'https://api.kitman.test'
            ],
            fetch
          )

          expect(rules).toHaveLength(1)
          expect(rules[0]?.id).toBe('rule-2')

          // 5. Reject passing both agent id and --all-agents
          const both = yield* Effect.flip(run(['agent', 'set', 'code-reviewer', '--all-agents'], fetch))

          expect(both.message).toMatch(/Cannot pass both/i)

          // 6. Reject invalid --when predicate
          const badWhen = yield* Effect.flip(
            run(['agent', 'set', '--all-agents', '--when', '{"fact":"tag.area","lt":5}'], fetch)
          )

          expect(badWhen.message).toMatch(/Invalid --when predicate/i)

          const textOut = (yield* loggedLines).join('\n')

          expect(textOut).toContain('when {"fact":"tag.area","in":["frontend","design"]}')
          expect(textOut).toContain('when {"fact":"tag.area","in":["backend","systems","devops"]}')
        })
      )
  )

  it.live('agent resolve supports --team, --loop, --role, --task, repeatable --fact, and --json', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const bodies: JsonValue[] = []

        const mockResponse = {
          owner: { workspaceId: 'ws-2', teamId: 'team-1' },
          agent: {
            id: 'writer',
            loop: 'build',
            role: 'implementer',
            layer: 'workspace',
            kit: 'se',
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            fieldLayers: {},
            sources: {
              harness: {
                kind: 'profile',
                name: 'opus',
                profileId: 'prof-1',
                revision: 2,
                owner: { workspaceId: 'ws-2' },
                ruleId: 'rule-1',
                ruleRevision: 1,
                ruleOwner: { workspaceId: 'ws-2' }
              }
            }
          },
          task: { id: 'task-1', key: 'CORE-42' },
          candidates: [
            {
              harness: 'claude',
              model: 'opus',
              effort: 'high',
              source: { kind: 'profile', profileId: 'prof-1', revision: 2 }
            }
          ],
          rules: [
            {
              ruleId: 'rule-1',
              revision: 1,
              owner: { workspaceId: 'ws-2' },
              match: { facts: { fact: 'tag.area', is: 'frontend' } },
              matched: true,
              conditional: true,
              fields: ['candidates']
            }
          ],
          classifiers: [
            {
              name: 'area',
              classifierId: 'clf-1',
              revision: 1,
              cardinality: 'one',
              stage: 'given',
              tags: ['frontend'],
              reasons: []
            }
          ],
          facts: [
            { name: 'run.depth', value: { status: 'known', value: 2 }, origin: 'given' },
            { name: 'tag.area', value: { status: 'known', value: 'frontend' }, origin: 'given' },
            { name: 'task.labels', value: { status: 'known', value: ['bug', 'ui'] }, origin: 'given' },
            { name: 'work.paths.planned', value: { status: 'redacted', count: 2 }, origin: 'task' }
          ]
        }

        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          if (url.pathname === '/v1/workspaces/ws-2/teams' && method === 'GET')
            return Response.json({
              items: [{ id: 'team-1', name: 'Core', key: 'CORE', workspaceId: 'ws-2', visibility: 'open' }]
            })

          if (url.pathname === '/v1/workspaces/ws-2/agents/resolve' && method === 'POST') {
            if (RuntimeType.isString(init?.body)) {
              const decoded = Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(Schema.Json))(init.body))

              if (decoded !== undefined) bodies.push(decoded)
            }

            return Response.json(mockResponse)
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'agent',
            'resolve',
            'writer',
            '--team',
            'CORE',
            '--loop',
            'build',
            '--role',
            'implementer',
            '--task',
            'CORE-42',
            '--fact',
            'run.depth=2',
            '--fact',
            'tag.area=frontend',
            '--fact',
            'tag.risk=auth',
            '--fact',
            'tag.risk=billing',
            '--fact',
            'task.labels=bug,ui',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )

        expect(bodies[0]).toEqual({
          teamId: 'team-1',
          agent: 'writer',
          loop: 'build',
          role: 'implementer',
          taskId: 'CORE-42',
          facts: {
            'run.depth': 2,
            'tag.area': 'frontend',
            'tag.risk': ['auth', 'billing'],
            'task.labels': ['bug', 'ui']
          }
        })

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('Resolved Agent writer')
        expect(textOut).toContain('task CORE-42')
        expect(textOut).toContain('claude · opus · high effort')
        expect(textOut).toContain('[matched] rule-1')
        expect(textOut).toContain('area (rev 1, one): frontend via given')
        expect(textOut).toContain('work.paths.planned = 2 (paths hidden)  [task]')

        // --json outputs the raw response payload
        yield* run(
          [
            'agent',
            'resolve',
            'writer',
            '--fact',
            'tag.area=["frontend"]',
            '--json',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )

        expect(bodies[1]).toEqual({
          agent: 'writer',
          facts: {
            'tag.area': ['frontend']
          }
        })

        // Validation errors before calling API
        const badOption = yield* Effect.flip(run(['agent', 'resolve', 'writer', '--limit', '5'], fetch))

        expect(badOption.message).toContain('kitman agent resolve does not take --limit')

        const badFact = yield* Effect.flip(run(['agent', 'resolve', 'writer', '--fact', 'no-equals'], fetch))

        expect(badFact.message).toContain('expected <name>=<value>')

        const badInt = yield* Effect.flip(run(['agent', 'resolve', 'writer', '--fact', 'run.depth=1.5'], fetch))

        expect(badInt.message).toContain('run.depth')
      })
    )
  )

  it.live('classifier delete reports rules that now read the Workspace Classifier', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch((input, init) => {
          const url = new URL(input.toString())
          const method = init?.method ?? 'GET'

          if (url.pathname === '/v1/workspaces/ws-2/teams' && method === 'GET')
            return Response.json({
              items: [{ id: 'team-1', name: 'Core', key: 'CORE', workspaceId: 'ws-2', visibility: 'open' }]
            })

          if (url.pathname === '/v1/workspaces/ws-2/classifiers/area' && method === 'DELETE')
            return Response.json({
              id: 'clf-team',
              owner: { workspaceId: 'ws-2', teamId: 'team-1' },
              name: 'area',
              revision: 2,
              deleted: true,
              createdBy: 'u-1',
              createdAt: '2026-12-31T12:00:00.000Z',
              shadowedRules: [
                {
                  id: 'rule-9',
                  owner: { workspaceId: 'ws-2', teamId: 'team-1' },
                  summary: 'when {"fact":"tag.area","in":["frontend"]}'
                }
              ]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['classifier', 'delete', 'area', '--team', 'CORE', '--api-url', 'https://api.kitman.test'], fetch)

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('Deleted area (rev 2, team:team-1)')
        expect(textOut).toContain('Now reading Workspace Classifier: rule rule-9 (team team-1,')
      })
    )
  )

  it.live('runner models supports --team, --harness, and --json', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const seen: string[] = []

        const fetch = fakeFetch(input => {
          const url = new URL(input.toString())

          seen.push(`${url.pathname}${url.search}`)

          if (url.pathname === '/v1/workspaces/ws-2/teams')
            return Response.json({ items: [{ id: 'team-1', name: 'Core Team', key: 'CORE', visibility: 'open' }] })

          if (url.pathname === '/v1/workspaces/ws-2/runners/models')
            return Response.json({
              workspaceId: 'ws-2',
              ...(url.searchParams.get('teamId') === null ? undefined : { teamId: url.searchParams.get('teamId') }),
              harnesses: [
                {
                  harness: 'antigravity',
                  models: [
                    {
                      id: 'gemini-4-neon-medium',
                      label: 'Gemini 4 Neon',
                      runners: [{ runnerId: 'r-1', name: 'mac-mini' }]
                    }
                  ],
                  unknownOn: []
                },
                {
                  harness: 'codex',
                  models: [],
                  unknownOn: [
                    {
                      runnerId: 'r-1',
                      name: 'mac-mini',
                      listedAt: '2026-12-31T12:00:00.000Z',
                      why: 'no_list_command'
                    }
                  ]
                }
              ]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'runner',
            'models',
            '--team',
            'CORE',
            '--harness',
            'antigravity',
            '--json',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )

        const jsonOut = (yield* loggedLines).join('\n')

        const parsed = yield* Effect.orDie(
          Schema.decodeEffect(
            Schema.fromJsonString(
              Schema.Struct({
                teamId: Schema.optionalKey(Schema.String),
                harnesses: Schema.Array(Schema.Struct({ harness: Schema.String }))
              })
            )
          )(jsonOut)
        )

        expect(seen).toContain('/v1/workspaces/ws-2/runners/models?teamId=team-1')
        expect(parsed.teamId).toBe('team-1')
        expect(parsed.harnesses.map(h => h.harness)).toEqual(['antigravity'])

        yield* run(['runner', 'models', '--api-url', 'https://api.kitman.test'], fetch)

        const textOut = (yield* loggedLines).join('\n')

        expect(textOut).toContain('gemini-4-neon-medium')
        expect(textOut).toContain('mac-mini')
        expect(textOut).toContain('no_list_command')
      })
    )
  )

  it.live('embedder show and set read, select an online or offline space, and clear to none', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const onlineKey = 'a'.repeat(64)
        const offlineKey = 'b'.repeat(64)
        const calls: { readonly route: string; readonly body?: unknown }[] = []

        const spaces = [
          {
            spaceKey: onlineKey,
            model: 'nomic-embed-text',
            revision: 'sha256:online',
            dimensions: 768,
            firstSeenAt: '2026-12-30T10:00:00.000Z',
            lastSeenAt: '2026-12-30T12:00:00.000Z',
            runnerCount: 1,
            onlineRunnerCount: 1,
            runnerStatus: 'online',
            routes: [{ kind: 'runner_host', host: '127.0.0.1' }],
            runners: [
              {
                runnerId: 'runner-1',
                runnerName: 'alpha',
                online: true,
                routes: [{ kind: 'runner_host', host: '127.0.0.1' }]
              }
            ]
          },
          {
            spaceKey: offlineKey,
            model: 'bge-small-en',
            revision: 'v1.5',
            dimensions: 384,
            firstSeenAt: '2026-12-30T09:00:00.000Z',
            lastSeenAt: '2026-12-30T09:30:00.000Z',
            runnerCount: 1,
            onlineRunnerCount: 0,
            runnerStatus: 'no_runner_online',
            routes: [{ kind: 'network', host: 'embed.example.com' }],
            runners: [
              {
                runnerId: 'runner-2',
                runnerName: 'beta',
                online: false,
                routes: [{ kind: 'network', host: 'embed.example.com' }]
              }
            ]
          }
        ]

        const decodeBody = Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Struct({ spaceKey: Schema.NullOr(Schema.String) }))
        )

        const decodeTeamBody = Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Struct({ optedOut: Schema.Boolean }))
        )

        const decodeOutput = Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ selected: Schema.NullOr(Schema.Struct({ spaceKey: Schema.String })) }))
        )

        let selected: {
          readonly embedderId: string
          readonly spaceKey: string
          readonly model: string
          readonly revision: string
          readonly dimensions: number
          readonly state: 'backfilling'
          readonly onlineRunnerCount: number
          readonly runnerStatus: string
          readonly savedBy: string
          readonly savedAt: string
        } | null = null

        const fetch = fakeFetch((input, init) => {
          const pathname = new URL(input.toString()).pathname
          const method = init?.method ?? 'GET'
          const rawBody = init?.body
          const parsedBody = RuntimeType.isString(rawBody) ? Option.getOrUndefined(decodeBody(rawBody)) : undefined

          const parsedTeamBody = RuntimeType.isString(rawBody)
            ? Option.getOrUndefined(decodeTeamBody(rawBody))
            : undefined

          const recordedBody = parsedBody ?? parsedTeamBody

          calls.push({
            route: `${method} ${pathname}`,
            ...(recordedBody === undefined ? undefined : { body: recordedBody })
          })

          if (pathname === '/v1/workspaces/ws-2/embedder') {
            if (method === 'PUT' && parsedBody !== undefined) {
              const requested = parsedBody.spaceKey
              const match = requested === null ? undefined : spaces.find(space => space.spaceKey === requested)

              selected =
                match === undefined
                  ? null
                  : {
                      embedderId: `emb-${match.model}`,
                      spaceKey: match.spaceKey,
                      model: match.model,
                      revision: match.revision,
                      dimensions: match.dimensions,
                      state: 'backfilling',
                      onlineRunnerCount: match.onlineRunnerCount,
                      runnerStatus: match.runnerStatus,
                      savedBy: 'user-1',
                      savedAt: '2026-12-30T12:05:00.000Z'
                    }
            }

            const selectedSpace =
              selected === null ? undefined : spaces.find(space => space.spaceKey === selected?.spaceKey)

            return Response.json({
              selected,
              spaces,
              disclosure: {
                sourceKinds: ['decision', 'memory', 'task'],
                searchQueriesSent: selected !== null,
                runners: selectedSpace?.runners ?? [],
                optOutNote:
                  "Switching off stops new sends, and text already sent to a route before the switch is outside Kitman's reach."
              },
              optedOutPrivateTeams:
                selected === null ? [] : [{ teamId: 'team-secret', teamName: 'Secret Team', teamKey: 'SEC' }]
            })
          }

          if (pathname === '/v1/workspaces/ws-2/teams') {
            return Response.json({
              items: [
                {
                  id: 'team-secret',
                  key: 'SEC',
                  name: 'Secret Team',
                  visibility: 'private',
                  memberCount: 1,
                  isMember: true,
                  openTaskCount: 0
                }
              ]
            })
          }

          if (pathname === '/v1/workspaces/ws-2/teams/team-secret/embedder') {
            const optedOut = method === 'PUT' && parsedTeamBody?.optedOut === true

            return Response.json({
              teamId: 'team-secret',
              visibility: 'private',
              optedOut,
              canChangeOptOut: true,
              selected,
              disclosure: {
                sourceKinds: ['decision', 'memory', 'task'],
                searchQueriesSent: selected !== null && !optedOut,
                runners: [],
                optOutNote:
                  "Switching off stops new sends, and text already sent to a route before the switch is outside Kitman's reach."
              }
            })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['embedder', 'show', '--api-url', 'https://api.kitman.test'], fetch)
        const initialShow = (yield* loggedLines).join('\n')
        expect(initialShow).toContain('Selected: none')
        expect(initialShow).toContain('Source kinds: decision, memory, task')
        expect(initialShow).toContain(
          "Switching off stops new sends, and text already sent to a route before the switch is outside Kitman's reach."
        )

        yield* run(['embedder', 'set', offlineKey, '--api-url', 'https://api.kitman.test'], fetch)
        const afterOffline = (yield* loggedLines).join('\n')
        expect(afterOffline).toContain('Selected: bge-small-en')
        expect(afterOffline).toContain('no Runner online')
        expect(afterOffline).toContain('Secret Team (SEC)')
        expect(afterOffline).toContain('Text people type into search is sent to embed the query.')

        yield* run(['embedder', 'set', onlineKey, '--json', '--api-url', 'https://api.kitman.test'], fetch)
        const afterOnlineJson = (yield* loggedLines).at(-1) ?? ''
        expect((yield* decodeOutput(afterOnlineJson)).selected?.spaceKey).toBe(onlineKey)

        yield* run(['team', 'embedder', 'SEC', 'off', '--api-url', 'https://api.kitman.test'], fetch)
        expect((yield* loggedLines).join('\n')).toContain('Team SEC embedding: off (opted out)')

        yield* run(['team', 'embedder', 'SEC', 'on', '--api-url', 'https://api.kitman.test'], fetch)
        expect((yield* loggedLines).join('\n')).toContain('Team SEC embedding: on')

        yield* run(['embedder', 'set', 'none', '--api-url', 'https://api.kitman.test'], fetch)
        expect(calls).toEqual([
          { route: 'GET /v1/workspaces/ws-2/embedder' },
          { route: 'PUT /v1/workspaces/ws-2/embedder', body: { spaceKey: offlineKey } },
          { route: 'PUT /v1/workspaces/ws-2/embedder', body: { spaceKey: onlineKey } },
          { route: 'GET /v1/workspaces/ws-2/teams' },
          { route: 'PUT /v1/workspaces/ws-2/teams/team-secret/embedder', body: { optedOut: true } },
          { route: 'GET /v1/workspaces/ws-2/teams' },
          { route: 'PUT /v1/workspaces/ws-2/teams/team-secret/embedder', body: { optedOut: false } },
          { route: 'PUT /v1/workspaces/ws-2/embedder', body: { spaceKey: null } }
        ])

        const unknownFlag = yield* Effect.exit(run(['embedder', 'show', '--bogus'], fetch))
        expect(Exit.isFailure(unknownFlag)).toBe(true)

        const repeatedFlag = yield* Effect.exit(run(['embedder', 'show', '--json', '--json'], fetch))
        expect(Exit.isFailure(repeatedFlag)).toBe(true)
      })
    )
  )

  it.live(
    'embedder status and usage report counts, enumerations, runner online state, and unknown cost with --since',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const calls: string[] = []

          const statusPayload = {
            active: {
              embedderId: 'emb-active',
              spaceKey: 'a'.repeat(64),
              model: 'nomic-embed-text',
              revision: 'v1.5',
              dimensions: 768,
              state: 'active',
              onlineRunnerCount: 1,
              runnerOnline: true,
              runnerStatus: 'online',
              counts: { pending: 1, active: 2, stale: 1, failed: 0, total: 4 },
              byKind: [
                { sourceType: 'memory', pending: 0, active: 1, stale: 1, failed: 0, total: 2 },
                { sourceType: 'task', pending: 1, active: 1, stale: 0, failed: 0, total: 2 }
              ],
              enumerations: [
                { kind: 'memory', status: 'completed', completed: true, completedAt: '2026-12-30T10:00:00.000Z' },
                { kind: 'task', status: 'in_progress', completed: false, completedAt: null }
              ]
            },
            backfilling: {
              embedderId: 'emb-backfill',
              spaceKey: 'b'.repeat(64),
              model: 'bge-large-en',
              revision: 'v1.5',
              dimensions: 1024,
              state: 'backfilling',
              onlineRunnerCount: 0,
              runnerOnline: false,
              runnerStatus: 'no_runner_online',
              counts: { pending: 2, active: 0, stale: 0, failed: 0, total: 2 },
              byKind: [{ sourceType: 'task', pending: 2, active: 0, stale: 0, failed: 0, total: 2 }],
              enumerations: [{ kind: 'task', status: 'pending', completed: false, completedAt: null }]
            },
            onlineRunnerCount: 1,
            runnerOnline: true,
            runnerStatus: 'online'
          }

          const usagePayload = {
            since: '2026-12-15',
            rows: [
              {
                day: '2026-12-20',
                purpose: 'index',
                requests: 10,
                inputTokens: 1500,
                unreportedRequests: 2,
                cost: 'unknown'
              }
            ],
            totals: { requests: 10, inputTokens: 1500, unreportedRequests: 2, cost: 'unknown' }
          }

          const fetch = fakeFetch((input, init) => {
            const url = new URL(input.toString())
            calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)

            if (url.pathname === '/v1/workspaces/ws-2/embedder/status') return Response.json(statusPayload)

            if (url.pathname === '/v1/workspaces/ws-2/embedder/usage') return Response.json(usagePayload)

            return Response.json({ error: { message: `unexpected ${url.pathname}` } }, { status: 404 })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(['embedder', 'status', '--api-url', 'https://api.kitman.test'], fetch)
          const statusOutput = (yield* loggedLines).join('\n')
          expect(statusOutput).toContain('Runner status: 1 Runner online')
          expect(statusOutput).toContain('Active: nomic-embed-text')
          expect(statusOutput).toContain('Backfilling: bge-large-en')
          expect(statusOutput).toContain('no Runner online')
          expect(statusOutput).toContain('memory: completed')
          expect(statusOutput).toContain('task: in_progress')

          yield* run(['embedder', 'usage', '--since', '2026-12-15', '--api-url', 'https://api.kitman.test'], fetch)
          const usageOutput = (yield* loggedLines).join('\n')
          expect(usageOutput).toContain('Since: 2026-12-15')
          expect(usageOutput).toContain('2026-12-20  index  tokens=1500  requests=10  unreported=2  cost=unknown')
          expect(usageOutput).toContain('Totals: tokens=1500 requests=10 unreported=2 cost=unknown')

          yield* run(
            ['embedder', 'usage', '--since', '2026-12-15', '--json', '--api-url', 'https://api.kitman.test'],
            fetch
          )

          const usageJson = yield* Schema.decodeEffect(Schema.fromJsonString(WorkspaceEmbedderUsage))(
            (yield* loggedLines).at(-1) ?? '{}'
          )

          expect(usageJson.totals.cost).toBe('unknown')

          expect(calls).toEqual([
            'GET /v1/workspaces/ws-2/embedder/status',
            'GET /v1/workspaces/ws-2/embedder/usage?since=2026-12-15',
            'GET /v1/workspaces/ws-2/embedder/usage?since=2026-12-15'
          ])

          const badSince = yield* Effect.exit(run(['embedder', 'usage', '--since', '2026-02-30'], fetch))
          expect(Exit.isFailure(badSince)).toBe(true)

          const sinceOnStatus = yield* Effect.exit(run(['embedder', 'status', '--since', '2026-12-01'], fetch))
          expect(Exit.isFailure(sinceOnStatus)).toBe(true)
        })
      )
  )

  it.live(
    'embedder failed lists readable failed sources per kind and embedder retry supports all and <kind>:<id>',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const calls: string[] = []

          const failedPayload = {
            canRetryAll: true,
            total: 2,
            byKind: [
              {
                kind: 'review_finding',
                sources: [
                  {
                    embedderId: 'emb-1',
                    embedderState: 'active',
                    sourceType: 'review_finding',
                    sourceId: 'art-1:file.ts:42',
                    title: 'Check colon handling',
                    link: '/runs/r-1?artifact=art-1#finding-file.ts%3A42',
                    error: 'rate limited',
                    generation: '2',
                    enqueuedAt: '2026-12-30T10:00:00.000Z'
                  }
                ]
              },
              {
                kind: 'task',
                sources: [
                  {
                    embedderId: 'emb-1',
                    embedderState: 'active',
                    sourceType: 'task',
                    sourceId: 'task-1',
                    title: 'Open failed task',
                    link: '/work/tasks/KIT-1',
                    error: 'unavailable',
                    generation: '3',
                    enqueuedAt: '2026-12-30T11:00:00.000Z'
                  }
                ]
              }
            ]
          }

          const fetch = fakeFetch((input, init) => {
            const url = new URL(input.toString())
            const method = init?.method ?? 'GET'
            const body = RuntimeType.isString(init?.body) ? ` ${init.body}` : ''
            calls.push(`${method} ${url.pathname}${body}`)

            if (url.pathname === '/v1/workspaces/ws-2/embedder/failed') return Response.json(failedPayload)

            if (url.pathname === '/v1/workspaces/ws-2/embedder/retry')
              return Response.json({ requeued: 1, removed: 0, skipped: 0 })

            return Response.json({ error: { message: `unexpected ${url.pathname}` } }, { status: 404 })
          })

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(['embedder', 'failed', '--api-url', 'https://api.kitman.test'], fetch)
          const failedOutput = (yield* loggedLines).join('\n')
          expect(failedOutput).toContain('review_finding (1):')
          expect(failedOutput).toContain('review_finding:art-1:file.ts:42')
          expect(failedOutput).toContain('rate limited')
          expect(failedOutput).toContain('task (1):')
          expect(failedOutput).toContain('task:task-1')
          expect(failedOutput).toContain('Total: 2')

          yield* run(['embedder', 'retry', '--api-url', 'https://api.kitman.test'], fetch)
          expect((yield* loggedLines).at(-1)).toBe('Re-queued: 1  Removed: 0')

          yield* run(
            ['embedder', 'retry', 'review_finding:art-1:file.ts:42', '--api-url', 'https://api.kitman.test'],
            fetch
          )
          expect((yield* loggedLines).at(-1)).toBe('Re-queued: 1  Removed: 0')

          expect(calls).toEqual([
            'GET /v1/workspaces/ws-2/embedder/failed',
            'POST /v1/workspaces/ws-2/embedder/retry {}',
            'POST /v1/workspaces/ws-2/embedder/retry {"source":{"sourceType":"review_finding","sourceId":"art-1:file.ts:42"}}'
          ])

          const badTarget = yield* Effect.exit(run(['embedder', 'retry', 'missing-colon'], fetch))
          expect(Exit.isFailure(badTarget)).toBe(true)

          const extraArgs = yield* Effect.exit(run(['embedder', 'retry', 'task:1', 'task:2'], fetch))
          expect(Exit.isFailure(extraArgs)).toBe(true)
        })
      )
  )

  it.live('runner holds shows each held Harness with its reason and reset, and clears one', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch((input, init) => {
          const method = init?.method ?? 'GET'
          const pathname = new URL(input.toString()).pathname
          requests.push(`${method} ${pathname}`)

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (pathname === '/v1/runners/runner-1/harness-holds')
            return Response.json({
              items: [
                {
                  harness: 'antigravity',
                  model: '',
                  reason: 'out_of_quota',
                  until: '2026-12-15T21:59:17.000Z',
                  quotaResetsAt: '2026-12-15T21:59:17.000Z',
                  since: '2026-12-15T20:00:00.000Z'
                },
                {
                  harness: 'codex',
                  model: 'gpt-5',
                  reason: 'login_refused',
                  until: '2026-12-15T20:30:00.000Z',
                  since: '2026-12-15T20:00:00.000Z'
                }
              ]
            })

          if (pathname === '/v1/runners/runner-1/harness-holds/antigravity' && method === 'DELETE')
            return Response.json({ cleared: 1 })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const api = ['--json', '--api-url', 'https://api.kitman.test']

        yield* run(['runner', 'holds', 'runner-1', ...api], fetch)
        yield* run(['runner', 'holds', 'clear', 'runner-1', '--harness', 'antigravity', ...api], fetch)

        const [held, cleared] = (yield* loggedLines).map(line => decodeJsonStringSync(line))

        expect(held).toEqual({
          items: [
            {
              harness: 'antigravity',
              model: 'default',
              wayIn: 'both',
              reason: 'out_of_quota',
              until: '2026-12-15T21:59:17.000Z',
              resets: 'as its provider said',
              since: '2026-12-15T20:00:00.000Z'
            },
            {
              harness: 'codex',
              model: 'gpt-5',
              wayIn: 'both',
              reason: 'login_refused',
              until: '2026-12-15T20:30:00.000Z',
              resets: 'backoff',
              since: '2026-12-15T20:00:00.000Z'
            }
          ]
        })
        expect(cleared).toEqual({ cleared: 1 })
        expect(requests).toContain('DELETE /v1/runners/runner-1/harness-holds/antigravity')

        expect(yield* failureMessage(run(['runner', 'holds', 'clear', 'runner-1', ...api], fetch))).toContain(
          'runner holds clear requires --harness <harness>'
        )
      })
    )
  )

  it.live('runner show includes usage readings beside Harness Holds', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname

          if (pathname === '/v1/workspaces/ws-2/runners') return Response.json({ items: [runner()] })

          if (pathname === '/v1/runners/runner-1/state') return Response.json(runner())

          if (pathname === '/v1/runners/runner-1/harness-holds')
            return Response.json({
              items: [
                {
                  harness: 'claude',
                  model: '',
                  wayIn: 'subscription',
                  reason: 'out_of_quota',
                  until: '2026-12-15T21:59:17.000Z',
                  quotaResetsAt: '2026-12-15T21:59:17.000Z',
                  since: '2026-12-15T20:00:00.000Z'
                }
              ],
              usage: [
                {
                  harness: 'codex',
                  model: '',
                  wayIn: 'subscription',
                  windows: [
                    { usedPercent: 42, windowMinutes: 300, resetsAt: '2026-12-15T22:00:00.000Z' },
                    { usedPercent: 18, windowMinutes: 10_080, resetsAt: '2026-12-20T22:00:00.000Z' }
                  ],
                  readAt: '2026-12-15T20:05:00.000Z'
                }
              ]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'show', 'runner-1', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [
            {
              id: 'runner-1',
              harnessHolds: [
                {
                  harness: 'claude',
                  model: 'default',
                  wayIn: 'subscription',
                  reason: 'out_of_quota'
                }
              ],
              harnessUsage: [
                {
                  harness: 'codex',
                  model: 'default',
                  wayIn: 'subscription',
                  windows: [
                    { usedPercent: 42, windowMinutes: 300, resetsAt: '2026-12-15T22:00:00.000Z' },
                    { usedPercent: 18, windowMinutes: 10_080, resetsAt: '2026-12-20T22:00:00.000Z' }
                  ],
                  readAt: '2026-12-15T20:05:00.000Z'
                }
              ]
            }
          ]
        })
      })
    )
  )

  it.live('runner register takes the role deploy, and no other', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const bodies: unknown[] = []

        const fetch = fakeFetch((_input, init) => {
          bodies.push(jsonBody(init))

          return Response.json({ runner: runner({ role: 'deploy' }) })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const register = (role: string) =>
          run(
            [
              'runner',
              'register',
              'fleet-eu',
              '--backend',
              'herdr',
              '--role',
              role,
              '--api-url',
              'https://api.kitman.test'
            ],
            fetch
          )

        yield* register('deploy')
        expect(bodies).toMatchObject([
          { name: 'fleet-eu', role: 'deploy', capabilities: { harnesses: [], deploy: true } }
        ])
        expect(yield* failureMessage(register('build'))).toContain('--role must be deploy')

        const withoutBackend = [
          'runner',
          'register',
          'fleet-eu',
          '--role',
          'deploy',
          '--api-url',
          'https://api.kitman.test'
        ]

        expect(yield* failureMessage(run(withoutBackend, fetch))).toContain('--role deploy needs --backend herdr')
        expect(bodies).toHaveLength(1)
      })
    )
  )

  it.live('runner commands call the SDK without printing credential material', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          const pathname = new URL(url).pathname
          const body = jsonBody(init)
          requests.push({ url, method, ...(body === undefined ? undefined : { body }) })

          if (pathname === '/v1/workspaces/ws-2/runners' && method === 'GET')
            return Response.json({ items: [runner()] })

          if (pathname === '/v1/workspaces/ws-2/runners' && method === 'POST')
            return Response.json({
              runner: runner({ id: 'runner-2', name: body?.name ?? null }),
              agentCredential: {
                agentIdentityId: 'agent-1',
                hostId: 'host-1',
                status: 'issued',
                rotatable: true
              }
            })

          if (pathname === '/v1/runners/runner-1/heartbeat' && method === 'POST') return Response.json(runner())

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['runner', 'list', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['runner', 'register', 'Local Runner', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['runner', 'heartbeat', 'runner-1', '--json', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['runner', 'doctor', 'runner-1', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/workspaces/ws-2/runners',
          'POST /v1/workspaces/ws-2/runners',
          'GET /v1/workspaces/ws-2/runners',
          'POST /v1/runners/runner-1/heartbeat',
          'GET /v1/workspaces/ws-2/runners'
        ])
        expect(requests[1]?.body).toMatchObject({
          name: 'Local Runner',
          labels: ['kitman-runner', 'kitman-loop']
        })
        expect(requests[3]?.body).toEqual({ capabilities: runner().capabilities, labels: ['kitman-loop'] })
        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [{ id: 'runner-1', name: 'Kitman Loop runner', state: 'online', credentialStatus: 'active' }]
        })
        expect(decodeJsonStringSync((yield* loggedLines)[1] ?? '{}')).toMatchObject({
          items: [{ id: 'runner-2', name: 'Local Runner' }]
        })
        expect(decodeJsonStringSync((yield* loggedLines)[3] ?? '{}')).toMatchObject({
          items: [{ id: 'runner-1', runs: true }]
        })
        expect(yield* logged).not.toContain('host-1')
      })
    )
  )

  const cores = [
    {
      core: 'a generation 1 core',
      open: () => Effect.provide(Effect.service(HerdrCore), makeFakeHerdrCore().layer),
      row: { status: 'ready', code: 'ready' }
    },
    {
      core: 'no herdr-core',
      open: () => Effect.succeed(unconnectable(new HerdrCoreMissing())),
      row: {
        status: 'not_ready',
        code: 'herdr_core_missing',
        message: expect.stringContaining('`herdr-core` is not installed')
      }
    },
    {
      core: 'a generation 2 core',
      open: () => Effect.succeed(unconnectable(new HerdrCoreIncompatible({ version: '2.0.0', generation: 2 }))),
      row: { status: 'not_ready', code: 'herdr_core_missing', message: expect.stringContaining('generation 2') }
    }
  ]

  for (const { core, open, row } of cores)
    it.live(`runner doctor --backend herdr against ${core} reports ${row.code}`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const fetch = fakeFetch(input =>
            new URL(input.toString()).pathname === '/v1/workspaces/ws-2/runners'
              ? Response.json({ items: [runner()] })
              : new Response(null, { status: 404 })
          )

          yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
          yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

          yield* run(
            ['runner', 'doctor', 'runner-1', '--backend', 'herdr', '--json', '--api-url', 'https://api.kitman.test'],
            fetch
          ).pipe(Effect.provideService(OpenHerdrCore, open))

          expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
            items: [{ backend: 'herdr', runnerId: 'runner-1', ...row }]
          })
        })
      )
    )

  it.live('runner scope and grant commands use canonical SDK routes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          const pathname = new URL(url).pathname
          const body = jsonBody(init)
          requests.push({ url, method, ...(body === undefined ? undefined : { body }) })

          if (pathname === '/v1/workspaces/ws-2/runners' && method === 'GET')
            return Response.json({
              items: [
                runner(),
                runner({
                  id: 'personal-1',
                  name: 'Personal runner',
                  ownership: { kind: 'personal', ownerUserId: 'user-1' }
                })
              ]
            })

          if (pathname === '/v1/runners/runner-1/scope' && method === 'PATCH')
            return Response.json(runner({ ownership: body?.ownership ?? null, teamGrantIds: [] }))

          if (pathname === '/v1/runners/runner-1/team-grants' && method === 'POST')
            return Response.json({
              id: 'grant-1',
              runnerId: 'runner-1',
              workspaceId: 'ws-2',
              teamId: body?.teamId,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z'
            })

          if (pathname === '/v1/runners/runner-1/team-grants/team-1' && method === 'DELETE')
            return Response.json({ removed: true })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'runner',
            'rescope',
            '--runner',
            'runner-1',
            '--scope-type',
            'workspace',
            '--team-access',
            'selected',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          [
            'runner',
            'grant',
            'add',
            '--runner',
            'runner-1',
            '--team',
            'team-1',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          [
            'runner',
            'grant',
            'remove',
            '--runner',
            'runner-1',
            '--team',
            'team-1',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/workspaces/ws-2/runners',
          'PATCH /v1/runners/runner-1/scope',
          'GET /v1/workspaces/ws-2/runners',
          'POST /v1/runners/runner-1/team-grants',
          'GET /v1/workspaces/ws-2/runners',
          'DELETE /v1/runners/runner-1/team-grants/team-1'
        ])
        expect(requests[1]?.body).toEqual({ ownership: { kind: 'workspace', teamAccess: 'selected' } })
      })
    )
  )

  it.live('runner attach, attachments and detach attach a personal Runner to another Workspace', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ method: string; pathname: string; body?: unknown }> = []

        const attachment = { runnerId: 'personal-1', workspaceId: 'ws-globex', createdAt: '2026-01-01T00:00:00.000Z' }

        const fetch = fakeFetch((input, init) => {
          const method = init?.method ?? 'GET'
          const pathname = new URL(input.toString()).pathname
          const body = jsonBody(init)
          requests.push({ method, pathname, ...(body === undefined ? undefined : { body }) })

          if (pathname === '/v1/workspaces/ws-2/runners' && method === 'GET')
            return Response.json({
              items: [
                runner({
                  id: 'personal-1',
                  name: 'build-box',
                  ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' }
                })
              ]
            })

          if (pathname === '/v1/runners/personal-1/workspace-attachments' && method === 'POST')
            return Response.json(attachment)

          if (pathname === '/v1/runners/personal-1/workspace-attachments' && method === 'GET')
            return Response.json({ items: [attachment] })

          if (pathname === '/v1/runners/personal-1/workspace-attachments/ws-globex' && method === 'DELETE')
            return Response.json({ removed: true })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        const api = ['--api-url', 'https://api.kitman.test']

        yield* run(['runner', 'attach', 'ws-globex', '--runner', 'personal-1', '--json', ...api], fetch)
        yield* run(['runner', 'attachments', '--runner', 'personal-1', '--json', ...api], fetch)
        yield* run(['runner', 'detach', 'ws-globex', '--runner', 'personal-1', '--json', ...api], fetch)

        expect(requests.map(request => `${request.method} ${request.pathname}`)).toEqual([
          'GET /v1/workspaces/ws-2/runners',
          'POST /v1/runners/personal-1/workspace-attachments',
          'GET /v1/workspaces/ws-2/runners',
          'GET /v1/runners/personal-1/workspace-attachments',
          'GET /v1/workspaces/ws-2/runners',
          'DELETE /v1/runners/personal-1/workspace-attachments/ws-globex'
        ])
        expect(requests[1]?.body).toEqual({ workspaceId: 'ws-globex' })
        expect((yield* loggedLines).map(line => decodeJsonStringSync(line))).toEqual([
          { items: [{ ...attachment, status: 'attached' }] },
          { items: [attachment] },
          { items: [{ runnerId: 'personal-1', workspaceId: 'ws-globex', status: 'detached' }] }
        ])
      })
    )
  )

  it.live('mcp setup bootstraps a delegated AgentCredential without printing secrets', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; authorization?: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          const headers = new Headers(init?.headers)
          const body = jsonBody(init)
          const authorization = headers.get('authorization')
          requests.push({
            url,
            method,
            ...(authorization ? { authorization } : undefined),
            ...(body ? { body } : undefined)
          })

          if (url.endsWith('/v1/delegated-tool-credentials')) {
            return Response.json({
              delegatedToolCredential: {
                credentialId: 'credential-1',
                hostId: 'host-1',
                capabilityNames: [...KitmanAgentCapabilityNames],
                status: 'active'
              }
            })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'human-secret-token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test' })

        yield* run(['mcp', 'setup', '--name', 'OpenCode'], fetch)

        expect(requests).toHaveLength(1)
        expect(requests[0]).toMatchObject({
          url: 'https://api.kitman.test/v1/delegated-tool-credentials',
          method: 'POST',
          authorization: 'Bearer human-secret-token'
        })
        expect(requests[0]?.body).toMatchObject({
          toolName: 'OpenCode',
          capabilityNames: [...KitmanAgentCapabilityNames]
        })
        expect(requests[0]?.body).toHaveProperty('publicKey')
        expect(encodeUnknownJsonStringSync(requests[0]?.body)).not.toContain('"d"')

        const credential = agentCredentialForApi(yield* readAuthStore(), 'https://api.kitman.test', 'OpenCode')
        expect(credential).toMatchObject({
          agentId: 'credential-1',
          hostId: 'host-1'
        })
        expect(credential).not.toHaveProperty('workspaceId')
        expect(credential).not.toHaveProperty('teamId')
        expect(credential?.privateKeyJwk).toMatchObject({ kty: 'OKP' })
        expect(credential?.publicKeyJwk).toMatchObject({ kty: 'OKP' })
        expect(encodeUnknownJsonStringSync(credential?.publicKeyJwk)).not.toContain('"d"')
        expect(yield* readUserConfig()).toMatchObject({
          apiUrl: 'https://api.kitman.test',
          mcpCredentialName: 'OpenCode'
        })
        expect(yield* logged).toContain('MCP setup complete for OpenCode.')
        expect(yield* logged).not.toContain('human-secret-token')
        expect(yield* logged).not.toContain(encodeUnknownJsonStringSync(credential?.privateKeyJwk))
      })
    )
  )

  it.live('mcp setup --local writes a non-secret repo binding config', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* chdirScoped(root)

        const fetch = fakeFetch(input => {
          if (input.toString().endsWith('/v1/delegated-tool-credentials')) {
            return Response.json({
              delegatedToolCredential: {
                credentialId: 'credential-1',
                hostId: 'host-1',
                capabilityNames: [...KitmanAgentCapabilityNames],
                status: 'active'
              }
            })
          }

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'human-secret-token' } } })
        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })

        yield* run(['mcp', 'setup', '--name', 'OpenCode', '--local'], fetch)

        expect(yield* readUserConfig(join(root, '.kitman/config.json'))).toEqual({
          apiUrl: 'https://api.kitman.test',
          mcpCredentialName: 'OpenCode'
        })
        expect(encodeUnknownJsonStringSync(yield* readUserConfig(join(root, '.kitman/config.json')))).not.toContain(
          'private'
        )
      })
    )
  )

  it.live('mcp setup requires only a human login before network calls', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch(input => {
          requests.push(input.toString())

          return Response.json({
            delegatedToolCredential: {
              credentialId: 'credential-1',
              hostId: 'host-1',
              capabilityNames: [...KitmanAgentCapabilityNames],
              status: 'active'
            }
          })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test' })

        yield* run(['mcp', 'setup', '--name', 'OpenCode'], fetch)

        expect(requests).toEqual(['https://api.kitman.test/v1/delegated-tool-credentials'])
        expect(yield* readUserConfig()).toMatchObject({
          apiUrl: 'https://api.kitman.test',
          mcpCredentialName: 'OpenCode'
        })
        expect(yield* readUserConfig()).not.toHaveProperty('activeWorkspaceId')
        expect(yield* readUserConfig()).not.toHaveProperty('activeTeamId')
      })
    )
  )

  it.live('mcp run starts the non-interactive MCP server without stdout output', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const started: LoadedMcpConfig[] = []
        const starter = (config: LoadedMcpConfig) => Effect.sync(() => void started.push(config))

        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1',
          mcpCredentialName: 'OpenCode'
        })
        yield* writeAuthStore({
          sessions: {},
          agentCredentials: {
            'https://api.kitman.test': {
              OpenCode: {
                agentId: 'agent-1',
                hostId: 'host-1',
                privateKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key', d: 'private-key' },
                publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' },
                workspaceId: 'ws-2',
                teamId: 'team-1'
              }
            }
          }
        })

        yield* run(['mcp']).pipe(Effect.provideService(McpServerStarter, starter))

        expect(yield* logged).toBe('')
        expect(started).toHaveLength(1)
        expect(started[0]).toMatchObject({
          apiUrl: 'https://api.kitman.test',
          credentialName: 'OpenCode',
          workspaceId: 'ws-2'
        })
        expect(started[0]).not.toHaveProperty('teamId')
        expect(encodeUnknownJsonStringSync(yield* loggedLines)).not.toContain('private-key')
      })
    )
  )

  it.live('json mode emits structured output for team list and use commands', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'

          if (url.endsWith('/v1/workspaces') && method === 'GET') {
            return Response.json({ items: [workspace('ws-2', 'Demo Team')] })
          }

          if (url.endsWith('/v1/workspaces/ws-2/use')) return Response.json({ ok: true })

          if (url.endsWith('/v1/workspaces/ws-2/teams'))
            return Response.json({
              items: [teamItem('team-1', 'PLT', 'Platform'), teamItem('team-2', 'MOB', 'Mobile')]
            })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })

        yield* run(['workspace', 'use', 'ws-2', '--api-url', 'https://api.kitman.test', '--json'], fetch)
        yield* run(['team', 'list', '--api-url', 'https://api.kitman.test', '--json'], fetch)
        yield* run(['team', 'use', 'team-1', '--api-url', 'https://api.kitman.test', '--json'], fetch)

        expect(yield* loggedLines).toHaveLength(3)
        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          items: [{ id: 'ws-2', name: 'Demo Team' }]
        })
        expect(decodeJsonStringSync((yield* loggedLines)[1] ?? '{}')).toMatchObject({
          items: [
            { id: 'team-1', key: 'PLT' },
            { id: 'team-2', key: 'MOB' }
          ]
        })
        expect(decodeJsonStringSync((yield* loggedLines)[2] ?? '{}')).toMatchObject({
          items: [{ id: 'team-1', name: 'Platform' }]
        })
      })
    )
  )

  it.live('whoami uses the authenticated SDK refresh retry path', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; authorization: string | null }> = []
        let protectedCalls = 0

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          requests.push({ url, authorization: new Headers(init?.headers).get('authorization') })

          if (url.endsWith('/v1/auth/oauth2/token')) {
            return Response.json({ access_token: 'new-token', refresh_token: 'rotated-refresh', expires_in: 3600 })
          }

          protectedCalls += 1

          if (protectedCalls === 1) return new Response(null, { status: 401 })

          return Response.json({
            actorType: 'human',
            actorId: 'user-1',
            userId: 'user-1',
            activeWorkspaceId: 'ws-2',
            workspaceId: 'ws-2',
            workspaceRole: 'admin',
            credentialType: 'human_oauth'
          })
        })

        yield* writeAuthStore({
          sessions: {
            'https://api.kitman.test': {
              accessToken: 'old-token',
              refreshToken: 'old-refresh',
              expiresAt: '2099-01-01T00:00:00.000Z'
            }
          }
        })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(['whoami', '--api-url', 'https://api.kitman.test', '--json'], fetch)

        expect(decodeJsonStringSync((yield* loggedLines)[0] ?? '{}')).toMatchObject({
          user: 'user-1',
          activeWorkspace: 'ws-2',
          workspaceRole: 'admin',
          credentialType: 'human_oauth'
        })
        expect(requests.map(request => request.url)).toEqual([
          'https://api.kitman.test/v1/me?workspaceId=ws-2',
          'https://api.kitman.test/v1/auth/oauth2/token',
          'https://api.kitman.test/v1/me?workspaceId=ws-2'
        ])
        expect(requests[0]?.authorization).toBe('Bearer old-token')
        expect(requests[2]?.authorization).toBe('Bearer new-token')
        expect((yield* readAuthStore()).sessions['https://api.kitman.test']).toMatchObject({
          accessToken: 'new-token',
          refreshToken: 'rotated-refresh'
        })
      })
    )
  )

  it.live('work commands call the SDK with active workspace and team defaults', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown; idempotencyKey: string | null }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const pathname = new URL(url).pathname
          const method = init?.method ?? 'GET'
          requests.push({
            url,
            method,
            idempotencyKey: new Headers(init?.headers).get('idempotency-key'),
            ...withBody(init)
          })

          if (url.endsWith('/v1/workspaces/ws-2/kits') && method === 'GET') return Response.json({ items: [] })

          if (url.endsWith('/v1/workspaces/ws-2/kit-installs') && method === 'GET') return Response.json({ items: [] })

          if (url.includes('/v1/teams/team-1/tasks') && method === 'GET')
            return Response.json({
              items: [task('01a00000-0000-7000-8000-000000000001', 'Fix auth callback', 'Backlog')]
            })

          if (url.endsWith('/v1/tasks/01a00000-0000-7000-8000-000000000001') && method === 'GET')
            return Response.json(task('01a00000-0000-7000-8000-000000000001', 'Fix auth callback', 'Backlog'))

          if (url.endsWith('/v1/workspaces/ws-2/tasks/01a00000-0000-7000-8000-000000000001') && method === 'GET')
            return Response.json({ waitingOn: { keys: ['KIT-158'], hidden: 0 } })

          if (pathname === '/v1/tasks/01a00000-0000-7000-8000-000000000001/thread-entries' && method === 'GET')
            return Response.json({ items: [taskThreadEntry('thread-1')] })

          if (url.endsWith('/v1/tasks/01a00000-0000-7000-8000-000000000001/thread-entries') && method === 'POST')
            return Response.json(taskThreadEntry('thread-2', jsonBody(init) ?? {}))

          if (url.endsWith('/v1/tasks/01a00000-0000-7000-8000-000000000001/sessions') && method === 'GET')
            return Response.json({ items: [session('session-1')] })

          if (url.endsWith('/v1/sessions/session-1/updates') && method === 'GET')
            return Response.json({ items: [sessionUpdate('update-1')] })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })

        yield* run(['kit', 'list', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['task', 'list', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(
          ['task', 'show', '01a00000-0000-7000-8000-000000000001', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        yield* run(
          [
            'task',
            'thread',
            '01a00000-0000-7000-8000-000000000001',
            '--limit',
            '10',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          [
            'task',
            'note',
            '01a00000-0000-7000-8000-000000000001',
            'Started',
            'investigation',
            '--session',
            'session-1',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          [
            'task',
            'decision',
            '01a00000-0000-7000-8000-000000000001',
            '--content',
            'Use the existing route',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          ['task', 'sessions', '01a00000-0000-7000-8000-000000000001', '--api-url', 'https://api.kitman.test'],
          fetch
        )
        yield* run(['task', 'session-updates', 'session-1', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/workspaces/ws-2/kits',
          'GET /v1/workspaces/ws-2/kit-installs',
          'GET /v1/teams/team-1/tasks',
          'GET /v1/tasks/01a00000-0000-7000-8000-000000000001',
          'GET /v1/workspaces/ws-2/tasks/01a00000-0000-7000-8000-000000000001',
          'GET /v1/tasks/01a00000-0000-7000-8000-000000000001/thread-entries',
          'POST /v1/tasks/01a00000-0000-7000-8000-000000000001/thread-entries',
          'POST /v1/tasks/01a00000-0000-7000-8000-000000000001/thread-entries',
          'GET /v1/tasks/01a00000-0000-7000-8000-000000000001/sessions',
          'GET /v1/sessions/session-1/updates'
        ])
        expect(new URL(requests[5]?.url ?? '').searchParams.toString()).toBe('limit=10')
        expect(requests[6]?.body).toEqual({ kind: 'note', content: 'Started investigation', sessionId: 'session-1' })
        expect(requests[7]?.body).toEqual({ kind: 'decision', content: 'Use the existing route' })
        expect(yield* logged).toContain('thread-1')
        expect(yield* logged).toContain('thread-2')
        expect(yield* logged).toContain('session-1')
        expect(yield* logged).toContain('update-1')
        expect(yield* logged).toContain('Use work_sessions.')
      })
    )
  )

  it.live('task show displays a Planned paths list and includes plannedPaths in json output', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const taskId = '01a00000-0000-7000-8000-000000000099'
        const plannedPaths = ['packages/core/src/task.ts', 'apps/cli/src/commands.ts']

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'

          if (url.includes('/v1/teams/team-1/tasks') && method === 'GET')
            return Response.json({
              items: [task(taskId, 'Track planned paths', 'Backlog', { plannedPaths })]
            })

          if (url.endsWith(`/v1/tasks/${taskId}`) && method === 'GET')
            return Response.json(task(taskId, 'Track planned paths', 'Backlog', { plannedPaths }))

          if (url.endsWith(`/v1/workspaces/ws-2/tasks/${taskId}`) && method === 'GET') return Response.json({})

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })

        yield* run(['task', 'show', taskId, '--api-url', 'https://api.kitman.test'], fetch)

        const text = yield* logged

        expect(text).toContain('Planned paths:')
        expect(text).toContain('  - packages/core/src/task.ts')
        expect(text).toContain('  - apps/cli/src/commands.ts')

        yield* run(['task', 'show', taskId, '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(yield* logged).toContain(
          '"plannedPaths": [\n        "packages/core/src/task.ts",\n        "apps/cli/src/commands.ts"\n      ]'
        )
      })
    )
  )

  it.live('memory commands call the SDK with active workspace defaults', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const pathname = new URL(url).pathname
          const method = init?.method ?? 'GET'
          requests.push({
            url,
            method,
            ...withBody(init)
          })

          if (url.endsWith('/v1/workspaces/ws-2/memories?status=proposed&scopeType=team&scopeId=team-1&limit=25'))
            return Response.json({ items: [memory('memory-1', 'proposed')] })

          if (url.endsWith('/v1/workspaces/ws-2/memories/propose')) return Response.json(memory('memory-2', 'proposed'))

          if (pathname === '/v1/memories/memory-1/approve')
            return Response.json({ memory: memory('memory-1', 'accepted', { approvedByUserId: 'user-1' }) })

          if (pathname === '/v1/memories/memory-2/reject')
            return Response.json({ memory: memory('memory-2', 'rejected') })

          if (pathname === '/v1/memories/memory-3/deprecate')
            return Response.json({ memory: memory('memory-3', 'deprecated') })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        yield* run(
          [
            'memory',
            'list',
            '--status',
            'proposed',
            '--scope-type',
            'team',
            '--scope-id',
            'team-1',
            '--limit',
            '25',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          [
            'memory',
            'propose',
            '--scope-type',
            'team',
            '--scope-id',
            'team-1',
            '--content',
            'Use team vocabulary.',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(['memory', 'approve', 'memory-1', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['memory', 'reject', 'memory-2', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['memory', 'deprecate', 'memory-3', '--api-url', 'https://api.kitman.test', '--json'], fetch)

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/workspaces/ws-2/memories',
          'POST /v1/workspaces/ws-2/memories/propose',
          'POST /v1/memories/memory-1/approve',
          'POST /v1/memories/memory-2/reject',
          'POST /v1/memories/memory-3/deprecate'
        ])
        expect(new URL(requests[0]?.url ?? '').searchParams.toString()).toBe(
          'status=proposed&scopeType=team&scopeId=team-1&limit=25'
        )
        expect(requests[1]?.body).toEqual({
          scopeType: 'team',
          scopeId: 'team-1',
          content: 'Use team vocabulary.'
        })
        expect((yield* loggedLines).some(line => line.includes('Memory approved: memory-1'))).toBe(true)
        expect((yield* loggedLines).some(line => line.includes('Memory rejected: memory-2'))).toBe(true)
        expect(decodeJsonStringSync((yield* loggedLines).at(-1) ?? '{}')).toMatchObject({
          memory: { id: 'memory-3', status: 'deprecated' }
        })
      })
    )
  )

  it.live('work asset commands list, upload, download, and delete without printing presigned URLs', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []
        let uploadedText = ''

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'

          if (url === 'https://upload.example/presigned')
            return new Response(init?.body).text().then(text => {
              uploadedText = text

              return new Response(null, { status: 200 })
            })

          if (url === 'https://download.example/presigned') {
            return new Response('downloaded bytes', { status: 200 })
          }

          requests.push({
            url,
            method,
            ...withBody(init)
          })
          const pathname = new URL(url).pathname

          if (url.endsWith('/v1/tasks/01a00000-0000-7000-8000-000000000001/assets?limit=25'))
            return Response.json({ items: [taskAsset()] })

          if (pathname === '/v1/tasks/01a00000-0000-7000-8000-000000000001/assets' && method === 'POST')
            return Response.json({
              asset: taskAsset({ status: 'pending' }),
              upload: {
                method: 'PUT',
                url: 'https://upload.example/presigned',
                expiresAt: '2026-01-01T00:15:00.000Z',
                headers: { 'content-type': 'text/plain' }
              }
            })

          if (pathname === '/v1/task-assets/asset-1/complete') return Response.json({ asset: taskAsset() })

          if (pathname === '/v1/task-assets/asset-1/download-url')
            return Response.json({
              download: {
                method: 'GET',
                url: 'https://download.example/presigned',
                expiresAt: '2026-01-01T00:15:00.000Z'
              }
            })

          if (pathname === '/v1/task-assets/asset-1' && method === 'DELETE') return Response.json({ deleted: true })

          return new Response(null, { status: 404 })
        })

        const sourcePath = join(root, 'report.txt')
        const destinationPath = join(root, 'downloaded.txt')
        yield* writeText(sourcePath, 'hello world')
        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({
          apiUrl: 'https://api.kitman.test',
          activeWorkspaceId: 'ws-2',
          activeTeamId: 'team-1'
        })

        yield* run(
          [
            'task',
            'assets',
            '01a00000-0000-7000-8000-000000000001',
            '--limit',
            '25',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          [
            'task',
            'upload-asset',
            '01a00000-0000-7000-8000-000000000001',
            sourcePath,
            '--content-type',
            'text/plain',
            '--description',
            'Test report',
            '--api-url',
            'https://api.kitman.test'
          ],
          fetch
        )
        yield* run(
          ['task', 'download-asset', 'asset-1', destinationPath, '--api-url', 'https://api.kitman.test'],
          fetch
        )
        yield* run(['task', 'delete-asset', 'asset-1', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'GET /v1/tasks/01a00000-0000-7000-8000-000000000001/assets',
          'POST /v1/tasks/01a00000-0000-7000-8000-000000000001/assets',
          'POST /v1/task-assets/asset-1/complete',
          'POST /v1/task-assets/asset-1/download-url',
          'DELETE /v1/task-assets/asset-1'
        ])
        expect(requests[1]?.body).toEqual({
          filename: 'report.txt',
          contentType: 'text/plain',
          byteSize: 11,
          checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
          description: 'Test report'
        })
        expect(uploadedText).toBe('hello world')
        expect(yield* readText(destinationPath)).toBe('downloaded bytes')
        expect(yield* logged).toContain('report.txt')
        expect(yield* logged).toContain('Asset uploaded: asset-1')
        expect(yield* logged).toContain(`Asset downloaded: asset-1 -> ${destinationPath}`)
        expect(yield* logged).toContain('Asset deleted: asset-1')
        expect(yield* logged).not.toContain('upload.example')
        expect(yield* logged).not.toContain('download.example')
      })
    )
  )

  it.live('memory transitions do not require an active workspace', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch(input => {
          const pathname = new URL(input.toString()).pathname
          requests.push(pathname)

          if (pathname === '/v1/memories/memory-1/approve')
            return Response.json({ memory: memory('memory-1', 'accepted', { approvedByUserId: 'user-1' }) })

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })

        yield* run(['memory', 'approve', 'memory-1', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests).toEqual(['/v1/memories/memory-1/approve'])
      })
    )
  )

  it.live('memory propose requires exactly one content source', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: string[] = []

        const fetch = fakeFetch(input => {
          requests.push(input.toString())

          return Response.json({})
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test', activeWorkspaceId: 'ws-2' })

        expect(
          yield* failureMessage(
            run(
              [
                'memory',
                'propose',
                '--scope-type',
                'team',
                '--scope-id',
                'team-1',
                '--api-url',
                'https://api.kitman.test'
              ],
              fetch
            )
          )
        ).toContain('memory propose requires exactly one content source')
        expect(
          yield* failureMessage(
            run(
              [
                'memory',
                'propose',
                '--scope-type',
                'team',
                '--scope-id',
                'team-1',
                'positional',
                '--content',
                'flag',
                '--api-url',
                'https://api.kitman.test'
              ],
              fetch
            )
          )
        ).toContain('memory propose requires exactly one content source')

        expect(requests).toEqual([])
      })
    )
  )

  it.live('context command generates ContextPacks and prints markdown or json', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; method: string; body?: unknown }> = []

        const fetch = fakeFetch((input, init) => {
          const url = input.toString()
          const method = init?.method ?? 'GET'
          requests.push({
            url,
            method,
            ...withBody(init)
          })

          if (url.endsWith('/v1/tasks/task-1/context-packs'))
            return Response.json(contextPack({ mode: requests.length === 1 ? 'implementation' : 'planning' }))

          return new Response(null, { status: 404 })
        })

        yield* writeAuthStore({ sessions: { 'https://api.kitman.test': { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl: 'https://api.kitman.test' })

        yield* run(['context', 'task-1', '--api-url', 'https://api.kitman.test'], fetch)
        yield* run(['context', 'task-1', '--mode', 'planning', '--json', '--api-url', 'https://api.kitman.test'], fetch)

        expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
          'POST /v1/tasks/task-1/context-packs',
          'POST /v1/tasks/task-1/context-packs'
        ])
        expect(requests.map(request => request.body)).toEqual([{ mode: 'implementation' }, { mode: 'planning' }])
        expect((yield* loggedLines)[0]).toContain('# Kitman Context Pack')
        expect(decodeJsonStringSync((yield* loggedLines)[1] ?? '{}')).toMatchObject({
          contextPackId: 'context-pack-1',
          mode: 'planning',
          contentMarkdown: '# Kitman Context Pack'
        })
      })
    )
  )

  it.live('rejects retired product commands', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const command = ['work', 'flow'].join('')
        expect(yield* failureMessage(run([command, 'list']))).toContain(`Unknown command: ${command} list`)
      })
    )
  )
})

function workspace(id: string, name: string) {
  return {
    id,
    name,
    slug: id,
    plan: 'free',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

function teamItem(id: string, key: string, name: string) {
  return { id, key, name, memberCount: 1, isMember: true }
}

function runner(overrides: CliFixtureOverrides = {}) {
  return {
    id: 'runner-1',
    workspaceId: 'ws-2',
    agentIdentityId: 'agent-1',
    ownership: { kind: 'workspace', teamAccess: 'all' },
    teamGrantIds: [],
    name: 'Kitman Loop runner',
    status: 'active',
    state: { kind: 'online' },
    projectedStatus: {
      entity: 'runner',
      kind: 'online',
      role: 'success',
      word: 'Online',
      since: null,
      facts: { openProblems: 0 }
    },
    credentialStatus: 'active',
    capabilities: {
      harnesses: ['codex'],
      configWriters: ['codex'],
      sandboxBackends: [],
      deliveryTools: [],
      resourceLimits: { ioConcurrency: 1, computeConcurrency: 1 },
      bun: { available: true },
      secretProviderTypes: ['env'],
      runs: {
        supported: true,
        stepKinds: ['package_ref'],
        sandboxBackends: [],
        providerActions: {
          comment: 'disabled',
          requestChanges: 'disabled',
          approve: 'disabled',
          merge: 'disabled'
        },
        cacheSharingModes: ['runner', 'replica']
      }
    },
    labels: ['kitman-loop'],
    lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
    createdByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function deliverySettings(delivery: 'gated' | 'auto') {
  return {
    standardBranchTemplate: 'feature/{taskKey}',
    epicBranchTemplate: 'feature/{epicTaskKey}',
    isolatedChildBranchTemplate: 'feature/{epicTaskKey}/{taskKey}',
    delivery,
    hoursPerPriorityLevel: 1,
    agentsStateScope: false,
    revision: 1
  }
}

function repoBinding(overrides: Partial<RepoBinding> = {}): RepoBinding {
  return {
    id: 'repo-binding-1',
    workspaceId: 'ws-2',
    teamId: 'team-1',
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'acme',
    repositoryUrl: 'https://github.com/acme/acme.git',
    defaultTargetBranch: 'main',
    credentialRefs: [{ kind: 'none' }],
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function task(id: string, title: string, state: string, overrides: CliFixtureOverrides = {}) {
  return {
    id,
    workspaceId: 'ws-2',
    teamId: 'team-1',
    number: 1,
    taskKey: id.toUpperCase(),
    title,
    state: { id: `team-1:${state}`, name: state, category: 'backlog' },
    priority: 'none',
    creator: { type: 'human', id: 'user-1' },
    origin: { kind: 'manual' },
    acceptanceCriteria: [],
    labels: [],
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskThreadEntry(id: string, overrides: CliFixtureOverrides = {}) {
  return {
    id,
    workspaceId: 'ws-2',
    teamId: 'team-1',
    taskId: 'task-1',
    kind: 'note',
    content: 'Started investigation',
    metadata: {},
    actorType: 'delegated_agent',
    actorId: 'agent-1',
    delegatedByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function session(id: string, overrides: CliFixtureOverrides = {}) {
  return {
    id,
    workspaceId: 'ws-2',
    teamId: 'team-1',
    taskId: 'task-1',
    actorType: 'delegated_agent',
    actorId: 'agent-1',
    delegatedByUserId: 'user-1',
    agentName: 'OpenCode',
    status: 'active',
    summary: 'Working on the task.',
    startedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function sessionUpdate(id: string, overrides: CliFixtureOverrides = {}) {
  return {
    id,
    sessionId: 'session-1',
    taskId: 'task-1',
    kind: 'decision',
    content: 'Use work_sessions.',
    metadata: {},
    createdAt: '2026-01-01T00:01:00.000Z',
    ...overrides
  }
}

function taskAsset(overrides: CliFixtureOverrides = {}) {
  return {
    id: 'asset-1',
    workspaceId: 'ws-2',
    teamId: 'team-1',
    taskId: 'task-1',
    filename: 'report.txt',
    contentType: 'text/plain',
    byteSize: 11,
    checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    status: 'available',
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function memory(id: string, status: string, overrides: CliFixtureOverrides = {}) {
  return {
    id,
    workspaceId: 'ws-2',
    scopeType: 'team',
    scopeId: 'team-1',
    content: 'Use team vocabulary.',
    status,
    confidence: 'medium',
    sourceType: 'user',
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function contextPack(overrides: CliFixtureOverrides = {}) {
  return {
    contextPackId: 'context-pack-1',
    mode: 'implementation',
    contentMarkdown: '# Kitman Context Pack',
    ...overrides
  }
}

describe('herdrRunnerRootDir', () => {
  const rootFrom = (env: Record<string, string>) =>
    herdrRunnerRootDir.pipe(
      Effect.provide(Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnv({ env })), BunServices.layer)),
      Effect.flip,
      Effect.map(error => error.message)
    )

  it.effect('refuses a root with a colon, which mise cannot trust a checkout under', () =>
    Effect.gen(function* () {
      expect(yield* rootFrom({ KITMAN_HERDR_ROOT_DIR: '/srv/runner:a' })).toContain('has a colon in it')
      expect(yield* rootFrom({ HOME: '/home/a:b' })).toContain('has a colon in it')
    })
  )

  it.effect('reads KITMAN_HERDR_ROOT_DIR, KITMAN_HOME, else ~/.kitman/runner/data', () =>
    Effect.gen(function* () {
      const root = (env: Record<string, string>) =>
        herdrRunnerRootDir.pipe(
          Effect.provide(Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnv({ env })), BunServices.layer))
        )

      expect(yield* root({ KITMAN_HERDR_ROOT_DIR: '/srv/runner' })).toBe('/srv/runner/.kitman')
      expect(yield* root({ KITMAN_HOME: '/srv/kitman', HOME: '/home/me' })).toBe('/srv/kitman/runner/data')
      expect(yield* root({ HOME: '/home/me' })).toBe('/home/me/.kitman/runner/data')
    })
  )
})

describe('agentStepRan', () => {
  const inVm = { sandbox: 'vm', lacksLoginSecret: false } as const

  test('gives back the Step of an attempt that lost its Environment, and settles any other', () => {
    const lost = new CheckEnvironmentLost({ reason: 'its VM ended', opened: true })
    const failed = { status: 'failed', reason: 'step_timeout', summary: 'It took too long.' } as const

    expect(Effect.runSyncExit(agentStepRan(environmentLostOutcome(lost), inVm))).toEqual(Exit.fail(lost))
    expect(Effect.runSyncExit(agentStepRan(failed, inVm))).toEqual(Exit.succeed(agentStepRunOutcome(failed, inVm)))
  })
})

describe('deferredWithoutEnvironment', () => {
  const inVm = { sandbox: 'vm', lacksLoginSecret: false } as const

  test.each([
    { name: 'was open for its agent', opened: true, says: { environmentLost: true } },
    { name: 'never opened, as with the Engine away', opened: undefined, says: {} }
  ] as const)('says that the Environment was lost only when it $name', ({ opened, says }) => {
    const lost = new CheckEnvironmentLost({ reason: 'its VM ended', ...(opened === true ? { opened } : undefined) })
    const reported = Effect.runSync(Effect.flip(agentStepRan(environmentLostOutcome(lost), inVm)))

    expect(deferredWithoutEnvironment(reported)).toEqual({
      status: 'deferred',
      crashed: { reason: 'The work lost its Environment: its VM ended', ...says }
    })
  })

  test('says with how much memory a Step ran out', () => {
    const lost = new CheckEnvironmentLost({ reason: 'its Harness was ended', opened: true, outOfMemoryMib: 8192 })
    const reported = Effect.runSync(Effect.flip(agentStepRan(environmentLostOutcome(lost), inVm)))

    expect(deferredWithoutEnvironment(reported)).toEqual({
      status: 'deferred',
      crashed: {
        reason: 'The work lost its Environment: its Harness was ended',
        environmentLost: true,
        outOfMemory: { work: { kind: 'agent' }, memoryMib: 8192 }
      }
    })
  })
})

describe('agentStepRunOutcome', () => {
  const unsandboxed = { sandbox: undefined, lacksLoginSecret: false }

  test.each(['harness_launch_failed', 'harness_launch_timeout'])('holds a Harness that ended in %s', reason => {
    expect(agentStepRunOutcome({ status: 'failed', reason, summary: 'It did not start.' }, unsandboxed)).toEqual({
      status: 'failed',
      summary: 'It did not start.',
      harnessHold: { reason: 'failed_to_start' }
    })
  })

  test('passes over a docker start failure for this Step only when it has none of its Harness login Secrets', () => {
    expect(
      agentStepRunOutcome(
        { status: 'failed', reason: 'harness_launch_timeout', summary: 'No sign-in.' },
        { sandbox: 'docker', lacksLoginSecret: true }
      )
    ).toEqual({ status: 'failed', summary: 'No sign-in.', harnessHold: { reason: 'failed_to_start', scope: 'step' } })
  })

  test.each([
    { sandbox: 'docker', lacksLoginSecret: false },
    { sandbox: 'srt', lacksLoginSecret: true },
    { sandbox: undefined, lacksLoginSecret: true }
  ])('holds the Harness on the Runner for a start failure in %o', step => {
    expect(
      agentStepRunOutcome({ status: 'failed', reason: 'harness_launch_failed', summary: 'No terminal.' }, step)
    ).toEqual({ status: 'failed', summary: 'No terminal.', harnessHold: { reason: 'failed_to_start' } })
  })

  test("fails a Step whose pane never settled with herdr-core's error class, as its infrastructure", () => {
    expect(
      agentStepRunOutcome(
        { status: 'failed', reason: 'terminal_unsettled', summary: 'The pane never settled.' },
        unsandboxed
      )
    ).toEqual({ status: 'failed', summary: 'The pane never settled.', failureClass: 'HerdrCoreRpcError' })
  })

  test.each(['sandbox_unavailable', 'sandbox_container_unavailable', 'secret_proxy_unavailable'])(
    'names its sandbox as the host cause of a Step that ended in %s',
    reason => {
      expect(agentStepRunOutcome({ status: 'failed', reason, summary: 'No sandbox.' }, unsandboxed)).toEqual({
        status: 'failed',
        summary: 'No sandbox.',
        hostCause: 'sandbox'
      })
    }
  )

  test('names its sandbox as the host cause of a Step whose herdr-core went away', () => {
    expect(agentStepRunOutcome({ status: 'unreported', reason: 'herdr_unavailable' }, unsandboxed)).toMatchObject({
      status: 'failed',
      hostCause: 'sandbox'
    })
  })

  test('starts the Step again when the Harness lost its login', () => {
    expect(
      agentStepRunOutcome(
        { status: 'failed', reason: 'harness_login_lost', summary: 'OAuth token revoked · Please run /login' },
        { sandbox: 'srt', lacksLoginSecret: true }
      )
    ).toEqual({
      status: 'failed',
      summary: 'OAuth token revoked · Please run /login',
      restart: { reason: 'login_revoked' }
    })
  })

  test('starts the Step again when the Harness stopped at a prompt the Runner answers before launch', () => {
    expect(
      agentStepRunOutcome(
        { status: 'failed', reason: 'harness_setup_prompt', summary: 'Yes, I trust this folder' },
        { sandbox: undefined, lacksLoginSecret: false }
      )
    ).toEqual({ status: 'failed', summary: 'Yes, I trust this folder', restart: { reason: 'setup_prompt' } })
  })

  test('fails the Step on a prompt Kitman cannot answer, neither holding the Harness nor starting again', () => {
    expect(
      agentStepRunOutcome(
        { status: 'failed', reason: 'harness_interactive_prompt', summary: 'Trust them?' },
        { sandbox: undefined, lacksLoginSecret: false }
      )
    ).toEqual({ status: 'failed', summary: 'Trust them?', harnessStarted: false })
  })

  test('starts the Step again when the Harness stopped in its error state', () => {
    expect(
      agentStepRunOutcome(
        { status: 'failed', reason: 'harness_error', summary: 'The Harness stopped in its error state.' },
        { sandbox: 'docker', lacksLoginSecret: false }
      )
    ).toEqual({
      status: 'failed',
      summary: 'The Harness stopped in its error state.',
      restart: { reason: 'harness_error' }
    })
  })

  test.each([['kitman_mcp_unreachable'], ['output_missing'], [undefined]])(
    'holds nothing for a failure with reason %s',
    reason => {
      expect(
        agentStepRunOutcome(
          {
            status: 'failed',
            summary: 'It failed.',
            ...(reason === undefined ? undefined : { reason })
          },
          { sandbox: 'docker', lacksLoginSecret: true }
        )
      ).toEqual({ status: 'failed', summary: 'It failed.' })
    }
  )
})

describe('deferredUnfetchedVerification', () => {
  test("gives the verification back as never started with git's message, bounded", () => {
    const message = `git failed: exit code 1: error: cannot lock ref 'refs/remotes/origin/main': ${'x'.repeat(600)}`

    expect(deferredUnfetchedVerification({ message })).toEqual({
      status: 'deferred',
      unstarted: true,
      crashed: { reason: message.slice(0, 500) }
    })
  })
})

describe('deferredStalledVerification', () => {
  test('gives the verification back unrun with the stalled check, its silence and the checks that finished', () => {
    const finished = [
      {
        revision: 'abc123',
        tree: 'tree-1',
        checks: [{ name: 'lint', command: 'bun run lint', status: 'passed' as const, durationMs: 12, outputTail: 'ok' }]
      }
    ]

    const stalled = new CheckStalled({ check: 'x'.repeat(600), after: Duration.minutes(10), finished })

    expect(deferredStalledVerification(stalled)).toEqual({
      status: 'deferred',
      crashed: {
        reason: stalled.message.slice(0, 500),
        failureClass: 'CheckStalled',
        stalled: { check: stalled.check, silentMs: 600_000, finished }
      }
    })
  })
})

describe('kitman similar', () => {
  const apiUrl = 'https://api.kitman.test'

  const loggedIn = Effect.gen(function* () {
    yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
    yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-1' })
  })

  it.effect('prints ranked references, lexical_only header with its reason, and --json output', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const calls: Array<{ readonly route: string; readonly body?: unknown }> = []

        const hybridPayload = {
          mode: 'hybrid',
          items: [
            {
              kind: 'decision',
              id: 'dec-1',
              title: 'Use RRF at k = 60',
              owner: { kind: 'workspace' },
              link: '/knowledge?tab=decisions#decision-dec-1',
              matchedBy: 'vector',
              rank: 2
            },
            {
              kind: 'task',
              id: 'task-uuid-42',
              title: 'Retry failed sandbox boots',
              owner: { kind: 'team', teamId: 'team-plat' },
              link: '/work/tasks/KIT-42',
              matchedBy: 'both',
              rank: 1
            }
          ],
          pageInfo: { limit: 10, hasNextPage: false }
        }

        const lexicalPayload = {
          mode: 'lexical_only',
          lexicalReason: 'no_runner',
          items: [
            {
              kind: 'memory',
              id: 'mem-7',
              title: 'Prefer bounded timeouts on Runner RPCs',
              owner: { kind: 'team', teamId: 'team-plat' },
              link: '/knowledge?tab=memory#memory-mem-7',
              matchedBy: 'lexical',
              rank: 1
            }
          ],
          pageInfo: { limit: 5, hasNextPage: false }
        }

        const fetch = fakeFetch((url, init) => {
          const parsed = new URL(url)
          const route = `${init?.method ?? 'GET'} ${parsed.pathname}`
          const body = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined
          calls.push({ route, ...(body === undefined ? undefined : { body }) })

          if (route === 'GET /v1/workspaces/ws-1/teams') {
            return Response.json({ items: [{ id: 'team-plat', key: 'PLAT', name: 'Platform' }] })
          }

          if (route === 'POST /v1/workspaces/ws-1/similar') {
            const payload = Schema.decodeUnknownOption(SimilarInput)(body)

            return Response.json(Option.isSome(payload) && 'text' in payload.value.to ? lexicalPayload : hybridPayload)
          }

          return Response.json({ error: { message: `Unexpected ${route}` } }, { status: 404 })
        })

        yield* runEffect(['similar', 'decision:dec-9', '--kinds', 'task,decision', '--limit', '10']).pipe(
          withFetch(fetch)
        )
        const hybridOutput = yield* logged
        const lines = hybridOutput.split('\n')

        expect(lines[0]).toBe('1. [task] KIT-42  Retry failed sandbox boots')
        expect(lines[1]).toBe('   owner: team:team-plat   link: /work/tasks/KIT-42')
        expect(lines[2]).toBe('2. [decision] dec-1  Use RRF at k = 60')
        expect(lines[3]).toBe('   owner: workspace   link: /knowledge?tab=decisions#decision-dec-1')
        expect(hybridOutput).not.toContain('found by words only')

        yield* runEffect([
          'similar',
          '--text',
          'runner rpc timeout',
          '--team',
          'PLAT',
          '--kinds',
          'memory',
          '--limit',
          '5'
        ]).pipe(withFetch(fetch))
        const lexicalOutput = (yield* logged).slice(hybridOutput.length).trim()

        expect(lexicalOutput).toContain('found by words only')
        expect(lexicalOutput).toContain('no_runner')
        expect(lexicalOutput).toContain('1. [memory] mem-7  Prefer bounded timeouts on Runner RPCs')
        expect(lexicalOutput).toContain('owner: team:PLAT   link: /knowledge?tab=memory#memory-mem-7')

        yield* runEffect(['similar', '--text', 'runner rpc timeout', '--team', 'PLAT', '--limit', '5', '--json']).pipe(
          withFetch(fetch)
        )
        const jsonOutput = (yield* logged).slice(hybridOutput.length + lexicalOutput.length + 2).trim()

        expect(decodeJsonStringSync(jsonOutput)).toEqual(lexicalPayload)

        expect(calls).toEqual([
          {
            route: 'POST /v1/workspaces/ws-1/similar',
            body: {
              scope: 'workspace',
              to: { kind: 'decision', id: 'dec-9' },
              kinds: ['task', 'decision'],
              limit: 10
            }
          },
          { route: 'GET /v1/workspaces/ws-1/teams' },
          {
            route: 'POST /v1/workspaces/ws-1/similar',
            body: {
              scope: { teamId: 'team-plat' },
              to: { text: 'runner rpc timeout' },
              kinds: ['memory'],
              limit: 5
            }
          },
          { route: 'GET /v1/workspaces/ws-1/teams' },
          {
            route: 'POST /v1/workspaces/ws-1/similar',
            body: {
              scope: { teamId: 'team-plat' },
              to: { text: 'runner rpc timeout' },
              kinds: [...SimilarKinds],
              limit: 5
            }
          }
        ])
      })
    )
  )

  it.effect('resolves a Task key via scoped lookup and fails without calling similar() for an unknown key', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const calls: Array<{ readonly route: string; readonly body?: unknown }> = []

        const fetch = fakeFetch((url, init) => {
          const parsed = new URL(url)
          const route = `${init?.method ?? 'GET'} ${parsed.pathname}`
          const body = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined
          calls.push({ route, ...(body === undefined ? undefined : { body }) })

          if (route === 'GET /v1/workspaces/ws-1/tasks/KIT-42') {
            return Response.json({ id: 'task-uuid-42', key: 'KIT-42', workspaceId: 'ws-1', teamId: 'team-plat' })
          }

          if (route === 'GET /v1/workspaces/ws-1/tasks/NOPE-99') {
            return Response.json({ error: { message: 'Task not found' } }, { status: 404 })
          }

          if (route === 'POST /v1/workspaces/ws-1/similar') {
            return Response.json({
              mode: 'hybrid',
              items: [],
              pageInfo: { limit: 24, hasNextPage: false }
            })
          }

          return Response.json({ error: { message: `Unexpected ${route}` } }, { status: 404 })
        })

        yield* runEffect(['similar', 'kit-42']).pipe(withFetch(fetch))
        expect(yield* logged).toContain('No similar items found.')

        const exit = yield* Effect.exit(runEffect(['similar', 'NOPE-99']).pipe(withFetch(fetch)))
        expect(Exit.isFailure(exit)).toBe(true)
        expect(exit.toString()).toContain('Task not found')

        expect(calls).toEqual([
          { route: 'GET /v1/workspaces/ws-1/tasks/KIT-42' },
          {
            route: 'POST /v1/workspaces/ws-1/similar',
            body: {
              scope: 'workspace',
              to: { kind: 'task', id: 'task-uuid-42' },
              kinds: [...SimilarKinds]
            }
          },
          { route: 'GET /v1/workspaces/ws-1/tasks/NOPE-99' }
        ])
      })
    )
  )

  it.effect('lists exactly the SDK served kinds in --help', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['similar', '--help'])
        const help = yield* logged

        const FindSimilarKindsContract = Schema.Struct({
          properties: Schema.Struct({
            input: Schema.Struct({
              properties: Schema.Struct({
                kinds: Schema.Struct({
                  items: Schema.Struct({
                    enum: Schema.Array(Schema.String)
                  })
                })
              })
            })
          })
        })

        const expectedKinds = (yield* Schema.decodeUnknownEffect(FindSimilarKindsContract)(
          generatedOpenApiSchemas['findSimilar.input']
        )).properties.input.properties.kinds.items.enum

        const listed = /\(kinds: ([^)]+)\)/.exec(help)?.[1]?.split(', ')
        expect(listed).toEqual(expectedKinds)
      })
    )
  )
})
