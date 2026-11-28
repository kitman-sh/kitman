import * as BunServices from '@effect/platform-bun/BunServices'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { describe, expect, it, test } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import {
  AgentEnvironmentResolutionError,
  resolveAgentEnvironment,
  resolveAgentEnvironmentFromSources
} from './agent-environment'
import { AgentRuntimeConfigError, loadAgentRuntimeConfig, setDefaultAgentRuntimeProfile } from './config'

describe('Agent runtime config loading', () => {
  it.effect('defaults to opencode when user and project config are missing', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot

      expect(
        yield* loadAgentRuntimeConfig({
          userConfigPath: `${root}/missing-user.json`,
          projectConfigPath: `${root}/.kitman/missing-project.json`
        })
      ).toEqual({ profileId: 'opencode', source: 'default' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('prefers the project profile over the user default', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot
      yield* writeJson(`${root}/agent-runtime.json`, { defaultProfileId: 'opencode' })
      yield* writeJson(`${root}/project.json`, { activeProjectId: 'team-1', agentRuntime: { profileId: 'codex' } })

      expect(
        yield* loadAgentRuntimeConfig({
          userConfigPath: `${root}/agent-runtime.json`,
          projectConfigPath: `${root}/project.json`
        })
      ).toEqual({ profileId: 'codex', source: 'project' })

      yield* writeJson(`${root}/project.json`, { activeProjectId: 'team-1' })

      expect(
        yield* loadAgentRuntimeConfig({
          userConfigPath: `${root}/agent-runtime.json`,
          projectConfigPath: `${root}/project.json`
        })
      ).toEqual({ profileId: 'opencode', source: 'user' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails closed for invalid JSON and malformed profile ids', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tempRoot
      yield* fs.writeFileString(`${root}/bad-user.json`, '{')

      expect(
        yield* Effect.flip(
          loadAgentRuntimeConfig({ userConfigPath: `${root}/bad-user.json`, projectConfigPath: `${root}/none.json` })
        )
      ).toBeInstanceOf(AgentRuntimeConfigError)

      yield* writeJson(`${root}/project.json`, { agentRuntime: { profileId: '' } })

      expect(
        (yield* Effect.flip(
          loadAgentRuntimeConfig({ userConfigPath: `${root}/none.json`, projectConfigPath: `${root}/project.json` })
        )).message
      ).toBe('agentRuntime.profileId must be a non-empty string when provided')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('updates the default profile while preserving other user settings', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tempRoot
      const userConfigPath = `${root}/config/kitman/agent-runtime.json`
      yield* writeJson(userConfigPath, { defaultProfileId: 'codex', ui: { layout: 'split' } })

      yield* setDefaultAgentRuntimeProfile('opencode', userConfigPath)

      expect(decodeJsonStringSync(yield* fs.readFileString(userConfigPath))).toEqual({
        defaultProfileId: 'opencode',
        ui: { layout: 'split' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

const tempRoot = Effect.flatMap(FileSystem.FileSystem, fs =>
  fs.makeTempDirectoryScoped({ prefix: 'kitman-agent-runtime-' })
)

const writeJson = (file: string, value: JsonValue) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, encodeJsonStringSync(value))
  })

describe('AgentEnvironment resolution', () => {
  test('merges harness-specific fragments with source attribution', () => {
    const environment = resolveAgentEnvironment({
      harness: 'opencode',
      fragments: [
        {
          source: { kind: 'built_in', label: 'OpenCode defaults' },
          fragment: {
            mcpServers: [
              { name: 'kitman', policy: 'recommended', transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] } }
            ]
          }
        },
        {
          source: { kind: 'user_preferences', userId: 'user-1' },
          fragment: {
            skills: [
              {
                name: 'code-review',
                policy: 'recommended',
                source: { kind: 'skills_sh', slug: 'code-review', version: '1.0.0' }
              }
            ]
          }
        },
        {
          source: { kind: 'workspace_kit', kitId: 'kit-1', label: 'Workspace defaults' },
          fragment: {
            harnessSettings: [{ harness: 'opencode', key: 'model', policy: 'required', value: 'gpt-5.5' }],
            providerAuthRefs: [{ provider: 'openai', policy: 'required', kind: 'local_env', envName: 'OPENAI_API_KEY' }]
          }
        },
        {
          source: { kind: 'team_kit', kitId: 'kit-2', label: 'Project rules' },
          fragment: {
            skills: [{ name: 'project-skill', policy: 'required', source: { kind: 'kitman', skillId: 'skill-1' } }]
          }
        }
      ],
      availableProviderAuthRefs: [
        { provider: 'openai', policy: 'required', kind: 'local_env', envName: 'OPENAI_API_KEY' }
      ]
    })

    expect(environment.harness).toBe('opencode')
    expect(environment.mcpServers).toMatchObject([{ item: { name: 'kitman' }, source: { kind: 'built_in' } }])
    expect(environment.harnessSettings).toMatchObject([
      { item: { key: 'model', value: 'gpt-5.5' }, source: { kind: 'workspace_kit', kitId: 'kit-1' } }
    ])
    expect(environment.skills.map(item => item.source.kind)).toEqual(['user_preferences', 'team_kit'])
  })

  test('fails closed for conflicting required settings and missing secret references', () => {
    expect(() =>
      resolveAgentEnvironment({
        harness: 'opencode',
        fragments: [
          {
            source: { kind: 'workspace_kit', kitId: 'kit-1' },
            fragment: { harnessSettings: [{ harness: 'opencode', key: 'model', policy: 'required', value: 'gpt-5.5' }] }
          },
          {
            source: { kind: 'team_kit', kitId: 'kit-2' },
            fragment: { harnessSettings: [{ harness: 'opencode', key: 'model', policy: 'required', value: 'gpt-4.1' }] }
          }
        ]
      })
    ).toThrow(AgentEnvironmentResolutionError)

    expect(() =>
      resolveAgentEnvironment({
        harness: 'opencode',
        fragments: [
          {
            source: { kind: 'team_kit', kitId: 'kit-2' },
            fragment: {
              runnerSecretRefs: [
                { name: 'OPENAI_API_KEY', policy: 'required', source: { kind: 'env', envName: 'OPENAI_API_KEY' } }
              ]
            }
          }
        ],
        availableRunnerSecretRefs: []
      })
    ).toThrow('Missing required RunnerSecretRef')
  })

  test('applies project-bound sources and adds the user model preference', () => {
    const environment = resolveAgentEnvironmentFromSources({
      userId: 'user-1',
      userPreferences: {
        userId: 'user-1',
        defaultHarness: 'opencode',
        modelPreferences: [{ harness: 'opencode', profileRef: 'personal-fast', provider: 'openai', model: 'gpt-5.5' }]
      },
      teamContext: { workspaceId: 'workspace-1', teamId: 'team-1', teamIds: ['team-1'] },
      fragments: [
        {
          sourceKind: 'workspace_assignment',
          workspaceId: 'workspace-1',
          source: { kind: 'workspace_kit', kitId: 'kit-workspace' },
          fragment: {
            harnessSettings: [{ harness: 'opencode', key: 'theme', policy: 'recommended', value: 'spacious' }],
            permissions: [{ key: 'sandbox.network', policy: 'recommended', value: { allow: ['project_service'] } }]
          }
        },
        {
          sourceKind: 'team_default',
          workspaceId: 'workspace-1',
          teamId: 'team-1',
          source: { kind: 'team_default_kit', teamId: 'team-1', kitId: 'kit-team' },
          fragment: {
            skills: [{ name: 'team-skill', policy: 'recommended', source: { kind: 'kitman', name: 'team-skill' } }]
          }
        },
        {
          sourceKind: 'team_kit',
          workspaceId: 'workspace-1',
          teamId: 'team-1',
          source: { kind: 'team_kit', kitId: 'kit-project' },
          fragment: {
            skills: [{ name: 'project-skill', policy: 'required', source: { kind: 'kitman', name: 'project-skill' } }],
            permissions: [{ key: 'sandbox.network', policy: 'recommended', value: { allow: ['git_remote'] } }]
          }
        }
      ]
    })

    expect(environment.harnessSettings).toMatchObject([
      { item: { key: 'theme', value: 'spacious' }, source: { kind: 'workspace_kit', kitId: 'kit-workspace' } },
      {
        item: { key: 'modelProfile', value: { profileRef: 'personal-fast' } },
        source: { kind: 'user_preferences', userId: 'user-1' }
      }
    ])
    expect(environment.permissions).toMatchObject([
      { item: { key: 'sandbox.network' }, source: { kind: 'team_kit', kitId: 'kit-project' } }
    ])
    expect(environment.skills.map(skill => skill.source.kind)).toEqual(['team_default_kit', 'team_kit'])
  })
})
