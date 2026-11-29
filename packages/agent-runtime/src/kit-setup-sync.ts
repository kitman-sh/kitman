import { decodeJsonString, encodePrettyJsonString } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import { tomlKeyPath, tomlTableHeader } from './config-convergence'
import {
  type ConfigValue,
  instructionsEnd,
  instructionsStart,
  antigravityPlugins,
  type KitHarness,
  type KitSetupEntry,
  materializeKitSetup,
  renderMcpServer,
  tomlInline
} from './kit-setup-materializer'
import { kitmanSkillEntry } from './platform-skill'
import { isPathWithin } from './skill-materializer'

export class KitSyncError extends Data.TaggedError('KitSyncError')<{ readonly message: string }> {}

/** What a sync left in one Harness that the next sync replaces. */
export type SyncedKits = {
  readonly skills: readonly string[]
  readonly mcpServers: readonly string[]
  /** Plugins written beside the person's own, for a Harness with no directory of Kitman's for them. */
  readonly plugins?: readonly string[]
}

type Layout = {
  /** The directory the Harness reads its user config from. */
  readonly root: string
  readonly instructions: string
  /** Where Kit plugins and their marketplace go; none for a Harness that takes no Kit plugins. */
  readonly marketplace?: string
  /** Where Kit plugins go beside the person's own, which a sync leaves alone. */
  readonly plugins?: string
  /** The JSON file and key holding its MCP servers; Codex keeps them in `config.toml`. */
  readonly mcp?: { readonly file: string; readonly key: string }
}

const layoutOf = (path: Path.Path, harness: KitHarness, home: string): Layout => {
  switch (harness) {
    case 'claude':
      return {
        root: home,
        instructions: path.join(home, '.claude/CLAUDE.md'),
        marketplace: path.join(home, '.claude/kitman-marketplace'),
        mcp: { file: path.join(home, '.claude.json'), key: 'mcpServers' }
      }
    case 'codex':
      return {
        root: path.join(home, '.codex'),
        instructions: path.join(home, '.codex/AGENTS.md'),
        marketplace: path.join(home, '.codex/codex-marketplace')
      }
    case 'pi':
      return {
        root: path.join(home, '.pi/agent'),
        instructions: path.join(home, '.pi/agent/AGENTS.md'),
        mcp: { file: path.join(home, '.pi/agent/mcp.json'), key: 'mcpServers' }
      }
    case 'opencode':
      return {
        root: path.join(home, '.config/opencode'),
        instructions: path.join(home, '.config/opencode/AGENTS.md'),
        mcp: { file: path.join(home, '.config/opencode/opencode.json'), key: 'mcp' }
      }
    // Its skills go to `~/.agents/skills`, which it shares with other agents.
    case 'antigravity':
      return {
        root: home,
        instructions: path.join(home, '.gemini/config/AGENTS.md'),
        plugins: path.join(home, antigravityPlugins),
        mcp: { file: path.join(home, '.gemini/config/mcp_config.json'), key: 'mcpServers' }
      }
  }
}

const codexBlockStart = '# >>> kitman sync: replaced on every sync'

const codexBlockEnd = '# <<< kitman sync'

/** The block the retired AgentEnvironment sync wrote; dropped so its old summary does not linger. */
const retiredInstructions = [
  '<!-- KITMAN_AGENT_ENVIRONMENT_START -->',
  '<!-- KITMAN_AGENT_ENVIRONMENT_END -->'
] as const

const withoutBlock = (text: string, start: string, end: string) => {
  const from = text.indexOf(start)
  const to = text.indexOf(end, from)

  return from === -1 || to === -1
    ? text
    : `${text.slice(0, from).trimEnd()}\n\n${text.slice(to + end.length).trimStart()}`
}

const objectAt = (value: JsonObject, key: string): JsonObject => {
  const entry = value[key]

  return RuntimeType.isJsonObject(entry) ? entry : {}
}

/** `value` with `key` set to `entries`, or without `key` when there are none. */
const withEntries = (value: JsonObject, key: string, entries: JsonObject): JsonObject => {
  const { [key]: _replaced, ...rest } = value

  return Object.keys(entries).length === 0 ? rest : { ...rest, [key]: entries }
}

const tomlKey = (key: string) => (/^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key))

const tomlTable = (header: string, value: ConfigValue) => [
  header,
  ...(Predicate.isObject(value) && !Array.isArray(value)
    ? Object.entries(value).map(([key, entry]) => `${tomlKey(key)} = ${tomlInline(entry)}`)
    : []),
  ''
]

/** `config.toml` without the last sync's block, or a table it would define twice. */
const codexConfigKept = (text: string, servers: ReadonlySet<string>) => {
  const kept: string[] = []
  let inBlock = false
  let dropping = false

  for (const line of text.split('\n')) {
    if (line === codexBlockStart) inBlock = true

    if (inBlock) {
      inBlock = line !== codexBlockEnd
      continue
    }

    const header = tomlTableHeader(line)

    if (header !== undefined) {
      const [table, name] = tomlKeyPath(header)

      dropping =
        (table === 'mcp_servers' && name !== undefined && servers.has(name)) ||
        (table === 'marketplaces' && name === 'kitman') ||
        (table === 'plugins' && name?.endsWith('@kitman') === true)
    }

    if (!dropping) kept.push(line)
  }

  return kept.join('\n').trim()
}

/**
 * Renders Kit setups, nearest first, into a person's Harness through the materializer a Runner Step uses, and writes the
 * `kitman` MCP server itself. Skills and MCP servers the previous sync wrote and this one does not are removed.
 */
export const syncKitSetup = (input: {
  readonly harness: KitHarness
  readonly kits: readonly KitSetupEntry[]
  readonly home: string
  /** How this machine starts `kitman mcp run`. */
  readonly kitman: { readonly command: string; readonly args: readonly string[] }
  readonly previous?: SyncedKits | undefined
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // The platform's own skill comes last, so a Kit's skill of the same name wins.
    const setup = materializeKitSetup(input.harness, [...input.kits, kitmanSkillEntry])
    const layout = layoutOf(path, input.harness, input.home)
    const skillsDir = path.join(layout.root, setup.skillsRoot)

    const write = (file: string, content: string | Uint8Array) =>
      Effect.andThen(
        fs.makeDirectory(path.dirname(file), { recursive: true }),
        Predicate.isUint8Array(content) ? fs.writeFile(file, content) : fs.writeFileString(file, content)
      )

    const readText = (file: string) =>
      fs.readFileString(file).pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed('')))

    const readJson = (file: string) =>
      Effect.gen(function* () {
        const text = yield* readText(file)

        const value = yield* decodeJsonString(text.trim() === '' ? '{}' : text).pipe(
          Effect.orElseSucceed(() => undefined)
        )

        if (!RuntimeType.isJsonObject(value))
          return yield* new KitSyncError({ message: `${file} is not a JSON object; fix or move it, then sync again` })

        return value
      })

    const writeJson = (file: string, value: JsonObject) =>
      Effect.flatMap(encodePrettyJsonString(value), json => write(file, `${json}\n`))

    const targets = Object.entries(setup.files).flatMap(([file, content]) => {
      if (file === setup.instructions?.path || file === '.mcp.json') return []

      const target =
        input.harness === 'claude' && file.startsWith('plugins/') && layout.marketplace !== undefined
          ? path.join(layout.marketplace, file)
          : path.join(layout.root, file)

      return [{ file, target, content }]
    })

    const astray = targets.find(
      ({ target }) =>
        !isPathWithin(path, skillsDir, target) &&
        (layout.marketplace === undefined || !isPathWithin(path, layout.marketplace, target)) &&
        (layout.plugins === undefined || !isPathWithin(path, layout.plugins, target))
    )

    if (astray !== undefined)
      return yield* new KitSyncError({ message: `A Kit's file ${astray.file} would land outside its directory` })

    const skills = [...new Set([...(input.previous?.skills ?? []), ...setup.skills])]
    const outside = skills.find(skill => path.dirname(path.join(skillsDir, skill)) !== skillsDir)

    if (outside !== undefined)
      return yield* new KitSyncError({ message: `A Kit's skill name ${outside} would land outside its directory` })

    for (const skill of skills) yield* fs.remove(path.join(skillsDir, skill), { recursive: true, force: true })

    const pluginsDir = layout.plugins
    const plugins = [...new Set([...(input.previous?.plugins ?? []), ...setup.plugins])]

    if (pluginsDir !== undefined) {
      const strayPlugin = plugins.find(plugin => path.dirname(path.join(pluginsDir, plugin)) !== pluginsDir)

      if (strayPlugin !== undefined)
        return yield* new KitSyncError({
          message: `A Kit's plugin name ${strayPlugin} would land outside its directory`
        })

      for (const plugin of plugins) yield* fs.remove(path.join(pluginsDir, plugin), { recursive: true, force: true })
    }

    if (layout.marketplace !== undefined) yield* fs.remove(layout.marketplace, { recursive: true, force: true })

    for (const { target, content } of targets) yield* write(target, content)

    if (input.harness === 'claude' && layout.marketplace !== undefined && setup.plugins.length > 0)
      yield* writeJson(path.join(layout.marketplace, '.claude-plugin/marketplace.json'), {
        name: 'kitman',
        owner: { name: 'Kitman' },
        plugins: setup.plugins.map(name => ({ name, source: `./plugins/${name}` }))
      })

    const instructions = withoutBlock(
      withoutBlock(yield* readText(layout.instructions), instructionsStart, instructionsEnd),
      ...retiredInstructions
    ).trim()

    if (setup.instructions !== undefined)
      yield* write(
        layout.instructions,
        instructions === '' ? setup.instructions.content : `${instructions}\n\n${setup.instructions.content}`
      )
    else if (instructions === '') yield* fs.remove(layout.instructions, { force: true })
    else yield* write(layout.instructions, `${instructions}\n`)

    const kitman = renderMcpServer(input.harness, {
      kind: 'stdio',
      command: input.kitman.command,
      args: [...input.kitman.args]
    })

    const servers = {
      ...(Result.isSuccess(kitman) ? { kitman: kitman.success } : undefined),
      ...setup.mcpConfig
    }

    const replaced = new Set(['kitman', ...(input.previous?.mcpServers ?? []), ...Object.keys(servers)])

    if (layout.mcp !== undefined) {
      const { file, key } = layout.mcp
      const config = yield* readJson(file)

      const kept = Object.fromEntries(Object.entries(objectAt(config, key)).filter(([name]) => !replaced.has(name)))

      yield* writeJson(
        file,
        withEntries(config, key, Object.fromEntries([...Object.entries(kept), ...Object.entries(servers)]))
      )
    }

    if (input.harness === 'codex') {
      const file = path.join(layout.root, 'config.toml')
      const kept = codexConfigKept(yield* readText(file), replaced)

      const block = [
        codexBlockStart,
        ...Object.entries(servers).flatMap(([name, server]) => tomlTable(`[mcp_servers.${tomlKey(name)}]`, server)),
        ...(setup.plugins.length === 0 || layout.marketplace === undefined
          ? []
          : [
              ...tomlTable('[marketplaces.kitman]', { source_type: 'local', source: layout.marketplace }),
              ...setup.plugins.flatMap(plugin =>
                tomlTable(`[plugins.${tomlKey(`${plugin}@kitman`)}]`, { enabled: true })
              )
            ]),
        ...setup.skills.flatMap(skill =>
          tomlTable('[[skills.config]]', { path: path.join(skillsDir, skill, 'SKILL.md'), enabled: true })
        ),
        codexBlockEnd,
        ''
      ].join('\n')

      yield* write(file, kept === '' ? block : `${kept}\n\n${block}`)
    }

    if (input.harness === 'claude' && layout.marketplace !== undefined) {
      const file = path.join(input.home, '.claude/settings.json')
      const settings = yield* readJson(file)

      const { kitman: _kitman, ...marketplaces } = objectAt(settings, 'extraKnownMarketplaces')

      const enabled = Object.fromEntries(
        Object.entries(objectAt(settings, 'enabledPlugins')).filter(([plugin]) => !plugin.endsWith('@kitman'))
      )

      const next = withEntries(
        withEntries(settings, 'extraKnownMarketplaces', {
          ...marketplaces,
          ...(setup.plugins.length === 0
            ? undefined
            : { kitman: { source: { source: 'directory', path: layout.marketplace } } })
        }),
        'enabledPlugins',
        { ...enabled, ...Object.fromEntries(setup.plugins.map(plugin => [`${plugin}@kitman`, true])) }
      )

      if (Object.keys(next).length > 0 || Object.keys(settings).length > 0) yield* writeJson(file, next)
    }

    return {
      synced: {
        skills: setup.skills,
        mcpServers: Object.keys(setup.mcpConfig),
        ...(pluginsDir === undefined ? undefined : { plugins: setup.plugins })
      } satisfies SyncedKits,
      unsupported: setup.unsupported
    }
  })
