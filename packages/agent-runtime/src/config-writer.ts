import * as RuntimeType from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import {
  findForbiddenAgentEnvironmentSecretPath,
  isSyncKitHashValid,
  isSyncKitSafe,
  type AgentEnvironment,
  type SyncKit,
  type AgentEnvironmentSource,
  type AgentHarnessId,
  type AgentMcpServerRequirement
} from '@kitman/core'
import type { MaterializedPlugin, MaterializedSkill } from './skill-materializer'
import { writeAgentEnvironmentConfigFile } from './config-convergence'
import { optionalEnv } from './env'
import { SourceResolver } from './source-resolver'

type AgentEnvironmentConfigOperation = {
  readonly kind: 'write_file'
  readonly path: string
  readonly description: string
  readonly content: string
  readonly sources: readonly string[]
  readonly keepKitmanPlugins?: true
  readonly keepPackages?: readonly string[]
}

type AgentEnvironmentConfigSyncIssue = {
  readonly message: string
  readonly source?: string
}

export type AgentEnvironmentConfigSyncPlan = {
  readonly harness: AgentHarnessId
  readonly operations: readonly AgentEnvironmentConfigOperation[]
  readonly warnings: readonly AgentEnvironmentConfigSyncIssue[]
  readonly syncKitHash?: string
  readonly kitRefs?: readonly SyncKit['kitRefs'][number][]
}

type PreviewAgentEnvironmentConfigSyncInput = {
  readonly environment: AgentEnvironment
  readonly rootDir?: string
  readonly scope?: 'project' | 'user'
  readonly mcpCredentialName?: string
  readonly materializedSkills?: readonly MaterializedSkill[]
  readonly materializedPlugins?: readonly MaterializedPlugin[]
  readonly skippedPlugins?: readonly string[]
  readonly noInstall?: boolean
  readonly versions?: 'declared' | 'latest'
  readonly syncKit?: SyncKit
}

/** Preview input plus the path helpers and home directory the renderers resolve against. */
type PreviewContext = PreviewAgentEnvironmentConfigSyncInput & {
  readonly path: Path.Path
  readonly home: string | undefined
  /** Package plugins whose version could not be resolved; whatever version is registered stays. */
  readonly unresolvedPlugins?: readonly ResolvedPlugin[]
}

type MutablePlan = {
  readonly operations: AgentEnvironmentConfigOperation[]
  readonly warnings: AgentEnvironmentConfigSyncIssue[]
  readonly issues: AgentEnvironmentConfigSyncIssue[]
}

type ResolvedMcpServer = AgentEnvironment['mcpServers'][number]

type ResolvedSkill = AgentEnvironment['skills'][number]

type ResolvedPlugin = AgentEnvironment['plugins'][number]

type RenderedConfigValue = string | number | boolean | null | RenderedConfigObject | readonly RenderedConfigValue[]

type RenderedConfigObject = { [key: string]: RenderedConfigValue }

const Sources = {
  opencodeMcp: 'https://opencode.ai/docs/mcp-servers/',
  opencodeSkills: 'https://opencode.ai/docs/skills/',
  opencodePlugins: 'https://opencode.ai/docs/plugins/',
  codexMcp: 'https://developers.openai.com/codex/mcp',
  codexSkills: 'https://developers.openai.com/codex/skills',
  codexPlugins: 'https://developers.openai.com/codex/plugins',
  claudeMcp: 'https://docs.anthropic.com/en/docs/claude-code/mcp',
  claudePlugins: 'https://docs.anthropic.com/en/docs/claude-code/plugins',
  skillsSh: 'https://skills.sh',
  piReadme: 'https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/README.md',
  piMcpAdapter: 'https://github.com/nicobailon/pi-mcp-adapter'
}

export class AgentEnvironmentConfigSyncError extends Data.TaggedError('AgentEnvironmentConfigSyncError')<{
  readonly issues: readonly AgentEnvironmentConfigSyncIssue[]
}> {
  override get message() {
    return `AgentEnvironment config sync failed: ${this.issues.map(issue => issue.message).join('; ')}`
  }
}

export const previewAgentEnvironmentConfigSync = Effect.fnUntraced(function* (
  previewInput: PreviewAgentEnvironmentConfigSyncInput
): Effect.fn.Return<AgentEnvironmentConfigSyncPlan, AgentEnvironmentConfigSyncError, Path.Path> {
  const input: PreviewContext = { ...previewInput, path: yield* Path.Path, home: yield* optionalEnv('HOME') }
  const plan: MutablePlan = { operations: [], warnings: [], issues: [] }
  const secretPath = findForbiddenAgentEnvironmentSecretPath(input.environment)

  if (secretPath !== undefined) {
    plan.issues.push({ message: `AgentEnvironment output contains forbidden secret-like value at ${secretPath}` })
  }

  if (input.syncKit?.status === 'blocked' || (input.syncKit?.blockers.length ?? 0) > 0) {
    plan.issues.push({
      message: `Sync Kit is blocked; repair its pinned bindings before writing ${input.environment.harness} config.`,
      ...(input.syncKit?.blockers[0] === undefined ? undefined : { source: input.syncKit.blockers[0] })
    })
  }

  if (input.syncKit !== undefined && !isSyncKitHashValid(input.syncKit)) {
    plan.issues.push({
      message: 'Sync Kit hash does not match its resolved bindings; discard the stale preview before writing config.'
    })
  }

  if (input.syncKit !== undefined && !isSyncKitSafe(input.syncKit)) {
    plan.issues.push({ message: 'Sync Kit contains unsafe durable values; discard the preview before writing config.' })
  }

  const syncKitPath = input.syncKit === undefined ? undefined : findForbiddenAgentEnvironmentSecretPath(input.syncKit)

  if (syncKitPath !== undefined)
    plan.issues.push({ message: `Sync Kit contains forbidden secret-like value at ${syncKitPath}` })

  const context = { ...input, ...(yield* resolvePackagePlugins(input, plan)) }

  if (context.environment.harness === 'opencode') renderOpenCode(context, plan)
  else if (context.environment.harness === 'codex') renderCodex(context, plan)
  else if (context.environment.harness === 'claude-code') renderClaudeCode(context, plan)
  else if (context.environment.harness === 'pi') renderPi(context, plan)

  renderSkillFiles(context, plan)
  renderManifest(context, plan)

  if (plan.operations.some(operation => isUnsafeConfigWritePath(operation.path))) {
    plan.issues.push({ message: 'AgentEnvironment config sync produced an unsafe relative write path.' })
  }

  if (plan.issues.length > 0) return yield* new AgentEnvironmentConfigSyncError({ issues: plan.issues })

  return {
    harness: input.environment.harness,
    operations: plan.operations,
    warnings: plan.warnings,
    ...(input.syncKit === undefined
      ? undefined
      : { syncKitHash: input.syncKit.syncKitHash, kitRefs: input.syncKit.kitRefs })
  }
})

/**
 * Pins OpenCode and Pi package plugins that name no version, or every one when the user chose the latest versions, to
 * npm's latest, so each sync follows new releases.
 */
const resolvePackagePlugins = (input: PreviewContext, plan: MutablePlan) =>
  Effect.gen(function* () {
    const harness = input.environment.harness

    if (input.noInstall === true || (harness !== 'opencode' && harness !== 'pi'))
      return { environment: input.environment, unresolvedPlugins: [] }
    const resolver = yield* SourceResolver
    const unresolvedPlugins: ResolvedPlugin[] = []

    const plugins = yield* Effect.forEach(input.environment.plugins, plugin => {
      const source = packageSource(plugin)

      if (source === undefined || (source.version !== undefined && input.versions !== 'latest'))
        return Effect.succeed([plugin])

      return resolver.npmLatest(source.packageName).pipe(
        Effect.map(version => [
          {
            ...plugin,
            item: {
              ...plugin.item,
              sources: [
                { ...source, version },
                ...plugin.item.sources.filter(candidate => candidate !== source)
              ] as const
            }
          }
        ]),
        Effect.catch(error =>
          Effect.sync(() => {
            const issue = {
              message: `Kitman could not resolve plugin ${plugin.item.name} from npm package ${source.packageName}: ${error.message}`,
              source: sourceLabel(plugin.source)
            }

            if (plugin.item.policy === 'required') plan.issues.push(issue)
            else {
              plan.warnings.push(issue)
              unresolvedPlugins.push(plugin)
            }

            return []
          })
        )
      )
    })

    return { environment: { ...input.environment, plugins: plugins.flat() }, unresolvedPlugins }
  })

/** Writes a previewed config plan, merging into existing harness config files. */
export const applyAgentEnvironmentConfigSync = Effect.fnUntraced(function* (plan: AgentEnvironmentConfigSyncPlan) {
  if (plan.operations.some(operation => isUnsafeConfigWritePath(operation.path)))
    return yield* new AgentEnvironmentConfigSyncError({
      issues: [{ message: 'AgentEnvironment config apply rejected an unsafe relative write path.' }]
    })

  for (const operation of plan.operations)
    yield* writeAgentEnvironmentConfigFile(operation.path, operation.content, {
      kitmanPlugins: operation.keepKitmanPlugins === true,
      ...(operation.keepPackages === undefined ? undefined : { packages: operation.keepPackages })
    })

  return plan
})

const SafeModelReference =
  /^(?!.*(?:https?:\/\/|ftp:\/\/|file:\/\/|Bearer\s|secret|token|password))(?!.*(?:^|[\s])(?:\/|~\/|[A-Za-z]:\\\\))[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,239}$/iu

function renderModelSetting(input: PreviewContext, plan: MutablePlan): string | undefined {
  const candidates: Array<{
    readonly value: string
    readonly policy: 'recommended' | 'required'
    readonly source?: string
  }> = []

  for (const entry of input.environment.harnessSettings) {
    const key = entry.item.key.toLowerCase()

    if (key !== 'model' && key !== 'modelprofile' && key !== 'model_profile') {
      reportUnsupported(
        plan,
        entry.item.policy,
        `harness setting ${entry.item.key}`,
        input.environment.harness,
        'this writer only renders the non-secret model profile setting natively',
        undefined
      )
      continue
    }

    const value = entry.item.value
    let candidate: string | undefined

    if (RuntimeType.isString(value)) candidate = value.trim()
    else if (RuntimeType.isObject(value) && value !== null) {
      candidate =
        readStringProperty(value, 'model') ??
        readStringProperty(value, 'modelRef') ??
        readStringProperty(value, 'profileRef')
    }

    if (candidate === undefined || !SafeModelReference.test(candidate)) {
      reportUnsupported(
        plan,
        entry.item.policy,
        `harness setting ${entry.item.key}`,
        input.environment.harness,
        'model settings must use a non-secret model or profile reference',
        undefined
      )
      continue
    }

    candidates.push({ value: candidate, policy: entry.item.policy })
  }

  for (const binding of input.syncKit?.bindings ?? []) {
    if (binding.model === undefined) continue

    if (binding.harness !== undefined && binding.harness.id !== input.environment.harness) continue
    const candidate = binding.model.modelRef

    if (!SafeModelReference.test(candidate)) {
      reportUnsupported(
        plan,
        binding.model.policy,
        `Sync Kit model ${candidate}`,
        input.environment.harness,
        'model settings must use a non-secret model or profile reference',
        binding.model.contributedBy[0]?.kitRef
      )
      continue
    }

    const source = binding.model.contributedBy[0]?.kitRef
    candidates.push({
      value: candidate,
      policy: binding.model.policy,
      ...(source === undefined ? undefined : { source })
    })
  }

  const distinct = [...new Set(candidates.map(candidate => candidate.value))]

  if (distinct.length > 1) {
    const required = candidates.some(candidate => candidate.policy === 'required')
    reportUnsupported(
      plan,
      required ? 'required' : 'recommended',
      `model profiles for ${input.environment.harness}`,
      input.environment.harness,
      'multiple model profiles cannot be represented in one harness config; choose a model per Step in the Loop',
      candidates.find(candidate => candidate.source !== undefined)?.source
    )

    return undefined
  }

  return distinct[0]
}

function readStringProperty<ValueObject extends object>(value: ValueObject, key: string): string | undefined {
  const candidate = Object.getOwnPropertyDescriptor(value, key)?.value

  return RuntimeType.isString(candidate) && candidate.trim().length > 0 ? candidate.trim() : undefined
}

function renderOpenCode(input: PreviewContext, plan: MutablePlan) {
  const mcp = objectMap(input.environment.mcpServers, server => renderOpenCodeMcpServer(input, server, plan))
  const plugins = renderOpenCodePlugins(input.environment.plugins, plan)
  const model = renderModelSetting(input, plan)
  const skillPermission = Object.fromEntries((input.materializedSkills ?? []).map(skill => [skill.name, 'allow']))

  plan.operations.push({
    kind: 'write_file',
    path: targetPath(input, 'opencode.json'),
    description: 'OpenCode project config for Kitman AgentEnvironment MCP servers and package plugins.',
    ...keepUnresolvedPackages(input),
    content: json({
      $schema: 'https://opencode.ai/config.json',
      ...(model === undefined ? undefined : { model }),
      ...(Object.keys(mcp).length === 0 ? undefined : { mcp }),
      ...(plugins.length === 0 ? undefined : { plugin: plugins }),
      ...(Object.keys(skillPermission).length === 0 ? undefined : { permission: { skill: skillPermission } })
    }),
    sources: [Sources.opencodeMcp, Sources.opencodePlugins]
  })
}

function renderCodex(input: PreviewContext, plan: MutablePlan) {
  const serverBlocks: string[] = []
  const model = renderModelSetting(input, plan)
  const credentialName = input.mcpCredentialName?.trim() || 'OpenCode'

  for (const server of input.environment.mcpServers) {
    const block = renderCodexMcpServer(input, server, plan, credentialName)

    if (block !== undefined) serverBlocks.push(block)
  }

  const materializedPlugins = input.materializedPlugins ?? []
  const pluginBlocks = renderCodexPlugins(materializedPlugins)

  for (const plugin of unhandledPlugins(input))
    reportUnsupported(
      plan,
      plugin.item.policy,
      `plugin ${plugin.item.name}`,
      input.environment.harness,
      input.scope !== 'user' && plugin.item.sources.some(source => source.kind === 'git')
        ? 'Codex git plugins install only at user scope'
        : unsupportedPluginReason(plugin),
      sourceLabel(plugin.source)
    )

  renderCodexInstructions(input, plan)

  plan.operations.push({
    kind: 'write_file',
    path: targetPath(input, '.codex/config.toml'),
    description: 'Codex project config.toml MCP server entries for Kitman AgentEnvironment.',
    ...((input.skippedPlugins ?? []).length === 0 ? undefined : { keepKitmanPlugins: true }),
    content:
      serverBlocks.length === 0 && pluginBlocks.length === 0 && model === undefined
        ? '# Kitman Codex MCP config generated by kitman sync\n'
        : `${[...(model === undefined ? [] : [`model = ${tomlString(model)}`]), ...serverBlocks, ...pluginBlocks].join('\n\n')}\n`,
    sources: [Sources.codexMcp, Sources.codexPlugins]
  })
}

function renderCodexInstructions(input: PreviewContext, plan: MutablePlan) {
  const lines = [
    '# Kitman AgentEnvironment',
    '',
    'This file is generated by `kitman sync` from non-secret Kitman AgentEnvironment configuration. Do not paste secrets here.',
    '',
    '## Synced Harness',
    '',
    '- Harness: codex',
    '- Secrets: not synced; use the referenced local environment variables or existing harness login.',
    '',
    ...markdownSection(
      'MCP Servers',
      input.environment.mcpServers.map(
        entry => `${entry.item.name} (${entry.item.policy}, ${entry.item.transport.kind})`
      )
    ),
    ...markdownSection(
      'Skills',
      input.environment.skills.map(entry => `${entry.item.name} (${entry.item.policy})`)
    ),
    ...markdownSection(
      'Plugins',
      input.environment.plugins.map(entry => `${entry.item.name} (${entry.item.policy}, ${sourceKinds(entry, ', ')})`)
    ),
    ...markdownSection(
      'Harness Settings',
      input.environment.harnessSettings.map(
        entry => `${entry.item.key}: ${safeInstructionValue(entry.item.value)} (${entry.item.policy})`
      )
    ),
    ...markdownSection(
      'Permissions',
      input.environment.permissions.map(
        entry => `${entry.item.key}: ${markdownValue(entry.item.value)} (${entry.item.policy})`
      )
    ),
    ...markdownSection(
      'Hooks',
      input.environment.hooks.map(
        entry =>
          `${entry.item.name}: ${entry.item.event} -> ${safeCommandValue(entry.item.command, entry.item.args)} (${entry.item.policy})`
      )
    ),
    ...markdownSection(
      'Runtime Constraints',
      input.environment.runtimeConstraints.map(
        entry => `${entry.item.key}: ${markdownValue(entry.item.value)} (${entry.item.policy})`
      )
    ),
    ...markdownSection(
      'Sandbox Policy Requirements',
      input.environment.sandboxPolicyRequirements.map(
        entry => `${entry.item.key}: ${markdownValue(entry.item.value)} (${entry.item.policy})`
      )
    ),
    ...markdownSection(
      'Provider Auth References',
      input.environment.providerAuthRefs.map(
        entry => `${entry.item.provider}: ${entry.item.kind} (${entry.item.policy})`
      )
    ),
    ...markdownSection(
      'Runner Secret References',
      input.environment.runnerSecretRefs.map(
        entry => `${entry.item.name} (${entry.item.policy}, ${entry.item.source.kind})`
      )
    )
  ]

  plan.operations.push({
    kind: 'write_file',
    path: targetPath(input, 'AGENTS.md'),
    description: 'Codex project instructions summarizing the Kitman-managed AgentEnvironment.',
    content: `${lines.join('\n').trimEnd()}\n`,
    sources: [Sources.codexSkills, Sources.codexMcp, Sources.codexPlugins]
  })
}

function renderClaudeCode(input: PreviewContext, plan: MutablePlan) {
  const mcpServers = objectMap(input.environment.mcpServers, server => renderClaudeMcpServer(input, server, plan))
  renderUnsupportedPlugins(unhandledPlugins(input), input.environment.harness, plan)
  const model = renderModelSetting(input, plan)
  const skillOverrides = Object.fromEntries((input.materializedSkills ?? []).map(skill => [skill.name, 'on']))

  if (Object.keys(mcpServers).length > 0 || Object.keys(skillOverrides).length > 0) {
    plan.operations.push({
      kind: 'write_file',
      path: targetPath(input, '.mcp.json'),
      description: 'Claude Code project-scoped MCP server config for Kitman AgentEnvironment.',
      content: json({
        ...(Object.keys(mcpServers).length === 0 ? undefined : { mcpServers }),
        ...(Object.keys(skillOverrides).length === 0 ? undefined : { skillOverrides })
      }),
      sources: [Sources.claudeMcp, Sources.claudePlugins]
    })
  }

  if (model !== undefined) {
    plan.operations.push({
      kind: 'write_file',
      path: targetPath(input, '.claude/settings.json'),
      description: 'Claude Code settings generated from the resolved non-secret model profile.',
      content: json({ model }),
      sources: [Sources.claudeMcp]
    })
  }
}

function renderPi(input: PreviewContext, plan: MutablePlan) {
  const credentialName = input.mcpCredentialName?.trim() || 'Pi'
  const model = renderModelSetting(input, plan)

  const mcpServers = objectMap(input.environment.mcpServers, server =>
    renderPiMcpServer(input, server, plan, credentialName)
  )

  const packages = [
    ...(Object.keys(mcpServers).length === 0 ? [] : ['npm:pi-mcp-adapter']),
    ...renderPiPlugins(input.environment.plugins, plan)
  ]

  plan.operations.push({
    kind: 'write_file',
    path: targetPath(input, '.pi/settings.json'),
    description: 'Pi project settings generated from resolved non-secret MCP and model intent.',
    ...keepUnresolvedPackages(input),
    content: json({
      ...(packages.length === 0 ? undefined : { packages }),
      ...(model === undefined ? undefined : { model })
    }),
    sources: [Sources.piReadme, Sources.piMcpAdapter]
  })

  plan.operations.push({
    kind: 'write_file',
    path: targetPath(input, '.pi/mcp.json'),
    description: 'Pi MCP adapter config for Kitman AgentEnvironment MCP servers.',
    content: json({ mcpServers }),
    sources: [Sources.piMcpAdapter]
  })
}

function renderPiPlugins(plugins: readonly ResolvedPlugin[], plan: MutablePlan) {
  const packages: string[] = []

  for (const plugin of plugins) {
    const source = packageSource(plugin)

    if (source) {
      packages.push(`npm:${packageReference(source.packageName, source.version)}`)
      continue
    }

    reportUnsupported(
      plan,
      plugin.item.policy,
      `plugin ${plugin.item.name}`,
      'pi',
      'Pi package plugins require an npm package source',
      sourceLabel(plugin.source)
    )
  }

  return [...new Set(packages)]
}

function renderOpenCodeMcpServer(
  input: PreviewContext,
  server: ResolvedMcpServer,
  plan: MutablePlan
): RenderedConfigObject | undefined {
  const transport = server.item.transport

  if (transport.kind === 'stdio') {
    const environment = renderJsonEnvMap(transport.env, server.item, 'opencode', plan)

    return {
      type: 'local',
      command: [
        resolveKitmanCliMcpCommand(input, server, transport.command),
        ...resolveKitmanCliMcpArgs(input, server, transport.args ?? [])
      ],
      enabled: true,
      ...(environment === undefined ? undefined : { environment })
    }
  }

  const headers = renderJsonHeaders(transport.headers, server.item, 'opencode', plan)

  return {
    type: 'remote',
    url: transport.url,
    enabled: true,
    ...(headers === undefined ? undefined : { headers })
  }
}

function renderClaudeMcpServer(
  input: PreviewContext,
  server: ResolvedMcpServer,
  plan: MutablePlan
): RenderedConfigObject | undefined {
  const transport = server.item.transport

  if (transport.kind === 'stdio') {
    const env = renderJsonEnvMap(transport.env, server.item, 'claude-code', plan)
    const args = resolveKitmanCliMcpArgs(input, server, transport.args ?? [])

    return {
      type: 'stdio',
      command: transport.command,
      ...(args.length === 0 ? undefined : { args }),
      ...(env === undefined ? undefined : { env })
    }
  }

  const headers = renderJsonHeaders(transport.headers, server.item, 'claude-code', plan)

  return {
    type: 'http',
    url: transport.url,
    ...(headers === undefined ? undefined : { headers })
  }
}

function renderPiMcpServer(
  input: PreviewContext,
  server: ResolvedMcpServer,
  plan: MutablePlan,
  credentialName: string
): RenderedConfigObject | undefined {
  const transport = server.item.transport

  if (transport.kind === 'stdio') {
    const env = renderPiEnvMap(transport.env, server.item, plan)
    const args = resolvePiMcpArgs(input, server, transport.args ?? [], credentialName)

    return {
      command: resolveKitmanCliMcpCommand(input, server, transport.command),
      ...(args.length === 0 ? undefined : { args }),
      ...(env === undefined ? undefined : { env })
    }
  }

  const headers = renderPiHeaders(transport.headers, server.item, plan)

  return {
    url: transport.url,
    ...(headers === undefined ? undefined : { headers })
  }
}

function renderCodexMcpServer(
  input: PreviewContext,
  server: ResolvedMcpServer,
  plan: MutablePlan,
  credentialName: string
): string | undefined {
  const key = tomlTableKey(server.item.name)
  const transport = server.item.transport
  const lines = [`[mcp_servers.${key}]`]

  if (transport.kind === 'stdio') {
    lines.push(`command = ${tomlString(resolveKitmanCliMcpCommand(input, server, transport.command))}`)
    const args = resolveCodexMcpArgs(input, server, transport.args ?? [])

    if (server.item.name === 'kitman' && !hasNameArgument(args) && credentialName.length > 0) {
      args.push('--name', credentialName)
    }

    if (args.length > 0) lines.push(`args = ${tomlArray(args)}`)
    const env = renderCodexEnv(transport.env, server.item, plan)

    if (env.length > 0) lines.push(...env)
  } else {
    lines.push(`url = ${tomlString(transport.url)}`)
    const auth = renderCodexHeaders(transport.headers, server.item, plan)

    if (auth.length > 0) lines.push(...auth)
  }

  lines.push('enabled = true')

  if (server.item.policy === 'required') lines.push('required = true')

  return lines.join('\n')
}

function resolveCodexMcpArgs(input: PreviewContext, server: ResolvedMcpServer, args: readonly string[]) {
  return resolveKitmanCliMcpArgs(input, server, args)
}

function resolvePiMcpArgs(
  input: PreviewContext,
  server: ResolvedMcpServer,
  args: readonly string[],
  credentialName: string
) {
  const resolved = resolveKitmanCliMcpArgs(input, server, args)

  if (isKitmanCliMcpServer(server) && !hasNameArgument(resolved) && credentialName.length > 0) {
    resolved.push('--name', credentialName)
  }

  return resolved
}

function resolveKitmanCliMcpArgs(input: PreviewContext, server: ResolvedMcpServer, args: readonly string[]) {
  if (!isKitmanCliMcpServer(server)) return [...args]

  return args.map(arg => (arg === 'apps/cli/src/index.ts' ? resolveLocalPath(input, arg) : arg))
}

function resolveKitmanCliMcpCommand(input: PreviewContext, server: ResolvedMcpServer, command: string) {
  if (!isKitmanCliMcpServer(server) || command !== 'kitman') return command

  if (input.scope !== 'user') return command

  return input.path.join(input.rootDir ?? input.home ?? '.', '.local', 'bin', 'kitman')
}

function resolveLocalPath(input: PreviewContext, path: string) {
  return input.path.resolve(input.rootDir ?? '.', path)
}

function hasNameArgument(args: readonly string[]) {
  return args.some((item, index) => item === '--name' && args[index + 1] !== undefined)
}

function renderOpenCodePlugins(plugins: readonly ResolvedPlugin[], plan: MutablePlan) {
  const packages: string[] = []

  for (const plugin of plugins) {
    const source = packageSource(plugin)

    if (source) {
      packages.push(packageReference(source.packageName, source.version))
      continue
    }

    reportUnsupported(
      plan,
      plugin.item.policy,
      `plugin ${plugin.item.name}`,
      'opencode',
      'this writer only has source-verified OpenCode plugin config for package sources',
      sourceLabel(plugin.source)
    )
  }

  return packages
}

function keepUnresolvedPackages(input: PreviewContext) {
  const packages = (input.unresolvedPlugins ?? []).flatMap(plugin => packageSource(plugin)?.packageName ?? [])

  return packages.length === 0 ? undefined : { keepPackages: packages }
}

function unhandledPlugins(input: PreviewContext) {
  const handled = new Set([
    ...(input.materializedPlugins ?? []).map(plugin => plugin.name),
    ...(input.skippedPlugins ?? [])
  ])

  return input.environment.plugins.filter(plugin => !handled.has(plugin.item.name))
}

function renderCodexPlugins(plugins: readonly MaterializedPlugin[]) {
  const marketplaceRoot = plugins[0]?.marketplaceRoot

  if (marketplaceRoot === undefined) return []

  return [
    `[marketplaces.kitman]\nsource_type = "local"\nsource = ${tomlString(marketplaceRoot)}`,
    ...plugins.map(plugin => `[plugins.${tomlString(`${plugin.name}@kitman`)}]\nenabled = true`)
  ]
}

function renderUnsupportedPlugins(plugins: readonly ResolvedPlugin[], harness: AgentHarnessId, plan: MutablePlan) {
  for (const plugin of plugins) {
    reportUnsupported(
      plan,
      plugin.item.policy,
      `plugin ${plugin.item.name}`,
      harness,
      unsupportedPluginReason(plugin),
      sourceLabel(plugin.source)
    )
  }
}

function unsupportedPluginReason(plugin: ResolvedPlugin) {
  return `this writer has no source-verified plugin installer for ${sourceKinds(plugin, ' or ')} sources`
}

function packageSource(plugin: ResolvedPlugin) {
  return plugin.item.sources.find(source => source.kind === 'package')
}

function sourceKinds(plugin: ResolvedPlugin, separator: string) {
  return [...new Set(plugin.item.sources.map(source => source.kind))].join(separator)
}

function renderSkillFiles(input: PreviewContext, plan: MutablePlan) {
  const materializedSkillNames = new Set((input.materializedSkills ?? []).map(skill => skill.name))

  for (const skill of input.environment.skills) {
    if (materializedSkillNames.has(skill.item.name)) continue
    const content = skillFileContent(skill, input.environment.harness, plan)

    if (content === undefined) continue
    const path = `${skillBasePath(input.environment.harness)}/${skillSlug(skill.item.name)}/SKILL.md`

    plan.operations.push({
      kind: 'write_file',
      path: targetPath(input, path),
      description: `Agent skill ${skill.item.name} rendered from Kitman content.`,
      content,
      sources: skillSources(skill, input.environment.harness)
    })
  }
}

function skillFileContent(skill: ResolvedSkill, harness: AgentHarnessId, plan: MutablePlan): string | undefined {
  if (skill.item.source.kind !== 'kitman') {
    return undefined
  }

  if (skill.item.source.contentMarkdown === undefined) {
    reportUnsupported(
      plan,
      skill.item.policy,
      `skill ${skill.item.name}`,
      harness,
      'this writer can only render Kitman-stored skill content without fetching external registries',
      sourceLabel(skill.source)
    )

    return undefined
  }

  const content = skill.item.source.contentMarkdown.trimEnd()

  if (content.trimStart().startsWith('---')) return `${content}\n`

  return `---\nname: ${skillSlug(skill.item.name)}\ndescription: ${JSON.stringify(skill.item.name)}\n---\n\n${content}\n`
}

function renderManifest(input: PreviewContext, plan: MutablePlan) {
  plan.operations.push({
    kind: 'write_file',
    path: targetPath(input, manifestFilePathForHarness(input.environment.harness)),
    description: 'Kitman manifest preserving the resolved AgentEnvironment intent and source attribution.',
    content: json({
      schemaVersion: 1,
      generatedBy: 'kitman',
      harness: input.environment.harness,
      skills: input.environment.skills,
      plugins: [...input.environment.plugins, ...(input.unresolvedPlugins ?? [])],
      mcpServers: input.environment.mcpServers,
      harnessSettings: input.environment.harnessSettings,
      providerAuthRefs: input.environment.providerAuthRefs,
      runnerSecretRefs: input.environment.runnerSecretRefs,
      permissions: input.environment.permissions,
      hooks: input.environment.hooks,
      runtimeConstraints: input.environment.runtimeConstraints,
      sandboxPolicyRequirements: input.environment.sandboxPolicyRequirements,
      materializedSkills: input.materializedSkills ?? [],
      ...(input.syncKit === undefined
        ? undefined
        : { syncKitHash: input.syncKit.syncKitHash, kitRefs: input.syncKit.kitRefs }),
      warnings: [...input.environment.warnings, ...plan.warnings.map(warning => warning.message)]
    }),
    sources: [Sources.opencodeMcp, Sources.codexMcp, Sources.claudeMcp, Sources.piReadme]
  })
}

function manifestFilePathForHarness(harness: AgentHarnessId) {
  return `.kitman/agent-environment.${harness}.manifest.json`
}

function renderJsonEnvMap(
  env: Readonly<Record<string, string>> | undefined,
  requirement: AgentMcpServerRequirement,
  harness: AgentHarnessId,
  plan: MutablePlan
): Record<string, string> | undefined {
  if (env === undefined) return undefined
  const rendered: Record<string, string> = {}

  for (const [name, value] of Object.entries(env)) {
    const envName = exactEnvRef(value)

    if (envName === undefined) {
      reportUnsupported(
        plan,
        requirement.policy,
        `MCP server ${requirement.name} environment ${name}`,
        harness,
        'environment values must use non-secret {env:NAME} references',
        undefined
      )
      continue
    }

    rendered[name] = harness === 'claude-code' ? `\${${envName}}` : `{env:${envName}}`
  }

  return Object.keys(rendered).length === 0 ? undefined : rendered
}

function renderJsonHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  requirement: AgentMcpServerRequirement,
  harness: AgentHarnessId,
  plan: MutablePlan
): Record<string, string> | undefined {
  if (headers === undefined) return undefined
  const rendered: Record<string, string> = {}

  for (const [name, value] of Object.entries(headers)) {
    const exact = exactEnvRef(value)
    const bearer = bearerEnvRef(value)

    if (exact !== undefined) {
      rendered[name] = harness === 'claude-code' ? `\${${exact}}` : `{env:${exact}}`
    } else if (bearer !== undefined) {
      rendered[name] = harness === 'claude-code' ? `Bearer \${${bearer}}` : `Bearer {env:${bearer}}`
    } else {
      reportUnsupported(
        plan,
        requirement.policy,
        `MCP server ${requirement.name} header ${name}`,
        harness,
        'headers must use non-secret {env:NAME} references',
        undefined
      )
    }
  }

  return Object.keys(rendered).length === 0 ? undefined : rendered
}

function renderCodexEnv(
  env: Readonly<Record<string, string>> | undefined,
  requirement: AgentMcpServerRequirement,
  plan: MutablePlan
): readonly string[] {
  if (env === undefined) return []
  const envVars: string[] = []

  for (const [name, value] of Object.entries(env)) {
    const envName = exactEnvRef(value)

    if (envName === undefined || envName !== name) {
      reportUnsupported(
        plan,
        requirement.policy,
        `MCP server ${requirement.name} environment ${name}`,
        'codex',
        'stdio environment values must forward same-named non-secret {env:NAME} references',
        undefined
      )
      continue
    }

    envVars.push(envName)
  }

  return envVars.length === 0 ? [] : [`env_vars = ${tomlArray(envVars)}`]
}

function renderPiEnvMap(
  env: Readonly<Record<string, string>> | undefined,
  requirement: AgentMcpServerRequirement,
  plan: MutablePlan
): Record<string, string> | undefined {
  if (env === undefined) return undefined
  const rendered: Record<string, string> = {}

  for (const [name, value] of Object.entries(env)) {
    const envName = exactEnvRef(value)

    if (envName === undefined) {
      reportUnsupported(
        plan,
        requirement.policy,
        `MCP server ${requirement.name} environment ${name}`,
        'pi',
        'environment values must use non-secret {env:NAME} references',
        undefined
      )
      continue
    }

    rendered[name] = `\${${envName}}`
  }

  return Object.keys(rendered).length === 0 ? undefined : rendered
}

function renderPiHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  requirement: AgentMcpServerRequirement,
  plan: MutablePlan
): Record<string, string> | undefined {
  if (headers === undefined) return undefined
  const rendered: Record<string, string> = {}

  for (const [name, value] of Object.entries(headers)) {
    const exact = exactEnvRef(value)
    const bearer = bearerEnvRef(value)

    if (exact !== undefined) {
      rendered[name] = `\${${exact}}`
    } else if (bearer !== undefined) {
      rendered[name] = `Bearer \${${bearer}}`
    } else {
      reportUnsupported(
        plan,
        requirement.policy,
        `MCP server ${requirement.name} header ${name}`,
        'pi',
        'headers must use non-secret {env:NAME} references',
        undefined
      )
    }
  }

  return Object.keys(rendered).length === 0 ? undefined : rendered
}

function renderCodexHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  requirement: AgentMcpServerRequirement,
  plan: MutablePlan
): readonly string[] {
  if (headers === undefined) return []
  const envHeaders: string[] = []
  let bearerTokenEnvVar: string | undefined

  for (const [name, value] of Object.entries(headers)) {
    const exact = exactEnvRef(value)
    const bearer = bearerEnvRef(value)

    if (name.toLowerCase() === 'authorization' && bearer !== undefined) {
      bearerTokenEnvVar = bearer
    } else if (exact !== undefined) {
      envHeaders.push(`${tomlKeyValue(name)} = ${tomlString(exact)}`)
    } else {
      reportUnsupported(
        plan,
        requirement.policy,
        `MCP server ${requirement.name} header ${name}`,
        'codex',
        'headers must use non-secret {env:NAME} references',
        undefined
      )
    }
  }

  const lines: string[] = []

  if (bearerTokenEnvVar !== undefined) lines.push(`bearer_token_env_var = ${tomlString(bearerTokenEnvVar)}`)

  if (envHeaders.length > 0) lines.push(`env_http_headers = { ${envHeaders.join(', ')} }`)

  return lines
}

function reportUnsupported(
  plan: MutablePlan,
  policy: 'recommended' | 'required',
  label: string,
  harness: AgentHarnessId,
  reason: string,
  source: string | undefined
) {
  const issue = {
    message: `${policy === 'required' ? 'Unsupported required' : 'Skipping recommended'} ${label} for ${harness} because ${reason}.`,
    ...(source === undefined ? undefined : { source })
  }

  if (policy === 'required') plan.issues.push(issue)
  else plan.warnings.push(issue)
}

function objectMap(
  items: readonly ResolvedMcpServer[],
  render: (item: ResolvedMcpServer) => RenderedConfigObject | undefined
) {
  return Object.fromEntries(
    items.flatMap(item => {
      const rendered = render(item)

      return rendered === undefined ? [] : [[item.item.name, rendered] as const]
    })
  )
}

function skillBasePath(harness: AgentHarnessId) {
  if (harness === 'claude-code') return '.claude/skills'

  if (harness === 'codex') return '.codex/skills'

  if (harness === 'pi') return '.pi/skills'

  return '.agents/skills'
}

function packageReference(packageName: string, version: string | undefined) {
  return version === undefined ? packageName : `${packageName}@${version}`
}

function skillSourcesForHarness(harness: AgentHarnessId) {
  if (harness === 'opencode') return [Sources.opencodeSkills]

  if (harness === 'codex') return [Sources.codexSkills]

  if (harness === 'claude-code') return [Sources.claudePlugins]

  if (harness === 'pi') return [Sources.piReadme]

  return []
}

function skillSources(skill: ResolvedSkill, harness: AgentHarnessId) {
  if (skill.item.source.kind === 'skills_sh') return [Sources.skillsSh]

  return skillSourcesForHarness(harness)
}

function skillSlug(name: string) {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

  return slug.length === 0 ? 'kitman-skill' : slug
}

function isUnsafeConfigWritePath(path: string) {
  if (path.length === 0 || path.includes('\0')) return true

  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)) return false

  return path.split(/[\\/]/u).some(segment => segment === '..')
}

function targetPath(input: PreviewContext, relativePath: string) {
  if (input.scope === 'user') return userTargetPath(input, relativePath)

  return input.rootDir === undefined ? relativePath : input.path.join(input.rootDir, relativePath)
}

function userTargetPath(input: PreviewContext, relativePath: string) {
  const home = input.rootDir ?? input.home

  if (home === undefined) return relativePath

  if (input.environment.harness === 'opencode' && relativePath === 'opencode.json')
    return input.path.join(home, '.config/opencode/opencode.json')

  if (input.environment.harness === 'codex' && relativePath === '.codex/config.toml')
    return input.path.join(home, '.codex/config.toml')

  if (input.environment.harness === 'codex' && relativePath === 'AGENTS.md')
    return input.path.join(home, '.codex/AGENTS.md')

  if (input.environment.harness === 'claude-code' && relativePath === '.mcp.json')
    return input.path.join(home, '.claude/.mcp.json')

  if (input.environment.harness === 'pi' && relativePath === '.pi/settings.json')
    return input.path.join(home, '.pi/agent/settings.json')

  if (input.environment.harness === 'pi' && relativePath === '.pi/mcp.json')
    return input.path.join(home, '.pi/agent/mcp.json')

  if (input.environment.harness === 'pi' && relativePath.startsWith('.pi/skills/'))
    return input.path.join(home, '.pi/agent/skills', relativePath.slice('.pi/skills/'.length))

  return input.path.join(home, relativePath)
}

function exactEnvRef(value: string) {
  const match = /^\{env:([A-Z_][A-Z0-9_]*)\}$/.exec(value)

  return match?.[1]
}

function bearerEnvRef(value: string) {
  const match = /^Bearer \{env:([A-Z_][A-Z0-9_]*)\}$/.exec(value)

  return match?.[1]
}

function tomlTableKey(value: string) {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : tomlString(value)
}

function tomlKeyValue(value: string) {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : tomlString(value)
}

function tomlString(value: string) {
  return JSON.stringify(value)
}

function tomlArray(values: readonly string[]) {
  return `[${values.map(tomlString).join(', ')}]`
}

function json<ValueType>(value: ValueType) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function markdownSection(title: string, items: readonly string[]) {
  if (items.length === 0) return []

  return [`## ${title}`, '', ...items.map(item => `- ${item}`), '']
}

const UnsafeInstructionText =
  /(?:Bearer\s|(?:sk-|ghp_|glpat-)|secret|token|password|api[_ -]?key|(?:^|[\s])(?:\/|~\/|[A-Za-z]:\\\\))/iu

function safeInstructionValue<ValueType>(value: ValueType) {
  const text = RuntimeType.isString(value) ? value : JSON.stringify(value)

  if (text === undefined || UnsafeInstructionText.test(text)) return '[REDACTED]'

  return text.slice(0, 240)
}

function safeCommandValue(command: string, args: readonly string[] | undefined) {
  return safeInstructionValue([command, ...(args ?? [])].join(' '))
}

function markdownValue<ValueType>(value: ValueType) {
  return safeInstructionValue(value)
}

function isKitmanCliMcpServer(server: ResolvedMcpServer) {
  const transport = server.item.transport

  if (server.item.name !== 'kitman' || transport.kind !== 'stdio') return false

  if (transport.command === 'kitman') return transport.args?.[0] === 'mcp'

  if (transport.command !== 'bun') return false

  const args = transport.args ?? []

  return args.some(arg => arg.endsWith('apps/cli/src/index.ts') || arg.endsWith('kitman')) && args.includes('mcp')
}

function sourceLabel(source: AgentEnvironmentSource) {
  if (source.label !== undefined) return source.label

  if (source.kind === 'workspace_kit' || source.kind === 'team_kit') return `${source.kind}:${source.kitId}`

  if (source.kind === 'user_preferences') return `${source.kind}:${source.userId}`

  if (source.kind === 'step_attempt_override') return `${source.kind}:${source.stepAttemptId}`

  return source.kind
}
