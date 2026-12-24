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

/** What a kitman.config.ts declares that Kitman held: the names of its checks and commands, and its service kinds. */
export type DeclaredProfile = {
  readonly checks: readonly string[]
  readonly commands: readonly string[]
  readonly constraints: readonly string[]
  readonly network: readonly string[]
  readonly services: readonly string[]
}

/** A RepoBinding's kitman.config.ts, from the repository's root, with what it declares or why it does not evaluate. */
export type BaseConfig =
  | { readonly file: string; readonly declared: DeclaredProfile }
  | { readonly file: string; readonly invalid: string }

/** What a RepoBinding's base branch head holds of what the cutover moves, or why it could not be read. */
export type BaseFiles =
  | {
      /** Its nearest kitman.config.ts that exports defineRepository. */
      readonly config: BaseConfig | undefined
      readonly deployScript: boolean
      readonly checkServices: string | undefined
    }
  | { readonly unreadable: string }

export type RepositoryProbe = (binding: CutoverBinding) => Effect.Effect<BaseFiles>

/** What the kitman.config.ts at `file` in the checkout at `checkout` declares, or why it does not evaluate. */
export type ConfigEvaluator = (
  checkout: string,
  file: string
) => Effect.Effect<DeclaredProfile, string, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>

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

const declaresPostgres = (checkServices: string | undefined) =>
  checkServices !== undefined && postgresChecks(checkServices, []) !== undefined

/** Its records, `.kitman/checks.json` and `.kitman/deploy` that no merged kitman.config.ts says, with why; none when it says them all. */
const unexported = (
  held: HeldRecords,
  files: BaseFiles
): { readonly held: HeldRecords; readonly files: BaseFiles; readonly reason?: string } | undefined => {
  if ('unreadable' in files) return { held, files }

  const nothingHeld = isEmpty(held) && !files.deployScript && files.checkServices === undefined

  if (files.config === undefined) return nothingHeld ? undefined : { held, files }

  if ('invalid' in files.config)
    return { held, files, reason: `${files.config.file} does not evaluate: ${files.config.invalid}` }

  const declared = files.config.declared
  const missing = (said: readonly string[]) => (value: string) => !said.includes(value)

  const left: HeldRecords = {
    binding: held.binding,
    checks: held.checks.filter(check => missing(declared.checks)(check.name)),
    commands: held.commands.filter(command => missing(declared.commands)(command.name)),
    constraints: held.constraints.filter(missing(declared.constraints)),
    hosts: held.hosts.filter(missing(declared.network))
  }

  const leftFiles = {
    config: files.config,
    deployScript: files.deployScript && !declared.commands.includes('deploy'),
    checkServices:
      declaresPostgres(files.checkServices) && !declared.services.includes('postgres') ? files.checkServices : undefined
  }

  return isEmpty(left) && !leftFiles.deployScript && leftFiles.checkServices === undefined
    ? undefined
    : { held: left, files: leftFiles }
}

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

const heldSummary = (held: HeldRecords, files: BaseFiles) =>
  [
    held.checks.length === 0 ? undefined : plural(held.checks.length, 'check'),
    held.commands.length === 0 ? undefined : plural(held.commands.length, 'command'),
    held.constraints.length === 0 ? undefined : plural(held.constraints.length, 'constraint'),
    held.hosts.length === 0 ? undefined : plural(held.hosts.length, 'network host'),
    'unreadable' in files || files.checkServices === undefined ? undefined : '.kitman/checks.json',
    'unreadable' in files || !files.deployScript ? undefined : '.kitman/deploy'
  ]
    .filter(part => part !== undefined)
    .join(', ')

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
        ...listed.map(
          ({ held, files, reason }) =>
            `  ${describeBinding(held)}: ${
              'unreadable' in files
                ? `base unreadable (${files.unreadable})`
                : [heldSummary(held, files), reason].filter(part => part !== undefined && part !== '').join('; ')
            }`
        ),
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

type Entry = {
  readonly command: string
  readonly directory?: string | undefined
  readonly pipeline?: boolean
  readonly readsTarget?: boolean
}

const entry = ({ command, directory, pipeline, readsTarget }: Entry) =>
  `{ ${[
    `command: ${literal(command)}`,
    ...(directory === undefined ? [] : [`directory: ${literal(directory)}`]),
    ...(pipeline === true ? ['pipeline: true'] : []),
    ...(readsTarget === true ? ['readsTarget: true'] : [])
  ].join(', ')} }`

const decodeServices = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      services: Schema.Array(Schema.String),
      checks: Schema.optionalKey(Schema.Array(Schema.String))
    })
  )
)

/** The checks a `.kitman/checks.json` gives a Postgres: those it names, else all of them; none without one. */
const postgresChecks = (declaration: string | undefined, checks: readonly string[]) => {
  const declared = declaration === undefined ? undefined : Option.getOrUndefined(decodeServices(declaration))

  if (declared === undefined || !declared.services.includes('postgres')) return undefined

  return declared.checks ?? checks
}

/** The directory, from the repository's root, where a RepoBinding's kitman.config.ts goes: its path prefix. */
export const configDirectory = (path: Path.Path, binding: CutoverBinding) => {
  const normalized = path.normalize(binding.pathPrefix ?? '.').replace(/\/+$/u, '')

  return normalized === '.' ? '' : normalized
}

/**
 * The kitman.config.ts that says what Kitman holds for a RepoBinding, and the `.kitman/checks.json` and executable
 * `.kitman/deploy` at its base, for a person to review and merge.
 */
export const draftConfig = (path: Path.Path, held: HeldRecords, files: BaseFiles) => {
  const directory = configDirectory(path, held.binding)
  const inDirectory = (workingDirectory: string | null) => fromConfig(path, directory, workingDirectory)
  const present = 'unreadable' in files ? undefined : files

  const check = (held: HeldCheck) => {
    const directory = inDirectory(held.workingDirectory)

    return directory === undefined && !held.pipeline && !held.readsTarget
      ? literal(held.command)
      : entry({ command: held.command, directory, pipeline: held.pipeline, readsTarget: held.readsTarget })
  }

  const command = (held: HeldCommand) => {
    const directory = inDirectory(held.workingDirectory)

    return directory === undefined ? literal(held.command) : entry({ command: held.command, directory })
  }

  const commands = [
    ...held.commands.map(held =>
      held.name === 'start'
        ? `    // start needs the URL that answers once it is ready: start: { command: ${literal(held.command)}, url: '' },`
        : `    ${key(held.name)}: ${command(held)},`
    ),
    ...(present?.deployScript === true && !held.commands.some(held => held.name === 'deploy')
      ? [`    deploy: ${literal(directory === '' ? '.kitman/deploy' : path.relative(directory, '.kitman/deploy'))},`]
      : [])
  ]

  const postgres = postgresChecks(
    present?.checkServices,
    held.checks.map(check => check.name)
  )

  const body = [
    held.checks.length === 0
      ? undefined
      : ['  checks: {', ...held.checks.map(held => `    ${key(held.name)}: ${check(held)},`), '  },'],
    commands.length === 0 ? undefined : ['  commands: {', ...commands, '  },'],
    held.constraints.length === 0
      ? undefined
      : ['  constraints: [', ...held.constraints.map(text => `    ${literal(text)},`), '  ],'],
    held.hosts.length === 0 ? undefined : ['  network: [', ...held.hosts.map(host => `    ${literal(host)},`), '  ],'],
    postgres === undefined
      ? undefined
      : [`  sandbox: { services: [{ kind: 'postgres', checks: [${postgres.map(literal).join(', ')}] }] },`]
  ].flatMap(lines => lines ?? [])

  return [
    `// Drafted from what Kitman held for RepoBinding ${held.binding.id}. Review it, then merge it to ${held.binding.defaultTargetBranch}.`,
    ...(present?.config === undefined
      ? []
      : [`// ${present.config.file} there does not say these yet; merge them into it.`]),
    "import { defineRepository } from '@kitman-sh/sdk/repository'",
    '',
    'export default defineRepository({',
    ...body,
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

    return listed
      .filter(
        ({ held, files }) =>
          !isEmpty(held) || ('config' in files && (files.deployScript || files.checkServices !== undefined))
      )
      .map(({ held, files }) => ({
        binding: held.binding,
        file: path.join(
          pathSegment(held.binding.workspaceId),
          pathSegment(held.binding.host),
          pathSegment(held.binding.owner),
          pathSegment(held.binding.name),
          configDirectory(path, held.binding),
          'kitman.config.ts'
        ),
        unreadable: 'unreadable' in files ? files.unreadable : undefined,
        source: draftConfig(path, held, files)
      }))
  })

const configFile = 'kitman.config.ts'

/** The kitman.config.ts paths at and above a directory, nearest first. */
export const configCandidates = (path: Path.Path, directory: string) => {
  const candidates: string[] = []
  let current = directory

  for (;;) {
    candidates.push(current === '' ? configFile : path.join(current, configFile))

    if (current === '') return candidates
    const parent = path.dirname(current)
    current = parent === '.' ? '' : parent
  }
}

const exportsKit = (source: string) => /\bdefineKit\b/u.test(source)

const exportsRepository = (source: string) => /\bdefineRepository\b/u.test(source)

/**
 * Reads a RepoBinding's base branch head with the operator's own git credentials: a shallow, blobless clone of the
 * repository at `repositoryUrl`, else `https://<host>/<owner>/<name>.git`, checked out to evaluate its kitman.config.ts.
 */
export const gitRepositoryProbe = (evaluate: ConfigEvaluator) =>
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
            ChildProcess.make('git', args, { stdin: 'ignore', extendEnv: true, env: { GIT_TERMINAL_PROMPT: '0' } })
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

          const evaluateAt = (file: string) =>
            Effect.gen(function* () {
              const checkedOut = yield* git(['-C', dir, 'checkout', '--quiet', 'HEAD'])

              if (checkedOut.exitCode !== 0)
                return { file, invalid: checkedOut.stderr.trim().split('\n').at(-1) ?? 'git checkout failed' }

              return yield* evaluate(dir, file).pipe(
                Effect.provideContext(services),
                Effect.map((declared): BaseConfig => ({ file, declared })),
                Effect.catch(invalid => Effect.succeed<BaseConfig>({ file, invalid }))
              )
            })

          const show = (file: string) =>
            Effect.map(git(['-C', dir, 'show', `HEAD:${file}`]), shown =>
              shown.exitCode === 0 ? shown.stdout : undefined
            )

          let configFile: string | undefined

          for (const candidate of configCandidates(path, configDirectory(path, binding))) {
            const source = yield* show(candidate)

            if (source === undefined || exportsKit(source)) continue

            if (exportsRepository(source)) configFile = candidate
            break
          }

          const config = configFile === undefined ? undefined : yield* evaluateAt(configFile)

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
