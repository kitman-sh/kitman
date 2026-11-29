import type * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { expectedKitFiles, teamKit, workspaceKit } from '@kitman/agent-runtime/kit-setup.fixture'
import type { KitSetupEntry } from '@kitman/agent-runtime/kit-setup-materializer'
import { kitmanSkillFiles } from '@kitman/agent-runtime/kitman-skill-files.generated'
import type { KitChain } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Scope from 'effect/Scope'
import * as Predicate from 'effect/Predicate'
import * as RuntimeType from '@kitman/core/runtime-type'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, logged, makeDir, withFetch, writeText } from './test-support'

const apiUrl = 'https://api.kitman.test'

const linearToken = 'lin_api_never_on_disk'

const focus = '---\nname: focus\ndescription: Keep focus.\n---\n\nOne thing at a time.\n'

/** The person's own Kit: nearest, and with no instructions, so the Team and Workspace block stays as the Runner's. */
const personalKit: KitSetupEntry = {
  name: '@fixture/personal-kit',
  version: '3.0.0',
  archive: {
    setup: { skills: [{ name: 'focus', policy: 'recommended', source: { kind: 'local_path', path: 'skills/focus' } }] },
    files: { 'skills/focus/SKILL.md': { utf8: focus } }
  }
}

const chainOf = (kits: readonly KitSetupEntry[], skipped: KitChain['skipped'] = []) => {
  const archives = new Map(
    kits.map(kit => {
      const archive = encodeUnknownJsonStringSync(kit.archive)

      return [digestSha256(archive, 'hex'), archive] as const
    })
  )

  const chain: KitChain = {
    kits: kits.map(kit => ({
      name: kit.name,
      version: kit.version,
      setupDigest: digestSha256(encodeUnknownJsonStringSync(kit.archive), 'hex')
    })),
    skipped
  }

  return fakeFetch(url => {
    const { pathname } = new URL(url)
    const digest = pathname.split('/v1/workspaces/workspace-1/kit-chain/setups/')[1]
    const archive = digest === undefined ? undefined : archives.get(digest)

    if (pathname === '/v1/workspaces/workspace-1/kit-chain') return Response.json(chain)

    if (archive !== undefined) return Response.json({ archive })

    return Response.json({ error: { code: 'not_found', message: 'not found' } }, { status: 404 })
  })
}

/** A machine whose PATH holds `installed`, each logged in by its provider key, and whose environment holds a Secret. */
const machine = <A, E>(
  installed: readonly string[],
  body: (home: string) => Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>
) =>
  cliTest(root =>
    Effect.gen(function* () {
      const home = `${root}/home`

      yield* makeDir(home)
      yield* makeDir(`${root}/bin`)

      for (const harness of installed) yield* writeText(`${root}/bin/${harness}`, '')

      return yield* Effect.gen(function* () {
        yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

        return yield* body(home)
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: home,
            XDG_CONFIG_HOME: `${root}/config`,
            PATH: `${root}/bin`,
            ANTHROPIC_API_KEY: 'sk-ant-test',
            OPENAI_API_KEY: 'sk-openai-test',
            LINEAR_TOKEN: linearToken
          })
        )
      )
    })
  )

const homeFiles = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files: Record<string, Uint8Array> = {}

    for (const entry of yield* fs.readDirectory(home, { recursive: true }))
      if ((yield* fs.stat(`${home}/${entry}`)).type === 'File')
        files[entry] = new Uint8Array(yield* fs.readFile(`${home}/${entry}`))

    return files
  })

const asBytes = (files: Readonly<Record<string, string | Uint8Array>>) =>
  Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path,
      Predicate.isUint8Array(content) ? content : new TextEncoder().encode(content)
    ])
  )

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

const json = (bytes: Uint8Array | undefined) => {
  const value = decodeJsonStringSync(text(bytes))

  return RuntimeType.isJsonObject(value) ? value : {}
}

/** Where a Runner home's Kit file lands in a person's home: Codex's under `~/.codex`, Claude Code's plugins in its marketplace. */
const onMachine = (harness: 'claude' | 'codex', files: Readonly<Record<string, string | Uint8Array>>) =>
  Object.fromEntries(
    Object.entries(files).flatMap(([path, content]) => {
      if (harness === 'codex') return [[`.codex/${path}`, content]]

      if (path === '.mcp.json') return []

      if (path === 'CLAUDE.md') return [['.claude/CLAUDE.md', content]]

      return [[path.startsWith('plugins/') ? `.claude/kitman-marketplace/${path}` : path, content]]
    })
  )

/** The MCP servers the Runner's Claude Code `.mcp.json` holds for the fixture Kits. */
const runnerMcpServers = (() => {
  const servers = json(asBytes(expectedKitFiles.claude)['.mcp.json']).mcpServers

  return RuntimeType.isJsonObject(servers) ? servers : {}
})()

const claudeMarketplace = `${JSON.stringify(
  { name: 'kitman', owner: { name: 'Kitman' }, plugins: [{ name: 'lint', source: './plugins/lint' }] },
  null,
  2
)}\n`

const kitmanServer = { command: 'kitman', args: ['mcp', 'run'] }

const codexConfig = (home: string) =>
  [
    '# >>> kitman sync: replaced on every sync',
    '[mcp_servers.kitman]',
    'command = "kitman"',
    'args = ["mcp", "run"]',
    '',
    '[mcp_servers.linear]',
    'url = "https://mcp.linear.app/mcp"',
    'bearer_token_env_var = "LINEAR_TOKEN"',
    '',
    '[mcp_servers.notes]',
    'command = "git"',
    'args = ["--version"]',
    '',
    '[marketplaces.kitman]',
    'source_type = "local"',
    `source = "${home}/.codex/codex-marketplace"`,
    '',
    '[plugins."lint@kitman"]',
    'enabled = true',
    '',
    ...['focus', 'review', 'tone', 'kitman'].flatMap(skill => [
      '[[skills.config]]',
      `path = "${home}/.codex/skills/${skill}/SKILL.md"`,
      'enabled = true',
      ''
    ]),
    '# <<< kitman sync',
    ''
  ].join('\n')

/** Kitman's own skill, which sync writes for each Harness beside the Kits'. */
const kitmanSkill = (harnesses: readonly string[]) =>
  Object.fromEntries(
    harnesses.flatMap(harness =>
      Object.entries(kitmanSkillFiles).map(([file, text]) => [`.${harness}/skills/kitman/${file}`, text])
    )
  )

describe('kitman sync', () => {
  it.live(
    "writes the person's, their Team's and their Workspace's Kits into Claude Code and Codex as a Runner would",
    () =>
      machine(['claude', 'codex'], home =>
        Effect.gen(function* () {
          yield* runEffect(['sync', '--api-url', apiUrl]).pipe(withFetch(chainOf([personalKit, teamKit, workspaceKit])))

          const {
            '.claude.json': claudeJson,
            '.claude/settings.json': claudeSettings,
            '.codex/config.toml': codexToml,
            ...kitFiles
          } = yield* homeFiles(home)

          expect(kitFiles).toEqual(
            asBytes({
              ...onMachine('claude', expectedKitFiles.claude),
              ...onMachine('codex', expectedKitFiles.codex),
              '.claude/skills/focus/SKILL.md': focus,
              '.codex/skills/focus/SKILL.md': focus,
              '.claude/kitman-marketplace/.claude-plugin/marketplace.json': claudeMarketplace,
              ...kitmanSkill(['claude', 'codex'])
            })
          )
          expect(json(claudeJson)).toEqual({
            mcpServers: Object.fromEntries([
              ...Object.entries(runnerMcpServers),
              ['kitman', { type: 'stdio', ...kitmanServer }]
            ])
          })
          expect(json(claudeSettings)).toEqual({
            extraKnownMarketplaces: {
              kitman: { source: { source: 'directory', path: `${home}/.claude/kitman-marketplace` } }
            },
            enabledPlugins: { 'lint@kitman': true }
          })
          expect(text(codexToml)).toBe(codexConfig(home))
        })
      ),
    30_000
  )

  it.live('with --harness codex writes only Codex', () =>
    machine(['claude', 'codex'], home =>
      Effect.gen(function* () {
        yield* runEffect(['sync', '--harness', 'codex', '--api-url', apiUrl]).pipe(
          withFetch(chainOf([personalKit, teamKit, workspaceKit]))
        )

        const written = Object.keys(yield* homeFiles(home))

        expect(written).toContain('.codex/config.toml')
        expect(written.filter(path => !path.startsWith('.codex/'))).toEqual([])
      })
    )
  )

  it.live('with an unknown --harness names the Harnesses it found and those it syncs', () =>
    machine(['claude', 'codex'], () =>
      Effect.gen(function* () {
        const message = yield* failureMessage(
          runEffect(['sync', '--harness', 'cursor', '--api-url', apiUrl]).pipe(withFetch(chainOf([teamKit])))
        )

        expect(message).toBe(
          'Kitman syncs no Harness "cursor". It found claude and codex here, and syncs claude, codex, opencode, pi and antigravity.'
        )
      })
    )
  )

  it.live('with no Harness found says what it looked for and how to install one', () =>
    machine([], () =>
      Effect.gen(function* () {
        const message = yield* failureMessage(
          runEffect(['sync', '--api-url', apiUrl]).pipe(withFetch(chainOf([teamKit])))
        )

        expect(message).toBe(
          [
            'Kitman found no Harness to sync. It looked for:',
            '- Pi: `pi` is not installed',
            '- Claude Code: `claude` is not installed',
            '- Codex: `codex` is not installed',
            '- Antigravity: `agy` is not installed',
            'Install and log in to one, or name one with --harness, then run kitman sync again.'
          ].join('\n')
        )
      })
    )
  )

  it.live('syncs the rest when one install has no version, warning with its name and problem', () =>
    machine(['codex'], home =>
      Effect.gen(function* () {
        const problem =
          '@acme/broken@2.0.0 is not a Kitman Kit: add `kitman kit build` to its prepack and publish again'

        yield* runEffect(['sync', '--api-url', apiUrl]).pipe(
          withFetch(chainOf([personalKit, workspaceKit], [{ name: '@acme/broken', problem }]))
        )

        const written = Object.keys(yield* homeFiles(home))

        expect(written).toEqual(expect.arrayContaining(['.codex/skills/focus/SKILL.md', '.codex/skills/tone/SKILL.md']))
        expect(yield* logged).toContain(`Warning: skipped Kit @acme/broken: ${problem}`)
      })
    )
  )

  it.live("writes an MCP server's {env:LINEAR_TOKEN} as a reference, and the Secret's value nowhere", () =>
    machine(['claude', 'codex'], home =>
      Effect.gen(function* () {
        yield* runEffect(['sync', '--api-url', apiUrl]).pipe(withFetch(chainOf([teamKit])))

        const files = yield* homeFiles(home)

        expect(json(files['.claude.json'])).toMatchObject({
          mcpServers: { linear: { headers: { Authorization: 'Bearer ${LINEAR_TOKEN}' } } }
        })
        expect(text(files['.codex/config.toml'])).toContain('bearer_token_env_var = "LINEAR_TOKEN"')
        expect(Object.entries(files).filter(([, content]) => text(content).includes(linearToken))).toEqual([])
      })
    )
  )

  it.live(
    "writes the kitman MCP server for each Harness, and a Kit's plugin into Claude Code through a local marketplace",
    () =>
      machine(['claude', 'codex'], home =>
        Effect.gen(function* () {
          yield* runEffect(['sync', '--api-url', apiUrl]).pipe(withFetch(chainOf([teamKit])))

          const files = yield* homeFiles(home)

          expect(json(files['.claude.json'])).toMatchObject({
            mcpServers: { kitman: { type: 'stdio', ...kitmanServer } }
          })
          expect(text(files['.codex/config.toml'])).toContain(
            '[mcp_servers.kitman]\ncommand = "kitman"\nargs = ["mcp", "run"]\n'
          )
          expect(text(files['.claude/kitman-marketplace/.claude-plugin/marketplace.json'])).toBe(claudeMarketplace)
          expect(text(files['.claude/kitman-marketplace/plugins/lint/.claude-plugin/plugin.json'])).toBe(
            '{ "name": "lint" }\n'
          )
          expect(json(files['.claude/settings.json'])).toEqual({
            extraKnownMarketplaces: {
              kitman: { source: { source: 'directory', path: `${home}/.claude/kitman-marketplace` } }
            },
            enabledPlugins: { 'lint@kitman': true }
          })
        })
      )
  )
})
