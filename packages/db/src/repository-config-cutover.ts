import { PgClient } from '@effect/sql-pg'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'

/** A RepoBinding as the cutover reads it. */
export type CutoverBinding = {
  readonly id: string
  readonly workspaceId: string
  readonly provider: string
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly repositoryUrl: string | null
  readonly pathPrefix: string | null
  readonly defaultTargetBranch: string
}

export type HeldCheck = {
  readonly name: string
  readonly command: string
  readonly workingDirectory: string | null
  readonly pipeline: boolean
  readonly readsTarget: boolean
}

export type HeldCommand = { readonly name: string; readonly command: string; readonly workingDirectory: string | null }

/** What Kitman holds for a RepoBinding that kitman.config.ts now says. */
export type HeldRecords = {
  readonly binding: CutoverBinding
  readonly checks: readonly HeldCheck[]
  readonly commands: readonly HeldCommand[]
  readonly constraints: readonly string[]
  readonly hosts: readonly string[]
}

/** What `.kitman/checks.json` could say of a check in changed mode. */
export type CheckRule = { readonly changedCommand?: string; readonly paths?: readonly string[] }

/** What a kitman.config.ts declares that Kitman or the repository's `.kitman` files held, as a Runner reads it. */
export type DeclaredProfile = {
  readonly checks: readonly (CheckRule & { readonly name: string })[]
  readonly commands: readonly string[]
  readonly constraints: readonly string[]
  readonly network: readonly string[]
  /** The names of the checks its sandbox gives a Postgres. */
  readonly postgresChecks: readonly string[]
}

/** A RepoBinding's kitman.config.ts, from the repository's root, with what it declares or why it does not evaluate. */
export type BaseConfig =
  | { readonly file: string; readonly declared: DeclaredProfile }
  | { readonly file: string; readonly invalid: string }

/** What a RepoBinding's base branch head holds of what the cutover moves, or why it could not be read. */
export type BaseFiles =
  | {
      /** The kitman.config.ts a Runner reads for it. */
      readonly config: BaseConfig | undefined
      readonly deployScript: boolean
      /** The text of its `.kitman/checks.json`. */
      readonly checkServices: string | undefined
    }
  | { readonly unreadable: string }

export type RepositoryProbe = (binding: CutoverBinding) => Effect.Effect<BaseFiles>

/** The kitman.config.ts a Runner reads at `pathPrefix` in `checkout`, evaluated as it does; none when none applies. */
export type ConfigReader = (
  checkout: string,
  pathPrefix: string
) => Effect.Effect<
  BaseConfig | undefined,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
>

type BindingRow = {
  readonly id: string
  readonly workspace_id: string
  readonly provider: string
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly repository_url: string | null
  readonly path_prefix: string | null
  readonly default_target_branch: string
}

type TablesRow = { readonly checks: boolean; readonly constraints: boolean; readonly hosts: boolean }

type CheckRow = {
  readonly repo_binding_id: string
  readonly name: string
  readonly command: string
  readonly working_directory: string | null
  readonly pipeline: boolean
  readonly reads_target: boolean
  readonly kind: string
}

type ConstraintRow = { readonly repo_binding_id: string; readonly text: string }

type HostRow = { readonly repo_binding_id: string; readonly host: string }

// The records' tables are gone once the cutover's migration ran, and the check still answers then.
const tables = `SELECT to_regclass('approved_verifications') IS NOT NULL AS checks,
  to_regclass('standing_constraints') IS NOT NULL AS constraints,
  EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'network_hosts' AND column_name = 'repo_binding_id') AS hosts`

const bindings = `SELECT id, workspace_id, provider, host, owner, name, repository_url, path_prefix, default_target_branch
  FROM repo_bindings WHERE status = 'active' ORDER BY workspace_id, host, owner, name, id`

const heldChecks = `SELECT repo_binding_id, name, command, working_directory, pipeline, reads_target, kind
  FROM approved_verifications ORDER BY repo_binding_id, name`

const heldConstraints = `SELECT repo_binding_id, text FROM standing_constraints ORDER BY repo_binding_id, created_at, id`

const heldHosts = `SELECT repo_binding_id, host FROM network_hosts WHERE repo_binding_id IS NOT NULL
  ORDER BY repo_binding_id, host`

const bindingOf = (row: BindingRow): CutoverBinding => ({
  id: row.id,
  workspaceId: row.workspace_id,
  provider: row.provider,
  host: row.host,
  owner: row.owner,
  name: row.name,
  repositoryUrl: row.repository_url,
  pathPrefix: row.path_prefix,
  defaultTargetBranch: row.default_target_branch
})

const frozenTrigger = 'kitman_repository_settings_frozen'

const settingsTables = ['approved_verifications', 'standing_constraints', 'network_hosts'] as const

// A Team's network hosts stay writable: only rows that name a RepoBinding are the repository's.
const freezeFunction = `CREATE OR REPLACE FUNCTION ${frozenTrigger}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'network_hosts' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.repo_binding_id IS NULL THEN RETURN NEW; END IF;
    ELSIF TG_OP = 'DELETE' THEN
      IF OLD.repo_binding_id IS NULL THEN RETURN OLD; END IF;
    ELSIF NEW.repo_binding_id IS NULL AND OLD.repo_binding_id IS NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'A repository''s checks, commands, constraints and network hosts are moving to its kitman.config.ts; declare it there'
    USING ERRCODE = 'read_only_sql_transaction';
END
$$`

type WritesRow = { readonly present: number; readonly frozen: number }

/** Whether Kitman still takes writes to a repository's records, or their tables are gone. */
export type RepositorySettingsWrites = 'open' | 'frozen' | 'dropped'

/** Read inside the check's own transaction, so a freeze it reports stands for every record it read. */
const settingsWrites = (client: PgClient.PgClient) =>
  Effect.map(
    client.unsafe<WritesRow>(
      `SELECT (to_regclass('approved_verifications') IS NOT NULL)::int AS present,
         (SELECT count(*)::int FROM pg_trigger WHERE tgname = $1 AND NOT tgisinternal
           AND tgrelid IN (SELECT to_regclass(name) FROM unnest($2::text[]) AS name)) AS frozen`,
      [frozenTrigger, [...settingsTables]]
    ),
    ([row]): RepositorySettingsWrites =>
      row === undefined || row.present === 0 ? 'dropped' : row.frozen === settingsTables.length ? 'frozen' : 'open'
  )

/**
 * Refuses every write to a repository's records, from any version of the API, until the cutover's migration drops them,
 * so none is acknowledged after the last check read them. Taking the triggers waits for every write in flight to commit.
 */
export const freezeRepositorySettings = Effect.gen(function* () {
  const client = yield* PgClient.PgClient

  yield* client.withTransaction(
    Effect.gen(function* () {
      if ((yield* settingsWrites(client)) === 'dropped') return
      yield* client.unsafe(freezeFunction)

      for (const table of settingsTables)
        yield* client.unsafe(
          `CREATE OR REPLACE TRIGGER ${frozenTrigger} BEFORE INSERT OR UPDATE OR DELETE ON ${table}
             FOR EACH ROW EXECUTE FUNCTION ${frozenTrigger}()`
        )
    })
  )
})

/** Takes writes to a repository's records again, for a cutover that does not ship. */
export const thawRepositorySettings = Effect.gen(function* () {
  const client = yield* PgClient.PgClient

  yield* client.withTransaction(
    Effect.gen(function* () {
      for (const table of settingsTables)
        if (
          (yield* client.unsafe<{ readonly present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [
            table
          ]))[0]?.present === true
        )
          yield* client.unsafe(`DROP TRIGGER IF EXISTS ${frozenTrigger} ON ${table}`)

      yield* client.unsafe(`DROP FUNCTION IF EXISTS ${frozenTrigger}()`)
    })
  )
})

/**
 * Every active RepoBinding with what Kitman holds for it, read-only, and whether Kitman still takes writes to those
 * records; none of the records once their tables are gone.
 */
export const readHeldRecords = Effect.gen(function* () {
  const client = yield* PgClient.PgClient

  return yield* client.withTransaction(
    Effect.gen(function* () {
      yield* client.unsafe('SET TRANSACTION READ ONLY')
      const [present] = yield* client.unsafe<TablesRow>(tables)
      const rows = yield* client.unsafe<BindingRow>(bindings)
      const checks = present?.checks === true ? yield* client.unsafe<CheckRow>(heldChecks) : []
      const constraints = present?.constraints === true ? yield* client.unsafe<ConstraintRow>(heldConstraints) : []
      const hosts = present?.hosts === true ? yield* client.unsafe<HostRow>(heldHosts) : []
      const writes = yield* settingsWrites(client)

      const records = rows.map((row): HeldRecords => {
        const own = <R extends { readonly repo_binding_id: string }>(held: readonly R[]) =>
          held.filter(entry => entry.repo_binding_id === row.id)

        return {
          binding: bindingOf(row),
          checks: own(checks)
            .filter(check => check.kind !== 'command')
            .map(check => ({
              name: check.name,
              command: check.command,
              workingDirectory: check.working_directory,
              pipeline: check.pipeline,
              readsTarget: check.reads_target
            })),
          commands: own(checks)
            .filter(check => check.kind === 'command')
            .map(check => ({ name: check.name, command: check.command, workingDirectory: check.working_directory })),
          constraints: own(constraints).map(constraint => constraint.text),
          hosts: own(hosts).map(host => host.host)
        }
      })

      return { records, writes }
    })
  )
})

const isEmpty = (held: HeldRecords) =>
  held.checks.length === 0 && held.commands.length === 0 && held.constraints.length === 0 && held.hosts.length === 0

/** The `.kitman/checks.json` Runners read before the cutover. */
const decodeCheckSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      services: Schema.optionalKey(Schema.Array(Schema.Literal('postgres'))),
      checks: Schema.optionalKey(Schema.Array(Schema.String)),
      rules: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            changedCommand: Schema.optionalKey(Schema.NonEmptyString),
            paths: Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
          })
        )
      )
    })
  )
)

/** What a `.kitman/checks.json` says that no merged kitman.config.ts does. */
type CheckSettings = {
  /** The checks to give a Postgres, empty when nothing names them; undefined when none is left to give. */
  readonly postgres: readonly string[] | undefined
  readonly rules: readonly (readonly [name: string, rule: CheckRule])[]
  /** The file is not one a Runner could read, so a person says what it meant. */
  readonly malformed: boolean
}

const noCheckSettings: CheckSettings = { postgres: undefined, rules: [], malformed: false }

const saysNothing = (settings: CheckSettings) =>
  settings.postgres === undefined && settings.rules.length === 0 && !settings.malformed

const declaresRule = (declared: DeclaredProfile, name: string, rule: CheckRule) => {
  const check = declared.checks.find(check => check.name === name)
  const paths = new Set(rule.paths)

  return (
    check !== undefined &&
    (rule.changedCommand === undefined || check.changedCommand === rule.changedCommand) &&
    (paths.size === 0 ||
      (new Set(check.paths).size === paths.size && check.paths?.every(path => paths.has(path)) === true))
  )
}

/** Whether a Runner gives a Postgres to every check in `named`, or to any check of the config when none is named. */
const givesPostgres = (declared: DeclaredProfile, named: readonly string[]) =>
  declared.postgresChecks.some(name => declared.checks.some(check => check.name === name)) &&
  named.every(name => declared.postgresChecks.includes(name))

const unexportedSettings = (
  source: string | undefined,
  held: HeldRecords,
  declared: DeclaredProfile | undefined
): CheckSettings => {
  if (source === undefined) return noCheckSettings
  const settings = Option.getOrUndefined(decodeCheckSettings(source))

  if (settings === undefined) return { ...noCheckSettings, malformed: true }

  const named = [...new Set(settings.checks ?? [])]
  const known = [...new Set([...held.checks, ...(declared?.checks ?? [])].map(check => check.name))]

  const asksForPostgres =
    settings.services?.includes('postgres') === true && (declared === undefined || !givesPostgres(declared, named))

  return {
    // Without names, the file gave its Postgres to every check.
    postgres: asksForPostgres ? (named.length > 0 ? named : known) : undefined,
    rules: Object.entries(settings.rules ?? {}).filter(
      ([name, rule]) =>
        (rule.changedCommand !== undefined || (rule.paths ?? []).length > 0) &&
        (declared === undefined || !declaresRule(declared, name, rule))
    ),
    malformed: false
  }
}

/** What a RepoBinding holds that no merged kitman.config.ts says. */
type Unexported = {
  readonly held: HeldRecords
  readonly deployScript: boolean
  readonly settings: CheckSettings
  /** The merged kitman.config.ts that leaves it out. */
  readonly config?: BaseConfig
  readonly unreadable?: string
}

/** Its records, `.kitman/checks.json` and `.kitman/deploy` that no merged kitman.config.ts says; none when it says them all. */
const unexported = (held: HeldRecords, files: BaseFiles): Unexported | undefined => {
  if ('unreadable' in files)
    return { held, deployScript: false, settings: noCheckSettings, unreadable: files.unreadable }

  const { config } = files

  if (config !== undefined && 'invalid' in config)
    return {
      held,
      deployScript: files.deployScript,
      settings: unexportedSettings(files.checkServices, held, undefined),
      config
    }

  const declared = config?.declared
  const missing = (said: readonly string[] | undefined) => (value: string) => said?.includes(value) !== true
  const missingCheck = missing(declared?.checks.map(check => check.name))
  const missingCommand = missing(declared?.commands)
  const missingConstraint = missing(declared?.constraints)
  const missingHost = missing(declared?.network)

  const left: Unexported = {
    held: {
      binding: held.binding,
      checks: held.checks.filter(check => missingCheck(check.name)),
      commands: held.commands.filter(command => missingCommand(command.name)),
      constraints: held.constraints.filter(text => missingConstraint(text.trim())),
      hosts: held.hosts.filter(host => missingHost(host.toLowerCase()))
    },
    deployScript: files.deployScript && missingCommand('deploy'),
    settings: unexportedSettings(files.checkServices, held, declared),
    ...(config === undefined ? undefined : { config })
  }

  return hasSomethingToSay(left) ? left : undefined
}

const hasSomethingToSay = ({ held, deployScript, settings }: Unexported) =>
  !isEmpty(held) || deployScript || !saysNothing(settings)

/** Each RepoBinding `unexported` lists, with whether Kitman still takes writes to the records. */
const unexportedBindings = (probe: RepositoryProbe) =>
  Effect.gen(function* () {
    const { records, writes } = yield* readHeldRecords

    const listed = yield* Effect.forEach(
      records,
      entry => Effect.map(probe(entry.binding), files => unexported(entry, files)),
      {
        concurrency: 4
      }
    )

    return { listed: listed.filter(entry => entry !== undefined), writes }
  })

const describeBinding = ({ binding }: HeldRecords) =>
  `${binding.id} in Workspace ${binding.workspaceId}: ${binding.host}/${binding.owner}/${binding.name}${
    binding.pathPrefix === null ? '' : ` at ${binding.pathPrefix}`
  } on ${binding.defaultTargetBranch}`

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

const summaryOf = ({ held, deployScript, settings, config, unreadable }: Unexported) => {
  if (unreadable !== undefined) return `base unreadable (${unreadable})`

  const parts = [
    held.checks.length === 0 ? undefined : plural(held.checks.length, 'check'),
    held.commands.length === 0 ? undefined : plural(held.commands.length, 'command'),
    held.constraints.length === 0 ? undefined : plural(held.constraints.length, 'constraint'),
    held.hosts.length === 0 ? undefined : plural(held.hosts.length, 'network host'),
    saysNothing(settings) ? undefined : `.kitman/checks.json${settings.malformed ? ' (not in its format)' : ''}`,
    deployScript ? '.kitman/deploy' : undefined
  ].filter(part => part !== undefined)

  const invalid =
    config !== undefined && 'invalid' in config ? `${config.file} does not evaluate: ${config.invalid}` : undefined

  return [parts.join(', '), invalid].filter(part => part !== undefined && part !== '').join('; ')
}

const writesLine: Readonly<Record<RepositorySettingsWrites, string>> = {
  open: 'Repository settings writes: open; once nothing is listed, run the check with --freeze',
  frozen: 'Repository settings writes: frozen until the cutover migration drops them',
  dropped: 'Repository settings writes: none, the cutover migration dropped them'
}

/**
 * Lists, read-only, every RepoBinding whose records, `.kitman/checks.json` or `.kitman/deploy` have no merged
 * kitman.config.ts on its base branch, or whose base could not be read. `ok` is false while any is listed, and while
 * Kitman still takes writes to the records, since one made after the check would be dropped unexported.
 */
export const repositoryConfigCutoverCheck = (probe: RepositoryProbe) =>
  Effect.gen(function* () {
    const { listed, writes } = yield* unexportedBindings(probe)

    return {
      ok: listed.length === 0 && writes !== 'open',
      lines: [
        `RepoBindings with records no merged kitman.config.ts says: ${listed.length}; write theirs with db:repository-config-drafts and merge it`,
        ...listed.map(entry => `  ${describeBinding(entry.held)}: ${summaryOf(entry)}`),
        writesLine[writes]
      ]
    }
  })

const identifier = /^[A-Za-z_$][\w$]*$/u

const key = (name: string) => (identifier.test(name) ? name : JSON.stringify(name))

const literal = (value: string) => JSON.stringify(value)

/** A checkout-root directory as one from the config's own directory; none for the config's. */
const fromConfig = (path: Path.Path, configDirectory: string, workingDirectory: string | null) => {
  const relative = path.relative(configDirectory === '' ? '.' : configDirectory, workingDirectory ?? '.')

  return relative === '' ? undefined : relative
}

type Entry = CheckRule & {
  readonly command: string
  readonly directory?: string | undefined
  readonly pipeline?: boolean
  readonly readsTarget?: boolean
}

const list = (values: readonly string[]) => `[${values.map(literal).join(', ')}]`

const ruleFields = ({ changedCommand, paths }: CheckRule) => [
  ...(changedCommand === undefined ? [] : [`changedCommand: ${literal(changedCommand)}`]),
  ...(paths === undefined || paths.length === 0 ? [] : [`paths: ${list(paths)}`])
]

const directoryField = (directory: string | undefined) =>
  directory === undefined ? [] : [`directory: ${literal(directory)}`]

/** The entry as a config writes it: its command alone when it says nothing else. */
const entry = ({ command, directory, pipeline, readsTarget, ...rule }: Entry) => {
  const fields = [
    ...ruleFields(rule),
    ...directoryField(directory),
    ...(pipeline === true ? ['pipeline: true'] : []),
    ...(readsTarget === true ? ['readsTarget: true'] : [])
  ]

  return fields.length === 0 ? literal(command) : `{ ${[`command: ${literal(command)}`, ...fields].join(', ')} }`
}

/** The directory, from the repository's root, where a RepoBinding's kitman.config.ts goes: its path prefix. */
export const configDirectory = (path: Path.Path, binding: CutoverBinding) => {
  const normalized = path.normalize(binding.pathPrefix ?? '.').replace(/\/+$/u, '')

  return normalized === '.' ? '' : normalized
}

/** A section of a config, or none without lines. */
const section = (open: string, lines: readonly string[], close: string) =>
  lines.length === 0 ? [] : [open, ...lines, close]

const postgresLines = (checks: readonly string[] | undefined) =>
  checks === undefined
    ? []
    : checks.length === 0
      ? ["  // Name the checks that need a Postgres: sandbox: { services: [{ kind: 'postgres', checks: [] }] },"]
      : [`  sandbox: { services: [{ kind: 'postgres', checks: ${list(checks)} }] },`]

/**
 * The kitman.config.ts that says what a RepoBinding holds, its `.kitman/checks.json` and executable `.kitman/deploy`
 * included, for a person to review and merge. A comment stands for what it needs a person to complete.
 */
const draftConfig = (path: Path.Path, { held, deployScript, settings, config }: Unexported) => {
  const directory = configDirectory(path, held.binding)
  const inDirectory = (workingDirectory: string | null) => fromConfig(path, directory, workingDirectory)
  const rules = new Map(settings.rules)

  const checks = [
    ...held.checks.map(
      ({ name, command, workingDirectory, pipeline, readsTarget }) =>
        `    ${key(name)}: ${entry({ ...rules.get(name), command, directory: inDirectory(workingDirectory), pipeline, readsTarget })},`
    ),
    ...settings.rules
      .filter(([name]) => !held.checks.some(check => check.name === name))
      .map(([name, rule]) => `    // Add to the check ${literal(name)}: ${ruleFields(rule).join(', ')}`)
  ]

  const commands = [
    ...held.commands.map(({ name, command, workingDirectory }) => {
      const directory = inDirectory(workingDirectory)

      return name === 'start'
        ? `    // start needs the URL that answers once it is ready: start: { ${[`command: ${literal(command)}`, ...directoryField(directory), "url: ''"].join(', ')} },`
        : `    ${key(name)}: ${entry({ command, directory })},`
    }),
    ...(deployScript && !held.commands.some(command => command.name === 'deploy')
      ? [`    deploy: ${entry({ command: '.kitman/deploy', directory: inDirectory(null) })},`]
      : [])
  ]

  const listed = (values: readonly string[]) => values.map(value => `    ${literal(value)},`)

  return [
    `// Drafted from what Kitman held for RepoBinding ${held.binding.id}. Review it, then merge it to ${held.binding.defaultTargetBranch}.`,
    ...(config === undefined ? [] : [`// ${config.file} there does not say these yet; merge them into it.`]),
    ...(settings.malformed
      ? ['// .kitman/checks.json there is not in its format; say here what it meant, then delete it.']
      : []),
    "import { defineRepository } from '@kitman-sh/sdk/repository'",
    '',
    'export default defineRepository({',
    ...section('  checks: {', checks, '  },'),
    ...section('  commands: {', commands, '  },'),
    ...section('  constraints: [', listed(held.constraints), '  ],'),
    ...section('  network: [', listed(held.hosts), '  ],'),
    ...postgresLines(settings.postgres),
    '})',
    ''
  ].join('\n')
}

/** A value a Workspace chose as one directory name: no separator, and neither `.` nor `..`. */
export const pathSegment = (value: string) => {
  const encoded = encodeURIComponent(value)

  return /^\.*$/u.test(encoded) ? encoded.replaceAll('.', '%2E') : encoded
}

/** Each RepoBinding's draft that has anything to say, with where it goes, from a directory per repository. */
export const repositoryConfigDrafts = (probe: RepositoryProbe) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const { listed } = yield* unexportedBindings(probe)

    return listed.filter(hasSomethingToSay).map(entry => ({
      binding: entry.held.binding,
      file: path.join(
        pathSegment(entry.held.binding.workspaceId),
        pathSegment(entry.held.binding.host),
        pathSegment(entry.held.binding.owner),
        pathSegment(entry.held.binding.name),
        configDirectory(path, entry.held.binding),
        'kitman.config.ts'
      ),
      unreadable: entry.unreadable,
      source: draftConfig(path, entry)
    }))
  })

/**
 * Reads a RepoBinding's base branch head with the operator's own git credentials: a shallow, blobless clone of the
 * repository at `repositoryUrl`, else `https://<host>/<owner>/<name>.git`, checked out for `readConfig`.
 */
export const gitRepositoryProbe = (readConfig: ConfigReader) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >()

    const git = (args: readonly string[]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make('git', args, {
              stdin: 'ignore',
              extendEnv: true,
              env: { GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' }
            })
          )

          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode
            ],
            { concurrency: 'unbounded' }
          )

          return { stdout, stderr, exitCode: Number(exitCode) }
        })
      )

    const probe: RepositoryProbe = binding =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-cutover-' })
          const url = binding.repositoryUrl ?? `https://${binding.host}/${binding.owner}/${binding.name}.git`

          const cloned = yield* git([
            'clone',
            '--quiet',
            '--depth',
            '1',
            '--no-checkout',
            '--filter=blob:none',
            '--branch',
            binding.defaultTargetBranch,
            '--',
            url,
            dir
          ])

          if (cloned.exitCode !== 0)
            return { unreadable: cloned.stderr.trim().split('\n').at(-1) ?? `git clone exited ${cloned.exitCode}` }

          const checkedOut = yield* git(['-C', dir, 'checkout', '--quiet', 'HEAD'])

          if (checkedOut.exitCode !== 0)
            return { unreadable: checkedOut.stderr.trim().split('\n').at(-1) ?? 'git checkout failed' }

          const show = (file: string) =>
            Effect.map(git(['-C', dir, 'show', `HEAD:${file}`]), shown =>
              shown.exitCode === 0 ? shown.stdout : undefined
            )

          const config = yield* readConfig(dir, configDirectory(path, binding)).pipe(Effect.provideContext(services))

          const deploy = yield* git(['-C', dir, 'ls-tree', 'HEAD', '--', '.kitman/deploy'])

          return {
            config,
            deployScript: deploy.exitCode === 0 && deploy.stdout.startsWith('100755 '),
            checkServices: yield* show('.kitman/checks.json')
          } satisfies BaseFiles
        })
      ).pipe(Effect.catch(error => Effect.succeed({ unreadable: error.message })))

    return probe
  })
