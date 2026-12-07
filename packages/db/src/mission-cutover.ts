import { PgClient } from '@effect/sql-pg'
import { loopInputFields } from '@kitman/core/loop-input-fields'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'

export const missionCutoverUsage = 'Usage: bun run db:mission-cutover-check [--scope version]'

export class MissionCutoverUsage extends Data.TaggedError('MissionCutoverUsage')<{ readonly message: string }> {}

const shippedKit = '@kitman-sh/software-engineering'

const projectName = 'project-name'

const projectUpdate = 'project-update'

const readProject = 'read_project'

type RunRow = {
  readonly id: string
  readonly workspace_id: string
  readonly loop_id: string
  readonly status: string
  readonly paused: boolean
  readonly kit_name: string | null
  readonly kit_version: string | null
  readonly kit_number: number | null
  readonly kit_digest: string | null
  readonly input_names_scheme: boolean
  readonly input: JsonValue | null
  readonly sources_unrecorded: boolean
  readonly schema_fields: readonly string[]
  readonly loop_input: JsonValue | null
}

type InstallRow = {
  readonly workspace_id: string
  readonly team_id: string | null
  readonly layer: string
  readonly name: string
  readonly source: string
  readonly pinned_version: string | null
  readonly version: string | null
  readonly number: number | null
  readonly digest: string | null
  readonly declarations: JsonValue | null
}

type BundleRow = { readonly digest: string; readonly bundle: Uint8Array }

const jsonArray = (value: string) => `CASE jsonb_typeof(${value}) WHEN 'array' THEN ${value} ELSE '[]'::jsonb END`

const inputNamesScheme = `coalesce(jsonb_path_exists(run.input_json, '$.** ? (@ == "${projectName}")'), false)`

const schemaFields = `ARRAY(SELECT input_source->>'field'
  FROM jsonb_array_elements(${jsonArray('run.input_sources_json')}) AS input_sources (input_source)
  WHERE input_source->>'layer' = 'schema')`

const pinnedLoopInput = `(SELECT pinned_loop->'input'
  FROM jsonb_array_elements(${jsonArray("version.declarations_json->'loops'")}) AS pinned_loops (pinned_loop)
  WHERE pinned_loop->>'id' = run.loop_id LIMIT 1)`

const packageVersion = `coalesce(version.npm_version, version.declarations_json #>> '{carried,0,version}')`

// A removed or dev version has no Kit row, and a deployed one no npm name; the build's own carried entry names it.
const runColumns = (scopeVersion: boolean) => `run.id, run.workspace_id, run.loop_id, run.status,
  run.paused_at IS NOT NULL AS paused,
  coalesce(kit.name, version.npm_name, version.declarations_json #>> '{carried,0,name}') AS kit_name,
  ${packageVersion} AS kit_version, version.number AS kit_number, version.bundle_digest AS kit_digest,
  ${scopeVersion ? inputNamesScheme : 'false'} AS input_names_scheme,
  ${scopeVersion ? 'run.input_json' : 'NULL::jsonb'} AS input,
  run.input_sources_json IS NULL AS sources_unrecorded,
  ${scopeVersion ? schemaFields : "'{}'::text[]"} AS schema_fields,
  ${scopeVersion ? pinnedLoopInput : 'NULL::jsonb'} AS loop_input`

const runsFrom = `runs AS run
  LEFT JOIN kit_versions AS version ON version.id = run.kit_version_id
  LEFT JOIN kits AS kit ON kit.id = version.kit_id`

const mayNameScheme = `AND (${inputNamesScheme}
  OR coalesce(jsonb_path_exists(${pinnedLoopInput}, '$.** ? (@ == "${projectName}")'), false))`

const unsettledRuns = (scopeVersion: boolean) => `SELECT ${runColumns(scopeVersion)} FROM ${runsFrom}
  WHERE run.status IN ('pending', 'running', 'blocked') ${scopeVersion ? mayNameScheme : ''}
  ORDER BY run.workspace_id, run.created_at, run.id`

const stoppedByFirst = `EXISTS (SELECT 1 FROM run_journal_deferreds AS first
  WHERE first.run_id = parent.id AND first.name LIKE 'first/%' AND first.exit_json->>'_tag' = 'Success'
    AND jsonb_path_exists(first.exit_json->'value', '$.stopped[*].launches[*] ? (@.deferredName == $name)',
      jsonb_build_object('name', child.parent_deferred_name)))`

/** What runs.resume accepts, as resumeIn decides it, its Child Runs' resumes included. */
const retryableRuns = (scopeVersion: boolean) => `WITH RECURSIVE
  resumable AS (SELECT * FROM runs WHERE status IN ('failed', 'canceled')),
  lineage (id, ancestor, depth) AS (
    SELECT id, id, 0 FROM runs WHERE branch IN (SELECT branch FROM resumable)
    UNION ALL
    SELECT lineage.id, parent.id, lineage.depth + 1
    FROM lineage JOIN runs AS self ON self.id = lineage.ancestor JOIN runs AS parent ON parent.id = self.parent_run_id
  ),
  family AS (SELECT DISTINCT ON (id) id, ancestor AS top FROM lineage ORDER BY id, depth DESC),
  refused (id) AS (
    SELECT run.id FROM resumable AS run
    WHERE run.kit_bundle_digest IS NULL OR run.latest_closure_json IS NOT NULL OR EXISTS (
      SELECT 1 FROM family AS own
      JOIN runs AS owner ON owner.branch = run.branch
      JOIN family AS theirs ON theirs.id = owner.id
      WHERE own.id = run.id AND theirs.top <> own.top
        AND (run.repo_binding_id IS NULL OR owner.repo_binding_id = run.repo_binding_id)
        AND (owner.status IN ('pending', 'running', 'blocked') OR owner.created_at > run.created_at))
    UNION
    SELECT parent.id FROM refused
    JOIN resumable AS child ON child.id = refused.id
    JOIN resumable AS parent ON parent.id = child.parent_run_id
    WHERE child.parent_deferred_name IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM run_journal_deferreds AS entry
        WHERE entry.run_id = parent.id AND entry.name = child.parent_deferred_name AND entry.exit_json->>'_tag' = 'Success')
      AND NOT ${stoppedByFirst}
  )
SELECT ${runColumns(scopeVersion)} FROM ${runsFrom}
WHERE run.status IN ('failed', 'canceled') AND run.id NOT IN (SELECT id FROM refused) ${scopeVersion ? mayNameScheme : ''}
ORDER BY run.workspace_id, run.created_at, run.id`

// An npm install the worker has not resolved yet has no current version; it is listed, never left out.
const installs = `SELECT kit.workspace_id, kit.team_id, kit.layer, kit.name, kit.source, kit.pinned_version,
    ${packageVersion} AS version, version.number, version.bundle_digest AS digest,
    version.declarations_json AS declarations
  FROM kits AS kit LEFT JOIN kit_versions AS version ON version.kit_id = kit.id AND version.status = 'current'
  ORDER BY kit.workspace_id, kit.name, kit.id`

const bundles = `SELECT digest, bundle FROM kit_bundles WHERE digest = ANY($1)`

const bundlesPerQuery = 8

const namesScheme = (value: JsonValue | undefined): boolean =>
  value === projectName ||
  (Array.isArray(value)
    ? value.some(namesScheme)
    : RuntimeType.isJsonObject(value) && Object.values(value).some(namesScheme))

/** A default anywhere below the schema it is given, its own included. */
const defaultNamesScheme = (schema: JsonValue | undefined): boolean =>
  Array.isArray(schema)
    ? schema.some(defaultNamesScheme)
    : RuntimeType.isJsonObject(schema) &&
      (namesScheme(schema.default) || Object.values(schema).some(defaultNamesScheme))

const nestedDefaultNamesScheme = (schema: JsonValue | undefined) =>
  RuntimeType.isJsonObject(schema) &&
  Object.entries(schema).some(([key, value]) => key !== 'default' && defaultNamesScheme(value))

const tookSchemaDefault = (run: RunRow, field: string) =>
  run.sources_unrecorded
    ? !RuntimeType.isJsonObject(run.input) || run.input[field] === undefined
    : run.schema_fields.includes(field)

/** Its pinned Loop defaults a field it took from the schema to project-name, or nests a default that does. */
const schemaDefaultNamesScheme = (run: RunRow) => {
  const schema = run.loop_input

  if (!RuntimeType.isJsonObject(schema)) return false
  const properties = RuntimeType.isJsonObject(schema.properties) ? schema.properties : {}

  return (
    loopInputFields(schema).some(field => namesScheme(field.default) && tookSchemaDefault(run, field.name)) ||
    Object.values(properties).some(nestedDefaultNamesScheme) ||
    defaultNamesScheme(schema.$defs ?? schema.definitions)
  )
}

const isShipped = (install: InstallRow) => install.source === 'npm' && install.name === shippedKit

// Bun marks each bundled module with its path; a Kit's own modules sit in its directory, outside node_modules.
const moduleMarker = /^\/\/ (\S+\.[cm]?[jt]sx?)$/gm

type Module = { readonly path: string; readonly text: string }

const modulesOf = (bundle: string): readonly Module[] => {
  const markers = [...bundle.matchAll(moduleMarker)]

  return markers.length === 0
    ? [{ path: '', text: bundle }]
    : markers.map((marker, index) => ({
        path: marker[1] ?? '',
        text: bundle.slice(marker.index, markers[index + 1]?.index ?? bundle.length)
      }))
}

/** The package a bundled module belongs to, and its path inside it; none for the Kit's own modules. */
const packageOf = (path: string) => {
  const parts = path.split('/')
  const at = parts.lastIndexOf('node_modules')

  if (at < 0) return undefined
  const scoped = parts[at + 1]?.startsWith('@') === true
  const nameEnd = at + (scoped ? 3 : 2)

  return { name: parts.slice(at + 1, nameEnd).join('/'), inner: parts.slice(nameEnd).join('/') }
}

const loopsOf = (declarations: JsonValue | null) =>
  RuntimeType.isJsonObject(declarations) && Array.isArray(declarations.loops)
    ? declarations.loops.filter(RuntimeType.isJsonObject)
    : []

const carriedOf = (declarations: JsonValue | null) =>
  RuntimeType.isJsonObject(declarations) && Array.isArray(declarations.carried)
    ? declarations.carried.filter(RuntimeType.isJsonObject)
    : []

const filesIn = (value: JsonValue | undefined): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap(filesIn)
    : RuntimeType.isJsonObject(value)
      ? Object.entries(value).flatMap(([key, item]) =>
          key === 'at' && RuntimeType.isString(item) ? [item.replace(/(:\d+)+$/u, '')] : filesIn(item)
        )
      : []

/**
 * The source of the Loops the build resolved to: the Kit's own modules, and those of each Kit it extends that supplies a
 * winning Loop, narrowed to the modules those Loops' outlines name when they name any. Never the SDK's or another
 * dependency's, nor an extended Kit's whose Loops were all overridden.
 */
export const loopSource = (bundle: string, declarations: JsonValue | null) => {
  const loops = loopsOf(declarations)

  const extended = new Map(
    carriedOf(declarations)
      .slice(1)
      .flatMap(kit => {
        const ids = Array.isArray(kit.loops) ? kit.loops : []

        return RuntimeType.isString(kit.name) && ids.length > 0
          ? [[kit.name, loops.filter(loop => ids.includes(loop.id ?? null)).flatMap(filesIn)] as const]
          : []
      })
  )

  const modules = modulesOf(bundle).map(module => ({ ...module, from: packageOf(module.path) }))

  const named = (module: (typeof modules)[number]) =>
    module.from !== undefined &&
    (extended.get(module.from.name) ?? []).some(
      file => file === module.from?.inner || file.endsWith(`/${module.from?.inner}`)
    )

  return modules
    .filter(module => {
      if (module.from === undefined) return !module.path.startsWith('../')

      if (!extended.has(module.from.name)) return false
      const outlined = modules.some(other => other.from?.name === module.from?.name && named(other))

      return !outlined || named(module)
    })
    .map(module => module.text)
    .join('\n')
}

const projectField = String.raw`projects?(?:[A-Z][\w$]*)?`

const readsProjectField = [
  new RegExp(String.raw`\.\s*${projectField}(?![\w$])`),
  new RegExp(String.raw`\[\s*(['"\`])${projectField}\1\s*\]`),
  new RegExp(String.raw`[{,]\s*(['"]?)${projectField}\1\s*[:,}=]`),
  new RegExp(String.raw`(['"\`])${projectField}\1\s+in\b`)
]

const literal = (text: string) => new RegExp(String.raw`(['"\`])${text}\1`)

const projectFieldName = new RegExp(String.raw`^${projectField}$`)

const inputReadsProject = (loop: JsonObject) =>
  RuntimeType.isJsonObject(loop.input) && loopInputFields(loop.input).some(field => projectFieldName.test(field.name))

const bindsLoop = (value: JsonValue | undefined, loop: string): boolean =>
  Array.isArray(value)
    ? value.some(item => bindsLoop(item, loop))
    : RuntimeType.isJsonObject(value) &&
      ((value.loop === loop && (value.kind === 'call' || RuntimeType.isString(value.title))) ||
        Object.values(value).some(item => bindsLoop(item, loop)))

/** Why the Loops a Kit version resolves to cannot be carried across the rename: their source and their declarations. */
export const kitCarriesProject = (bundle: string, declarations: JsonValue | null) => {
  const source = loopSource(bundle, declarations)
  const loops = loopsOf(declarations)

  return [
    ...(readsProjectField.some(pattern => pattern.test(source)) || loops.some(inputReadsProject)
      ? ['reads a project field']
      : []),
    ...(literal(projectName).test(source) || loops.some(namesScheme) ? [`names ${projectName}`] : []),
    ...(literal(projectUpdate).test(source) || loops.some(loop => bindsLoop(loop, projectUpdate))
      ? [`binds ${projectUpdate}`]
      : []),
    ...(loops.some(loop => Array.isArray(loop.capabilities) && loop.capabilities.includes(readProject))
      ? [`declares ${readProject}`]
      : [])
  ]
}

const listings = (client: PgClient.PgClient, scopeVersion: boolean) =>
  Effect.gen(function* () {
    const inScope = (run: RunRow) => !scopeVersion || run.input_names_scheme || schemaDefaultNamesScheme(run)
    const unsettled = (yield* client.unsafe<RunRow>(unsettledRuns(scopeVersion))).filter(inScope)
    const retryable = (yield* client.unsafe<RunRow>(retryableRuns(scopeVersion))).filter(inScope)
    const installed = yield* client.unsafe<InstallRow>(installs)
    const others = installed.filter(install => !isShipped(install) && install.digest !== null)
    const digests = [...new Set(others.map(install => install.digest))]
    const decoder = new TextDecoder()
    const reasons = new Map<InstallRow, readonly string[]>()

    for (let start = 0; start < digests.length; start += bundlesPerQuery) {
      const batch = yield* client.unsafe<BundleRow>(bundles, [digests.slice(start, start + bundlesPerQuery)])

      for (const row of batch) {
        const bundle = decoder.decode(row.bundle)

        // Versions share bytes by digest, but each has its own declarations.
        for (const install of others.filter(other => other.digest === row.digest))
          reasons.set(install, kitCarriesProject(bundle, install.declarations))
      }
    }

    const kits = others.flatMap(install => {
      const why = reasons.get(install) ?? []

      return why.length === 0 ? [] : [{ ...install, why }]
    })

    return { unsettled, retryable, kits, shipped: installed.filter(isShipped) }
  })

const deployment = (version: string | null, number: number | null, digest?: string | null) =>
  [
    version,
    number === null ? undefined : `(deployment ${number}${digest == null ? '' : `, bundle ${digest.slice(0, 12)}`})`
  ]
    .filter(part => part != null)
    .join(' ')

const kitOf = (run: RunRow) =>
  run.kit_name === null
    ? 'no Kit'
    : `Kit ${run.kit_name} ${deployment(run.kit_version, run.kit_number, run.kit_digest)}`

const describeRun = (run: RunRow) =>
  `  ${run.id} ${run.paused ? `paused (${run.status})` : run.status} in Workspace ${run.workspace_id}: Loop ${run.loop_id}, ${kitOf(run)}`

const ownerOf = (install: InstallRow) =>
  `Workspace ${install.workspace_id}${install.team_id === null ? '' : `, Team ${install.team_id}`}${install.layer === 'personal' ? ', a personal install' : ''}`

const shippedVersions = (shipped: readonly InstallRow[]) =>
  [...new Set(shipped.map(install => install.version))].map(version => {
    const group = shipped.filter(install => install.version === version)
    const pinned = group.filter(install => install.pinned_version !== null).length

    return `  ${version ?? 'not resolved yet'}: ${group.length} install${group.length === 1 ? '' : 's'}${pinned === 0 ? '' : `, ${pinned} pinned`}`
  })

/** Lists, read-only, what a breaking rename cannot carry. Only unsettled Runs block it: `ok` is false while any is listed. */
export const missionCutoverCheck = (args: readonly string[]) =>
  Effect.gen(function* () {
    const scopeVersion = args.length === 2 && args[0] === '--scope' && args[1] === 'version'

    if (args.length > 0 && !scopeVersion) return yield* new MissionCutoverUsage({ message: missionCutoverUsage })
    const client = yield* PgClient.PgClient

    const { unsettled, retryable, kits, shipped } = yield* client.withTransaction(
      Effect.andThen(client.unsafe('SET TRANSACTION READ ONLY'), listings(client, scopeVersion))
    )

    const lines = [
      `Unsettled Runs${scopeVersion ? ` naming ${projectName}` : ''}: ${unsettled.length}; cancel them or let them settle`,
      ...unsettled.map(describeRun),
      `Retry candidates: ${retryable.length}; they will not be retryable after the cutover`,
      ...retryable.map(describeRun),
      `Installed Kits reading a project field, naming ${projectName}, binding ${projectUpdate} or declaring ${readProject}: ${kits.length}`,
      ...kits.map(
        kit => `  ${kit.name} ${deployment(kit.version, kit.number)} in ${ownerOf(kit)}: ${kit.why.join(', ')}`
      ),
      `Installs of ${shippedKit} by version: ${shipped.length}`,
      ...shippedVersions(shipped),
      ...shipped
        .filter(install => install.pinned_version !== null)
        .map(install => `  pinned to ${install.pinned_version} in ${ownerOf(install)}`)
    ]

    return { ok: unsettled.length === 0, lines }
  })
