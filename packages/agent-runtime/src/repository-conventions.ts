import { reservedCommandNames } from '@kitman-sh/sdk/repository'
import { CheckName } from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { isJsonObject, type JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { runCommand } from './command'
import { jsonFromJsonc } from './jsonc'
import { isPathWithin } from './skill-materializer'

/** The task names a repository's task runner gives as checks, in the order they run. */
export const conventionalCheckNames = ['typecheck', 'type-check', 'lint', 'test', 'check'] as const

/** The task names a repository's task runner gives as the reserved Repository Commands. */
export const conventionalCommandNames = reservedCommandNames

/** A conventional task, the command that runs it, and the file, from the checkout's root, that declares it. */
export type ConventionalTask = {
  readonly command: string
  readonly source: string
  readonly changedCommand?: string
}

/** What a repository's task runners give without a `kitman.config.ts`. */
export type Conventions = {
  readonly checks: readonly (ConventionalTask & { readonly name: string })[]
  readonly commands: Readonly<Partial<Record<(typeof conventionalCommandNames)[number], ConventionalTask>>>
}

/** A task a runner declares: the file, from the checkout's root, that declares it, and whether it takes arguments. */
type DeclaredTask = {
  readonly source: string
  readonly takesArguments: boolean
  readonly changedCommand?: string
}

/** One task runner's tasks, by name, and how it runs one. */
type TaskRunner = { readonly tasks: ReadonlyMap<string, DeclaredTask>; readonly run: (name: string) => string }

const none: TaskRunner = { tasks: new Map(), run: name => name }

const listingTimeout = '30 seconds'

/** The text of a file in the checkout, or none when it cannot be read or a link leads out of the checkout. */
export const checkoutText = (checkout: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const real = yield* fs.realPath(file)
    const inside = isPathWithin(yield* Path.Path, yield* fs.realPath(checkout), real)

    // A FIFO never ends.
    return inside && (yield* fs.stat(real)).type === 'File'
      ? Option.some(yield* fs.readFileString(real))
      : Option.none<string>()
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

const entriesOf = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(directory)).pipe(
    Effect.orElseSucceed((): readonly string[] => [])
  )

const isExecutableFile = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.stat(file)).pipe(
    Effect.map(info => info.type === 'File' && (info.mode & 0o111) !== 0),
    Effect.orElseSucceed(() => false)
  )

const jsonOf = (text: string): JsonValue | undefined => Option.getOrUndefined(decodeJsonStringOption(text))

/** The directories from `directory` up to the checkout's root, nearest first. */
const upToCheckout = (checkout: string, directory: string) =>
  Effect.map(Path.Path, path => {
    const directories: string[] = []

    for (let at = directory; ; at = path.dirname(at)) {
      directories.push(at)

      if (at === checkout || path.dirname(at) === at) return directories
    }
  })

/** The config files mise reads in a directory. */
export const miseConfigFiles = [
  'mise.local.toml',
  '.mise.local.toml',
  'mise.toml',
  '.mise.toml',
  'mise/config.toml',
  '.mise/config.toml',
  '.config/mise.toml',
  '.config/mise/config.toml'
]

/** The directories mise reads file tasks from, each executable file a task named without its extension. */
const miseTaskDirectories = ['mise-tasks', '.mise-tasks', 'mise/tasks', '.mise/tasks', '.config/mise/tasks']

const parsedToml = (text: string): JsonValue | undefined => {
  try {
    return RuntimeType.toJsonValue(Bun.TOML.parse(text))
  } catch {
    return undefined
  }
}

/** The task names, with their aliases, a mise config's `[tasks]` declares. */
const miseConfigTasks = (text: string): readonly string[] => {
  const config = parsedToml(text)

  const tasks = isJsonObject(config) && isJsonObject(config.tasks) ? Object.entries(config.tasks) : []

  return tasks.flatMap(([name, task]) => {
    const alias = isJsonObject(task) ? task.alias : undefined

    return [
      name,
      ...(RuntimeType.isString(alias) ? [alias] : Array.isArray(alias) ? alias.filter(RuntimeType.isString) : [])
    ]
  })
}

/**
 * mise's tasks, read from its config files and task directories from `directory` up to the checkout's root. mise itself
 * is not run: listing its tasks evaluates the config's templates and env scripts, which would run the repository's code
 * on the host.
 */
const miseTasks = (checkout: string, directory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const tasks = new Map<string, DeclaredTask>()

    const declare = (name: string, file: string) => {
      if (!tasks.has(name)) tasks.set(name, { source: path.relative(checkout, file), takesArguments: true })
    }

    for (const at of yield* upToCheckout(checkout, directory)) {
      const confD = path.join(at, '.config/mise/conf.d')

      const configs = [
        ...miseConfigFiles.map(file => path.join(at, file)),
        ...(yield* entriesOf(confD))
          .filter(entry => entry.endsWith('.toml'))
          .toSorted((a, b) => a.localeCompare(b))
          .map(entry => path.join(confD, entry))
      ]

      for (const config of configs) {
        const text = yield* checkoutText(checkout, config)

        if (Option.isSome(text)) for (const name of miseConfigTasks(text.value)) declare(name, config)
      }

      for (const tasksDirectory of miseTaskDirectories.map(task => path.join(at, task)))
        for (const entry of (yield* entriesOf(tasksDirectory)).toSorted((a, b) => a.localeCompare(b))) {
          const file = path.join(tasksDirectory, entry)

          if (!entry.startsWith('.') && (yield* isExecutableFile(file))) declare(entry.replace(/\.[^.]*$/u, ''), file)
        }
    }

    return tasks.size === 0 ? none : { tasks, run: (name: string) => `mise run ${name}` }
  })

/** The recipes and aliases `just --dump --dump-format json` lists, by name. */
const JustListing = Schema.Struct({
  recipes: Schema.Record(
    Schema.String,
    Schema.Struct({ parameters: Schema.optionalKey(Schema.Array(Schema.Unknown)) })
  ),
  aliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ target: Schema.String })))
})

const decodeJustListing = Schema.decodeOption(Schema.fromJsonString(JustListing))

/** A recipe's name and parameters, on an unindented line that is not an assignment. */
const justRecipe = /^@?([A-Za-z_][\w-]*)((?:\s[^:]*?)?)\s*:(?!=)/u

const justAlias = /^alias\s+([A-Za-z_][\w-]*)\s*:=\s*([A-Za-z_][\w-]*)/u

/** A justfile's recipes and aliases read from its text, for a Runner without `just`. */
const justfileText = (text: string): typeof JustListing.Type => {
  const recipes: Record<string, { parameters: readonly string[] }> = {}
  const aliases: Record<string, { target: string }> = {}

  for (const line of text.split('\n')) {
    const alias = justAlias.exec(line)

    if (alias?.[1] !== undefined && alias[2] !== undefined) {
      aliases[alias[1]] = { target: alias[2] }
      continue
    }

    const recipe = justRecipe.exec(line)

    if (recipe?.[1] !== undefined && !['alias', 'export', 'set', 'import', 'mod'].includes(recipe[1]))
      recipes[recipe[1]] = { parameters: recipe[2]?.trim().split(/\s+/u).filter(Boolean) ?? [] }
  }

  return { recipes, aliases }
}

/**
 * A justfile's recipes and aliases, from `just --dump --dump-format json`, or from its text without `just`. Only a
 * recipe that declares parameters takes the arguments Kitman appends: just reads any other as more recipes to run.
 */
const justTasks = (checkout: string, directory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const justfile = (yield* entriesOf(directory)).find(entry =>
      ['justfile', '.justfile'].includes(entry.toLowerCase())
    )

    if (justfile === undefined) return none
    const file = path.join(directory, justfile)
    const text = yield* checkoutText(checkout, file)

    if (Option.isNone(text)) return none

    // Outside the checkout, where a shim named `just` would read the repository's own tool settings.
    const listed = yield* runCommand(
      'just',
      ['--justfile', file, '--working-directory', directory, '--dump', '--dump-format', 'json'],
      { cwd: tmpdir(), timeout: listingTimeout }
    ).pipe(
      Effect.map(decodeJustListing),
      Effect.catch(error =>
        Effect.as(Effect.logWarning('conventions_listing_unread', 'just', error.message), Option.none())
      )
    )

    const read = Option.getOrElse(listed, () => justfileText(text.value))
    const source = path.relative(checkout, file)
    const takesArguments = (recipe: string) => (read.recipes[recipe]?.parameters?.length ?? 0) > 0

    const tasks = new Map<string, DeclaredTask>([
      ...Object.keys(read.recipes).map((name): [string, DeclaredTask] => [
        name,
        { source, takesArguments: takesArguments(name) }
      ]),
      ...Object.entries(read.aliases ?? {}).map(([name, alias]): [string, DeclaredTask] => [
        name,
        { source, takesArguments: takesArguments(alias.target) }
      ])
    ])

    return { tasks, run: (name: string) => `just ${name}` }
  })

/** A rule's targets, on a line that is neither a recipe nor an assignment. */
const makeRule = /^([^\s:#=][^:#=]*?)[ \t]*:(?!:?=)/

/**
 * A Makefile's explicit targets, read from its text, since make has no listing of its own. None takes the arguments
 * Kitman appends: make reads them as more targets.
 */
const makeTasks = (checkout: string, directory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const entries = yield* entriesOf(directory)
    const makefile = ['GNUmakefile', 'makefile', 'Makefile'].find(name => entries.includes(name))

    if (makefile === undefined) return none

    const text = Option.getOrElse(yield* checkoutText(checkout, path.join(directory, makefile)), () => '')

    const source = path.relative(checkout, path.join(directory, makefile))
    const tasks = new Map<string, DeclaredTask>()

    for (const line of text.split('\n'))
      for (const target of makeRule.exec(line)?.[1]?.split(/\s+/) ?? [])
        if (!target.startsWith('.') && !target.includes('%')) tasks.set(target, { source, takesArguments: false })

    return { tasks, run: (name: string) => `make ${name}` }
  })

/** The script runner of the package manager whose lockfile is nearest `directory`, up to the checkout's root. */
const scriptRunner = (checkout: string, directory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    for (let at = directory; ; at = path.dirname(at)) {
      const entries = yield* entriesOf(at)

      if (entries.includes('bun.lock') || entries.includes('bun.lockb')) return 'bun run'

      if (entries.includes('pnpm-lock.yaml')) return 'pnpm run'

      if (entries.includes('yarn.lock')) return 'yarn'

      if (entries.includes('package-lock.json') || at === checkout || path.dirname(at) === at) return 'npm run'
    }
  })

const compoundShellSyntax = /(?:&&|\|\||[;|]|sh\s+-c)/u

/**
 * Infers a changed-only command for common tools when the underlying script invokes one directly:
 * Vitest (`--changed`) and Turbo (`--affected`). Returns undefined for compound shell lines or tools already scoped.
 */
export function detectChangedCommand(
  command: string,
  scriptBody: string | undefined,
  runner?: string
): string | undefined {
  const inspected = (scriptBody ?? command).trim()

  if (inspected === '' || compoundShellSyntax.test(inspected)) return undefined

  const appendFlag = (flag: string) => (runner === 'npm run' ? `${command} -- ${flag}` : `${command} ${flag}`)

  if (/\bvitest\b/u.test(inspected) && !/(?:--changed|--sinceLastRun|--watch|--ui)\b/u.test(inspected))
    return appendFlag('--changed')

  if (/\bturbo\b/u.test(inspected) && !/(?:--affected|--filter)\b/u.test(inspected)) return appendFlag('--affected')

  return undefined
}

/** A package.json's scripts, run with the package manager its lockfile names. */
const packageScripts = (checkout: string, directory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const manifest = path.join(directory, 'package.json')
    const text = yield* checkoutText(checkout, manifest)

    if (Option.isNone(text)) return none

    const value = jsonOf(text.value)

    const scripts = isJsonObject(value) && isJsonObject(value.scripts) ? Object.entries(value.scripts) : []
    const source = path.relative(checkout, manifest)
    const runner = yield* scriptRunner(checkout, directory)
    const run = (name: string) => `${runner} ${name}`

    return {
      tasks: new Map(
        scripts.map(([name, body]): [string, DeclaredTask] => {
          const changedCommand = RuntimeType.isString(body) ? detectChangedCommand(run(name), body, runner) : undefined

          return [
            name,
            {
              source,
              takesArguments: true,
              ...(changedCommand === undefined ? undefined : { changedCommand })
            }
          ]
        })
      ),
      run
    }
  })

/** The reserved commands Kitman appends arguments to: the tag and previous tag, or the target commit. */
const commandsGivenArguments: readonly string[] = ['after-merge', 'deploy']

/**
 * The conventional checks and reserved commands the task runners at `pathPrefix` in `checkout` declare: mise, a
 * justfile, a Makefile and package.json scripts, the first that declares a name giving its task. None of them runs the
 * repository's code: each is read as text, or through a listing that only parses.
 */
export const readConventions = (checkout: string, pathPrefix: string) =>
  Effect.gen(function* () {
    const runners = yield* taskRunners(checkout, pathPrefix)

    const task = (name: string): ConventionalTask | undefined => {
      const runner = runners.find(candidate => {
        const declared = candidate.tasks.get(name)

        return declared !== undefined && (declared.takesArguments || !commandsGivenArguments.includes(name))
      })

      const declared = runner?.tasks.get(name)

      return runner === undefined || declared === undefined
        ? undefined
        : {
            command: runner.run(name),
            source: declared.source,
            ...(declared.changedCommand === undefined ? undefined : { changedCommand: declared.changedCommand })
          }
    }

    const checks = conventionalCheckNames.flatMap(name => {
      const found = task(name)

      return found === undefined ? [] : [{ name, ...found }]
    })

    const commands = Object.fromEntries(
      conventionalCommandNames.flatMap(name => {
        const found = task(name)

        return found === undefined ? [] : [[name, found]]
      })
    )

    return { checks, commands } satisfies Conventions
  })

/** The task runners at `pathPrefix` in `checkout`, in the order a name declared by more than one is taken from. */
const taskRunners = (checkout: string, pathPrefix: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const directory = path.join(checkout, pathPrefix)

    return yield* Effect.forEach([miseTasks, justTasks, makeTasks, packageScripts], read => read(checkout, directory), {
      concurrency: 'unbounded'
    })
  })

/** The words a task's name holds when it is a check, as `test` in `test:unit` or `check` in `format:check`. */
const checkWords: ReadonlySet<string> = new Set(['test', 'tests', 'lint', 'typecheck', 'types', 'check', 'vet'])

/**
 * The words of a task that never ends or changes the checkout, as `watch` in `test:watch`, `fix` in `lint:fix` or
 * `build` in `build:types`, or that runs only on staged files, as `lint-staged`.
 */
const notCheckWords: ReadonlySet<string> = new Set([
  'watch',
  'dev',
  'serve',
  'ui',
  'fix',
  'write',
  'update',
  'debug',
  'build',
  'generate',
  'gen',
  'codegen',
  'emit',
  'staged'
])

const isCheckName = Schema.is(CheckName)

const nameWords = (name: string) => name.toLowerCase().split(/[:._-]/u)

const isCheckTask = (name: string) => {
  const words = nameWords(name)

  return isCheckName(name) && words.some(word => checkWords.has(word)) && !words.some(word => notCheckWords.has(word))
}

/** The checks a toolchain gives by itself, by the file at the checkout's root that marks it. */
const toolchainChecks: readonly { readonly marker: string; readonly checks: Readonly<Record<string, string>> }[] = [
  { marker: 'go.mod', checks: { test: 'go test ./...', vet: 'go vet ./...' } },
  { marker: 'Cargo.toml', checks: { test: 'cargo test' } }
]

/**
 * Checks for a `kitman.config.ts` where the conventions give none: the task-runner tasks named for a check but not
 * conventionally, and what the toolchain at the checkout's root gives by itself under a name no task takes.
 */
export const detectChecks = (checkout: string, pathPrefix: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const runners = yield* taskRunners(checkout, pathPrefix)
    const conventional: ReadonlySet<string> = new Set(conventionalCheckNames)
    const detected = new Map<string, ConventionalTask & { readonly name: string }>()

    for (const runner of runners)
      for (const [name, declared] of runner.tasks)
        if (!detected.has(name) && !conventional.has(name) && isCheckTask(name))
          detected.set(name, {
            name,
            command: runner.run(name),
            source: declared.source,
            ...(declared.changedCommand === undefined ? undefined : { changedCommand: declared.changedCommand })
          })

    const rootFiles = yield* entriesOf(path.join(checkout, pathPrefix))

    for (const toolchain of toolchainChecks)
      if (rootFiles.includes(toolchain.marker))
        for (const [name, command] of Object.entries(toolchain.checks))
          if (!detected.has(name))
            detected.set(name, { name, command, source: path.join(pathPrefix, toolchain.marker) })

    return [...detected.values()]
  })

/** The files, in a directory at or above a RepoBinding's, that can give it conventional tasks. */
export const conventionFiles = [
  ...miseConfigFiles.map(file => file.split('/')[0] ?? file),
  ...miseTaskDirectories.map(directory => directory.split('/')[0] ?? directory),
  'justfile',
  '.justfile',
  'Justfile',
  'GNUmakefile',
  'makefile',
  'Makefile',
  'package.json'
]

/** What installs a repository's dependencies from each lockfile at its root. */
export function lockfileInstalls(rootFiles: readonly string[]): readonly string[] {
  const has = (file: string) => rootFiles.includes(file)

  const javascript =
    has('bun.lock') || has('bun.lockb')
      ? 'bun install --frozen-lockfile'
      : has('pnpm-lock.yaml')
        ? 'pnpm install --frozen-lockfile'
        : has('yarn.lock')
          ? 'yarn install'
          : has('package-lock.json')
            ? 'npm ci'
            : has('package.json')
              ? 'npm install'
              : undefined

  return [
    ...(javascript === undefined ? [] : [javascript]),
    ...(has('uv.lock') ? ['uv sync --frozen'] : []),
    ...(has('go.mod') ? ['go mod download'] : []),
    ...(has('Cargo.lock') ? ['cargo fetch --locked'] : [])
  ]
}

/** A command that prepares a fresh checkout, in its directory from the checkout's root. */
export type SetupStep = { readonly command: string; readonly workingDirectory?: string }

/** What installs again when the Bun install `command` left a dependency unlinked; undefined for any other command. */
export const forcedInstall = (command: string) => (command.startsWith('bun install') ? `${command} --force` : undefined)

const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

/** One devcontainer command: a shell line, or an argument list. */
const LifecycleCommand = Schema.Union([Schema.String, Schema.Array(Schema.String)])

/** A devcontainer lifecycle command: one command, or named commands. */
const Lifecycle = Schema.Union([LifecycleCommand, Schema.Record(Schema.String, LifecycleCommand)])

const commandLine = (command: typeof LifecycleCommand.Type) =>
  Schema.is(Schema.String)(command) ? command : command.map(shellWord).join(' ')

/** A devcontainer lifecycle command as shell lines. */
const lifecycleLines = (lifecycle: typeof Lifecycle.Type | undefined): readonly string[] =>
  lifecycle === undefined
    ? []
    : Schema.is(LifecycleCommand)(lifecycle)
      ? [commandLine(lifecycle)]
      : Object.values(lifecycle).map(commandLine)

/** What of a `devcontainer.json` runs when the container is created, in the order it runs. */
const Devcontainer = Schema.Struct({
  onCreateCommand: Schema.optionalKey(Lifecycle),
  updateContentCommand: Schema.optionalKey(Lifecycle),
  postCreateCommand: Schema.optionalKey(Lifecycle)
})

const decodeDevcontainer = Schema.decodeOption(Schema.fromJsonString(Devcontainer))

/** The commands a devcontainer runs when it is created, in the order it runs them; none without one. */
const devcontainerCreate = (checkout: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    for (const file of ['.devcontainer/devcontainer.json', '.devcontainer.json']) {
      const text = yield* checkoutText(checkout, path.join(checkout, file))

      if (Option.isNone(text)) continue

      return Option.match(decodeDevcontainer(jsonFromJsonc(text.value)), {
        onNone: () => [],
        onSome: config =>
          [config.onCreateCommand, config.updateContentCommand, config.postCreateCommand].flatMap(lifecycleLines)
      })
    }

    return []
  })

/**
 * What prepares a fresh checkout: its `setup` command, or without one the devcontainer's create commands, or without
 * those what installs from each lockfile at its root.
 */
export const setupSteps = (checkout: string, setup: SetupStep | undefined) =>
  Effect.gen(function* () {
    if (setup !== undefined) return [setup]

    const created = yield* devcontainerCreate(checkout)

    if (created.length > 0) return created.map(command => ({ command }))

    return lockfileInstalls(yield* entriesOf(checkout)).map(command => ({ command }))
  })
