import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { describe, expect, it } from '@effect/vitest'
import { writeAgentEnvironmentConfigFile } from './config-convergence'

describe('AgentEnvironment config convergence interface', () => {
  it.effect('preserves Pi user config and prunes previously managed MCP entries', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { join } = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-convergence-' })
      const settingsPath = join(root, '.pi/settings.json')
      const mcpPath = join(root, '.pi/mcp.json')
      yield* fs.makeDirectory(join(root, '.pi'), { recursive: true })
      yield* fs.makeDirectory(join(root, '.kitman'), { recursive: true })
      yield* fs.writeFileString(
        settingsPath,
        encodeJsonStringSync({
          theme: 'dark',
          packages: ['npm:user-package', { package: 'npm:resource-package', resources: ['docs'] }]
        })
      )
      yield* fs.writeFileString(
        mcpPath,
        encodeJsonStringSync({
          mcpServers: { oldManaged: { command: 'old' }, userOwned: { command: 'user' } },
          model: 'local'
        })
      )
      yield* fs.writeFileString(
        join(root, '.kitman/agent-environment.pi.manifest.json'),
        encodeJsonStringSync({ mcpServers: [{ item: { name: 'oldManaged' } }] })
      )

      yield* writeAgentEnvironmentConfigFile(settingsPath, encodeJsonStringSync({ packages: ['npm:pi-mcp-adapter'] }))
      yield* writeAgentEnvironmentConfigFile(
        mcpPath,
        encodeJsonStringSync({ mcpServers: { kitman: { command: 'kitman', args: ['mcp'] } } })
      )

      expect(decodeJsonStringSync(yield* fs.readFileString(settingsPath))).toEqual({
        theme: 'dark',
        packages: ['npm:user-package', { package: 'npm:resource-package', resources: ['docs'] }, 'npm:pi-mcp-adapter']
      })
      expect(decodeJsonStringSync(yield* fs.readFileString(mcpPath))).toEqual({
        model: 'local',
        mcpServers: { userOwned: { command: 'user' }, kitman: { command: 'kitman', args: ['mcp'] } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('prunes managed OpenCode and Codex entries while preserving user-owned config', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { join } = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-convergence-' })
      const openCodePath = join(root, 'opencode.json')
      const codexPath = join(root, '.codex/config.toml')
      yield* fs.makeDirectory(join(root, '.codex'), { recursive: true })
      yield* fs.makeDirectory(join(root, '.kitman'), { recursive: true })
      yield* fs.writeFileString(
        openCodePath,
        encodeJsonStringSync({
          mcp: { 'old-mcp': { type: 'local', command: ['old'] } },
          plugin: ['stale-plugin@1.0.0', 'keep-me@1.0.0']
        })
      )
      yield* fs.writeFileString(
        join(root, '.kitman/agent-environment.opencode.manifest.json'),
        encodeJsonStringSync({
          mcpServers: [{ item: { name: 'old-mcp' } }],
          plugins: [{ item: { name: 'stale', sources: [{ kind: 'package', packageName: 'stale-plugin' }] } }]
        })
      )
      yield* fs.writeFileString(
        codexPath,
        '[mcp_servers.old-mcp]\ncommand = "old"\n\n[mcp_servers.old-mcp.env]\nOLD = "remove"\n\n[[skills.config]]\npath = "/managed/old"\nenabled = true\n\n[[skills.config]]\npath = "/user/owned"\nenabled = true\n'
      )
      yield* fs.writeFileString(
        join(root, '.kitman/agent-environment.codex.manifest.json'),
        encodeJsonStringSync({
          mcpServers: [{ item: { name: 'old-mcp' } }],
          materializedSkills: [{ skillPath: '/managed/old' }]
        })
      )

      yield* writeAgentEnvironmentConfigFile(
        openCodePath,
        encodeJsonStringSync({ mcp: { kitman: { type: 'local', command: ['kitman', 'mcp'] } }, plugin: [] })
      )
      yield* writeAgentEnvironmentConfigFile(
        codexPath,
        '[mcp_servers.kitman]\ncommand = "kitman"\n\n[[skills.config]]\npath = "/managed/new"\nenabled = true\n'
      )

      const openCode = yield* fs.readFileString(openCodePath)
      const codex = yield* fs.readFileString(codexPath)
      expect(openCode).not.toContain('stale-plugin')
      expect(openCode).not.toContain('old-mcp')
      expect(openCode).toContain('keep-me@1.0.0')
      expect(openCode).toContain('kitman')
      expect(codex).not.toContain('old-mcp')
      expect(codex).not.toContain('/managed/old')
      expect(codex).toContain('/user/owned')
      expect(codex).toContain('/managed/new')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('prunes the OpenCode and Pi packages a manifest recorded with a single plugin source', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { join } = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-convergence-' })
      const openCodePath = join(root, 'opencode.json')
      const piPath = join(root, '.pi/settings.json')
      const plugins = [{ item: { name: 'stale', source: { kind: 'package', packageName: 'stale-plugin' } } }]
      yield* fs.makeDirectory(join(root, '.pi'), { recursive: true })
      yield* fs.makeDirectory(join(root, '.kitman'), { recursive: true })
      yield* fs.writeFileString(openCodePath, encodeJsonStringSync({ plugin: ['stale-plugin@1.0.0', 'keep-me@1.0.0'] }))
      yield* fs.writeFileString(piPath, encodeJsonStringSync({ packages: ['npm:stale-plugin@1.0.0', 'npm:keep-me'] }))

      for (const harness of ['opencode', 'pi'])
        yield* fs.writeFileString(
          join(root, `.kitman/agent-environment.${harness}.manifest.json`),
          encodeJsonStringSync({ plugins })
        )

      yield* writeAgentEnvironmentConfigFile(openCodePath, encodeJsonStringSync({ plugin: [] }))
      yield* writeAgentEnvironmentConfigFile(piPath, encodeJsonStringSync({}))

      expect(decodeJsonStringSync(yield* fs.readFileString(openCodePath))).toMatchObject({ plugin: ['keep-me@1.0.0'] })
      expect(decodeJsonStringSync(yield* fs.readFileString(piPath))).toEqual({ packages: ['npm:keep-me'] })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
