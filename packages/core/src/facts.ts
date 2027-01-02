import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import * as RuntimeType from './runtime-type'
import { TaskPriorities } from './task'

/**
 * Value type of a typed Fact in the closed catalogue (ADR-0145).
 * Determines which predicate operators may target the Fact.
 */
export const FactTypes = ['string', 'id', 'enum', 'int', 'number', 'boolean', 'string_set', 'path', 'path_set'] as const

export type FactType = (typeof FactTypes)[number]

/** Additional Fact namespaces that plug in via the registry (s2-work-facts, s2-classifiers, s4-budgets). */
export const ExtensibleFactNamespaces = ['work', 'tag', 'budget'] as const

export type ExtensibleFactNamespace = (typeof ExtensibleFactNamespaces)[number]

export type FactDefinition =
  | {
      readonly type: 'string' | 'id' | 'int' | 'number' | 'boolean' | 'string_set' | 'path' | 'path_set'
      readonly description?: string
    }
  | { readonly type: 'enum'; readonly values: readonly string[]; readonly description?: string }

export type FactCatalogue = Readonly<Record<string, FactDefinition>>

/**
 * Closed catalogue of platform Facts computed once when an agent Step starts (run.*, step.*, task.*, repo.*).
 *
 * `step.round` is the Step launch's `loopRound` (never the Output send-back round or retry count).
 * `step.attempt` is the StepAttempt's 1-based ordinal within its Step.
 * `task.type` is the Task Type's name (`task_types.name`).
 * `repo.path` is the forge path (`owner/name`).
 */
export const PlatformFactCatalogue = {
  'run.loop': { type: 'string', description: 'The Run’s Loop id.' },
  'run.purpose': { type: 'string', description: 'Why the Run was launched (e.g. pm:retry).' },
  'run.depth': { type: 'int', description: 'Child Run depth (0 for a top-level Run).' },
  'step.agent': { type: 'id', description: 'The Step’s Agent id.' },
  'step.role': { type: 'string', description: 'The Step’s role name.' },
  'step.attempt': { type: 'int', description: 'The StepAttempt’s 1-based ordinal within its Step.' },
  'step.round': {
    type: 'int',
    description: 'The Step launch’s loopRound passed through AgentWork.round; unknown when none was passed.'
  },
  'task.type': { type: 'string', description: 'The Task Type name.' },
  'task.labels': { type: 'string_set', description: 'The Task’s label names.' },
  'task.team': { type: 'id', description: 'The Task’s Team id.' },
  'task.priority': { type: 'enum', values: TaskPriorities, description: 'The Task’s priority.' },
  'task.mission': { type: 'id', description: 'The Task’s Mission id.' },
  'repo.binding': { type: 'id', description: 'The Run’s RepoBinding id.' },
  'repo.path': { type: 'path', description: 'The repository’s forge path (owner/name).' }
} as const satisfies FactCatalogue

export type PlatformFactName = keyof typeof PlatformFactCatalogue

// SAFETY: Object.keys returns the exact keys of PlatformFactCatalogue.
export const PlatformFactNames = Object.keys(PlatformFactCatalogue) as readonly PlatformFactName[]

/**
 * Extension Fact definitions for the `work.*` namespace (KIT-819).
 * `work.paths.planned` comes from the Task's literal `plannedPaths`; the remaining three come from
 * `diffStatFor(run)` at Step start and are all `unknown` when the row is missing or incomplete.
 */
export const WorkFactCatalogue = {
  'work.paths.planned': {
    type: 'path_set',
    description: 'Literal repository-relative paths the Task plans to change; unknown when none or there is no Task.'
  },
  'work.paths.changed': {
    type: 'path_set',
    description: 'Repository-relative paths changed at the Run’s current head; unknown when missing or incomplete.'
  },
  'work.diff.lines': {
    type: 'int',
    description: 'Total lines added plus removed at the Run’s current head; unknown when missing or incomplete.'
  },
  'work.diff.files': {
    type: 'int',
    description: 'Number of files changed at the Run’s current head; unknown when missing or incomplete.'
  }
} as const satisfies FactCatalogue

export type WorkFactName = keyof typeof WorkFactCatalogue

// SAFETY: Object.keys returns the exact keys of WorkFactCatalogue.
export const WorkFactNames = Object.keys(WorkFactCatalogue) as readonly WorkFactName[]

/** Returns true when `name` is a `work.*` path-set Fact redacted without ForgeContentAccess. */
export const isWorkPathFact = (name: string): boolean => {
  switch (name) {
    case 'work.paths.planned':
    case 'work.paths.changed':
      return true
    default:
      return false
  }
}

/** Combines the built-in platform Fact catalogue with registered extension namespace definitions. */
export const createFactCatalogue = (extensions: Readonly<Record<string, FactDefinition>> = {}): FactCatalogue => {
  const combined = new Map<string, FactDefinition>(Object.entries(PlatformFactCatalogue))

  for (const [name, definition] of Object.entries(extensions)) {
    if (Object.hasOwn(PlatformFactCatalogue, name))
      throw new Error(`Fact "${name}" is a built-in platform Fact and cannot be overridden`)

    const prefix = name.split('.', 1)[0]

    if (
      prefix === undefined ||
      !RuntimeType.isOneOf(ExtensibleFactNamespaces, prefix) ||
      !name.includes('.') ||
      name.endsWith('.')
    )
      throw new Error(
        `Extension Fact "${name}" must belong to one of the extensible namespaces: ${ExtensibleFactNamespaces.join(', ')}`
      )

    combined.set(name, definition)
  }

  return Object.fromEntries(combined)
}

/** Tagged value representing a single Fact inside a snapshot: either a typed known value or `unknown`. */
export const UnknownFactValue = Schema.Struct({
  status: Schema.Literal('unknown')
})

export const KnownFactValue = Schema.Struct({
  status: Schema.Literal('known'),
  value: Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Array(Schema.String)])
})

export const FactValue = Schema.Union([UnknownFactValue, KnownFactValue])

export type FactValue = (typeof FactValue)['Type']

export const FactSnapshot = Schema.Record(Schema.String, FactValue)

export type FactSnapshot = (typeof FactSnapshot)['Type']

export const unknownFact = { status: 'unknown' } as const

export const knownStringFact = (value: string) => ({
  status: 'known' as const,
  value
})

export const knownIntFact = (value: number) => ({
  status: 'known' as const,
  value
})

export const knownNumberFact = (value: number) => ({
  status: 'known' as const,
  value
})

export const knownBooleanFact = (value: boolean) => ({
  status: 'known' as const,
  value
})

export const knownSetFact = (values: readonly string[]) => ({
  status: 'known' as const,
  value: [...new Set(values)].sort((left, right) => left.localeCompare(right))
})

export const knownPathSetFact = knownSetFact

/** Returns the snapshot entry for `name`, treating absent entries as `{ status: 'unknown' }`. */
export const readFact = (snapshot: FactSnapshot, name: string): FactValue =>
  Object.hasOwn(snapshot, name) ? (snapshot[name] ?? unknownFact) : unknownFact

/** Returns a shallow copy of `snapshot` with `step.attempt` set to `attempt` (preserving all other Facts). */
export const withStepAttemptFact = (snapshot: FactSnapshot, attempt: number): FactSnapshot => ({
  ...snapshot,
  'step.attempt': knownIntFact(attempt)
})

/** Supported leaf operators in the closed Fact predicate language. */
export const FactOperators = ['is', 'in', 'has', 'hasAny', 'matchesAny', 'lt', 'lte', 'gt', 'gte', 'unknown'] as const

export type FactOperator = (typeof FactOperators)[number]

/** Closed, schema-validated predicate language over a Fact snapshot (ADR-0145). */
export type FactPredicate =
  | { readonly all: readonly FactPredicate[] }
  | { readonly any: readonly FactPredicate[] }
  | { readonly not: FactPredicate }
  | { readonly fact: string; readonly is: string | number | boolean }
  | { readonly fact: string; readonly in: readonly (string | number)[] }
  | { readonly fact: string; readonly has: string }
  | { readonly fact: string; readonly hasAny: readonly string[] }
  | { readonly fact: string; readonly matchesAny: readonly string[] }
  | { readonly fact: string; readonly lt: number }
  | { readonly fact: string; readonly lte: number }
  | { readonly fact: string; readonly gt: number }
  | { readonly fact: string; readonly gte: number }
  | { readonly fact: string; readonly unknown: true }

export const operatorsForFactType = (type: FactType): readonly FactOperator[] => {
  switch (type) {
    case 'string':
    case 'id':
    case 'enum':
      return ['is', 'in', 'unknown']
    case 'int':
    case 'number':
      return ['is', 'in', 'lt', 'lte', 'gt', 'gte', 'unknown']
    case 'boolean':
      return ['is', 'unknown']
    case 'string_set':
      return ['has', 'hasAny', 'unknown']
    case 'path':
      return ['is', 'in', 'matchesAny', 'unknown']
    case 'path_set':
      return ['matchesAny', 'unknown']
  }
}

const isPlainObject = (value: unknown): value is RuntimeType.JsonObject =>
  RuntimeType.isObject(value) && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: RuntimeType.JsonValue | undefined): value is number =>
  RuntimeType.isNumber(value) && Number.isFinite(value)

const isIntegerNumber = (value: RuntimeType.JsonValue | undefined): value is number =>
  RuntimeType.isNumber(value) && Number.isInteger(value)

const isNumericFactType = (type: FactType): boolean => type === 'int' || type === 'number'

const validateLeafValue = (
  factName: string,
  definition: FactDefinition,
  operator: FactOperator,
  value: RuntimeType.JsonValue | undefined
): string | undefined => {
  switch (operator) {
    case 'unknown':
      return value === true ? undefined : `Operator "unknown" on Fact "${factName}" requires literal true`

    case 'is': {
      if (definition.type === 'boolean') {
        return RuntimeType.isBoolean(value)
          ? undefined
          : `Operator "is" on Fact "${factName}" of type "boolean" requires a boolean`
      }

      if (isNumericFactType(definition.type)) {
        const ok = definition.type === 'int' ? isIntegerNumber(value) : isFiniteNumber(value)
        const expected = definition.type === 'int' ? 'an integer' : 'a finite number'

        return ok ? undefined : `Operator "is" on Fact "${factName}" of type "${definition.type}" requires ${expected}`
      }

      if (!RuntimeType.isString(value))
        return `Operator "is" on Fact "${factName}" of type "${definition.type}" requires a string`

      if (definition.type === 'enum' && !definition.values.includes(value))
        return `Operator "is" on Fact "${factName}" must be one of: ${definition.values.join(', ')}`

      return undefined
    }

    case 'in': {
      if (!Array.isArray(value)) return `Operator "in" on Fact "${factName}" requires an array`

      for (const item of value) {
        if (isNumericFactType(definition.type)) {
          const ok = definition.type === 'int' ? isIntegerNumber(item) : isFiniteNumber(item)
          const expected = definition.type === 'int' ? 'an array of integers' : 'an array of finite numbers'

          if (!ok) return `Operator "in" on Fact "${factName}" of type "${definition.type}" requires ${expected}`
        } else {
          if (!RuntimeType.isString(item))
            return `Operator "in" on Fact "${factName}" of type "${definition.type}" requires an array of strings`

          if (definition.type === 'enum' && !definition.values.includes(item))
            return `Operator "in" on Fact "${factName}" contains invalid enum value "${item}"; expected one of: ${definition.values.join(', ')}`
        }
      }

      return undefined
    }

    case 'has':
      return RuntimeType.isString(value) ? undefined : `Operator "has" on Fact "${factName}" requires a string`

    case 'hasAny':
      return Array.isArray(value) && value.every(item => RuntimeType.isString(item))
        ? undefined
        : `Operator "hasAny" on Fact "${factName}" requires an array of strings`

    case 'matchesAny':
      return Array.isArray(value) && value.every(item => RuntimeType.isString(item) && item.length > 0)
        ? undefined
        : `Operator "matchesAny" on Fact "${factName}" requires an array of non-empty glob strings`

    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      return isFiniteNumber(value) ? undefined : `Operator "${operator}" on Fact "${factName}" requires a finite number`
  }
}

/**
 * Validates a JSON value as a closed `FactPredicate` against `catalogue`.
 * Returns `undefined` when valid, or a descriptive error message naming the offending Fact and operator.
 */
export const validateFactPredicate = (
  value: RuntimeType.JsonValue | undefined,
  catalogue: FactCatalogue = PlatformFactCatalogue
): string | undefined => {
  if (!RuntimeType.isJsonObject(value)) return 'FactPredicate must be an object'

  const keys = Object.keys(value)

  if (keys.length === 0) return 'FactPredicate must not be empty'

  if (Object.hasOwn(value, 'all')) {
    if (keys.length !== 1) return `Combinator "all" cannot be combined with other keys: ${keys.join(', ')}`
    const items = value['all']

    if (!Array.isArray(items)) return 'Combinator "all" must be an array of predicates'

    for (const [index, item] of items.entries()) {
      const error = validateFactPredicate(item, catalogue)

      if (error !== undefined) return `In "all"[${index}]: ${error}`
    }

    return undefined
  }

  if (Object.hasOwn(value, 'any')) {
    if (keys.length !== 1) return `Combinator "any" cannot be combined with other keys: ${keys.join(', ')}`
    const items = value['any']

    if (!Array.isArray(items)) return 'Combinator "any" must be an array of predicates'

    for (const [index, item] of items.entries()) {
      const error = validateFactPredicate(item, catalogue)

      if (error !== undefined) return `In "any"[${index}]: ${error}`
    }

    return undefined
  }

  if (Object.hasOwn(value, 'not')) {
    if (keys.length !== 1) return `Combinator "not" cannot be combined with other keys: ${keys.join(', ')}`
    const error = validateFactPredicate(value['not'], catalogue)

    return error === undefined ? undefined : `In "not": ${error}`
  }

  if (!Object.hasOwn(value, 'fact')) return `Unknown predicate shape with keys: ${keys.join(', ')}`

  const factName = value['fact']

  if (!RuntimeType.isString(factName) || factName.length === 0) return 'Predicate "fact" must be a non-empty string'

  if (!Object.hasOwn(catalogue, factName)) return `Unknown Fact "${factName}"`

  const definition = catalogue[factName]

  if (definition === undefined) return `Unknown Fact "${factName}"`

  const operatorKeys = keys.filter(key => key !== 'fact')

  if (operatorKeys.length !== 1)
    return `Predicate for Fact "${factName}" must specify exactly one operator; got: ${operatorKeys.length === 0 ? '(none)' : operatorKeys.join(', ')}`

  const operator = operatorKeys[0]

  if (operator === undefined) return `Predicate for Fact "${factName}" must specify an operator`

  if (!RuntimeType.isOneOf(FactOperators, operator)) return `Unknown operator "${operator}" for Fact "${factName}"`

  const allowed = operatorsForFactType(definition.type)

  if (!allowed.includes(operator))
    return `Operator "${operator}" is not supported for Fact "${factName}" of type "${definition.type}"`

  return validateLeafValue(factName, definition, operator, value[operator])
}

/**
 * Builds an Effect Schema for `FactPredicate` validated against `catalogue`.
 * Refuses unknown Fact names and unsupported Fact/operator pairs with messages naming both.
 */
export const makeFactPredicateSchema = (
  catalogue: FactCatalogue = PlatformFactCatalogue
): Schema.Codec<FactPredicate> =>
  Schema.declareConstructor<FactPredicate>()(
    [],
    () => (value, _self, options) => {
      const error = isPlainObject(value) ? validateFactPredicate(value, catalogue) : 'FactPredicate must be an object'

      if (error !== undefined) return Effect.fail(new SchemaIssue.InvalidValue({ message: error }, value, options))

      // SAFETY: validateFactPredicate verified the runtime structure matches FactPredicate for catalogue.
      return Effect.succeed(value as FactPredicate)
    },
    { expected: 'FactPredicate' }
  )

/** Effect Schema for `FactPredicate` validated against the closed platform Fact catalogue. */
export const FactPredicate: Schema.Codec<FactPredicate> = makeFactPredicateSchema(PlatformFactCatalogue)

const isDoubleStarSlash = (pattern: string, j: number): boolean =>
  (j === 0 || pattern[j - 1] === '/') && pattern[j] === '*' && pattern[j + 1] === '*' && pattern[j + 2] === '/'

/**
 * Matches `path` against a glob pattern without ever compiling a regular expression.
 *
 * Supported wildcards:
 * - double-star followed by slash (at start of pattern or after `/`) matches zero or more full directory segments.
 * - double-star matches zero or more characters including `/`.
 * - `*` matches zero or more characters excluding `/`.
 * - `?` matches exactly one character excluding `/`.
 * All other characters (including `.`, `+`, `(`, `)`, `[`, `]`, `^`, `$`, `{`, `}`, `|`, `\`) match literally.
 *
 * Runs in O(path.length * pattern.length) time with no backtracking.
 */
export const matchesGlob = (path: string, pattern: string): boolean => {
  const n = path.length
  const m = pattern.length

  // nextRow[j] = path[i..n] matches pattern[j..m] starting cleanly at pattern[j].
  // nextWild[j] = path[i..n] matches pattern[j..m] while already inside a segment consumed by `**/`
  // (must consume a `/` before leaving `**/` to pattern[j + 3..m]).
  let nextRow = new Uint8Array(m + 1)
  let nextWild = new Uint8Array(m + 1)
  nextRow[m] = 1

  for (let j = m - 1; j >= 0; j--) {
    if (isDoubleStarSlash(pattern, j)) {
      nextRow[j] = nextRow[j + 3] ?? 0
    } else if (pattern[j] === '*' && pattern[j + 1] === '*') {
      nextRow[j] = nextRow[j + 2] ?? 0
    } else if (pattern[j] === '*') {
      nextRow[j] = nextRow[j + 1] ?? 0
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    const ch = path[i]
    const atBoundary = i === 0 || path[i - 1] === '/'
    const row = new Uint8Array(m + 1)
    const wild = new Uint8Array(m + 1)

    for (let j = m - 1; j >= 0; j--) {
      if (isDoubleStarSlash(pattern, j)) {
        // While consuming a segment under `**/`, only exit to j + 3 (or repeat `**/`) right after consuming `/`.
        wild[j] = ch === '/' ? ((nextRow[j + 3] ?? 0) || (nextRow[j] ?? 0) ? 1 : 0) : (nextWild[j] ?? 0)
        // Skip `**/` (zero segments) only at a segment boundary; otherwise consume a full segment via `wild[j]`.
        const skip = atBoundary ? (row[j + 3] ?? 0) : 0
        const consume = wild[j] ?? 0

        row[j] = skip || consume ? 1 : 0
      } else if (pattern[j] === '*' && pattern[j + 1] === '*') {
        // Match empty OR consume any char including '/'
        row[j] = (row[j + 2] ?? 0) || (nextRow[j] ?? 0) ? 1 : 0
      } else if (pattern[j] === '*') {
        // Match empty OR consume any non-'/' char
        row[j] = (row[j + 1] ?? 0) || (ch !== '/' && (nextRow[j] ?? 0) === 1 ? 1 : 0) ? 1 : 0
      } else if (pattern[j] === '?') {
        row[j] = ch !== '/' ? (nextRow[j + 1] ?? 0) : 0
      } else {
        row[j] = ch === pattern[j] ? (nextRow[j + 1] ?? 0) : 0
      }
    }

    nextRow = row
    nextWild = wild
  }

  return nextRow[0] === 1
}

export interface FactEvaluationResult {
  readonly result: boolean
  /** Deduplicated, sorted list of Fact names read while evaluating the predicate. */
  readonly facts: readonly string[]
}

const evaluateNode = (predicate: FactPredicate, snapshot: FactSnapshot, read: Set<string>): boolean => {
  if ('all' in predicate) {
    let result = true

    for (const child of predicate.all) {
      if (!evaluateNode(child, snapshot, read)) result = false
    }

    return result
  }

  if ('any' in predicate) {
    let result = false

    for (const child of predicate.any) {
      if (evaluateNode(child, snapshot, read)) result = true
    }

    return result
  }

  if ('not' in predicate) {
    // `not` negates the evaluated result directly, so `not` of a false-by-unknown predicate is `true`.
    return !evaluateNode(predicate.not, snapshot, read)
  }

  read.add(predicate.fact)
  const entry = readFact(snapshot, predicate.fact)

  if ('unknown' in predicate) {
    return entry.status === 'unknown'
  }

  // Every operator other than `unknown: true` evaluates to `false` on an unknown Fact.
  if (entry.status === 'unknown') return false

  const value = entry.value

  if ('is' in predicate) {
    return value === predicate.is
  }

  if ('in' in predicate) {
    return (RuntimeType.isString(value) || RuntimeType.isNumber(value)) && predicate.in.includes(value)
  }

  if ('has' in predicate) {
    return Array.isArray(value) && value.includes(predicate.has)
  }

  if ('hasAny' in predicate) {
    return Array.isArray(value) && predicate.hasAny.some(item => value.includes(item))
  }

  if ('matchesAny' in predicate) {
    if (RuntimeType.isString(value)) return predicate.matchesAny.some(glob => matchesGlob(value, glob))

    if (Array.isArray(value)) return value.some(path => predicate.matchesAny.some(glob => matchesGlob(path, glob)))

    return false
  }

  if ('lt' in predicate) {
    return RuntimeType.isNumber(value) && value < predicate.lt
  }

  if ('lte' in predicate) {
    return RuntimeType.isNumber(value) && value <= predicate.lte
  }

  if ('gt' in predicate) {
    return RuntimeType.isNumber(value) && value > predicate.gt
  }

  if ('gte' in predicate) {
    return RuntimeType.isNumber(value) && value >= predicate.gte
  }

  return false
}

/**
 * Evaluates a `FactPredicate` over a `FactSnapshot` in the control plane, returning the boolean
 * result and the deduplicated, sorted list of Fact names read.
 *
 * Unknown semantics (ADR-0145):
 * - A predicate on an unknown (or absent) Fact evaluates to `false`, unless it is `{ fact, unknown: true }`.
 * - `not` negates the result directly, so `{ not: p }` evaluates to `true` when `p` is false-by-unknown.
 * - `all` and `any` evaluate every branch so `facts` always reports all referenced Facts deterministically.
 */
export const evaluate = (predicate: FactPredicate, snapshot: FactSnapshot): FactEvaluationResult => {
  const read = new Set<string>()
  const result = evaluateNode(predicate, snapshot, read)

  return {
    result,
    facts: [...read].sort((left, right) => left.localeCompare(right))
  }
}

const joinPredicateValues = (values: readonly (string | number)[]): string =>
  values.length === 0 ? '(none)' : values.map(String).join(', ')

const isPredicateCombinator = (predicate: FactPredicate): boolean =>
  'all' in predicate || 'any' in predicate || 'not' in predicate

/** Formats a closed `FactPredicate` in plain words (e.g. `"tag.area in frontend, design"`). */
export const factPredicateWords = (predicate: FactPredicate): string => {
  if ('all' in predicate) {
    if (predicate.all.length === 0) return 'always'

    return predicate.all
      .map(child => ('any' in child ? `(${factPredicateWords(child)})` : factPredicateWords(child)))
      .join(' and ')
  }

  if ('any' in predicate) {
    if (predicate.any.length === 0) return 'never'

    return predicate.any
      .map(child => ('all' in child ? `(${factPredicateWords(child)})` : factPredicateWords(child)))
      .join(' or ')
  }

  if ('not' in predicate) {
    const inner = factPredicateWords(predicate.not)

    return isPredicateCombinator(predicate.not) ? `not (${inner})` : `not ${inner}`
  }

  if ('is' in predicate) return `${predicate.fact} is ${predicate.is}`

  if ('in' in predicate) return `${predicate.fact} in ${joinPredicateValues(predicate.in)}`

  if ('has' in predicate) return `${predicate.fact} has ${predicate.has}`

  if ('hasAny' in predicate) return `${predicate.fact} has any of ${joinPredicateValues(predicate.hasAny)}`

  if ('matchesAny' in predicate) return `${predicate.fact} matches any of ${joinPredicateValues(predicate.matchesAny)}`

  if ('lt' in predicate) return `${predicate.fact} < ${predicate.lt}`

  if ('lte' in predicate) return `${predicate.fact} <= ${predicate.lte}`

  if ('gt' in predicate) return `${predicate.fact} > ${predicate.gt}`

  if ('gte' in predicate) return `${predicate.fact} >= ${predicate.gte}`

  return `${predicate.fact} is unknown`
}

/** Returns the deduplicated, sorted Fact names referenced by a `FactPredicate`. */
export const factPredicateNames = (predicate: FactPredicate): readonly string[] => {
  const names = new Set<string>()

  const visit = (node: FactPredicate): void => {
    if ('all' in node) {
      for (const child of node.all) visit(child)

      return
    }

    if ('any' in node) {
      for (const child of node.any) visit(child)

      return
    }

    if ('not' in node) {
      visit(node.not)

      return
    }

    names.add(node.fact)
  }

  visit(predicate)

  return [...names].sort((left, right) => left.localeCompare(right))
}
