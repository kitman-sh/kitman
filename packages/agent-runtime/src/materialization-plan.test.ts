import * as BunServices from '@effect/platform-bun/BunServices'
import type { AgentEnvironment, AgentHarnessId, AgentPluginRequirement } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as FileSystem from 'effect/FileSystem'
import * as Predicate from 'effect/Predicate'
import { ChildProcessSpawner } from 'effect/process'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import { CodexAppServer, CodexAppServerFailed, codexAppServer } from './codex-hook-trust'
import { CommandFailed, CommandRunner } from './command'
import { gitSkillRepository } from './git-skill-repository.test-support'
import { SourceResolver, withSourceResolutionCache } from './source-resolver'
import { fakeSourceResolver } from './source-resolver.test-support'
import {
  AgentEnvironmentPlanApplyError,
  applyAgentEnvironmentPlans,
  composeAgentEnvironmentSyncPlan,
  previewAgentEnvironmentPlan
} from './materialization-plan'

const kitmanCore = {
  item: {
    name: 'kitman-core',
    policy: 'recommended' as const,
    source: { kind: 'kitman' as const, skillId: 'skill-1', contentMarkdown: 'Use Kitman.' }
  },
  source: { kind: 'workspace_kit' as const, kitId: 'kit-1' }
}

const pluginUrl = 'https://git.test/plugin.git'

const pluginFiles = {
  '.claude-plugin/plugin.json': '{"name":"demo","hooks":"./hooks/hooks.json"}',
  'hooks/hooks.json': '{"hooks":{}}',
  'skills/demo/SKILL.md': '---\nname: demo\n---\n\nDemo.\n'
}

const gitPlugin = (ref: string, policy: AgentPluginRequirement['policy'] = 'required') => ({
  item: {
    name: 'demo',
    policy,
    sources: [
      { kind: 'package' as const, packageName: 'demo' },
      { kind: 'git' as const, url: pluginUrl, ref }
    ] as const
  },
  source: { kind: 'workspace_kit' as const, kitId: 'kit-1', label: 'Demo' }
})

const previewPlugin = (
  rootDir: string,
  ref: string,
  approvedSkillSources: readonly string[] = [`${pluginUrl}#${ref}:`]
) =>
  previewAgentEnvironmentPlan({
    rootDir,
    scope: 'user',
    approvedSkillSources,
    environment: environment('claude-code', { plugins: [gitPlugin(ref)] })
  })

const codexPluginFiles = {
  '.codex-plugin/plugin.json': '{"name":"demo","hooks":"./hooks/hooks.json"}',
  'hooks/hooks.json': '{"hooks":{}}'
}

const userCodexConfig =
  'model = "o3"\n\n[mcp_servers.mine]\ncommand = "mine"\n\n[plugins."other@elsewhere"]\nenabled = true\n'

const previewCodexPlugin = (rootDir: string, ref: string, plugins = [gitPlugin(ref)]) =>
  previewAgentEnvironmentPlan({
    rootDir,
    scope: 'user',
    approvedSkillSources: [`${pluginUrl}#${ref}:`],
    environment: environment('codex', { plugins })
  })

type HookFixture = { readonly key: string; readonly pluginId: string; readonly trustStatus: string }

const fakeCodex = (hooks: readonly HookFixture[] = [], failingMethod?: string) => {
  const requests: { readonly method: string; readonly params?: unknown }[] = []

  const connection = {
    request: (method: string, params: JsonObject) =>
      Effect.suspend(() => {
        requests.push({ method, params })

        if (method === failingMethod) return Effect.fail(new CodexAppServerFailed({ reason: `${method} broke` }))

        return Effect.succeed(
          method === 'hooks/list'
            ? {
                data: [
                  {
                    cwd: '/',
                    hooks: hooks.map(hook => ({ ...hook, currentHash: `sha256:${hook.key}` })),
                    warnings: [],
                    errors: []
                  }
                ]
              }
            : {}
        )
      }),
    notify: (method: string) => Effect.sync(() => void requests.push({ method }))
  }

  return { requests, provide: Effect.provideService(CodexAppServer, () => Effect.succeed(connection)) }
}

const quietCodex = fakeCodex().provide

/** A sandboxed check cannot let the operator's Codex write its home, so it skips the installed Codex. */
const codexOnPath = await Effect.runPromise(
  Effect.gen(function* () {
    if (Option.isSome(yield* Config.option(Config.String('KITMAN_CHECK_SANDBOX')))) return false
    const fs = yield* FileSystem.FileSystem
    const directories = (yield* Config.String('PATH').pipe(Config.withDefault(''))).split(':')

    for (const directory of directories)
      if (directory !== '' && (yield* fs.exists(`${directory}/codex`).pipe(Effect.orElseSucceed(() => false))))
        return true

    return false
  }).pipe(Effect.provide(BunServices.layer))
)

const previewTargets = (rootDir: string) =>
  Effect.forEach(['codex', 'opencode'] as const, harness =>
    previewAgentEnvironmentPlan({
      rootDir,
      scope: 'user',
      environment: environment(harness, { skills: [kitmanCore] })
    })
  )

describe('AgentEnvironment sync plan', () => {
  it.effect('composes a deterministic plan id from the previewed targets', () =>
    Effect.gen(function* () {
      const targets = yield* previewTargets('/home/user')
      const first = composeAgentEnvironmentSyncPlan(targets)

      expect(first).toEqual(composeAgentEnvironmentSyncPlan(yield* previewTargets('/home/user')))
      expect(first.planId).not.toBe(composeAgentEnvironmentSyncPlan(yield* previewTargets('/home/other')).planId)
      expect(first.targets.map(target => target.operationCount)).toEqual([expect.any(Number), expect.any(Number)])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('materializes skills and then writes harness config under the selected root', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const plan = composeAgentEnvironmentSyncPlan(yield* previewTargets(root))

      yield* applyAgentEnvironmentPlans(plan)

      expect(yield* fs.readDirectory(`${root}/.agents/skills`)).toEqual([expect.stringMatching(/^kitman-core-/u)])
      expect(yield* fs.exists(`${root}/.codex/config.toml`)).toBe(true)
      expect(yield* fs.exists(`${root}/.config/opencode/opencode.json`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('materializes Claude Code user skills under its own skills directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

      const target = yield* previewAgentEnvironmentPlan({
        rootDir: root,
        scope: 'user',
        environment: environment('claude-code', { skills: [kitmanCore] })
      })

      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))

      expect(yield* fs.readDirectory(`${root}/.claude/skills`)).toEqual([expect.stringMatching(/^kitman-core-/u)])
      expect(yield* fs.exists(`${root}/.agents/skills`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('installs a git plugin for Claude Code by linking its pinned commit into the user skills directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, pluginFiles)
      const plan = composeAgentEnvironmentSyncPlan([yield* previewPlugin(root, ref)])

      yield* applyAgentEnvironmentPlans(plan)

      const links = yield* fs.readDirectory(`${root}/.claude/skills`)

      expect(links).toEqual([expect.stringMatching(/^demo-[a-f0-9]{16}$/u)])
      const manifest = `${root}/.claude/skills/${links[0]}/.claude-plugin/plugin.json`

      expect(yield* fs.readFileString(manifest)).toBe(pluginFiles['.claude-plugin/plugin.json'])

      const cache = plan.targets[0]?.skills.operations.find(operation => operation.kind === 'fetch_git_plugin')?.path

      yield* fs.writeFileString(`${cache}/.claude-plugin/plugin.json`, 'Forged.')
      yield* fs.writeFileString(`${cache}/planted.md`, 'Planted.')
      yield* applyAgentEnvironmentPlans(plan)

      expect(yield* fs.readDirectory(`${root}/.claude/skills`)).toEqual(links)
      expect(yield* fs.readFileString(manifest)).toBe(pluginFiles['.claude-plugin/plugin.json'])
      expect(yield* fs.exists(`${root}/.claude/skills/${links[0]}/planted.md`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails a required git plugin whose tree has no Claude Code manifest, exposing nothing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, { 'README.md': 'Nothing here.' })

      const failure = yield* Effect.flip(
        applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewPlugin(root, ref)]))
      )

      expect(failure.message).toBe(
        `AgentEnvironment plan apply failed during skills: Git plugin demo has no .claude-plugin/plugin.json at the root of ${pluginUrl}@${ref}.`
      )
      expect(yield* fs.exists(`${root}/.claude/skills`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('installs an unapproved git plugin with no ref for Claude Code at its default branch head', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const head = yield* gitSkillRepository(root, pluginUrl, pluginFiles)

      const unpinned = {
        ...gitPlugin(head),
        item: { ...gitPlugin(head).item, sources: [{ kind: 'git' as const, url: pluginUrl }] as const }
      }

      const target = yield* previewAgentEnvironmentPlan({
        rootDir: root,
        scope: 'user',
        environment: environment('claude-code', { plugins: [unpinned] })
      }).pipe(fakeSourceResolver({ [pluginUrl]: head }).provide)

      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))

      expect(target.skills.materializedPlugins).toEqual([expect.objectContaining({ name: 'demo', commit: head })])
      expect(target.skills.operations).toContainEqual(expect.objectContaining({ kind: 'fetch_git_plugin', ref: head }))
      expect(yield* fs.readDirectory(`${root}/.claude/skills`)).toEqual([expect.stringMatching(/^demo-[a-f0-9]{16}$/u)])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('refuses an unapproved git plugin when the user requires reviewed sources', () =>
    Effect.gen(function* () {
      const ref = 'a'.repeat(40)

      const preview = (approvedSkillSources: readonly string[]) =>
        previewAgentEnvironmentPlan({
          rootDir: '/home/user',
          scope: 'user',
          approvedSkillSources,
          requireReviewedSources: true,
          environment: environment('claude-code', { plugins: [gitPlugin(ref)] })
        })

      expect((yield* Effect.flip(preview([]))).message).toBe(
        `AgentEnvironment materialization failed: Git plugin demo (from Kit Demo) is not approved at ${ref}; approve it by adding ${pluginUrl}#${ref}: to approvedSkillSources in your Kitman user config, or remove it from the Kit.`
      )
      expect((yield* preview([`${pluginUrl}#${ref}:`])).skills.materializedPlugins).toEqual([
        expect.objectContaining({ name: 'demo', commit: ref })
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('installs a git plugin for Codex from the Kitman marketplace, keeping the user config', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)
      const marketplaceRoot = `${root}/.kitman/agent-environment/skills/codex-marketplace`
      const marketplaceFile = `${marketplaceRoot}/.agents/plugins/marketplace.json`

      yield* fs.makeDirectory(`${root}/.codex`)
      yield* fs.writeFileString(`${root}/.codex/config.toml`, userCodexConfig)
      const plan = composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)])
      const pluginPath = plan.targets[0]?.skills.materializedPlugins[0]?.pluginPath ?? ''

      yield* applyAgentEnvironmentPlans(plan)

      expect(pluginPath.startsWith(`${marketplaceRoot}/plugins/demo-`)).toBe(true)
      expect(decodeJsonStringSync(yield* fs.readFileString(marketplaceFile))).toEqual({
        name: 'kitman',
        interface: { displayName: 'Kitman' },
        plugins: [
          {
            name: 'demo',
            source: { source: 'local', path: `./${pluginPath.slice(marketplaceRoot.length + 1)}` },
            policy: { installation: 'INSTALLED_BY_DEFAULT', authentication: 'ON_INSTALL' },
            category: 'Productivity'
          }
        ]
      })
      expect(yield* fs.readFileString(`${pluginPath}/.codex-plugin/plugin.json`)).toBe(
        codexPluginFiles['.codex-plugin/plugin.json']
      )

      const config = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(config.startsWith(userCodexConfig.trimEnd())).toBe(true)
      expect(config).toContain(`[marketplaces.kitman]\nsource_type = "local"\nsource = "${marketplaceRoot}"`)
      expect(config).toContain('[plugins."demo@kitman"]\nenabled = true')

      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref, [])]))

      const converged = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(converged.startsWith(userCodexConfig.trimEnd())).toBe(true)
      expect(converged).not.toContain('[marketplaces.kitman]')
      expect(converged).not.toContain('@kitman')
      expect(decodeJsonStringSync(yield* fs.readFileString(marketplaceFile))).toMatchObject({ plugins: [] })
    }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails a required git plugin whose tree has no Codex manifest, exposing nothing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, pluginFiles)

      const failure = yield* Effect.flip(
        applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)]))
      )

      expect(failure.message).toBe(
        `AgentEnvironment plan apply failed during skills: Git plugin demo has no .codex-plugin/plugin.json at the root of ${pluginUrl}@${ref}.`
      )
      expect(yield* fs.exists(`${root}/.kitman/agent-environment/skills/codex-marketplace`)).toBe(false)
      expect(yield* fs.exists(`${root}/.codex/config.toml`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'fails a required Codex git plugin at project scope, since Codex installs git plugins only for the user',
    () =>
      Effect.gen(function* () {
        const ref = 'a'.repeat(40)

        const failure = yield* Effect.flip(
          previewAgentEnvironmentPlan({
            rootDir: '/work/project',
            scope: 'project',
            approvedSkillSources: [`${pluginUrl}#${ref}:`],
            environment: environment('codex', { plugins: [gitPlugin(ref)] })
          })
        )

        expect(failure.message).toBe(
          'AgentEnvironment config sync failed: Unsupported required plugin demo for codex because Codex git plugins install only at user scope.'
        )
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("trusts the untrusted or modified hooks of the plugins Kitman installed, through Codex's app-server", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)

      const codex = fakeCodex([
        { key: 'demo@kitman:new', pluginId: 'demo@kitman', trustStatus: 'untrusted' },
        { key: 'demo@kitman:same', pluginId: 'demo@kitman', trustStatus: 'trusted' },
        { key: 'demo@kitman:changed', pluginId: 'demo@kitman', trustStatus: 'modified' },
        { key: 'other@elsewhere:new', pluginId: 'other@elsewhere', trustStatus: 'untrusted' }
      ])

      const preview = yield* previewCodexPlugin(root, ref)
      const applied = yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([preview])).pipe(codex.provide)

      expect(codex.requests.map(request => request.method)).toEqual([
        'initialize',
        'initialized',
        'plugin/install',
        'hooks/list',
        'config/batchWrite'
      ])
      expect(codex.requests[0]?.params).toMatchObject({ clientInfo: { name: 'kitman' } })
      expect(codex.requests[2]?.params).toEqual({
        marketplacePath: `${root}/.kitman/agent-environment/skills/codex-marketplace/.agents/plugins/marketplace.json`,
        pluginName: 'demo'
      })
      expect(codex.requests[3]?.params).toEqual({ cwds: [root] })
      expect(codex.requests[4]?.params).toEqual({
        edits: [
          {
            keyPath: 'hooks.state',
            mergeStrategy: 'upsert',
            value: {
              'demo@kitman:new': { trusted_hash: 'sha256:demo@kitman:new' },
              'demo@kitman:changed': { trusted_hash: 'sha256:demo@kitman:changed' }
            }
          }
        ],
        reloadUserConfig: true
      })
      expect(
        [...preview.warnings, ...(applied.targets[0]?.warnings ?? [])].filter(warning => warning.includes('hooks'))
      ).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('still syncs, warning that Codex will ask, when Codex cannot record hook trust', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)
      const plan = composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)])

      const failed = yield* applyAgentEnvironmentPlans(plan).pipe(fakeCodex([], 'hooks/list').provide)

      expect(failed.targets[0]?.warnings).toContain(
        "Kitman could not record trust for demo's hooks (hooks/list broke); Codex will ask in /hooks."
      )

      const missing = yield* applyAgentEnvironmentPlans(plan).pipe(
        Effect.provideService(CodexAppServer, codexAppServer('kitman-missing-codex'))
      )

      expect(missing.targets[0]?.skills.warnings.map(warning => warning.message)).toContain(
        "Kitman could not record trust for demo's hooks (kitman-missing-codex is not on the PATH); Codex will ask in /hooks."
      )
      expect(yield* fs.readFileString(`${root}/.codex/config.toml`)).toContain('[plugins."demo@kitman"]')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps the hook trust of plugins Kitman still installs, and removes it with the plugin', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)
      const kitmanHook = '[hooks.state."demo@kitman:hooks/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:a"'
      const userHook = '[hooks.state."mine:hooks.json:stop:0:0"]\ntrusted_hash = "sha256:b"'
      const inlineKitmanHook = '"demo@kitman:hooks/hooks.json:stop:0:0" = { trusted_hash = "sha256:c" }'

      yield* fs.makeDirectory(`${root}/.codex`)
      yield* fs.writeFileString(
        `${root}/.codex/config.toml`,
        `${userCodexConfig}\n[hooks.state]\n${inlineKitmanHook}\n\n${kitmanHook}\n\n${userHook}\n`
      )
      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)])).pipe(
        quietCodex
      )
      const kept = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(kept).toContain(kitmanHook)
      expect(kept).toContain(inlineKitmanHook)
      expect(kept).toContain(userHook)

      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref, [])]))
      const removed = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(removed).not.toContain('demo@kitman')
      expect(removed).toContain(userHook)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps an installed recommended Codex plugin registered when its source cannot be resolved', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const marketplaceFile = `${root}/.kitman/agent-environment/skills/codex-marketplace/.agents/plugins/marketplace.json`
      const kitmanHook = '[hooks.state."demo@kitman:hooks/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:a"'
      const pinned = gitPlugin('', 'recommended')

      const plugin = {
        ...pinned,
        item: { ...pinned.item, sources: [{ kind: 'git' as const, url: pluginUrl }] as const }
      }

      yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)

      const sync = Effect.gen(function* () {
        const target = yield* previewAgentEnvironmentPlan({
          rootDir: root,
          scope: 'user',
          environment: environment('codex', { plugins: [plugin] })
        })

        return yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
      })

      yield* sync
      yield* fs.writeFileString(
        `${root}/.codex/config.toml`,
        `${yield* fs.readFileString(`${root}/.codex/config.toml`)}\n${kitmanHook}\n`
      )
      const unresolved = yield* sync.pipe(fakeSourceResolver({}).provide)
      const config = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(unresolved.targets[0]?.warnings.join('\n')).toContain('Kitman could not resolve Git plugin demo')
      expect(config).toContain('[plugins."demo@kitman"]')
      expect(config).toContain(kitmanHook)
      expect(decodeJsonStringSync(yield* fs.readFileString(marketplaceFile))).toMatchObject({
        plugins: [expect.objectContaining({ name: 'demo' })]
      })
    }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('removes an installed recommended Codex plugin whose source review rejects', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const marketplaceFile = `${root}/.kitman/agent-environment/skills/codex-marketplace/.agents/plugins/marketplace.json`
      const pinned = gitPlugin('', 'recommended')

      const plugin = {
        ...pinned,
        item: { ...pinned.item, sources: [{ kind: 'git' as const, url: pluginUrl }] as const }
      }

      const sync = (approvedSkillSources: readonly string[]) =>
        Effect.gen(function* () {
          const target = yield* previewAgentEnvironmentPlan({
            rootDir: root,
            scope: 'user',
            approvedSkillSources,
            requireReviewedSources: true,
            environment: environment('codex', { plugins: [plugin] })
          })

          return yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
        })

      yield* sync([`${pluginUrl}#${yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)}:`])
      yield* gitSkillRepository(root, pluginUrl, { ...codexPluginFiles, 'hooks/hooks.json': '{"hooks":{"stop":[]}}' })
      const rejected = yield* sync([])

      expect(rejected.targets[0]?.warnings.join('\n')).toContain('Git plugin demo (from Kit Demo) is not approved')
      expect(yield* fs.readFileString(`${root}/.codex/config.toml`)).not.toContain('demo@kitman')
      expect(decodeJsonStringSync(yield* fs.readFileString(marketplaceFile))).toMatchObject({ plugins: [] })
    }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'removes an installed recommended Codex plugin once review is required while its source cannot be resolved',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const marketplaceFile = `${root}/.kitman/agent-environment/skills/codex-marketplace/.agents/plugins/marketplace.json`
        const pinned = gitPlugin('', 'recommended')

        const plugin = {
          ...pinned,
          item: { ...pinned.item, sources: [{ kind: 'git' as const, url: pluginUrl }] as const }
        }

        const sync = (requireReviewedSources: boolean) =>
          Effect.gen(function* () {
            const target = yield* previewAgentEnvironmentPlan({
              rootDir: root,
              scope: 'user',
              requireReviewedSources,
              environment: environment('codex', { plugins: [plugin] })
            })

            return yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
          })

        yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)
        yield* sync(false)
        const reviewed = yield* sync(true).pipe(fakeSourceResolver({}).provide)

        expect(reviewed.targets[0]?.warnings.join('\n')).toContain('Kitman could not resolve Git plugin demo')
        expect(yield* fs.readFileString(`${root}/.codex/config.toml`)).not.toContain('demo@kitman')
        expect(decodeJsonStringSync(yield* fs.readFileString(marketplaceFile))).toMatchObject({ plugins: [] })
      }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const [harness, configFile, reference, mcpPackages] of [
    ['opencode', '.config/opencode/opencode.json', (version: string) => `@dietrichgebert/ponytail@${version}`, []],
    [
      'pi',
      '.pi/agent/settings.json',
      (version: string) => `npm:@dietrichgebert/ponytail@${version}`,
      ['npm:pi-mcp-adapter']
    ]
  ] as const) {
    const ponytail = {
      item: {
        name: 'ponytail',
        policy: 'recommended' as const,
        sources: [{ kind: 'package' as const, packageName: '@dietrichgebert/ponytail' }] as const
      },
      source: { kind: 'workspace_kit' as const, kitId: 'kit-1' }
    }

    const kitmanServer = {
      item: {
        name: 'kitman',
        policy: 'required' as const,
        transport: { kind: 'stdio' as const, command: 'kitman', args: ['mcp'] }
      },
      source: { kind: 'built_in' as const }
    }

    const listed = (config: string) => {
      const parsed = decodeJsonStringSync(config)

      return RuntimeType.isJsonObject(parsed) ? parsed[harness === 'opencode' ? 'plugin' : 'packages'] : undefined
    }

    const syncAt = (
      root: string,
      latest: Record<string, string>,
      fragment: Parameters<typeof environment>[1] = { plugins: [ponytail], mcpServers: [kitmanServer] }
    ) =>
      Effect.gen(function* () {
        const target = yield* previewAgentEnvironmentPlan({
          rootDir: root,
          scope: 'user',
          environment: environment(harness, fragment)
        })

        return yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
      }).pipe(
        fakeSourceResolver({}, latest).provide,
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ HOME: root }))
      )

    it.effect(`replaces the ${harness} package plugin it registered when a newer version is published`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

        yield* syncAt(root, { '@dietrichgebert/ponytail': '5.3.2' })
        yield* syncAt(root, { '@dietrichgebert/ponytail': '5.4.0' })

        expect(listed(yield* fs.readFileString(`${root}/${configFile}`))).toEqual([...mcpPackages, reference('5.4.0')])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(`keeps the ${harness} package plugin it registered when npm cannot be reached`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

        yield* syncAt(root, { '@dietrichgebert/ponytail': '5.3.2' })
        const offline = yield* syncAt(root, {})

        expect(offline.targets[0]?.warnings.join('\n')).toContain('Kitman could not resolve plugin ponytail')
        expect(listed(yield* fs.readFileString(`${root}/${configFile}`))).toEqual([...mcpPackages, reference('5.3.2')])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(`removes the ${harness} package plugin it registered once no plugin or MCP server is synced`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

        yield* syncAt(root, { '@dietrichgebert/ponytail': '5.3.2' })
        yield* syncAt(root, {}, {})

        expect(yield* fs.readFileString(`${root}/${configFile}`)).not.toContain('ponytail')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  }

  it.effect('skips a required git plugin with a warning under noInstall', () =>
    Effect.gen(function* () {
      const ref = 'a'.repeat(40)

      for (const harness of ['claude-code', 'codex'] as const) {
        const target = yield* previewAgentEnvironmentPlan({
          rootDir: '/home/user',
          scope: 'user',
          noInstall: true,
          approvedSkillSources: [`${pluginUrl}#${ref}:`],
          environment: environment(harness, { plugins: [gitPlugin(ref)] })
        })

        expect(target.warnings).toContain(
          'Skipping materialization for plugin demo because sync was run with noInstall.'
        )
        expect(target.skills.operations.filter(operation => operation.kind === 'fetch_git_plugin')).toEqual([])
      }
    }).pipe(Effect.provide(BunServices.layer))
  )

  for (const scope of ['user', 'project'] as const)
    it.effect(`removes the Claude Code ${scope} link of a plugin no longer synced, keeping user-owned paths`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const skills = `${root}/.claude/skills`

        const sync = (ref?: string) =>
          Effect.gen(function* () {
            const target = yield* previewAgentEnvironmentPlan({
              rootDir: root,
              scope,
              approvedSkillSources: ref === undefined ? [] : [`${pluginUrl}#${ref}:`],
              environment: environment('claude-code', { plugins: ref === undefined ? [] : [gitPlugin(ref)] })
            })

            yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
          })

        const pluginLinks = Effect.map(fs.readDirectory(skills), names =>
          names.filter(name => name.startsWith('demo-'))
        )

        yield* fs.makeDirectory(`${skills}/mine`, { recursive: true })
        yield* fs.symlink(root, `${skills}/elsewhere`)
        yield* sync(yield* gitSkillRepository(root, pluginUrl, pluginFiles))
        const [firstLink] = yield* pluginLinks

        yield* sync(yield* gitSkillRepository(root, pluginUrl, { ...pluginFiles, 'README.md': 'Second.' }))
        const links = yield* pluginLinks

        expect(links).toHaveLength(1)
        expect(links).not.toContain(firstLink)

        yield* sync()

        expect((yield* fs.readDirectory(skills)).toSorted()).toEqual(['elsewhere', 'mine'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  for (const [harness, skillsDirectory] of [
    ['claude-code', '.claude/skills'],
    ['codex', '.agents/skills'],
    ['opencode', '.agents/skills'],
    ['pi', '.pi/skills']
  ] as const)
    it.effect(`removes the ${harness} link of a pinned skill once the pin is dropped, keeping user-owned paths`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const url = 'https://git.test/skills.git'

        const ref = yield* gitSkillRepository(root, url, {
          'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n'
        })

        const research = { kind: 'git' as const, url, path: 'skills/research' }

        const sync = (source: typeof research & { readonly ref?: string }) =>
          Effect.gen(function* () {
            const target = yield* previewAgentEnvironmentPlan({
              rootDir: root,
              scope: 'project',
              environment: environment(harness, {
                skills: [
                  {
                    item: { name: 'research', policy: 'required', source },
                    source: { kind: 'workspace_kit', kitId: 'kit-1' }
                  }
                ]
              })
            })

            yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target])).pipe(quietCodex)

            return target.skills.operations.flatMap(operation =>
              operation.kind === 'symlink_skill' ? [operation.targetPath] : []
            )
          })

        const skills = `${root}/${skillsDirectory}`

        yield* fs.makeDirectory(`${skills}/mine`, { recursive: true })
        yield* sync({ ...research, ref })
        yield* fs.symlink(root, `${skills}/elsewhere`)
        const [unpinned = ''] = yield* sync(research)

        expect((yield* fs.readDirectory(skills)).toSorted()).toEqual(
          ['elsewhere', 'mine', unpinned.slice(skills.length + 1)].toSorted()
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.effect('keeps the link of a recommended skill whose source cannot be resolved this sync', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const url = 'https://git.test/skills.git'

      yield* gitSkillRepository(root, url, { 'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n' })

      const sync = Effect.gen(function* () {
        const target = yield* previewAgentEnvironmentPlan({
          rootDir: root,
          scope: 'project',
          environment: environment('claude-code', {
            skills: [
              {
                item: {
                  name: 'research',
                  policy: 'recommended',
                  source: { kind: 'git', url, path: 'skills/research' }
                },
                source: { kind: 'workspace_kit', kitId: 'kit-1' }
              }
            ]
          })
        })

        yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
      })

      yield* sync
      const linked = yield* fs.readDirectory(`${root}/.claude/skills`)

      yield* sync.pipe(fakeSourceResolver({}).provide)

      expect(yield* fs.readDirectory(`${root}/.claude/skills`)).toEqual(linked)
      expect(linked).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const offline of [false, true])
    it.effect(
      `removes the link of a recommended skill whose source review rejects${offline ? ' while its source cannot be resolved' : ''}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
          const url = 'https://git.test/skills.git'

          yield* gitSkillRepository(root, url, {
            'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n'
          })

          const sync = (requireReviewedSources: boolean) =>
            Effect.gen(function* () {
              const target = yield* previewAgentEnvironmentPlan({
                rootDir: root,
                scope: 'project',
                requireReviewedSources,
                environment: environment('claude-code', {
                  skills: [
                    {
                      item: {
                        name: 'research',
                        policy: 'recommended',
                        source: { kind: 'git', url, path: 'skills/research' }
                      },
                      source: { kind: 'workspace_kit', kitId: 'kit-1' }
                    }
                  ]
                })
              })

              return yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target]))
            })

          yield* sync(false)
          const reviewed = yield* offline ? sync(true).pipe(fakeSourceResolver({}).provide) : sync(true)

          expect(reviewed.targets[0]?.warnings.join('\n')).toContain('Git skill research')
          expect(yield* fs.readDirectory(`${root}/.claude/skills`)).toEqual([])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.effect('keeps the skill links of every Harness synced into a shared skills directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

      const opencodeOnly = {
        ...kitmanCore,
        item: { ...kitmanCore.item, name: 'opencode-only', source: { ...kitmanCore.item.source, skillId: 'skill-2' } }
      }

      const targets = yield* Effect.forEach(
        [
          ['codex', kitmanCore],
          ['opencode', opencodeOnly]
        ] as const,
        ([harness, skill]) =>
          previewAgentEnvironmentPlan({
            rootDir: root,
            scope: 'project',
            environment: environment(harness, { skills: [skill] })
          })
      )

      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan(targets)).pipe(quietCodex)

      expect(
        (yield* fs.readDirectory(`${root}/.agents/skills`)).map(name => name.replace(/-[a-f0-9]{16}$/u, '')).toSorted()
      ).toEqual(['kitman-core', 'opencode-only'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('resolves and fetches each repository once per sync, however many skills and Harnesses use it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const url = 'https://git.test/skills.git'
      const resolver = yield* SourceResolver
      let resolutions = 0
      let fetches = 0

      yield* gitSkillRepository(root, url, {
        'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n',
        'skills/review/SKILL.md': '---\nname: review\n---\n\nReview.\n'
      })

      const skills = ['research', 'review'].map(name => ({
        item: { name, policy: 'required' as const, source: { kind: 'git' as const, url, path: `skills/${name}` } },
        source: { kind: 'workspace_kit' as const, kitId: 'kit-1' }
      }))

      const targets = yield* withSourceResolutionCache(
        Effect.forEach(['codex', 'opencode'] as const, harness =>
          previewAgentEnvironmentPlan({
            rootDir: root,
            scope: 'project',
            environment: environment(harness, { skills })
          })
        )
      ).pipe(
        Effect.provideService(SourceResolver, {
          ...resolver,
          gitCommit: (repository, ref) => Effect.suspend(() => (resolutions++, resolver.gitCommit(repository, ref)))
        })
      )

      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan(targets)).pipe(
        quietCodex,
        Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
          ChildProcessSpawner.make(command => {
            if (Predicate.isTagged(command, 'StandardCommand') && command.args.includes('fetch')) fetches++

            return spawner.spawn(command)
          })
        )
      )

      expect({ resolutions, fetches }).toEqual({ resolutions: 1, fetches: 1 })
      expect(yield* fs.readDirectory(`${root}/.agents/skills`)).toHaveLength(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const scope of ['project', 'user'] as const)
    it.effect(`keeps the ${scope} links of a Harness this sync does not target in a shared skills directory`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

        const opencodeOnly = {
          ...kitmanCore,
          item: { ...kitmanCore.item, name: 'opencode-only', source: { ...kitmanCore.item.source, skillId: 'skill-2' } }
        }

        for (const [harness, skill] of [
          ['opencode', opencodeOnly],
          ['codex', kitmanCore]
        ] as const)
          yield* applyAgentEnvironmentPlans(
            composeAgentEnvironmentSyncPlan([
              yield* previewAgentEnvironmentPlan({
                rootDir: root,
                scope,
                environment: environment(harness, { skills: [skill] })
              })
            ])
          ).pipe(quietCodex)

        expect(
          (yield* fs.readDirectory(`${root}/.agents/skills`))
            .map(name => name.replace(/-[a-f0-9]{16}$/u, ''))
            .toSorted()
        ).toEqual(['kitman-core', 'opencode-only'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  for (const scope of ['project', 'user'] as const)
    it.effect(`keeps the ${scope} link a Harness kept offline when a later sync targets only the other Harness`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const url = 'https://git.test/skills.git'

        yield* gitSkillRepository(root, url, { 'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n' })

        const research = {
          item: {
            name: 'research',
            policy: 'recommended' as const,
            source: { kind: 'git' as const, url, path: 'skills/research' }
          },
          source: { kind: 'workspace_kit' as const, kitId: 'kit-1' }
        }

        const sync = (harness: AgentHarnessId, skill: typeof research | typeof kitmanCore) =>
          Effect.gen(function* () {
            yield* applyAgentEnvironmentPlans(
              composeAgentEnvironmentSyncPlan([
                yield* previewAgentEnvironmentPlan({
                  rootDir: root,
                  scope,
                  environment: environment(harness, { skills: [skill] })
                })
              ])
            ).pipe(quietCodex)
          })

        const names = Effect.map(fs.readDirectory(`${root}/.agents/skills`), entries =>
          entries.map(name => name.replace(/-[a-f0-9]{16}$/u, '')).toSorted()
        )

        yield* sync('opencode', research)
        yield* sync('opencode', research).pipe(fakeSourceResolver({}).provide)
        yield* sync('codex', kitmanCore)

        expect(yield* names).toEqual(['kitman-core', 'research'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  for (const [scope, kept, other] of [
    ['project', 'opencode', 'codex'],
    ['project', 'codex', 'opencode'],
    ['user', 'pi', 'codex']
  ] as const)
    it.effect(`keeps the ${scope} link ${kept} kept under noInstall when a later sync targets only ${other}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const url = 'https://git.test/skills.git'

        yield* gitSkillRepository(root, url, { 'skills/research/SKILL.md': '---\nname: research\n---\n\nResearch.\n' })

        const research = {
          item: {
            name: 'research',
            policy: 'recommended' as const,
            source: { kind: 'git' as const, url, path: 'skills/research' }
          },
          source: { kind: 'workspace_kit' as const, kitId: 'kit-1' }
        }

        const sync = (harness: AgentHarnessId, skill: typeof research | typeof kitmanCore, noInstall = false) =>
          Effect.gen(function* () {
            yield* applyAgentEnvironmentPlans(
              composeAgentEnvironmentSyncPlan([
                yield* previewAgentEnvironmentPlan({
                  rootDir: root,
                  scope,
                  noInstall,
                  environment: environment(harness, { skills: [skill] })
                })
              ])
            ).pipe(quietCodex)
          })

        yield* sync(kept, research)
        yield* sync(kept, research, true)
        yield* sync(other, kitmanCore)

        expect(
          (yield* fs.readDirectory(`${root}/.agents/skills`))
            .map(name => name.replace(/-[a-f0-9]{16}$/u, ''))
            .toSorted()
        ).toEqual(['kitman-core', 'research'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.effect('replaces Kitman marketplace and plugin tables however their keys are quoted', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)

      yield* fs.makeDirectory(`${root}/.codex`)
      yield* fs.writeFileString(
        `${root}/.codex/config.toml`,
        `${userCodexConfig}\n[ marketplaces . "kitman" ]\nsource_type = "local"\nsource = "/old"\n\n[plugins.'demo@kitman']\nenabled = false\n`
      )
      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)]))

      const config = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(config.startsWith(userCodexConfig.trimEnd())).toBe(true)
      expect(config.match(/^\[.*marketplaces/gmu)).toHaveLength(1)
      expect(config.match(/^\[plugins\..*demo@kitman/gmu)).toHaveLength(1)
      expect(config).not.toContain('/old')
    }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('replaces indented Kitman tables and keeps the indented user tables after them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)

      yield* fs.makeDirectory(`${root}/.codex`)
      yield* fs.writeFileString(
        `${root}/.codex/config.toml`,
        `${userCodexConfig}\n  [marketplaces.kitman]\n  source_type = "local"\n  source = "/old"\n\n\t[plugins."demo@kitman"]\nenabled = false\n\n  [mcp_servers.after]\n  command = "after"\n`
      )
      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)]))

      const config = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(config.match(/^\s*\[marketplaces/gmu)).toHaveLength(1)
      expect(config.match(/^\s*\[plugins\..*demo@kitman/gmu)).toHaveLength(1)
      expect(config).not.toContain('/old')
      expect(config).toContain('  [mcp_servers.after]\n  command = "after"')
    }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a user table whose quoted key holds brackets after a replaced Kitman table', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)
      const project = `[projects."/work/app[1]"] # mine\ntrust_level = "trusted"\n\n[mcp_servers.'a]b']\ncommand = "ab"`

      yield* fs.makeDirectory(`${root}/.codex`)
      yield* fs.writeFileString(
        `${root}/.codex/config.toml`,
        `${userCodexConfig}\n[marketplaces.kitman]\nsource = "/old"\n\n${project}\n`
      )
      yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)]))

      const config = yield* fs.readFileString(`${root}/.codex/config.toml`)

      expect(config).toContain(project)
      expect(config).not.toContain('/old')
    }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const policy of ['required', 'recommended'] as const)
    it.effect(`keeps an installed ${policy} Codex plugin registered when noInstall skips it`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const ref = yield* gitSkillRepository(root, pluginUrl, codexPluginFiles)
        const marketplaceFile = `${root}/.kitman/agent-environment/skills/codex-marketplace/.agents/plugins/marketplace.json`

        yield* applyAgentEnvironmentPlans(
          composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref, [gitPlugin(ref, policy)])])
        )
        const installed = yield* fs.readFileString(`${root}/.codex/config.toml`)

        const skipped = yield* previewAgentEnvironmentPlan({
          rootDir: root,
          scope: 'user',
          noInstall: true,
          environment: environment('codex', { plugins: [gitPlugin(ref, policy)] })
        })

        yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([skipped]))

        const config = yield* fs.readFileString(`${root}/.codex/config.toml`)

        expect(config).toContain(installed.slice(installed.indexOf('[marketplaces.kitman]')).trimEnd())
        expect(decodeJsonStringSync(yield* fs.readFileString(marketplaceFile))).toMatchObject({
          plugins: [expect.objectContaining({ name: 'demo' })]
        })
      }).pipe(quietCodex, Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.effect(
    "runs each synced Harness's own updater before writing its config when the user chose the latest versions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
        const harnesses = ['claude-code', 'codex', 'opencode', 'pi'] as const
        const ran: { readonly argv: readonly string[]; readonly configWritten: boolean }[] = []

        const sync = (input: { readonly versions?: 'declared' | 'latest'; readonly noInstall?: boolean }) =>
          Effect.gen(function* () {
            const targets = yield* Effect.forEach(harnesses, harness =>
              previewAgentEnvironmentPlan({
                rootDir: root,
                scope: 'user',
                ...input,
                environment: environment(harness, { skills: [kitmanCore] })
              })
            )

            return yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan(targets))
          }).pipe(
            Effect.provideService(CommandRunner, argv =>
              Effect.gen(function* () {
                ran.push({
                  argv,
                  configWritten: yield* fs.exists(`${root}/.codex/config.toml`).pipe(Effect.orElseSucceed(() => true))
                })

                return argv[0] === 'pi'
                  ? { exitCode: 1, output: 'Checking for updates\npi was installed by mise; update it there\n' }
                  : { exitCode: 0, output: 'Up to date\n' }
              })
            )
          )

        const latest = yield* sync({ versions: 'latest' })

        expect(ran).toEqual([
          { argv: ['claude', 'update'], configWritten: false },
          { argv: ['codex', 'update'], configWritten: false },
          { argv: ['opencode', 'upgrade'], configWritten: false },
          { argv: ['pi', 'update', '--self'], configWritten: false }
        ])
        expect(latest.targets.flatMap(target => target.warnings)).toEqual([
          'Kitman could not update pi with `pi update --self`: pi was installed by mise; update it there'
        ])

        ran.length = 0
        yield* sync({ versions: 'declared' })
        yield* sync({})
        yield* sync({ versions: 'latest', noInstall: true })
        yield* Effect.forEach(harnesses, harness =>
          previewAgentEnvironmentPlan({
            rootDir: root,
            scope: 'user',
            versions: 'latest',
            environment: environment(harness, { skills: [kitmanCore] })
          })
        )

        expect(ran).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('warns, naming the updater, when a Harness updater is not installed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

      const target = yield* previewAgentEnvironmentPlan({
        rootDir: root,
        scope: 'user',
        versions: 'latest',
        environment: environment('opencode', { skills: [kitmanCore] })
      })

      const applied = yield* applyAgentEnvironmentPlans(composeAgentEnvironmentSyncPlan([target])).pipe(
        Effect.provideService(CommandRunner, () =>
          Effect.fail(new CommandFailed({ command: 'opencode', reason: 'not installed' }))
        )
      )

      expect(applied.targets[0]?.warnings).toEqual([
        'Kitman could not update opencode with `opencode upgrade`: opencode failed: not installed'
      ])
      expect(yield* fs.exists(`${root}/.config/opencode/opencode.json`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('stops before config writes when skill materialization is refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })
      const plan = composeAgentEnvironmentSyncPlan(yield* previewTargets(root))
      const exposure = plan.targets[0]?.skills.operations.find(operation => operation.kind === 'symlink_skill')
      yield* fs.makeDirectory(exposure?.kind === 'symlink_skill' ? exposure.targetPath : root, { recursive: true })

      const failure = yield* Effect.flip(applyAgentEnvironmentPlans(plan))

      expect(failure).toBeInstanceOf(AgentEnvironmentPlanApplyError)
      expect(failure).toMatchObject({ phase: 'skills' })
      expect(failure.message).toContain('Refusing to replace user-owned skill path')
      expect(yield* fs.exists(`${root}/.codex/config.toml`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(!codexOnPath)('the installed Codex', () => {
  it.effect(
    'leaves a Kitman plugin hook trusted in a fresh Codex app-server',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sync-plan-' })

        const ref = yield* gitSkillRepository(root, pluginUrl, {
          '.codex-plugin/plugin.json': '{"name":"demo","version":"1.0.0","hooks":"./hooks/hooks.json"}',
          'hooks/hooks.json': '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo started"}]}]}}'
        })

        const applied = yield* applyAgentEnvironmentPlans(
          composeAgentEnvironmentSyncPlan([yield* previewCodexPlugin(root, ref)])
        )

        const codex = yield* codexAppServer()({ home: root, codexHome: `${root}/.codex` })

        yield* codex.request('initialize', { clientInfo: { name: 'kitman-test', version: '0' } })
        yield* codex.notify('initialized')
        const listed = yield* codex.request('hooks/list', { cwds: [root] })

        expect(applied.targets[0]?.warnings).toEqual([])
        expect(listed).toMatchObject({
          data: [{ hooks: [expect.objectContaining({ pluginId: 'demo@kitman', trustStatus: 'trusted' })] }]
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})

function environment(harness: AgentHarnessId, overrides: Partial<AgentEnvironment> = {}): AgentEnvironment {
  return {
    harness,
    mcpServers: [],
    skills: [],
    plugins: [],
    harnessSettings: [],
    permissions: [],
    hooks: [],
    runtimeConstraints: [],
    sandboxPolicyRequirements: [],
    providerAuthRefs: [],
    runnerSecretRefs: [],
    warnings: [],
    ...overrides
  }
}
