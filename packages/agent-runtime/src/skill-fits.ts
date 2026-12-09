// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Path has no glob matching
import { matchesGlob } from 'node:path'
import type { AgentSkillRequirement } from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'

type Skill = Pick<AgentSkillRequirement, 'name' | 'appliesTo'>

/** The Package URL types a pattern may be qualified with. */
type Ecosystem = 'npm' | 'golang' | 'cargo' | 'pypi'

type Dependency = { readonly ecosystem: Ecosystem; readonly name: string }

const skipped = new Set(['.git', 'node_modules', '.venv'])

const dependencyFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

/** Every file under `base`, relative to it, leaving out `.git`, `node_modules` and `.venv`. */
const filesUnder = (base: string): Effect.Effect<readonly string[], never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files: string[] = []

    // ponytail: walks the whole checkout once per StepAttempt; cap or index it if a checkout makes launches slow.
    const walk = (relative: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(relative === '' ? base : `${base}/${relative}`)
          .pipe(Effect.orElseSucceed(() => []))

        for (const entry of entries.toSorted((a, b) => a.localeCompare(b))) {
          if (skipped.has(entry)) continue
          const path = relative === '' ? entry : `${relative}/${entry}`

          const type = yield* fs.stat(`${base}/${path}`).pipe(
            Effect.map(info => info.type),
            Effect.orElseSucceed(() => undefined)
          )

          if (type === 'Directory') yield* walk(path)
          else if (type === 'File') files.push(path)
        }
      })

    yield* walk('')

    return files
  })

/** A Python package name as PEP 503 compares it. */
const normalizePypi = (name: string) => name.toLowerCase().replaceAll(/[-_.]+/gu, '-')

/** The distribution name a PEP 508 requirement starts with. */
const requirementName = (requirement: string) =>
  /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/u.exec(requirement)?.[1]

const valueAt = (value: JsonValue | undefined, keys: readonly string[]): JsonValue | undefined =>
  keys.reduce<JsonValue | undefined>(
    (current, key) => (RuntimeType.isJsonObject(current) ? current[key] : undefined),
    value
  )

const objectAt = (value: JsonValue | undefined, ...keys: readonly string[]): JsonObject => {
  const found = valueAt(value, keys)

  return RuntimeType.isJsonObject(found) ? found : {}
}

/** The strings in a list, leaving out its other entries. */
const stringsIn = (value: JsonValue | undefined): readonly string[] =>
  Array.isArray(value) ? value.filter(RuntimeType.isString) : []

const stringsAt = (value: JsonValue | undefined, ...keys: readonly string[]) => stringsIn(valueAt(value, keys))

const parseToml = (text: string): JsonValue | undefined => {
  try {
    return RuntimeType.toJsonValue(Bun.TOML.parse(text))
  } catch {
    return undefined
  }
}

const npmDependencies = (text: string): readonly string[] => {
  const manifest = Option.getOrUndefined(decodeJsonStringOption(text))

  return dependencyFields.flatMap(field => Object.keys(objectAt(manifest, field)))
}

/** PEP 621 dependencies and extras, PEP 735 groups, Poetry's tables and uv's dev-dependencies. */
const pyprojectDependencies = (text: string): readonly string[] => {
  const pyproject = parseToml(text)
  const poetry = objectAt(pyproject, 'tool', 'poetry')

  const requirements = [
    ...stringsAt(pyproject, 'project', 'dependencies'),
    ...Object.values(objectAt(pyproject, 'project', 'optional-dependencies')).flatMap(stringsIn),
    // A group's `{ include-group = ... }` entries name groups, which are read on their own.
    ...Object.values(objectAt(pyproject, 'dependency-groups')).flatMap(stringsIn),
    ...stringsAt(pyproject, 'tool', 'uv', 'dev-dependencies')
  ].flatMap(requirement => requirementName(requirement) ?? [])

  const poetryNames = [
    ...Object.keys(objectAt(poetry, 'dependencies')),
    ...Object.keys(objectAt(poetry, 'dev-dependencies')),
    ...Object.values(objectAt(poetry, 'group')).flatMap(group => Object.keys(objectAt(group, 'dependencies')))
  ].filter(name => name !== 'python')

  return [...requirements, ...poetryNames]
}

/** The modules `go.mod` requires itself; `// indirect` ones are transitive. */
const goModDependencies = (text: string): readonly string[] => {
  let inBlock = false
  const modules: string[] = []

  for (const raw of text.split('\n')) {
    const line = raw.trim()

    if (inBlock && line.startsWith(')')) inBlock = false
    else if (/^require\s*\($/u.test(line)) inBlock = true
    else {
      const requirement = inBlock ? line : /^require\s+(.*)$/u.exec(line)?.[1]

      const module =
        requirement === undefined || /\/\/\s*indirect\b/u.test(requirement)
          ? undefined
          : /^(\S+)\s+\S/u.exec(requirement)?.[1]

      if (module !== undefined && !module.startsWith('//')) modules.push(module.replaceAll('"', ''))
    }
  }

  return modules
}

/** A requirements file's requirements, leaving out its comments and options such as `-r` and `--index-url`. */
const requirementsDependencies = (text: string): readonly string[] =>
  text
    .split('\n')
    .map(line => line.replace(/(^|\s)#.*$/u, '').trim())
    .filter(line => line !== '' && !line.startsWith('-'))
    .flatMap(line => requirementName(line) ?? [])

const cargoTables = ['dependencies', 'dev-dependencies', 'build-dependencies']

/** A Cargo dependency table's crates, by the name a `package` key renames them from. */
const crateNames = (table: JsonObject) =>
  Object.entries(table).map(([key, spec]) => {
    const renamed = RuntimeType.isJsonObject(spec) ? spec.package : undefined

    return RuntimeType.isString(renamed) ? renamed : key
  })

/** `Cargo.toml`'s dependency tables, its targets' and its workspace's. */
const cargoDependencies = (text: string): readonly string[] => {
  const manifest = parseToml(text)

  return [
    ...cargoTables.flatMap(table => crateNames(objectAt(manifest, table))),
    ...Object.values(objectAt(manifest, 'target')).flatMap(target =>
      cargoTables.flatMap(table => crateNames(objectAt(target, table)))
    ),
    ...crateNames(objectAt(manifest, 'workspace', 'dependencies'))
  ]
}

const readers: readonly {
  readonly ecosystem: Ecosystem
  readonly reads: (file: string) => boolean
  readonly names: (text: string) => readonly string[]
}[] = [
  { ecosystem: 'npm', reads: file => file === 'package.json', names: npmDependencies },
  { ecosystem: 'golang', reads: file => file === 'go.mod', names: goModDependencies },
  { ecosystem: 'cargo', reads: file => file === 'Cargo.toml', names: cargoDependencies },
  { ecosystem: 'pypi', reads: file => file === 'pyproject.toml', names: pyprojectDependencies },
  { ecosystem: 'pypi', reads: file => /^requirements.*\.txt$/u.test(file), names: requirementsDependencies }
]

/** The direct dependencies every manifest among `files` declares. */
const dependenciesOf = (base: string, files: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dependencies: Dependency[] = []

    for (const path of files) {
      const file = path.slice(path.lastIndexOf('/') + 1)
      const reader = readers.find(candidate => candidate.reads(file))

      if (reader === undefined) continue
      const text = yield* fs.readFileString(`${base}/${path}`).pipe(Effect.orElseSucceed(() => ''))

      for (const name of reader.names(text))
        dependencies.push({
          ecosystem: reader.ecosystem,
          name: reader.ecosystem === 'pypi' ? normalizePypi(name) : name
        })
    }

    return dependencies
  })

const qualified = /^(npm|golang|cargo|pypi):(.+)$/u

/** Whether `pattern`, unqualified or qualified with its Package URL type, matches `dependency`. */
const matchesDependency = (pattern: string, dependency: Dependency) => {
  const [, ecosystem, glob = pattern] = qualified.exec(pattern) ?? []

  if (ecosystem !== undefined && ecosystem !== dependency.ecosystem) return false

  return matchesGlob(dependency.name, dependency.ecosystem === 'pypi' ? normalizePypi(glob) : glob)
}

/**
 * The skills whose `appliesTo` matches the checkout, in the order given. With `pathPrefix`, only files and
 * dependencies under it count, and file patterns match paths relative to it.
 */
export const fittingSkills = (root: string, skills: readonly Skill[], pathPrefix?: string) =>
  Effect.gen(function* () {
    const declaring = skills.filter(skill => skill.appliesTo !== undefined)

    if (declaring.length === 0) return []
    const base = pathPrefix === undefined ? root : `${root}/${pathPrefix.replace(/\/+$/u, '')}`
    const files = yield* filesUnder(base)
    const dependencies = yield* dependenciesOf(base, files)

    return declaring.flatMap(({ name, appliesTo }) =>
      (appliesTo?.dependencies ?? []).some(pattern =>
        dependencies.some(dependency => matchesDependency(pattern, dependency))
      ) || (appliesTo?.files ?? []).some(pattern => files.some(file => matchesGlob(file, pattern)))
        ? [name]
        : []
    )
  })

/** The brief's line naming the loadable skills that fit the checkout. */
export const fitsLine = (names: readonly string[]) =>
  names.length === 0 ? undefined : `This repository fits: ${names.join(', ')}. Load with skills.`
