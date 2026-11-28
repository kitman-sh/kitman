import { decodeJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Effect from 'effect/Effect'
import { resolveSyncKit, type AgentEnvironment, type AgentHarnessId } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import { fakeSourceResolver } from './source-resolver.test-support'
import {
  AgentEnvironmentConfigSyncError,
  applyAgentEnvironmentConfigSync,
  type AgentEnvironmentConfigSyncPlan,
  previewAgentEnvironmentConfigSync
} from './config-writer'

describe('AgentEnvironment config writers', () => {
  it.effect('previews OpenCode native MCP, plugin, skill, and manifest writes', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('opencode', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              },
              source: { kind: 'built_in', label: 'Kitman MCP' }
            },
            {
              item: {
                name: 'kitman-hosted',
                policy: 'recommended',
                transport: { kind: 'streamable_http', url: 'https://api.kitman.test/v1/mcp' }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ],
          skills: [
            {
              item: {
                name: 'code-review',
                policy: 'required',
                source: { kind: 'kitman', name: 'code-review', contentMarkdown: 'Review code for regressions.' }
              },
              source: { kind: 'team_kit', kitId: 'kit-2' }
            }
          ],
          plugins: [
            {
              item: {
                name: 'session-logger',
                policy: 'recommended',
                sources: [{ kind: 'package', packageName: 'opencode-session-logger', version: '1.0.0' }]
              },
              source: { kind: 'user_preferences', userId: 'user-1' }
            }
          ],
          harnessSettings: [
            {
              item: { harness: 'opencode', key: 'model', policy: 'recommended', value: 'gpt-5.5' },
              source: { kind: 'user_preferences', userId: 'user-1' }
            }
          ],
          providerAuthRefs: [
            {
              item: { provider: 'openai', policy: 'recommended', kind: 'local_env', envName: 'OPENAI_API_KEY' },
              source: { kind: 'workspace_kit', kitId: 'kit-6' }
            }
          ],
          runnerSecretRefs: [
            {
              item: { name: 'OPENAI_API_KEY', policy: 'required', source: { kind: 'env', envName: 'OPENAI_API_KEY' } },
              source: { kind: 'workspace_kit', kitId: 'kit-6' }
            }
          ],
          permissions: [
            {
              item: { key: 'sandbox.network', policy: 'required', value: { allow: ['project_service'] } },
              source: { kind: 'team_kit', kitId: 'kit-3' }
            }
          ],
          hooks: [
            {
              item: { name: 'status', event: 'status', policy: 'recommended', command: 'kitman', args: ['status'] },
              source: { kind: 'workspace_kit', kitId: 'kit-4' }
            }
          ],
          runtimeConstraints: [
            {
              item: { key: 'agent.runConcurrency', policy: 'required', value: { maxConcurrent: 3 } },
              source: { kind: 'workspace_kit', kitId: 'kit-3' }
            }
          ],
          sandboxPolicyRequirements: [
            {
              item: { key: 'filesystem.cache', policy: 'recommended', value: { writablePaths: ['/tmp/agent-cache'] } },
              source: { kind: 'workspace_kit', kitId: 'kit-5' }
            }
          ]
        })
      })

      expect(plan.warnings).toEqual([])
      expect(plan.operations.map(operation => operation.path)).toEqual([
        'opencode.json',
        '.agents/skills/code-review/SKILL.md',
        '.kitman/agent-environment.opencode.manifest.json'
      ])
      expect(decodeJsonStringSync(writeContent(plan, 'opencode.json'))).toMatchObject({
        $schema: 'https://opencode.ai/config.json',
        model: 'gpt-5.5',
        mcp: {
          kitman: { type: 'local', command: ['kitman', 'mcp'], enabled: true },
          'kitman-hosted': { type: 'remote', url: 'https://api.kitman.test/v1/mcp', enabled: true }
        },
        plugin: ['opencode-session-logger@1.0.0']
      })
      expect(writeContent(plan, '.agents/skills/code-review/SKILL.md')).toContain('Review code for regressions.')
      expect(
        decodeJsonStringSync(writeContent(plan, '.kitman/agent-environment.opencode.manifest.json'))
      ).toMatchObject({
        harness: 'opencode',
        providerAuthRefs: [{ item: { provider: 'openai', kind: 'local_env', envName: 'OPENAI_API_KEY' } }],
        runnerSecretRefs: [{ item: { name: 'OPENAI_API_KEY', source: { kind: 'env', envName: 'OPENAI_API_KEY' } } }]
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('renders Codex MCP config.toml, project instructions, and native skill path', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('codex', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              },
              source: { kind: 'built_in' }
            },
            {
              item: {
                name: 'hosted-kitman',
                policy: 'recommended',
                transport: {
                  kind: 'streamable_http',
                  url: 'https://api.kitman.test/v1/mcp',
                  headers: { Authorization: 'Bearer {env:KITMAN_MCP_TOKEN}' }
                }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ],
          skills: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                source: { kind: 'kitman', name: 'kitman', contentMarkdown: 'Use Kitman Tasks and SessionUpdates.' }
              },
              source: { kind: 'team_kit', kitId: 'kit-2' }
            }
          ],
          permissions: [
            {
              item: { key: 'sandbox.network', policy: 'recommended', value: { allow: ['project_service'] } },
              source: { kind: 'workspace_kit', kitId: 'kit-3' }
            }
          ],
          providerAuthRefs: [
            {
              item: { provider: 'openai', policy: 'recommended', kind: 'existing_harness_login', accountHint: 'work' },
              source: { kind: 'user_preferences', userId: 'user-1' }
            },
            {
              item: { provider: 'anthropic', policy: 'required', kind: 'local_env', envName: 'ANTHROPIC_API_KEY' },
              source: { kind: 'user_preferences', userId: 'user-1' }
            }
          ],
          runnerSecretRefs: [
            {
              item: { name: 'GITHUB_TOKEN', policy: 'required', source: { kind: 'env', envName: 'GITHUB_TOKEN' } },
              source: { kind: 'team_kit', kitId: 'kit-7' }
            }
          ],
          hooks: [
            {
              item: { name: 'status', event: 'status', policy: 'recommended', command: 'kitman', args: ['status'] },
              source: { kind: 'workspace_kit', kitId: 'kit-4' }
            }
          ],
          runtimeConstraints: [
            {
              item: { key: 'agent.runConcurrency', policy: 'required', value: { maxConcurrent: 3 } },
              source: { kind: 'workspace_kit', kitId: 'kit-5' }
            }
          ],
          sandboxPolicyRequirements: [
            {
              item: { key: 'filesystem.cache', policy: 'recommended', value: { writablePaths: ['/tmp/agent-cache'] } },
              source: { kind: 'workspace_kit', kitId: 'kit-6' }
            }
          ]
        })
      })

      const content = writeContent(plan, '.codex/config.toml')
      expect(content).toContain('[mcp_servers.kitman]')
      expect(content).toContain('command = "kitman"')
      expect(content).toContain('args = ["mcp", "--name", "OpenCode"]')
      expect(content).toContain('required = true')
      expect(content).toContain('[mcp_servers.hosted-kitman]')
      expect(content).toContain('url = "https://api.kitman.test/v1/mcp"')
      expect(content).toContain('bearer_token_env_var = "KITMAN_MCP_TOKEN"')
      expect(writeContent(plan, 'AGENTS.md')).toContain('openai: existing_harness_login (recommended)')
      expect(writeContent(plan, 'AGENTS.md')).toContain('anthropic: local_env (required)')
      expect(writeContent(plan, 'AGENTS.md')).toContain('GITHUB_TOKEN (required, env)')
      expect(writeContent(plan, 'AGENTS.md')).toContain('kitman (required, stdio)')
      expect(writeContent(plan, 'AGENTS.md')).toContain('kitman (required)')
      expect(writeContent(plan, 'AGENTS.md')).toContain('sandbox.network')
      expect(writeContent(plan, 'AGENTS.md')).toContain('status: status -> kitman status')
      expect(writeContent(plan, 'AGENTS.md')).toContain('agent.runConcurrency')
      expect(writeContent(plan, 'AGENTS.md')).toContain('filesystem.cache')
      expect(writeContent(plan, '.codex/skills/kitman/SKILL.md')).toContain('Use Kitman Tasks and SessionUpdates.')
      expect(decodeJsonStringSync(writeContent(plan, '.kitman/agent-environment.codex.manifest.json'))).toMatchObject({
        harness: 'codex',
        providerAuthRefs: [
          { item: { provider: 'openai', kind: 'existing_harness_login' } },
          { item: { provider: 'anthropic', kind: 'local_env', envName: 'ANTHROPIC_API_KEY' } }
        ],
        runnerSecretRefs: [{ item: { name: 'GITHUB_TOKEN', source: { kind: 'env', envName: 'GITHUB_TOKEN' } } }]
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('uses configured Kitman MCP credential name when rendering Codex Kitman stdio args', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        mcpCredentialName: 'custom-tool',
        environment: environment('codex', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              },
              source: { kind: 'built_in' }
            }
          ]
        })
      })

      expect(writeContent(plan, '.codex/config.toml')).toContain('args = ["mcp", "--name", "custom-tool"]')
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('leaves sections with nothing synced out of the Codex project instructions', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('codex', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              },
              source: { kind: 'built_in' }
            }
          ]
        })
      })

      const content = writeContent(plan, 'AGENTS.md')
      expect(content).toContain('## MCP Servers\n\n- kitman (required, stdio)')
      expect(content).not.toContain('## Skills')
      expect(content).not.toContain('None.')
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('renders Codex Kitman MCP paths as absolute paths without duplicating materialized skills', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        rootDir: '/workspace/kitman',
        environment: environment('codex', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'bun', args: ['apps/cli/src/index.ts', 'mcp'] }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        }),
        materializedSkills: [
          {
            name: 'kitman-loop',
            key: 'local_path:packages/skill/kitman-loop:kitman-loop',
            harness: 'codex',
            source: { kind: 'local_path', path: 'packages/skill/kitman-loop' },
            skillPath: 'packages/skill/kitman-loop',
            managed: true
          }
        ]
      })

      const content = writeContent(plan, '/workspace/kitman/.codex/config.toml')
      expect(content).toContain('args = ["/workspace/kitman/apps/cli/src/index.ts", "mcp", "--name", "OpenCode"]')
      expect(content).not.toContain('[[skills.config]]')
      expect(content).not.toContain('path = "/workspace/kitman/packages/skill/kitman-loop"')
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('does not render duplicate native Kitman skill files for materialized skills in any harness', () =>
    Effect.gen(function* () {
      const harnesses: AgentHarnessId[] = ['opencode', 'claude-code', 'codex', 'pi']

      for (const harness of harnesses) {
        const plan = yield* previewAgentEnvironmentConfigSync({
          rootDir: '/workspace/kitman',
          environment: environment(harness, {
            skills: [
              {
                item: {
                  name: 'kitman',
                  policy: 'required',
                  source: { kind: 'kitman', contentMarkdown: 'Use Kitman Cloud.' }
                },
                source: { kind: 'workspace_kit', kitId: 'kit-1' }
              }
            ]
          }),
          materializedSkills: [
            {
              name: 'kitman',
              key: 'kitman:kitman:kitman',
              harness,
              source: { kind: 'kitman', contentMarkdown: 'Use Kitman Cloud.' },
              skillPath: '/workspace/kitman/.kitman/agent-environment/skills/kitman/kitman',
              managed: true
            }
          ]
        })

        expect(
          plan.operations.some(
            operation => operation.kind === 'write_file' && operation.path.endsWith('/kitman/SKILL.md')
          )
        ).toBe(false)
      }
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('renders Kitman CLI MCP paths as absolute paths for local harness configs', () =>
    Effect.gen(function* () {
      const mcpServers: AgentEnvironment['mcpServers'] = [
        {
          item: {
            name: 'kitman',
            policy: 'required',
            transport: { kind: 'stdio', command: 'bun', args: ['apps/cli/src/index.ts', 'mcp'] }
          },
          source: { kind: 'workspace_kit', kitId: 'kit-1' }
        }
      ]

      const opencodePlan = yield* previewAgentEnvironmentConfigSync({
        rootDir: '/workspace/kitman',
        environment: environment('opencode', { mcpServers })
      })

      const claudePlan = yield* previewAgentEnvironmentConfigSync({
        rootDir: '/workspace/kitman',
        environment: environment('claude-code', { mcpServers })
      })

      const piPlan = yield* previewAgentEnvironmentConfigSync({
        rootDir: '/workspace/kitman',
        environment: environment('pi', { mcpServers })
      })

      expect(decodeJsonStringSync(writeContent(opencodePlan, '/workspace/kitman/opencode.json'))).toMatchObject({
        mcp: { kitman: { command: ['bun', '/workspace/kitman/apps/cli/src/index.ts', 'mcp'] } }
      })
      expect(decodeJsonStringSync(writeContent(claudePlan, '/workspace/kitman/.mcp.json'))).toMatchObject({
        mcpServers: { kitman: { args: ['/workspace/kitman/apps/cli/src/index.ts', 'mcp'] } }
      })
      expect(decodeJsonStringSync(writeContent(piPlan, '/workspace/kitman/.pi/mcp.json'))).toMatchObject({
        mcpServers: { kitman: { args: ['/workspace/kitman/apps/cli/src/index.ts', 'mcp', '--name', 'Pi'] } }
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('renders Codex user-scope config to global harness paths', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        rootDir: '/home/user',
        scope: 'user',
        environment: environment('codex', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              },
              source: { kind: 'built_in' }
            }
          ],
          skills: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                source: { kind: 'kitman', contentMarkdown: 'Use Kitman Cloud.' }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ],
          permissions: [
            {
              item: { key: 'sandbox.filesystem.worktree', policy: 'required', value: { access: 'read_write' } },
              source: { kind: 'workspace_kit', kitId: 'kit-2' }
            }
          ]
        })
      })

      expect(plan.operations.map(operation => operation.path)).toEqual([
        '/home/user/.codex/AGENTS.md',
        '/home/user/.codex/config.toml',
        '/home/user/.codex/skills/kitman/SKILL.md',
        '/home/user/.kitman/agent-environment.codex.manifest.json'
      ])
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('fails closed for unsupported required settings and warns for recommended ones', () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          previewAgentEnvironmentConfigSync({
            environment: environment('codex', {
              plugins: [
                {
                  item: {
                    name: 'must-have',
                    policy: 'required',
                    sources: [{ kind: 'package', packageName: 'codex-required-plugin' }]
                  },
                  source: { kind: 'workspace_kit', kitId: 'kit-1' }
                }
              ]
            })
          })
        )
      ).toBeInstanceOf(AgentEnvironmentConfigSyncError)

      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('codex', {
          plugins: [
            {
              item: {
                name: 'nice-to-have',
                policy: 'recommended',
                sources: [{ kind: 'package', packageName: 'codex-recommended-plugin' }]
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        })
      })

      expect(plan.warnings.map(warning => warning.message)).toContain(
        'Skipping recommended plugin nice-to-have for codex because this writer has no source-verified plugin installer for package sources.'
      )
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('leaves skills_sh rendering to the materialization planner', () =>
    Effect.gen(function* () {
      const requiredPlan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('opencode', {
          skills: [
            {
              item: {
                name: 'legacy-skill',
                policy: 'required',
                source: { kind: 'skills_sh', slug: 'team/legacy-skill', version: '1.0.0' }
              },
              source: { kind: 'team_kit', kitId: 'kit-legacy' }
            }
          ]
        })
      })

      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('opencode', {
          skills: [
            {
              item: {
                name: 'recommended-skill',
                policy: 'recommended',
                source: { kind: 'skills_sh', slug: 'team/recommended-skill' }
              },
              source: { kind: 'user_preferences', userId: 'user-1' }
            }
          ]
        })
      })

      expect(requiredPlan.warnings).toEqual([])
      expect(requiredPlan.operations.map(operation => operation.path)).toEqual([
        'opencode.json',
        '.kitman/agent-environment.opencode.manifest.json'
      ])
      expect(plan.warnings).toEqual([])
      expect(plan.operations.map(operation => operation.path)).toEqual([
        'opencode.json',
        '.kitman/agent-environment.opencode.manifest.json'
      ])
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('pins Sync Kit metadata in generated config intent without copying provider values', () =>
    Effect.gen(function* () {
      const syncKit = resolveSyncKit({
        defaultHarness: 'codex',
        activeKits: [
          {
            kit: { kitId: 'kit-sync', kitRef: 'kits/sync', version: '1.0.0', sha256: 'a'.repeat(64) },
            activation: { activationId: 'activation-sync', activationType: 'team_attachment' },
            gates: [
              {
                gate: 'build',
                explanation: 'Build harness contribution.',
                harness: { id: 'codex', policy: 'required' },
                model: { providerRef: 'openai', modelRef: 'gpt-5.5', policy: 'required' }
              }
            ]
          }
        ]
      })

      const plan = yield* previewAgentEnvironmentConfigSync({
        syncKit,
        environment: environment('codex', {
          providerAuthRefs: [
            {
              item: { provider: 'openai', policy: 'required', kind: 'local_env', envName: 'OPENAI_API_KEY' },
              source: { kind: 'workspace_kit', kitId: 'kit-sync' }
            }
          ]
        })
      })

      expect(plan.syncKitHash).toBe(syncKit.syncKitHash)
      expect(writeContent(plan, '.codex/config.toml')).toContain('model = "gpt-5.5"')
      const manifest = writeContent(plan, '.kitman/agent-environment.codex.manifest.json')
      expect(manifest).toContain(syncKit.syncKitHash)
      expect(manifest).toContain('OPENAI_API_KEY')
      expect(manifest).not.toContain('secret-value')
      expect(manifest).not.toContain('apiKey')
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('writes resolved model intent using each harness writer without provider values', () =>
    Effect.gen(function* () {
      const harnesses: readonly [AgentHarnessId, string][] = [
        ['opencode', 'opencode.json'],
        ['codex', '.codex/config.toml'],
        ['claude-code', '.claude/settings.json'],
        ['pi', '.pi/settings.json']
      ]

      for (const [harness, path] of harnesses) {
        const syncKit = resolveSyncKit({
          defaultHarness: harness,
          activeKits: [
            {
              kit: { kitId: 'kit-model', kitRef: 'kits/model', version: '1.0.0', sha256: 'e'.repeat(64) },
              gates: [
                {
                  gate: 'build',
                  harness: { id: harness, policy: 'required' },
                  model: { providerRef: 'openai', modelRef: 'gpt-5.5', policy: 'required' }
                }
              ]
            }
          ]
        })

        const plan = yield* previewAgentEnvironmentConfigSync({ syncKit, environment: environment(harness) })

        expect(writeContent(plan, path)).toContain('gpt-5.5')
      }
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('fails closed before writing config for a blocked Sync Kit', () =>
    Effect.gen(function* () {
      const syncKit = resolveSyncKit({
        activeKits: [
          {
            kit: { kitId: 'kit-sync', kitRef: 'kits/sync' },
            gates: []
          }
        ]
      })

      expect(
        yield* Effect.flip(previewAgentEnvironmentConfigSync({ syncKit, environment: environment('codex') }))
      ).toMatchObject({ message: expect.stringContaining('Sync Kit') })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('rejects relative config write paths that escape the selected root', () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          previewAgentEnvironmentConfigSync({ rootDir: '../outside', environment: environment('opencode') })
        )
      ).toMatchObject({ message: expect.stringContaining('unsafe relative write path') })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('fails closed when a resolved Sync Kit hash is stale', () =>
    Effect.gen(function* () {
      const syncKit = resolveSyncKit({
        activeKits: [
          {
            kit: { kitId: 'kit-model', kitRef: 'kits/model', version: '1.0.0', sha256: 'f'.repeat(64) },
            gates: [{ gate: 'build', model: { providerRef: 'openai', modelRef: 'gpt-5.5', policy: 'required' } }]
          }
        ]
      })

      expect(
        yield* Effect.flip(
          previewAgentEnvironmentConfigSync({
            syncKit: { ...syncKit, syncKitHash: '0'.repeat(64) },
            environment: environment('codex')
          })
        )
      ).toMatchObject({ message: expect.stringContaining('hash does not match') })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('applies previewed file writes under the selected root', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-writer-' })
      const plan = yield* previewAgentEnvironmentConfigSync({ rootDir, environment: environment('opencode') })

      yield* applyAgentEnvironmentConfigSync(plan)

      expect(yield* fs.exists(`${rootDir}/opencode.json`)).toBe(true)
      expect(yield* fs.exists(`${rootDir}/.kitman/agent-environment.opencode.manifest.json`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('renders Pi MCP adapter settings, server config, skill paths, and manifest', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        mcpCredentialName: 'Opencode',
        environment: environment('pi', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: {
                  kind: 'stdio',
                  command: 'kitman',
                  args: ['mcp'],
                  env: { KITMAN_API_URL: '{env:KITMAN_API_URL}' }
                }
              },
              source: { kind: 'built_in' }
            },
            {
              item: {
                name: 'custom-kitman',
                policy: 'recommended',
                transport: { kind: 'stdio', command: 'custom-kitman', args: ['serve'] }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            },
            {
              item: {
                name: 'hosted-kitman',
                policy: 'recommended',
                transport: {
                  kind: 'streamable_http',
                  url: 'https://api.kitman.test/v1/mcp',
                  headers: { Authorization: 'Bearer {env:KITMAN_MCP_TOKEN}', 'X-Team': '{env:KITMAN_TEAM}' }
                }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ],
          skills: [
            {
              item: {
                name: 'pi-workflow',
                policy: 'required',
                source: { kind: 'kitman', contentMarkdown: 'Use Pi package conventions.' }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        })
      })

      expect(plan.warnings).toEqual([])
      expect(plan.operations.map(operation => operation.path)).toEqual([
        '.pi/settings.json',
        '.pi/mcp.json',
        '.pi/skills/pi-workflow/SKILL.md',
        '.kitman/agent-environment.pi.manifest.json'
      ])
      expect(decodeJsonStringSync(writeContent(plan, '.pi/settings.json'))).toEqual({
        packages: ['npm:pi-mcp-adapter']
      })
      expect(decodeJsonStringSync(writeContent(plan, '.pi/mcp.json'))).toEqual({
        mcpServers: {
          kitman: {
            command: 'kitman',
            args: ['mcp', '--name', 'Opencode'],
            env: { KITMAN_API_URL: '${KITMAN_API_URL}' }
          },
          'custom-kitman': { command: 'custom-kitman', args: ['serve'] },
          'hosted-kitman': {
            url: 'https://api.kitman.test/v1/mcp',
            headers: { Authorization: 'Bearer ${KITMAN_MCP_TOKEN}', 'X-Team': '${KITMAN_TEAM}' }
          }
        }
      })
      expect(writeContent(plan, '.pi/skills/pi-workflow/SKILL.md')).toContain('Use Pi package conventions.')
      expect(decodeJsonStringSync(writeContent(plan, '.kitman/agent-environment.pi.manifest.json'))).toMatchObject({
        harness: 'pi',
        mcpServers: [
          { item: { name: 'kitman', transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] } } },
          { item: { name: 'custom-kitman', transport: { kind: 'stdio', command: 'custom-kitman', args: ['serve'] } } },
          {
            item: {
              name: 'hosted-kitman',
              transport: { kind: 'streamable_http', url: 'https://api.kitman.test/v1/mcp' }
            }
          }
        ]
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('does not inject Kitman CLI flags into a custom Pi server named kitman', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        mcpCredentialName: 'Pi',
        environment: environment('pi', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'custom-kitman', args: ['serve'] }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        })
      })

      expect(decodeJsonStringSync(writeContent(plan, '.pi/mcp.json'))).toMatchObject({
        mcpServers: {
          kitman: {
            command: 'custom-kitman',
            args: ['serve']
          }
        }
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('renders empty Pi MCP config and settings so stale managed servers and packages can be pruned', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('pi', {
          skills: [
            {
              item: { name: 'pi-workflow', policy: 'required', source: { kind: 'kitman', contentMarkdown: 'Use Pi.' } },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        })
      })

      expect(decodeJsonStringSync(writeContent(plan, '.pi/mcp.json'))).toEqual({ mcpServers: {} })
      expect(decodeJsonStringSync(writeContent(plan, '.pi/settings.json'))).toEqual({})
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('installs Pi package plugins', () =>
    Effect.gen(function* () {
      const plan = yield* previewAgentEnvironmentConfigSync({
        environment: environment('pi', {
          plugins: [
            {
              item: {
                name: 'ponytail',
                policy: 'required',
                sources: [{ kind: 'package', packageName: '@dietrichgebert/ponytail', version: '4.9.0' }]
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        })
      })

      expect(decodeJsonStringSync(writeContent(plan, '.pi/settings.json'))).toEqual({
        packages: ['npm:@dietrichgebert/ponytail@4.9.0']
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('OpenCode and Pi install the first package source a plugin lists', () =>
    Effect.gen(function* () {
      const packageThenGit = plugin('required', [
        { kind: 'package', packageName: '@dietrichgebert/ponytail', version: '4.9.0' },
        { kind: 'git', url: 'https://github.com/DietrichGebert/ponytail.git', ref: 'abc123' }
      ])

      const urlThenPackages = plugin('required', [
        { kind: 'url', url: 'https://plugins.example/ponytail.tgz', sha256: 'a'.repeat(64) },
        { kind: 'package', packageName: 'ponytail-second', version: '2.0.0' },
        { kind: 'package', packageName: 'ponytail-third' }
      ])

      for (const [plugins, opencode, pi] of [
        [packageThenGit, '@dietrichgebert/ponytail@4.9.0', 'npm:@dietrichgebert/ponytail@4.9.0'],
        [urlThenPackages, 'ponytail-second@2.0.0', 'npm:ponytail-second@2.0.0']
      ] as const) {
        const opencodePlan = yield* previewAgentEnvironmentConfigSync({
          environment: environment('opencode', { plugins })
        })

        const piPlan = yield* previewAgentEnvironmentConfigSync({ environment: environment('pi', { plugins }) })

        expect(decodeJsonStringSync(writeContent(opencodePlan, 'opencode.json'))).toMatchObject({ plugin: [opencode] })
        expect(decodeJsonStringSync(writeContent(piPlan, '.pi/settings.json'))).toEqual({ packages: [pi] })
      }
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('OpenCode and Pi render an unversioned package plugin at its latest version, following new releases', () =>
    Effect.gen(function* () {
      const latest = { '@dietrichgebert/ponytail': '5.3.2' }
      const plugins = plugin('required', [{ kind: 'package', packageName: '@dietrichgebert/ponytail' }])

      const rendered = Effect.gen(function* () {
        const opencode = yield* previewAgentEnvironmentConfigSync({ environment: environment('opencode', { plugins }) })
        const pi = yield* previewAgentEnvironmentConfigSync({ environment: environment('pi', { plugins }) })

        return [
          decodeJsonStringSync(writeContent(opencode, 'opencode.json')),
          decodeJsonStringSync(writeContent(pi, '.pi/settings.json'))
        ]
      }).pipe(fakeSourceResolver({}, latest).provide)

      expect(yield* rendered).toEqual([
        expect.objectContaining({ plugin: ['@dietrichgebert/ponytail@5.3.2'] }),
        { packages: ['npm:@dietrichgebert/ponytail@5.3.2'] }
      ])

      latest['@dietrichgebert/ponytail'] = '5.4.0'

      expect(yield* rendered).toEqual([
        expect.objectContaining({ plugin: ['@dietrichgebert/ponytail@5.4.0'] }),
        { packages: ['npm:@dietrichgebert/ponytail@5.4.0'] }
      ])

      const noInstall = yield* previewAgentEnvironmentConfigSync({
        noInstall: true,
        environment: environment('pi', { plugins })
      }).pipe(fakeSourceResolver({}).provide)

      expect(decodeJsonStringSync(writeContent(noInstall, '.pi/settings.json'))).toEqual({
        packages: ['npm:@dietrichgebert/ponytail']
      })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('OpenCode and Pi render a pinned package plugin at its latest version when the user chose it', () =>
    Effect.gen(function* () {
      const plugins = plugin('required', [
        { kind: 'package', packageName: '@dietrichgebert/ponytail', version: '4.9.0' }
      ])

      const packages = (versions: 'declared' | 'latest') =>
        previewAgentEnvironmentConfigSync({ versions, environment: environment('pi', { plugins }) }).pipe(
          Effect.map(plan => decodeJsonStringSync(writeContent(plan, '.pi/settings.json'))),
          fakeSourceResolver({}, { '@dietrichgebert/ponytail': '5.3.2' }).provide
        )

      expect(yield* packages('latest')).toEqual({ packages: ['npm:@dietrichgebert/ponytail@5.3.2'] })
      expect(yield* packages('declared')).toEqual({ packages: ['npm:@dietrichgebert/ponytail@4.9.0'] })
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('OpenCode and Pi fail a required package plugin whose latest version cannot be resolved', () =>
    Effect.gen(function* () {
      const message =
        'Kitman could not resolve plugin ponytail from npm package ponytail-gone: nothing published for ponytail-gone'

      for (const harness of ['opencode', 'pi'] as const) {
        const preview = (policy: 'required' | 'recommended') =>
          previewAgentEnvironmentConfigSync({
            environment: environment(harness, {
              plugins: plugin(policy, [{ kind: 'package', packageName: 'ponytail-gone' }])
            })
          }).pipe(fakeSourceResolver({}).provide)

        expect((yield* Effect.flip(preview('required'))).message).toContain(message)
        expect((yield* preview('recommended')).warnings).toContainEqual(expect.objectContaining({ message }))
      }
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect('fails OpenCode and Pi sync for a required plugin with no package source', () =>
    Effect.gen(function* () {
      const plugins = plugin('required', [
        { kind: 'git', url: 'https://github.com/DietrichGebert/ponytail.git', ref: 'abc123' }
      ])

      for (const harness of ['opencode', 'pi'] as const) {
        expect(
          yield* Effect.flip(previewAgentEnvironmentConfigSync({ environment: environment(harness, { plugins }) }))
        ).toBeInstanceOf(AgentEnvironmentConfigSyncError)
      }
    }).pipe(Effect.provide(Path.layer))
  )

  it.effect(
    'Claude Code reports a plugin unsupported, naming its source kinds, and Codex says git plugins need user scope',
    () =>
      Effect.gen(function* () {
        const plugins = plugin('recommended', [
          { kind: 'package', packageName: '@dietrichgebert/ponytail', version: '4.9.0' },
          { kind: 'git', url: 'https://github.com/DietrichGebert/ponytail.git', ref: 'abc123' }
        ])

        const warnings = (harness: 'claude-code' | 'codex') =>
          previewAgentEnvironmentConfigSync({ environment: environment(harness, { plugins }) }).pipe(
            Effect.map(plan => plan.warnings.map(warning => warning.message))
          )

        expect(yield* warnings('claude-code')).toContain(
          'Skipping recommended plugin ponytail for claude-code because this writer has no source-verified plugin installer for package or git sources.'
        )
        expect(yield* warnings('codex')).toContain(
          'Skipping recommended plugin ponytail for codex because Codex git plugins install only at user scope.'
        )
      }).pipe(Effect.provide(Path.layer))
  )

  it.effect('renders Pi user-scope MCP config to Pi agent paths and fails closed for unsafe values', () =>
    Effect.gen(function* () {
      const userPlan = yield* previewAgentEnvironmentConfigSync({
        rootDir: '/home/user',
        scope: 'user',
        mcpCredentialName: 'Opencode',
        environment: environment('pi', {
          mcpServers: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
              },
              source: { kind: 'built_in' }
            }
          ],
          skills: [
            {
              item: {
                name: 'kitman',
                policy: 'required',
                source: { kind: 'kitman', contentMarkdown: 'Use Kitman Cloud.' }
              },
              source: { kind: 'workspace_kit', kitId: 'kit-1' }
            }
          ]
        })
      })

      expect(userPlan.operations.map(operation => operation.path)).toEqual([
        '/home/user/.pi/agent/settings.json',
        '/home/user/.pi/agent/mcp.json',
        '/home/user/.pi/agent/skills/kitman/SKILL.md',
        '/home/user/.kitman/agent-environment.pi.manifest.json'
      ])
      expect(decodeJsonStringSync(writeContent(userPlan, '/home/user/.pi/agent/mcp.json'))).toMatchObject({
        mcpServers: {
          kitman: {
            command: '/home/user/.local/bin/kitman',
            args: ['mcp', '--name', 'Opencode']
          }
        }
      })
      expect(writeContent(userPlan, '/home/user/.pi/agent/skills/kitman/SKILL.md')).toContain('Use Kitman Cloud.')

      expect(
        yield* Effect.flip(
          previewAgentEnvironmentConfigSync({
            environment: environment('pi', {
              mcpServers: [
                {
                  item: {
                    name: 'required-tool',
                    policy: 'required',
                    transport: { kind: 'stdio', command: 'tool', env: { TOKEN: 'literal-secret' } }
                  },
                  source: { kind: 'workspace_kit', kitId: 'kit-1' }
                }
              ]
            })
          })
        )
      ).toMatchObject({ message: expect.stringContaining('environment TOKEN') })
    }).pipe(Effect.provide(Path.layer))
  )
})

function environment(harness: AgentHarnessId, overrides: Partial<AgentEnvironment> = {}): AgentEnvironment {
  return {
    harness,
    skills: [],
    plugins: [],
    mcpServers: [],
    harnessSettings: [],
    providerAuthRefs: [],
    runnerSecretRefs: [],
    permissions: [],
    hooks: [],
    runtimeConstraints: [],
    sandboxPolicyRequirements: [],
    warnings: [],
    ...overrides
  }
}

function plugin(
  policy: AgentEnvironment['plugins'][number]['item']['policy'],
  sources: AgentEnvironment['plugins'][number]['item']['sources']
): AgentEnvironment['plugins'] {
  return [{ item: { name: 'ponytail', policy, sources }, source: { kind: 'workspace_kit', kitId: 'kit-1' } }]
}

function writeContent(plan: AgentEnvironmentConfigSyncPlan, path: string) {
  const operation = plan.operations.find(candidate => candidate.path === path)

  if (!operation) throw new Error(`Missing write operation ${path}`)

  return operation.content
}
