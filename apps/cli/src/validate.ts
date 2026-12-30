import type { KitBuild, buildKit } from '@kitman-sh/sdk/build'
import type {
  RepositoryBuildCommand,
  RepositoryCheck,
  RepositoryCommand,
  RepositoryDeployCommand,
  RepositoryPlatform
} from '@kitman-sh/sdk/repository'
import type { networkEntryKey, repositoryAccessKey, ResolvedRepositoryConfig } from '@kitman-sh/sdk/repository/evaluate'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import { CliError } from './errors'
import { printJson } from './output'
import { Git } from './repo-binding-setup'

const configFile = 'kitman.config.ts'

const loadEvaluator = Effect.promise(() => import('@kitman-sh/sdk/repository/evaluate'))

/**
 * The config `kitman validate` evaluates for `target`: the file itself, or the nearest `kitman.config.ts` at or above
 * the directory, within its git checkout. `root` bounds what the config may import: the checkout, or without one the
 * config's own directory.
 */
const locate = (target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const absolute = path.resolve(target)

    const info = yield* fs
      .stat(absolute)
      .pipe(Effect.mapError(() => new CliError({ message: `${target} does not exist` })))

    const start = info.type === 'Directory' ? absolute : path.dirname(absolute)

    const checkout = yield* (yield* Git)(['-C', start, 'rev-parse', '--show-toplevel']).pipe(
      Effect.flatMap(toplevel => fs.realPath(toplevel)),
      Effect.option
    )

    const config = info.type === 'Directory' ? yield* nearestConfig(start, Option.getOrUndefined(checkout)) : absolute

    const configDirectory = path.dirname(config)
    const realDirectory = yield* fs.realPath(configDirectory).pipe(Effect.orElseSucceed(() => configDirectory))

    const root = Option.match(checkout, {
      onNone: () => realDirectory,
      onSome: toplevel => (path.relative(toplevel, realDirectory).startsWith('..') ? realDirectory : toplevel)
    })

    return { root, config, file: path.relative(root, path.join(realDirectory, path.basename(config))) }
  })

const nearestConfig = (start: string, stopAt: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const real = yield* fs.realPath(start).pipe(Effect.orElseSucceed(() => start))

    for (let directory = real; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, configFile)

      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate

      if (directory === stopAt || path.dirname(directory) === directory)
        return yield* new CliError({ message: `No ${configFile} at or above ${start}` })
    }
  })

const commandLine = (
  command: RepositoryCommand | RepositoryBuildCommand | RepositoryDeployCommand | RepositoryCheck
) => {
  if (Predicate.isString(command)) return command

  const details = [
    ...('directory' in command && command.directory !== undefined ? [`in ${command.directory}`] : []),
    ...('platforms' in command && command.platforms !== undefined ? [`for ${command.platforms.join(' and ')}`] : []),
    ...('emulate' in command && command.emulate === true ? ['under emulation where needed'] : []),
    ...('pipeline' in command && command.pipeline === true ? ['the pipeline'] : []),
    ...('files' in command && command.files !== undefined && command.files.length > 0
      ? [`deploy files ${command.files.join(', ')}`]
      : []),
    ...('readsTarget' in command && command.readsTarget === true ? ['reads its target'] : []),
    ...('tier' in command && command.tier !== undefined ? [`${command.tier} tier`] : []),
    ...('affected' in command && command.affected !== undefined ? [`affected: ${command.affected}`] : []),
    ...('secrets' in command && command.secrets !== undefined && command.secrets.length > 0
      ? [`secrets ${command.secrets.join(', ')}`]
      : [])
  ]

  return details.length === 0 ? command.command : `${command.command}  ${details.join(', ')}`
}

const section = (heading: string, lines: readonly string[]) =>
  lines.length === 0 ? [`${heading} none`] : [heading, ...lines.map(line => `  ${line}`)]

const repositoryLines = (
  file: string,
  { profile, sources }: ResolvedRepositoryConfig,
  {
    platform,
    accessKey,
    networkKey
  }: {
    readonly platform: RepositoryPlatform
    readonly accessKey: typeof repositoryAccessKey
    readonly networkKey: typeof networkEntryKey
  }
) => {
  const from = (source: string | undefined) => (source === undefined ? '' : `  from ${source}`)
  const { image, dockerfile } = profile.sandbox ?? {}

  return [
    `${file} is a valid repository config`,
    ...section(
      'Checks:',
      Object.entries(profile.checks ?? {}).map(
        ([name, check]) => `${name}  ${commandLine(check)}${from(sources.checks[name])}`
      )
    ),
    ...section(
      'Commands:',
      Object.entries(profile.commands ?? {}).map(
        ([name, command]) => `${name}  ${commandLine(command)}${from(sources.commands[name])}`
      )
    ),
    ...section(
      'Surfaces:',
      Object.entries(profile.surfaces ?? {}).map(
        ([name, surface]) => `${name}  ${surface.address}${from(sources.surfaces[name])}`
      )
    ),
    ...section(
      'Constraints:',
      (profile.constraints ?? []).map(constraint => `${constraint}${from(sources.constraints[constraint])}`)
    ),
    ...section(
      'Network hosts:',
      (profile.network ?? []).map(networkKey).map(host => `${host}${from(sources.network[host])}`)
    ),
    ...((profile.repositories ?? []).length === 0
      ? []
      : section(
          'Further repositories:',
          (profile.repositories ?? []).map(
            entry =>
              `${entry.repository}  ${entry.access} for ${entry.command}${from(sources.repositories[accessKey(entry)])}`
          )
        )),
    ...(profile.signOff === undefined
      ? []
      : [`Signs off Kitman's commits: ${profile.signOff ? 'yes' : 'no'}${from(sources.settings.signOff)}`]),
    ...(image === undefined ? [] : [`Image: ${image}${from(sources.sandbox.image)}`]),
    ...(dockerfile === undefined ? [] : [`Dockerfile: ${dockerfile}${from(sources.sandbox.dockerfile)}`]),
    `Platform: ${platform}${sources.sandbox.platform === undefined ? '  by default' : from(sources.sandbox.platform)}`,
    ...(profile.sandbox?.webSearch === undefined
      ? []
      : [`Web search: ${profile.sandbox.webSearch}${from(sources.sandbox.webSearch)}`]),
    ...(profile.sandbox?.subscriptions === undefined
      ? []
      : [`Subscription logins: ${profile.sandbox.subscriptions}${from(sources.sandbox.subscriptions)}`]),
    ...section(
      'Sandbox services:',
      (profile.sandbox?.services ?? []).map(service => {
        const targets = [...(service.checks ?? []), ...(service.surfaces ?? []).map(name => `surface ${name}`)]

        return `${service.kind} for ${targets.join(', ')}${from(sources.services[service.kind])}`
      })
    ),
    ...section(
      'Sandbox registry:',
      profile.sandbox?.registry === undefined ? [] : [`${profile.sandbox.registry}${from(sources.sandbox.registry)}`]
    )
  ]
}

/** Each Loop and Agent the Kit resolves to, with the carried Kit it comes from: the first in priority order. */
const kitLines = (file: string, built: KitBuild) => {
  const carried = built.declarations.carried ?? []

  const named = (names: readonly string[], of: (kit: (typeof carried)[number]) => readonly string[]) =>
    names.map(name => {
      const kit = carried.find(each => of(each).includes(name))

      return kit === undefined ? name : `${name}  from ${kit.name} ${kit.version}`
    })

  const loops = carried.length === 0 ? built.declarations.loops.map(loop => loop.id) : carried.flatMap(kit => kit.loops)
  const agents = carried.length === 0 ? Object.keys(built.declarations.agents) : carried.flatMap(kit => kit.agents)

  return [
    `${file} is a valid Kit: ${built.name} ${built.version}`,
    ...section(
      'Loops:',
      named([...new Set(loops)], kit => kit.loops)
    ),
    ...section(
      'Agents:',
      named([...new Set(agents)], kit => kit.agents)
    ),
    ...built.overrides.map(
      override => `${override.winner} overrides ${override.what} ${override.name} of ${override.replaced}`
    )
  ]
}

/** What `kitman validate --json` prints. */
type Validated =
  | {
      readonly kind: 'kit'
      readonly file: string
      readonly name: string
      readonly version: string
      readonly declarations: KitBuild['declarations']
      readonly overrides: KitBuild['overrides']
    }
  | {
      readonly kind: 'repository'
      readonly file: string
      readonly profile: ResolvedRepositoryConfig['profile']
      readonly sources: ResolvedRepositoryConfig['sources']
    }

/**
 * `kitman validate [path] [--json]`: evaluates the nearest `kitman.config.ts` as a Kit, built as `kitman kit build`
 * builds it but written nowhere, or as a repository config with what it extends, and prints what it resolves to.
 */
export const validateCommand = (
  args: readonly string[],
  kit: {
    readonly build: typeof buildKit
    /** What `kitman kit build` warns about a built Kit. */
    readonly warn: (built: KitBuild) => Effect.Effect<void>
  }
) =>
  Effect.gen(function* () {
    const unknown = args.find(arg => arg.startsWith('-') && arg !== '--json')
    const targets = args.filter(arg => !arg.startsWith('-'))

    if (unknown !== undefined) return yield* new CliError({ message: `Unknown option for validate: ${unknown}` })

    if (targets.length > 1) return yield* new CliError({ message: 'kitman validate takes at most one path' })

    const json = args.includes('--json')
    const path = yield* Path.Path
    const located = yield* locate(targets[0] ?? '.')
    const evaluator = yield* loadEvaluator

    const print = (value: Validated, lines: readonly string[]) =>
      json ? printJson(value) : Effect.forEach(lines, line => Console.log(line), { discard: true })

    if ((yield* evaluator.configDeclaration(located.root, located.file)) === 'kit') {
      const built = yield* kit.build(path.dirname(located.config))

      yield* kit.warn(built)

      return yield* print(
        {
          kind: 'kit',
          file: located.config,
          name: built.name,
          version: built.version,
          declarations: built.declarations,
          overrides: built.overrides
        },
        kitLines(located.file, built)
      )
    }

    const resolved = yield* evaluator.resolveRepositoryConfig(located.root, located.file)

    return yield* print(
      { kind: 'repository', file: located.config, profile: resolved.profile, sources: resolved.sources },
      repositoryLines(located.file, resolved, {
        platform: evaluator.profilePlatform(resolved.profile),
        accessKey: evaluator.repositoryAccessKey,
        networkKey: evaluator.networkEntryKey
      })
    )
  })
