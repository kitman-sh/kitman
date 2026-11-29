import type { AgentMcpServerRequirement, AgentSkillRequirement } from '@kitman/core'
import { kitMcpSecretNames, type SetupArchive } from '@kitman/core/kit-setup'
import { Base64 } from 'effect/encoding'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'

/** A Kit's setup, as the Run pinned it. */
export type KitSetupEntry = { readonly name: string; readonly version: string; readonly archive: SetupArchive }

export type KitHarness = 'claude' | 'codex' | 'opencode' | 'pi' | 'antigravity'

export const kitHarnesses: readonly KitHarness[] = ['claude', 'codex', 'opencode', 'pi', 'antigravity']

export const isKitHarness = (harness: string): harness is KitHarness => kitHarnesses.some(known => known === harness)

type McpTransport = AgentMcpServerRequirement['transport']

export type KitMcpServer = { readonly kit: string; readonly name: string; readonly transport: McpTransport }

/** A JSON value a Harness config holds. */
export type ConfigValue = string | number | boolean | readonly ConfigValue[] | { readonly [key: string]: ConfigValue }

export type MaterializedKitSetup = {
  /** Every file, by path relative to the home. */
  readonly files: Readonly<Record<string, string | Uint8Array>>
  /** The skill names written under `skillsRoot`, which the Harness lists. */
  readonly skills: readonly string[]
  readonly skillsRoot: string
  /** The other skill names, written under `loadableRoot` for a Step to load by name. */
  readonly loadableSkills: readonly string[]
  readonly loadableRoot: string
  /** The loadable skills that declare which repositories they fit. */
  readonly fitRules: readonly Pick<AgentSkillRequirement, 'name' | 'appliesTo'>[]
  /** The plugin names written for the Harness. */
  readonly plugins: readonly string[]
  /** The managed instructions block and the file it is in, relative to the home. */
  readonly instructions?: { readonly path: string; readonly content: string }
  readonly mcpServers: readonly KitMcpServer[]
  /** Each MCP server in the Harness's own config shape, `{env:NAME}` references kept as references. */
  readonly mcpConfig: Readonly<Record<string, ConfigValue>>
  /** What the Harness cannot take, one line each. */
  readonly unsupported: readonly string[]
}

export const instructionsStart = '<!-- KITMAN_KITS_START -->'

export const instructionsEnd = '<!-- KITMAN_KITS_END -->'

export const harnessNames: Readonly<Record<KitHarness, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
  antigravity: 'Antigravity'
}

/** The single `{env:NAME}` a value is, if it is one. */
const envReference = (value: string) => /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(value)?.[1]

const bearerReference = (value: string) => /^Bearer \{env:([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(value)?.[1]

/** `{env:NAME}` as the Harness spells it, inside a larger value too. */
const spellReferences = (harness: KitHarness, value: string) =>
  harness === 'opencode' ? value : value.replaceAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gu, '${$1}')

const spellAll = (harness: KitHarness, values: Readonly<Record<string, string>> | undefined) =>
  values === undefined
    ? undefined
    : Object.fromEntries(Object.entries(values).map(([key, value]) => [key, spellReferences(harness, value)]))

const remoteTypes: Partial<Record<KitHarness, string>> = { claude: 'http', opencode: 'remote' }

/** A server in the Harness's config shape; a failure says why Codex cannot express it. */
export const renderMcpServer = (harness: KitHarness, transport: McpTransport): Result.Result<ConfigValue, string> => {
  if (harness === 'codex') return renderCodexMcpServer(transport)

  if (harness === 'antigravity') return renderAntigravityMcpServer(transport)

  if (transport.kind === 'stdio') {
    const env = spellAll(harness, transport.env)

    if (harness === 'opencode')
      return Result.succeed({
        type: 'local',
        command: [transport.command, ...(transport.args ?? [])],
        ...(env === undefined ? undefined : { environment: env })
      })

    return Result.succeed({
      ...(harness === 'claude' ? { type: 'stdio' } : undefined),
      command: transport.command,
      ...(transport.args === undefined ? undefined : { args: transport.args }),
      ...(env === undefined ? undefined : { env })
    })
  }

  const headers = spellAll(harness, transport.headers)

  const type = remoteTypes[harness]

  return Result.succeed({
    ...(type === undefined ? undefined : { type }),
    url: transport.url,
    ...(headers === undefined ? undefined : { headers })
  })
}

const renderCodexMcpServer = (transport: McpTransport): Result.Result<ConfigValue, string> => {
  if (transport.kind === 'stdio') {
    const forwarded: string[] = []
    const literal: Record<string, string> = {}

    for (const [name, value] of Object.entries(transport.env ?? {})) {
      const reference = envReference(value)

      if (reference === name) forwarded.push(name)
      else if (kitMcpSecretNames({ kind: 'stdio', command: '', env: { [name]: value } }).length > 0)
        return Result.fail(`Codex forwards only same-named variables, and ${name} reads another`)
      else literal[name] = value
    }

    return Result.succeed({
      command: transport.command,
      ...(transport.args === undefined ? undefined : { args: transport.args }),
      ...(forwarded.length === 0 ? undefined : { env_vars: forwarded }),
      ...(Object.keys(literal).length === 0 ? undefined : { env: literal })
    })
  }

  let bearer: string | undefined
  const fromEnv: Record<string, string> = {}
  const literal: Record<string, string> = {}

  for (const [name, value] of Object.entries(transport.headers ?? {})) {
    const bearerName = bearerReference(value)
    const reference = envReference(value)

    if (name.toLowerCase() === 'authorization' && bearerName !== undefined) bearer = bearerName
    else if (reference !== undefined) fromEnv[name] = reference
    else if (kitMcpSecretNames({ kind: 'streamable_http', url: '', headers: { [name]: value } }).length > 0)
      return Result.fail(`Codex reads header ${name} only as a whole variable`)
    else literal[name] = value
  }

  return Result.succeed({
    url: transport.url,
    ...(bearer === undefined ? undefined : { bearer_token_env_var: bearer }),
    ...(Object.keys(fromEnv).length === 0 ? undefined : { env_http_headers: fromEnv }),
    ...(Object.keys(literal).length === 0 ? undefined : { http_headers: literal })
  })
}

/**
 * Antigravity expands no variable in its own MCP config and starts a server with its environment, so a same-named
 * reference is left to that and any other cannot be expressed.
 */
const renderAntigravityMcpServer = (transport: McpTransport): Result.Result<ConfigValue, string> => {
  const literal: Record<string, string> = {}
  const values = transport.kind === 'stdio' ? transport.env : transport.headers

  for (const [name, value] of Object.entries(values ?? {})) {
    if (transport.kind === 'stdio' && envReference(value) === name) continue

    if (/\{env:[A-Za-z_][A-Za-z0-9_]*\}/u.test(value))
      return Result.fail(
        transport.kind === 'stdio'
          ? `Antigravity passes on only same-named variables, and ${name} reads another`
          : `Antigravity reads no variable in header ${name}`
      )

    literal[name] = value
  }

  const kept = Object.keys(literal).length === 0 ? undefined : literal

  return Result.succeed(
    transport.kind === 'stdio'
      ? {
          command: transport.command,
          ...(transport.args === undefined ? undefined : { args: transport.args }),
          ...(kept === undefined ? undefined : { env: kept })
        }
      : { serverUrl: transport.url, ...(kept === undefined ? undefined : { headers: kept }) }
  )
}

const fileContent = (file: SetupArchive['files'][string]) =>
  'utf8' in file ? file.utf8 : Base64.decode(file.base64).pipe(Result.getOrElse(() => new Uint8Array()))

const filesUnder = (archive: SetupArchive, directory: string) =>
  Object.entries(archive.files).flatMap(([path, file]) =>
    path.startsWith(`${directory}/`) ? [[path.slice(directory.length + 1), fileContent(file)] as const] : []
  )

const json = (value: ConfigValue) => `${JSON.stringify(value, null, 2)}\n`

/** The plugin carrying every Kit's direct hooks, highest priority first. */
const hooksPlugin = 'kitman-hooks'

const shellQuote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/** First wins: one entry per name, from the first Kit in `kits` to declare it. */
const firstByName = <Entry extends { readonly name: string }>(
  kits: readonly KitSetupEntry[],
  entries: (archive: SetupArchive) => readonly Entry[] | undefined
) => {
  const seen = new Set<string>()

  return kits.flatMap(kit =>
    (entries(kit.archive) ?? []).flatMap(entry => {
      if (seen.has(entry.name)) return []
      seen.add(entry.name)

      return [{ kit, entry }]
    })
  )
}

/** Where Antigravity loads plugins from under its home directory. */
export const antigravityPlugins = '.gemini/config/plugins'

/** Under the home, where each Harness lists skills, finds Kit plugins and reads instructions. */
const skillsRoots: Readonly<Record<KitHarness, string>> = {
  claude: '.claude/skills',
  codex: 'skills',
  opencode: 'skills',
  pi: 'skills',
  antigravity: '.agents/skills'
}

const pluginRoots: Readonly<Record<KitHarness, string>> = {
  claude: 'plugins',
  codex: 'codex-marketplace/plugins',
  opencode: 'codex-marketplace/plugins',
  pi: 'codex-marketplace/plugins',
  antigravity: antigravityPlugins
}

const instructionsPaths: Readonly<Record<KitHarness, string>> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  opencode: 'AGENTS.md',
  pi: 'AGENTS.md',
  antigravity: '.gemini/config/AGENTS.md'
}

/** Antigravity's own tool events take a matcher around their handlers; its others take the handlers alone. */
const antigravityMatched: ReadonlySet<string> = new Set(['PreToolUse', 'PostToolUse'])

/** Kit hooks as Antigravity's `hooks.json`, one named hook each. */
const antigravityHooks = (hooks: readonly NonNullable<SetupArchive['setup']['hooks']>[number][]) =>
  Object.fromEntries(
    hooks.map(hook => {
      const handler = {
        type: 'command',
        command: [hook.command, ...(hook.args ?? [])].map(shellQuote).join(' '),
        ...(hook.timeoutMs === undefined ? undefined : { timeout: Math.ceil(hook.timeoutMs / 1000) })
      }

      return [
        hook.name,
        { [hook.event]: antigravityMatched.has(hook.event) ? [{ matcher: '*', hooks: [handler] }] : [handler] }
      ]
    })
  )

/** Where a Step's unlisted skills are written, outside every Harness's skill directory. */
const loadableRoot = 'kitman-skills'

/**
 * Renders Kit setups, in priority order, into the files a Harness loads from a home directory: skills, the managed
 * instructions block, plugins, hooks and MCP config. The first Kit to name a skill, plugin or MCP server wins it. Given
 * `listed`, as for a Step, only those skills go where the Harness lists them, and the rest under `loadableRoot`.
 */
export const materializeKitSetup = (
  harness: KitHarness,
  kits: readonly KitSetupEntry[],
  listed?: readonly string[]
): MaterializedKitSetup => {
  const files: Record<string, string | Uint8Array> = {}
  const unsupported: string[] = []
  const skillsRoot = skillsRoots[harness]
  const skills = firstByName(kits, archive => archive.setup.skills)
  const isListed = (name: string) => listed === undefined || listed.includes(name)
  const written: (Pick<AgentSkillRequirement, 'name' | 'appliesTo'> & { readonly listed: boolean })[] = []

  for (const { kit, entry } of skills) {
    const source = entry.source

    if (source.kind !== 'local_path') {
      unsupported.push(`Kit ${kit.name} skill ${entry.name}: its archive holds no files for a ${source.kind} source`)
      continue
    }

    const root = isListed(entry.name) ? skillsRoot : loadableRoot

    for (const [path, content] of filesUnder(kit.archive, source.path)) files[`${root}/${entry.name}/${path}`] = content
    written.push({
      name: entry.name,
      listed: isListed(entry.name),
      ...(entry.appliesTo === undefined ? undefined : { appliesTo: entry.appliesTo })
    })
  }

  const plugins = firstByName(kits, archive => archive.setup.plugins)
  const pluginRoot = pluginRoots[harness]
  const writtenPlugins: string[] = []

  for (const { kit, entry } of plugins) {
    const source = entry.sources.find(candidate => candidate.kind === 'local_path')

    if (harness === 'opencode' || harness === 'pi') {
      unsupported.push(
        `Kit ${kit.name} plugin ${entry.name}: ${harnessNames[harness]} installs plugins only from npm itself, so a Runner gives it no Kit plugins`
      )
      continue
    }

    if (source === undefined) continue

    for (const [path, content] of filesUnder(kit.archive, source.path))
      files[`${pluginRoot}/${entry.name}/${path}`] = content

    // Antigravity loads a plugin by its own manifest; a Kit plugin made for Claude Code or Codex has none.
    if (
      harness === 'antigravity' &&
      files[`${pluginRoot}/${entry.name}/plugin.json`] === undefined &&
      files[`${pluginRoot}/${entry.name}/.antigravity-plugin/plugin.json`] === undefined
    )
      files[`${pluginRoot}/${entry.name}/plugin.json`] = json({ name: entry.name })
    writtenPlugins.push(entry.name)
  }

  const hooks = kits.flatMap(kit => (kit.archive.setup.hooks ?? []).map(hook => ({ kit, hook })))

  if (hooks.length > 0 && (harness === 'opencode' || harness === 'pi'))
    for (const { kit, hook } of hooks)
      unsupported.push(`Kit ${kit.name} hook ${hook.name}: ${harnessNames[harness]} takes no Kit hooks`)
  else if (hooks.length > 0) {
    const events: Record<string, ConfigValue[]> = {}

    for (const { hook } of hooks)
      (events[hook.event] ??= []).push({
        hooks: [
          {
            type: 'command',
            command: [hook.command, ...(hook.args ?? [])].map(shellQuote).join(' '),
            ...(hook.timeoutMs === undefined ? undefined : { timeout: Math.ceil(hook.timeoutMs / 1000) })
          }
        ]
      })

    let name = hooksPlugin

    for (let suffix = 2; plugins.some(({ entry }) => entry.name === name); suffix++) name = `${hooksPlugin}-${suffix}`

    if (harness === 'antigravity') {
      files[`${pluginRoot}/${name}/plugin.json`] = json({ name })
      files[`${pluginRoot}/${name}/hooks.json`] = json(antigravityHooks(hooks.map(({ hook }) => hook)))
    } else {
      files[`${pluginRoot}/${name}/.claude-plugin/plugin.json`] = json({ name })
      files[`${pluginRoot}/${name}/.codex-plugin/plugin.json`] = json({ name, hooks: './hooks/hooks.json' })
      files[`${pluginRoot}/${name}/hooks/hooks.json`] = json({ hooks: events })
    }

    writtenPlugins.push(name)
  }

  for (const kit of kits) {
    for (const permission of kit.archive.setup.permissions ?? [])
      unsupported.push(`Kit ${kit.name} permission ${permission.key}: a Runner's Harness takes no Kit permissions`)

    for (const setting of kit.archive.setup.harnessSettings ?? [])
      unsupported.push(`Kit ${kit.name} harness setting ${setting.key}: a Runner's Harness takes no Kit settings`)
  }

  if (harness === 'codex' && writtenPlugins.length > 0)
    files['codex-marketplace/.agents/plugins/marketplace.json'] = json({
      name: 'kitman',
      interface: { displayName: 'Kitman' },
      plugins: writtenPlugins.map(name => ({
        name,
        source: { source: 'local', path: `./plugins/${name}` },
        policy: { installation: 'INSTALLED_BY_DEFAULT', authentication: 'ON_INSTALL' },
        category: 'Productivity'
      }))
    })

  const sections = kits.flatMap(kit => {
    const path = kit.archive.setup.instructions
    const file = path === undefined ? undefined : kit.archive.files[path]

    return file === undefined || !('utf8' in file) ? [] : [`## ${kit.name}\n\n${file.utf8.trim()}`]
  })

  const instructions =
    sections.length === 0
      ? undefined
      : {
          path: instructionsPaths[harness],
          content: `${instructionsStart}\n${sections.join('\n\n')}\n${instructionsEnd}\n`
        }

  if (instructions !== undefined) files[instructions.path] = instructions.content

  const mcpServers: KitMcpServer[] = []
  const mcpConfig: Record<string, ConfigValue> = {}

  for (const { kit, entry } of firstByName(kits, archive => archive.setup.mcpServers)) {
    const rendered = renderMcpServer(harness, entry.transport)

    if (Result.isFailure(rendered)) {
      unsupported.push(`Kit ${kit.name} MCP server ${entry.name}: ${rendered.failure}`)
      continue
    }

    mcpServers.push({ kit: kit.name, name: entry.name, transport: entry.transport })
    mcpConfig[entry.name] = rendered.success
  }

  if (harness === 'claude' && mcpServers.length > 0) files['.mcp.json'] = json({ mcpServers: mcpConfig })

  return {
    files,
    skills: written.flatMap(skill => (skill.listed ? [skill.name] : [])),
    skillsRoot,
    loadableSkills: written.flatMap(skill => (skill.listed ? [] : [skill.name])),
    fitRules: written.flatMap(({ name, listed, appliesTo }) =>
      listed || appliesTo === undefined ? [] : [{ name, appliesTo }]
    ),
    loadableRoot,
    plugins: writtenPlugins,
    ...(instructions === undefined ? undefined : { instructions }),
    mcpServers,
    mcpConfig,
    unsupported
  }
}

/** A config value as a TOML inline value, for a Codex `-c` override. */
export const tomlInline = (value: ConfigValue): string => {
  if (Predicate.isString(value)) return JSON.stringify(value)

  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value)

  if (Array.isArray(value)) return `[${value.map(tomlInline).join(', ')}]`

  return `{ ${Object.entries(value)
    .map(([key, entry]) => `${/^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key)} = ${tomlInline(entry)}`)
    .join(', ')} }`
}
