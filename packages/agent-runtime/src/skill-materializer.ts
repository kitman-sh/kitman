import { AgentHarnessIds, sha256 } from '@kitman/core'
import { encodePrettyJsonString } from '@kitman/core/json'
import type {
  AgentEnvironment,
  AgentHarnessId,
  AgentPluginRequirement,
  AgentSkillRequirement,
  SkillSource
} from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'
import * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
import { runCommand, type CommandFailed } from './command'
import { readManifestSkillPaths } from './config-convergence'
import { optionalEnv } from './env'
import { isCommitHash, SourceResolver } from './source-resolver'
import { tempDirectoryScoped } from './temp-directory'

export type MaterializedSkill = {
  readonly name: string
  readonly key: string
  readonly harness: AgentHarnessId
  readonly source: SkillSource
  readonly skillPath?: string
  readonly managed: boolean
  readonly commit?: string
}

export type MaterializedPlugin = {
  readonly name: string
  readonly key: string
  readonly harness: AgentHarnessId
  readonly source: GitPluginSource
  readonly pluginPath: string
  readonly marketplaceRoot?: string
  /** Absent when the source could not be resolved and the copy installed earlier stays. */
  readonly commit?: string
}

/** Only Kitman and git skills are materialized; preview reports every other source kind as unsupported. */
export type AgentEnvironmentMaterializationOperation =
  | {
      readonly kind: 'write_skill'
      readonly skillName: string
      readonly skillKey: string
      readonly path: string
      readonly content: string
    }
  | {
      readonly kind: 'fetch_git_skill'
      readonly skillName: string
      readonly skillKey: string
      readonly url: string
      readonly ref: string
      readonly repositoryPath?: string
      readonly path: string
    }
  | {
      readonly kind: 'fetch_git_plugin'
      readonly pluginName: string
      readonly pluginKey: string
      readonly url: string
      readonly ref: string
      readonly manifest: string
      readonly path: string
      readonly sourceRoot: string
    }
  | {
      readonly kind: 'write_codex_marketplace'
      readonly path: string
      readonly content: string
      readonly sourceRoot: string
    }
  | {
      readonly kind: 'unlink_stale_links'
      readonly path: string
      readonly sourceRoot: string
      readonly keepPaths: readonly string[]
      /** Manifests of the other Harnesses that load skills from `path`; their recorded skills stay linked. */
      readonly sharedWith: readonly { readonly harness: AgentHarnessId; readonly manifestPath: string }[]
    }
  | {
      readonly kind: 'symlink_skill'
      readonly skillName: string
      readonly skillKey: string
      readonly sourcePath: string
      readonly targetPath: string
      readonly sourceRoot: string
      readonly targetRoot: string
    }

type SymlinkSkillOperation = Extract<AgentEnvironmentMaterializationOperation, { kind: 'symlink_skill' }>

type AgentEnvironmentMaterializationIssue = {
  readonly message: string
  readonly skillName?: string
  readonly skillKey?: string
}

export type AgentEnvironmentMaterializationPlan = {
  readonly harness: AgentHarnessId
  readonly operations: readonly AgentEnvironmentMaterializationOperation[]
  readonly materializedSkills: readonly MaterializedSkill[]
  readonly materializedPlugins: readonly MaterializedPlugin[]
  readonly skippedPlugins: readonly string[]
  readonly warnings: readonly AgentEnvironmentMaterializationIssue[]
  readonly codexHookTrust?: { readonly home: string; readonly marketplacePath: string }
}

type PreviewAgentEnvironmentMaterializationInput = {
  readonly environment: AgentEnvironment
  readonly rootDir?: string
  readonly scope?: 'project' | 'user'
  readonly cacheRoot?: string
  readonly noInstall?: boolean
  readonly approvedSkillSources?: readonly string[]
  readonly requireReviewedSources?: boolean
  readonly versions?: 'declared' | 'latest'
}

type GitPluginSource = Extract<AgentPluginRequirement['sources'][number], { kind: 'git' }>

type GitSource = { readonly url: string; readonly ref?: string; readonly path?: string }

const gitSourceKey = (source: GitSource) => `${source.url}#${source.ref ?? ''}:${source.path ?? ''}`

/** Commits approved for `source`, as `<url>#<commit>:<path>` entries in the order the user listed them. */
const approvedCommits = (approved: readonly string[], source: GitSource) =>
  approved.flatMap(entry => {
    const [commit, path] = entry.startsWith(`${source.url}#`) ? entry.slice(source.url.length + 1).split(/:(.*)/su) : []

    return isCommitHash(commit) && path === (source.path ?? '') ? [commit] : []
  })

/**
 * The commit sync installs for a git source: its latest unless pinned, or always its latest when the user chose that,
 * and only an approved one under review.
 */
const resolveGitSource = (
  subject: string,
  source: GitSource,
  input: Pick<
    PreviewAgentEnvironmentMaterializationInput,
    'approvedSkillSources' | 'requireReviewedSources' | 'versions'
  >
) =>
  Effect.gen(function* () {
    if (!source.url.startsWith('https://'))
      return { problem: `${subject} must come from an https URL, not ${source.url}.` }

    const resolver = yield* SourceResolver
    const latest = input.versions === 'latest'
    const ref = latest ? undefined : source.ref

    const resolved = (isCommitHash(ref) ? Effect.succeed(ref) : resolver.gitCommit(source.url, ref)).pipe(
      Effect.map(commit => ({ commit })),
      Effect.catch(error =>
        Effect.succeed({
          problem: `Kitman could not resolve ${subject} from ${source.url}${ref === undefined ? '' : ` at ${ref}`}: ${error.message}`
        })
      )
    )

    if (input.requireReviewedSources !== true) return yield* resolved
    const approved = approvedCommits(input.approvedSkillSources ?? [], source)
    const wanted = isCommitHash(ref) ? { commit: ref } : undefined

    if (ref === undefined && !latest && approved.length > 0) return { commit: approved.at(-1) ?? '' }
    const candidate = wanted ?? (yield* resolved)

    if ('problem' in candidate)
      return { rejected: true, problem: `${candidate.problem} Under review Kitman keeps no copy it cannot check.` }

    if (approved.includes(candidate.commit)) return candidate

    return {
      rejected: true,
      problem: `${subject} is not approved at ${candidate.commit}; approve it by adding ${source.url}#${candidate.commit}:${source.path ?? ''} to approvedSkillSources in your Kitman user config, or remove it from the Kit.`
    }
  })

/** A required skill cannot be materialized; optional ones only produce warnings. */
export class AgentEnvironmentMaterializationError extends Data.TaggedError('AgentEnvironmentMaterializationError')<{
  readonly issues: readonly AgentEnvironmentMaterializationIssue[]
}> {
  override get message() {
    return `AgentEnvironment materialization failed: ${this.issues.map(issue => issue.message).join('; ')}`
  }
}

/** A materialization operation would escape its managed boundary or replace something Kitman does not own. */
export class SkillMaterializationRefused extends Data.TaggedError('SkillMaterializationRefused')<{
  readonly message: string
}> {}

export const previewAgentEnvironmentMaterialization = Effect.fnUntraced(function* (
  input: PreviewAgentEnvironmentMaterializationInput
): Effect.fn.Return<
  AgentEnvironmentMaterializationPlan,
  AgentEnvironmentMaterializationError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = input.rootDir ?? (yield* optionalEnv('HOME')) ?? '.'
  const harness = input.environment.harness
  const sourceRoot = input.cacheRoot ?? path.join(home, '.kitman', 'agent-environment', 'skills')
  const targetRoot = skillBasePath(path, harness, input.scope, input.rootDir, home)
  const operations: AgentEnvironmentMaterializationOperation[] = []
  const materializedSkills: MaterializedSkill[] = []
  const materializedPlugins: MaterializedPlugin[] = []
  const skippedPlugins: string[] = []
  const warnings: AgentEnvironmentMaterializationIssue[] = []
  const unresolvedLinks: string[] = []

  for (const skill of input.environment.skills) {
    const skillKey = skillIdentity(skill.item)
    const targetPath = path.join(targetRoot, `${skillSlug(skill.item.name)}-${hashSegment(skillKey)}`)
    const source = skill.item.source

    const fromKit = skill.source.label === undefined ? '' : ` (from Kit ${skill.source.label})`
    const gitSkillPath = path.join(sourceRoot, 'git', hashSegment(skillKey), skillSlug(skill.item.name))

    const problem =
      source.kind === 'kitman'
        ? source.contentMarkdown === undefined
          ? `Kitman skill ${skill.item.name} has no contentMarkdown to materialize.`
          : undefined
        : input.noInstall === true
          ? `Skipping materialization for ${skill.item.name} because sync was run with noInstall.`
          : source.kind !== 'git'
            ? `Skill ${skill.item.name}${fromKit} comes from ${source.kind}, which Kitman cannot install yet; only Kitman and git skills are installed. Remove it from the Kit or make it recommended.`
            : undefined

    const resolution =
      problem === undefined && source.kind === 'git'
        ? yield* resolveGitSource(`Git skill ${skill.item.name}${fromKit}`, source, input)
        : undefined

    const issueMessage =
      problem ?? (resolution !== undefined && 'problem' in resolution ? resolution.problem : undefined)

    if (issueMessage !== undefined) {
      const issue = { message: issueMessage, skillName: skill.item.name, skillKey }

      if (skill.item.policy === 'required') return yield* new AgentEnvironmentMaterializationError({ issues: [issue] })
      warnings.push(issue)

      if (resolution !== undefined && 'rejected' in resolution) continue
      unresolvedLinks.push(targetPath)

      if (source.kind === 'git' && (yield* fs.exists(gitSkillPath).pipe(Effect.orElseSucceed(() => false))))
        materializedSkills.push({
          name: skill.item.name,
          key: skillKey,
          harness,
          source,
          skillPath: gitSkillPath,
          managed: true
        })
      continue
    }

    const commit = resolution !== undefined && 'commit' in resolution ? resolution.commit : undefined

    const expose = (skillPath: string) => {
      operations.push({
        kind: 'symlink_skill',
        skillName: skill.item.name,
        skillKey,
        sourcePath: skillPath,
        targetPath,
        sourceRoot,
        targetRoot
      })
      materializedSkills.push({
        name: skill.item.name,
        key: skillKey,
        harness,
        source,
        skillPath,
        managed: true,
        ...(commit === undefined ? undefined : { commit })
      })
    }

    if (source.kind === 'git' && commit !== undefined) {
      operations.push({
        kind: 'fetch_git_skill',
        skillName: skill.item.name,
        skillKey,
        url: source.url,
        ref: commit,
        ...(source.path === undefined ? undefined : { repositoryPath: source.path }),
        path: gitSkillPath
      })
      expose(gitSkillPath)
    } else if (source.kind === 'kitman' && source.contentMarkdown !== undefined) {
      const skillPath = path.join(
        sourceRoot,
        'kitman',
        hashSegment(source.skillId ?? source.name ?? skill.item.name),
        skillSlug(skill.item.name)
      )

      operations.push({
        kind: 'write_skill',
        skillName: skill.item.name,
        skillKey,
        path: path.join(skillPath, 'SKILL.md'),
        content: skillMarkdown(skill.item.name, source.contentMarkdown)
      })
      expose(skillPath)
    }
  }

  const codexMarketplace = harness === 'codex' && input.scope === 'user'
  const marketplaceRoot = path.join(sourceRoot, 'codex-marketplace')
  const claudePluginsRoot = path.join(sourceRoot, 'git-plugins')

  for (const plugin of harness === 'claude-code' || codexMarketplace ? input.environment.plugins : []) {
    const source = plugin.item.sources.find((candidate): candidate is GitPluginSource => candidate.kind === 'git')

    if (source === undefined) continue
    const name = plugin.item.name
    const pluginKey = `plugin:git:${gitSourceKey(source)}:${name}`
    const fromKit = plugin.source.label === undefined ? '' : ` (from Kit ${plugin.source.label})`

    if (input.noInstall === true) {
      skippedPlugins.push(name)
      warnings.push({
        message: `Skipping materialization for plugin ${name} because sync was run with noInstall.`,
        skillName: name,
        skillKey: pluginKey
      })
      continue
    }

    const directoryName = `${skillSlug(name)}-${hashSegment(pluginKey)}`

    const [pluginPath, manifest] =
      harness === 'codex'
        ? [path.join(marketplaceRoot, 'plugins', directoryName), '.codex-plugin/plugin.json']
        : [path.join(claudePluginsRoot, hashSegment(pluginKey), skillSlug(name)), '.claude-plugin/plugin.json']

    const resolution = yield* resolveGitSource(`Git plugin ${name}${fromKit}`, source, input)

    if ('problem' in resolution) {
      const issue = { message: resolution.problem, skillName: name, skillKey: pluginKey }

      if (plugin.item.policy === 'required') return yield* new AgentEnvironmentMaterializationError({ issues: [issue] })
      warnings.push(issue)

      if ('rejected' in resolution) continue

      unresolvedLinks.push(path.join(targetRoot, directoryName))

      if (yield* fs.exists(path.join(pluginPath, manifest)).pipe(Effect.orElseSucceed(() => false)))
        materializedPlugins.push({
          name,
          key: pluginKey,
          harness,
          source,
          pluginPath,
          ...(harness === 'codex' ? { marketplaceRoot } : undefined)
        })
      continue
    }

    operations.push({
      kind: 'fetch_git_plugin',
      pluginName: name,
      pluginKey,
      url: source.url,
      ref: resolution.commit,
      manifest,
      path: pluginPath,
      sourceRoot
    })

    if (harness === 'codex') {
      materializedPlugins.push({
        name,
        key: pluginKey,
        harness,
        source,
        pluginPath,
        marketplaceRoot,
        commit: resolution.commit
      })
      continue
    }

    operations.push({
      kind: 'symlink_skill',
      skillName: name,
      skillKey: pluginKey,
      sourcePath: pluginPath,
      targetPath: path.join(targetRoot, directoryName),
      sourceRoot,
      targetRoot
    })
    materializedPlugins.push({ name, key: pluginKey, harness, source, pluginPath, commit: resolution.commit })
  }

  if (input.noInstall !== true)
    operations.push({
      kind: 'unlink_stale_links',
      path: targetRoot,
      sourceRoot,
      keepPaths: [
        ...operations.flatMap(operation => (operation.kind === 'symlink_skill' ? [operation.targetPath] : [])),
        ...unresolvedLinks
      ],
      sharedWith: AgentHarnessIds.filter(
        other => other !== harness && skillBasePath(path, other, input.scope, input.rootDir, home) === targetRoot
      ).map(other => ({
        harness: other,
        manifestPath: path.join(
          input.scope === 'user' ? home : (input.rootDir ?? '.'),
          '.kitman',
          `agent-environment.${other}.manifest.json`
        )
      }))
    })

  const marketplacePath = path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json')

  if (codexMarketplace && input.noInstall !== true)
    operations.push({
      kind: 'write_codex_marketplace',
      path: marketplacePath,
      content: `${yield* encodePrettyJsonString({
        name: 'kitman',
        interface: { displayName: 'Kitman' },
        plugins: materializedPlugins.map(plugin => ({
          name: plugin.name,
          source: { source: 'local', path: `./${path.relative(marketplaceRoot, plugin.pluginPath)}` },
          policy: { installation: 'INSTALLED_BY_DEFAULT', authentication: 'ON_INSTALL' },
          category: 'Productivity'
        }))
      }).pipe(Effect.orDie)}\n`,
      sourceRoot
    })

  return {
    harness,
    operations,
    materializedSkills,
    materializedPlugins,
    skippedPlugins,
    warnings,
    ...(codexMarketplace && materializedPlugins.length > 0 ? { codexHookTrust: { home, marketplacePath } } : undefined)
  }
})

type GitCheckout = (
  url: string,
  ref: string
) => Effect.Effect<
  string,
  PlatformError | CommandFailed,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
>

/**
 * Checks out each repository commit once for as long as the current scope lasts. Every operation copies out of the
 * tree, so none can change what the next one reads.
 */
export const gitCheckouts = Effect.gen(function* () {
  const scope = yield* Scope.Scope
  const trees = new Map<string, string>()

  const checkout: GitCheckout = (url, ref) =>
    Effect.gen(function* () {
      const key = `${url}#${ref}`
      const known = trees.get(key)

      if (known !== undefined) return known
      const tree = yield* checkoutGitTree(url, ref).pipe(Scope.provide(scope))

      trees.set(key, tree)

      return tree
    })

  return checkout
})

/** Writes each managed skill and exposes it to the harness, refusing anything outside the plan's boundaries. */
export const applyAgentEnvironmentMaterialization = (
  plan: AgentEnvironmentMaterializationPlan,
  checkout?: GitCheckout
) =>
  Effect.gen(function* () {
    const checkoutTree = checkout ?? (yield* gitCheckouts)

    for (const operation of plan.operations) {
      if (operation.kind === 'write_skill') yield* writeSkill(plan, operation)
      else if (operation.kind === 'fetch_git_skill') yield* fetchGitSkill(plan, operation, checkoutTree)
      else if (operation.kind === 'fetch_git_plugin') yield* fetchGitPlugin(operation, checkoutTree)
      else if (operation.kind === 'write_codex_marketplace') yield* writeCodexMarketplace(operation)
      else if (operation.kind === 'unlink_stale_links') yield* unlinkStaleLinks(operation)
      else yield* exposeSkill(operation)
    }

    return plan
  }).pipe(Effect.scoped)

const refuse = (message: string) => Effect.fail(new SkillMaterializationRefused({ message }))

const managedSkillPath = (plan: AgentEnvironmentMaterializationPlan, skillKey: string, file: string) =>
  Effect.gen(function* () {
    const boundary = plan.operations.find(
      (candidate): candidate is SymlinkSkillOperation =>
        candidate.kind === 'symlink_skill' && candidate.skillKey === skillKey
    )

    if (boundary === undefined) return yield* refuse('SKILL_SYMLINK_BOUNDARY_MISSING')

    return yield* managedPath(boundary.sourceRoot, file)
  })

const managedPath = (sourceRoot: string, file: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(sourceRoot)
    const target = path.resolve(file)

    if (!isPathWithin(path, root, target) || target === root) return yield* refuse('SKILL_WRITE_OUTSIDE_ROOT')
    yield* assertNoSymlinkComponents(path.dirname(target), 'SKILL_WRITE_OUTSIDE_ROOT')

    return target
  })

const writeSkill = (
  plan: AgentEnvironmentMaterializationPlan,
  operation: Extract<AgentEnvironmentMaterializationOperation, { kind: 'write_skill' }>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = yield* managedSkillPath(plan, operation.skillKey, operation.path)

    if (yield* isSymbolicLink(target)) return yield* refuse('SKILL_WRITE_SYMLINK')
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFileString(target, operation.content)
  })

/** Checks out `ref` of `url` into a scoped scratch directory and returns its tree. */
const checkoutGitTree = (url: string, ref: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scratch = yield* tempDirectoryScoped(fs, { prefix: 'kitman-git-' })
    const repository = path.join(scratch, 'repository')
    const tree = path.join(scratch, 'tree')
    const git = (...args: string[]) => runCommand('git', ['--git-dir', repository, ...args])

    yield* fs.makeDirectory(tree)
    yield* runCommand('git', ['init', '--quiet', '--bare', repository])
    yield* git('fetch', '--quiet', '--depth', '1', '--', url, ref)
    yield* git('--work-tree', tree, 'checkout', 'FETCH_HEAD', '--', '.')

    return tree
  })

/** Replaces `target` with a copy of `directory`, so nothing planted in the cache survives. */
const replaceWithCopy = (directory: string, target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const staged = `${target}.partial`

    yield* fs.remove(staged, { recursive: true, force: true })
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.copy(directory, staged)
    yield* fs.remove(target, { recursive: true, force: true })
    yield* fs.rename(staged, target)
  })

/** Fetches every time: a project sync's cache lives in the repository, so its contents are not trusted. */
const fetchGitSkill = (
  plan: AgentEnvironmentMaterializationPlan,
  operation: Extract<AgentEnvironmentMaterializationOperation, { kind: 'fetch_git_skill' }>,
  checkout: GitCheckout
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = yield* managedSkillPath(plan, operation.skillKey, operation.path)
    const tree = yield* checkout(operation.url, operation.ref)

    const skillDirectory = path.resolve(tree, operation.repositoryPath ?? '.')

    if (!isPathWithin(path, tree, skillDirectory)) return yield* refuse('SKILL_SOURCE_OUTSIDE_ROOT')

    if (yield* containsSymbolicLink(tree, skillDirectory))
      return yield* refuse(
        `Git skill ${operation.skillName} links to a file outside itself in ${operation.url}@${operation.ref}; Kitman does not install linked files.`
      )

    if (!(yield* fs.exists(path.join(skillDirectory, 'SKILL.md'))))
      return yield* refuse(
        `Git skill ${operation.skillName} has no SKILL.md at ${operation.repositoryPath ?? 'the repository root'} in ${operation.url}@${operation.ref}.`
      )
    yield* replaceWithCopy(skillDirectory, target)
  })

const writeCodexMarketplace = (
  operation: Extract<AgentEnvironmentMaterializationOperation, { kind: 'write_codex_marketplace' }>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = yield* managedPath(operation.sourceRoot, operation.path)

    if (yield* isSymbolicLink(target)) return yield* refuse('SKILL_WRITE_SYMLINK')
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFileString(target, operation.content)
  })

const fetchGitPlugin = (
  operation: Extract<AgentEnvironmentMaterializationOperation, { kind: 'fetch_git_plugin' }>,
  checkout: GitCheckout
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = yield* managedPath(operation.sourceRoot, operation.path)
    const tree = yield* checkout(operation.url, operation.ref)

    if (yield* containsSymbolicLink(tree, tree))
      return yield* refuse(
        `Git plugin ${operation.pluginName} links to a file in ${operation.url}@${operation.ref}; Kitman does not install linked files.`
      )

    if (!(yield* fs.exists(path.join(tree, operation.manifest))))
      return yield* refuse(
        `Git plugin ${operation.pluginName} has no ${operation.manifest} at the root of ${operation.url}@${operation.ref}.`
      )
    yield* replaceWithCopy(tree, target)
  })

/** Removes links into Kitman's skill and plugin store that this sync no longer exposes; other paths are the user's. */
const unlinkStaleLinks = (
  operation: Extract<AgentEnvironmentMaterializationOperation, { kind: 'unlink_stale_links' }>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (!(yield* fs.exists(operation.path))) return
    yield* assertNoSymlinkComponents(operation.path, 'SKILL_TARGET_SYMLINK_PARENT')

    const sharedSkillPaths = new Set(
      (yield* Effect.forEach(operation.sharedWith, shared => readManifestSkillPaths(shared.manifestPath))).flatMap(
        paths => [...paths].map(skillPath => path.resolve(skillPath))
      )
    )

    for (const entry of yield* fs.readDirectory(operation.path)) {
      const link = path.join(operation.path, entry)

      if (operation.keepPaths.includes(link) || !(yield* isSymbolicLink(link))) continue
      const linkTarget = path.resolve(operation.path, yield* fs.readLink(link))

      if (isPathWithin(path, operation.sourceRoot, linkTarget) && !sharedSkillPaths.has(linkTarget))
        yield* fs.remove(link)
    }
  })

const containsSymbolicLink = (root: string, directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    for (let current = directory; current !== root; current = path.dirname(current))
      if (yield* isSymbolicLink(current)) return true

    if (!(yield* fs.exists(directory))) return false

    for (const entry of yield* fs.readDirectory(directory, { recursive: true }))
      if (yield* isSymbolicLink(path.join(directory, entry))) return true

    return false
  })

const exposeSkill = (operation: SymlinkSkillOperation) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (operation.sourceRoot.length === 0 || operation.targetRoot.length === 0)
      return yield* refuse('SKILL_SYMLINK_BOUNDARY_MISSING')
    yield* assertNoSymlinkComponents(operation.sourceRoot, 'SKILL_SOURCE_SYMLINK_PARENT')
    const sourceRoot = yield* realPathOr(operation.sourceRoot, 'SKILL_SOURCE_ROOT_UNAVAILABLE')
    const sourcePath = yield* realPathOr(operation.sourcePath, 'SKILL_SOURCE_UNAVAILABLE')

    if (!isPathWithin(path, sourceRoot, sourcePath)) return yield* refuse('SKILL_SOURCE_OUTSIDE_ROOT')
    const skillDocument = path.join(sourcePath, 'SKILL.md')

    if ((yield* fs.exists(skillDocument)) && !isPathWithin(path, sourcePath, yield* fs.realPath(skillDocument)))
      return yield* refuse('SKILL_SOURCE_OUTSIDE_ROOT')
    const targetRoot = path.resolve(operation.targetRoot)
    const targetPath = path.resolve(operation.targetPath)
    const targetParent = path.dirname(targetPath)

    if (!isPathWithin(path, targetRoot, targetPath) || !isPathWithin(path, targetRoot, targetParent))
      return yield* refuse('SKILL_TARGET_OUTSIDE_ROOT')
    yield* assertNoSymlinkComponents(targetParent, 'SKILL_TARGET_SYMLINK_PARENT')
    yield* fs.makeDirectory(targetParent, { recursive: true })

    if (yield* isSymbolicLink(targetPath)) {
      const linkTarget = yield* fs.readLink(targetPath)
      const resolvedLink = path.resolve(targetParent, linkTarget)

      if ((yield* fs.exists(resolvedLink)) && (yield* fs.realPath(resolvedLink)) === sourcePath) return

      if (!linkTarget.includes('/.kitman/agent-environment/skills/'))
        return yield* refuse(`Refusing to replace non-Kitman skill symlink: ${targetPath}`)
      yield* fs.remove(targetPath)
    } else if (yield* fs.exists(targetPath)) {
      return yield* refuse(`Refusing to replace user-owned skill path: ${targetPath}`)
    }

    yield* fs.symlink(path.resolve(operation.sourcePath), targetPath)
  })

/** `readLink` succeeds only on a symbolic link, so it doubles as an `lstat` symlink check. */
const isSymbolicLink = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.readLink(file).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  )

const realPathOr = (file: string, reason: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.realPath(file).pipe(Effect.mapError(() => new SkillMaterializationRefused({ message: reason })))
  )

/** Fails when `file` or any of its ancestors is a symbolic link. */
const assertNoSymlinkComponents = (file: string, reason: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    for (let current = path.resolve(file); ; current = path.dirname(current)) {
      if (yield* isSymbolicLink(current)) return yield* refuse(reason)

      if (path.dirname(current) === current) return
    }
  })

export function isPathWithin(path: Path.Path, root: string, candidate: string): boolean {
  const remainder = path.relative(path.resolve(root), path.resolve(candidate))

  return (
    remainder === '' || (remainder !== '..' && !remainder.startsWith(`..${path.sep}`) && !path.isAbsolute(remainder))
  )
}

export function skillIdentity(skill: AgentSkillRequirement) {
  const source = skill.source

  if (source.kind === 'skills_sh')
    return `skills_sh:${source.slug}${source.version === undefined ? '' : `@${source.version}`}:${skill.name}`

  if (source.kind === 'kitman') return `kitman:${source.skillId ?? source.name ?? skill.name}:${skill.name}`

  if (source.kind === 'git') return `git:${source.url}#${source.ref ?? ''}:${source.path ?? ''}:${skill.name}`

  if (source.kind === 'package')
    return `package:${source.packageName}@${source.version}:${source.path ?? ''}:${skill.name}`

  if (source.kind === 'url') return `url:${source.sha256}:${skill.name}`

  return `local_path:${source.path}:${skill.name}`
}

const ProjectSkillDirectories: Readonly<Record<AgentHarnessId, string>> = {
  'claude-code': '.claude/skills',
  codex: '.agents/skills',
  opencode: '.agents/skills',
  pi: '.pi/skills'
}

function skillBasePath(
  path: Path.Path,
  harness: AgentHarnessId,
  scope: 'project' | 'user' | undefined,
  rootDir: string | undefined,
  home: string
) {
  if (scope !== 'user') return path.join(rootDir ?? '.', ProjectSkillDirectories[harness])

  return harness === 'claude-code' ? path.join(home, '.claude', 'skills') : path.join(home, '.agents', 'skills')
}

function skillMarkdown(name: string, contentMarkdown: string) {
  const content = contentMarkdown.trimEnd()

  if (content.trimStart().startsWith('---')) return `${content}\n`

  return `---\nname: ${skillSlug(name)}\ndescription: ${JSON.stringify(name)}\n---\n\n${content}\n`
}

function skillSlug(name: string) {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

  return slug.length === 0 ? 'kitman-skill' : slug
}

function hashSegment(value: string) {
  return sha256(value).slice(0, 16)
}
