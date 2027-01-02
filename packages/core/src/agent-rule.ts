import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import * as RuntimeType from './runtime-type'
import { Id, Timestamp } from './common'
import { budgetFactCompanionNames, budgetFactDefinition, parseBudgetFactName } from './budget'
import {
  ClassifierFactCatalogue,
  classifierFactDefinition,
  collectPredicateFactNames,
  type Classifier
} from './classifier'
import {
  createFactCatalogue,
  evaluate,
  readFact,
  validateFactPredicate,
  WorkFactCatalogue,
  type FactCatalogue,
  type FactDefinition,
  type FactPredicate,
  type FactSnapshot
} from './facts'
import {
  AgentEfforts,
  applyInstructionSectionPatch,
  matchesAgentFamily,
  type AgentChoice,
  type AgentEffort
} from './loop-layers'
import {
  antigravityRejectsEffort,
  ModelProfileHarness,
  ModelProfileName,
  ModelProfileOwner,
  type ModelProfile
} from './model-profile'

/** The Owner of an Agent Rule: the Workspace, or one of its Teams. */
export const AgentRuleOwner = ModelProfileOwner

export type AgentRuleOwner = ModelProfileOwner

/** Non-empty identifier for an Agent, role, or Loop in an Agent Rule match. */
export const AgentRuleIdentifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))

export type AgentRuleIdentifier = (typeof AgentRuleIdentifier)['Type']

/** Matches one Agent id or any of several Agent ids (each using agent-family semantics). */
export const AgentRuleAgentMatch = Schema.Union([
  AgentRuleIdentifier,
  Schema.Array(AgentRuleIdentifier).check(Schema.isMinLength(1))
])

export type AgentRuleAgentMatch = (typeof AgentRuleAgentMatch)['Type']

const TagFactNamePattern = /^tag\.([a-z0-9]+(?:-[a-z0-9]+)*)$/u

const isPlainJsonObject = (value: unknown): value is RuntimeType.JsonObject =>
  RuntimeType.isObject(value) && value !== null && !Array.isArray(value)

const validateAgentRuleTagLeaf = (
  factName: string,
  operator: string,
  value: RuntimeType.JsonValue | undefined
): string | undefined => {
  const match = TagFactNamePattern.exec(factName)

  if (match === null)
    return `Invalid tag Fact "${factName}"; expected "tag.<classifier-slug>" using lowercase letters, digits, and hyphens`

  const classifierName = match[1] ?? ''

  if (classifierName.length > 80)
    return `Invalid tag Fact "${factName}"; Classifier name must be 80 characters or fewer`

  switch (operator) {
    case 'unknown':
      return value === true ? undefined : `Operator "unknown" on Fact "${factName}" requires literal true`
    case 'is':
    case 'has':
      return RuntimeType.isString(value) ? undefined : `Operator "${operator}" on Fact "${factName}" requires a string`
    case 'in':
    case 'hasAny':
      return Array.isArray(value) && value.every(item => RuntimeType.isString(item))
        ? undefined
        : `Operator "${operator}" on Fact "${factName}" requires an array of strings`
    default:
      return `Operator "${operator}" is not supported for tag Fact "${factName}"`
  }
}

/**
 * Validates a JSON value as a closed `FactPredicate` for an Agent Rule (platform Facts, `work.*`,
 * and syntactically valid `tag.<classifier-slug>` references). Semantic validation of `tag.*`
 * against actual Classifiers and their cardinality/closed tag sets happens at edit time in the
 * application layer via `validateAgentRuleFactsAgainstClassifiers`.
 */
export const validateAgentRuleFactPredicate = (value: RuntimeType.JsonValue | undefined): string | undefined => {
  if (!RuntimeType.isJsonObject(value)) return 'FactPredicate must be an object'

  const keys = Object.keys(value)

  if (keys.length === 0) return 'FactPredicate must not be empty'

  if (Object.hasOwn(value, 'all')) {
    if (keys.length !== 1) return `Combinator "all" cannot be combined with other keys: ${keys.join(', ')}`
    const items = value['all']

    if (!Array.isArray(items)) return 'Combinator "all" must be an array of predicates'

    for (const [index, item] of items.entries()) {
      const error = validateAgentRuleFactPredicate(item)

      if (error !== undefined) return `In "all"[${index}]: ${error}`
    }

    return undefined
  }

  if (Object.hasOwn(value, 'any')) {
    if (keys.length !== 1) return `Combinator "any" cannot be combined with other keys: ${keys.join(', ')}`
    const items = value['any']

    if (!Array.isArray(items)) return 'Combinator "any" must be an array of predicates'

    for (const [index, item] of items.entries()) {
      const error = validateAgentRuleFactPredicate(item)

      if (error !== undefined) return `In "any"[${index}]: ${error}`
    }

    return undefined
  }

  if (Object.hasOwn(value, 'not')) {
    if (keys.length !== 1) return `Combinator "not" cannot be combined with other keys: ${keys.join(', ')}`
    const error = validateAgentRuleFactPredicate(value['not'])

    return error === undefined ? undefined : `In "not": ${error}`
  }

  if (!Object.hasOwn(value, 'fact')) return `Unknown predicate shape with keys: ${keys.join(', ')}`

  const factName = value['fact']

  if (!RuntimeType.isString(factName) || factName.length === 0) return 'Predicate "fact" must be a non-empty string'

  if (factName.startsWith('tag.')) {
    const operatorKeys = keys.filter(key => key !== 'fact')

    if (operatorKeys.length !== 1)
      return `Predicate for Fact "${factName}" must specify exactly one operator; got: ${operatorKeys.length === 0 ? '(none)' : operatorKeys.join(', ')}`

    const operator = operatorKeys[0]

    if (operator === undefined) return `Predicate for Fact "${factName}" must specify an operator`

    return validateAgentRuleTagLeaf(factName, operator, value[operator])
  }

  if (factName.startsWith('budget.')) {
    const parsed = parseBudgetFactName(factName)

    if (parsed === undefined)
      return `Invalid budget Fact "${factName}"; expected "budget.<budget-slug>.(spent|remaining|spent_share|complete|unpriced)"`

    return validateFactPredicate(value, { [factName]: budgetFactDefinition(parsed.field) })
  }

  return validateFactPredicate(value, ClassifierFactCatalogue)
}

/** Effect Schema for a `FactPredicate` in `AgentRule.match.facts`. */
export const AgentRuleFactPredicate: Schema.Codec<FactPredicate> = Schema.declareConstructor<FactPredicate>()(
  [],
  () => (value, _self, options) => {
    const error = isPlainJsonObject(value) ? validateAgentRuleFactPredicate(value) : 'FactPredicate must be an object'

    if (error !== undefined) return Effect.fail(new SchemaIssue.InvalidValue({ message: error }, value, options))

    // SAFETY: validateAgentRuleFactPredicate verified the runtime structure matches FactPredicate.
    return Effect.succeed(value as FactPredicate)
  },
  {
    expected: 'AgentRuleFactPredicate',
    toJsonSchema: () => ({
      type: 'object',
      description: 'Closed typed FactPredicate over platform, work.*, and tag.* Facts.'
    })
  }
)

/**
 * Agent Rule match (ADR-0145).
 * A match with no `agent` key applies to every Agent in every Loop.
 * A match with no `facts` key is unconditional; with `facts` it is conditional.
 * `role` is the Loop's own name for the Agent (the Step's role).
 */
export const AgentRuleMatch = Schema.Struct({
  agent: Schema.optionalKey(AgentRuleAgentMatch),
  role: Schema.optionalKey(AgentRuleIdentifier),
  loop: Schema.optionalKey(AgentRuleIdentifier),
  facts: Schema.optionalKey(AgentRuleFactPredicate)
})

export type AgentRuleMatch = (typeof AgentRuleMatch)['Type']

/** Inline Harness/model/effort choice accepted when creating or updating an Agent Rule. */
export const AgentRuleInlineChoiceInput = Schema.Struct({
  harness: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts))
})

export type AgentRuleInlineChoiceInput = (typeof AgentRuleInlineChoiceInput)['Type']

/** Stored inline Harness/model/effort choice with a validated Harness id. */
export const AgentRuleInlineChoice = Schema.Struct({
  harness: ModelProfileHarness,
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts))
})

export type AgentRuleInlineChoice = (typeof AgentRuleInlineChoice)['Type']

/** Candidate input: either a Model Profile name slug or an inline choice object. */
export const AgentRuleCandidateInput = Schema.Union([ModelProfileName, AgentRuleInlineChoiceInput])

export type AgentRuleCandidateInput = (typeof AgentRuleCandidateInput)['Type']

/** Stored candidate: either a Model Profile name slug or a validated inline choice object. */
export const AgentRuleCandidate = Schema.Union([ModelProfileName, AgentRuleInlineChoice])

export type AgentRuleCandidate = (typeof AgentRuleCandidate)['Type']

/** Non-empty Kit skill name referenced by an Agent Rule. */
export const AgentRuleSkillName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))

export type AgentRuleSkillName = (typeof AgentRuleSkillName)['Type']

/** Skill additions and removals applied in resolution order after the Kit base. */
export const AgentRuleSkillsPatch = Schema.Struct({
  add: Schema.optionalKey(Schema.Array(AgentRuleSkillName)),
  remove: Schema.optionalKey(Schema.Array(AgentRuleSkillName))
})

export type AgentRuleSkillsPatch = (typeof AgentRuleSkillsPatch)['Type']

export const AgentRuleInstructionModes = ['append', 'replace'] as const

export const AgentRuleInstructionMode = Schema.Literals(AgentRuleInstructionModes)

export type AgentRuleInstructionMode = (typeof AgentRuleInstructionMode)['Type']

/** A `## Heading` instruction section name (e.g. `## House rules`). */
export const AgentRuleInstructionSection = Schema.String.check(
  Schema.isPattern(/^## \S[^\r\n]*$/u),
  Schema.isMaxLength(200)
)

export type AgentRuleInstructionSection = (typeof AgentRuleInstructionSection)['Type']

/** A single section patch appended to or replacing a `## Heading` section in an Agent's instructions. */
export const AgentRuleInstructionPatch = Schema.Struct({
  section: AgentRuleInstructionSection,
  mode: AgentRuleInstructionMode,
  text: Schema.String.check(Schema.isMaxLength(20_000))
})

export type AgentRuleInstructionPatch = (typeof AgentRuleInstructionPatch)['Type']

/** Fields an Agent Rule sets (input schema). */
export const AgentRuleSetInput = Schema.Struct({
  candidates: Schema.optionalKey(Schema.Array(AgentRuleCandidateInput).check(Schema.isMinLength(1))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  skills: Schema.optionalKey(AgentRuleSkillsPatch),
  instructions: Schema.optionalKey(Schema.Array(AgentRuleInstructionPatch).check(Schema.isMinLength(1)))
})

export type AgentRuleSetInput = (typeof AgentRuleSetInput)['Type']

/** Patch to an Agent Rule's `set` fields: omitted fields stay as-is; `null` clears a field. */
export const AgentRuleSetUpdate = Schema.Struct({
  candidates: Schema.optionalKey(Schema.NullOr(Schema.Array(AgentRuleCandidateInput).check(Schema.isMinLength(1)))),
  effort: Schema.optionalKey(Schema.NullOr(Schema.Literals(AgentEfforts))),
  skills: Schema.optionalKey(Schema.NullOr(AgentRuleSkillsPatch)),
  instructions: Schema.optionalKey(Schema.NullOr(Schema.Array(AgentRuleInstructionPatch).check(Schema.isMinLength(1))))
})

export type AgentRuleSetUpdate = (typeof AgentRuleSetUpdate)['Type']

/** Stored fields an Agent Rule sets. */
export const AgentRuleSet = Schema.Struct({
  candidates: Schema.optionalKey(Schema.Array(AgentRuleCandidate).check(Schema.isMinLength(1))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  skills: Schema.optionalKey(AgentRuleSkillsPatch),
  instructions: Schema.optionalKey(Schema.Array(AgentRuleInstructionPatch).check(Schema.isMinLength(1)))
})

export type AgentRuleSet = (typeof AgentRuleSet)['Type']

/** Flag kinds recorded on an Agent Rule when a Kit change leaves a named Agent or skill missing. */
export const AgentRuleFlagKinds = ['agent_missing', 'skill_missing'] as const

export const AgentRuleFlagKind = Schema.Literals(AgentRuleFlagKinds)

export type AgentRuleFlagKind = (typeof AgentRuleFlagKind)['Type']

/** A health flag attached to an Agent Rule whose `match.agent` or `set.skills` names something no Kit provides. */
export const AgentRuleFlag = Schema.Struct({
  kind: AgentRuleFlagKind,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  since: Timestamp
})

export type AgentRuleFlag = (typeof AgentRuleFlag)['Type']

/** An unconditional Agent Rule owned by a Workspace or Team, with immutable revisions (ADR-0145). */
export const AgentRule = Schema.Struct({
  id: Id,
  owner: AgentRuleOwner,
  match: AgentRuleMatch,
  set: AgentRuleSet,
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  flags: Schema.Array(AgentRuleFlag),
  createdBy: Id,
  createdAt: Timestamp
})

export type AgentRule = (typeof AgentRule)['Type']

export const AgentRuleRevisionActions = ['created', 'updated', 'reordered', 'deleted', 'restored'] as const

export const AgentRuleRevisionAction = Schema.Literals(AgentRuleRevisionActions)

export type AgentRuleRevisionAction = (typeof AgentRuleRevisionAction)['Type']

/** An immutable revision written for every create, update, reorder, delete, or restore of an Agent Rule. */
export const AgentRuleRevision = Schema.Struct({
  id: Id,
  ruleId: Id,
  owner: AgentRuleOwner,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  action: AgentRuleRevisionAction,
  match: AgentRuleMatch,
  set: AgentRuleSet,
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  restoredFromRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  createdBy: Id,
  createdAt: Timestamp
})

export type AgentRuleRevision = (typeof AgentRuleRevision)['Type']

/** Minimal Classifier fields needed to build an Owner's Agent Rule Fact catalogue. */
export type AgentRuleClassifierRef = Pick<Classifier, 'name' | 'description' | 'cardinality' | 'tags'>

/** Builds the typed Fact catalogue available to an Agent Rule's `match.facts` given the Owner's effective Classifiers. */
export const buildAgentRuleFactCatalogue = (classifiers: readonly AgentRuleClassifierRef[]): FactCatalogue => {
  const extensions = new Map<string, FactDefinition>(Object.entries(WorkFactCatalogue))

  for (const classifier of classifiers) {
    extensions.set(`tag.${classifier.name}`, classifierFactDefinition(classifier))
  }

  return createFactCatalogue(Object.fromEntries(extensions))
}

/** Returns the unique sorted Classifier names referenced via `tag.*` Facts in `match.facts`. */
export const agentRuleClassifierNames = (match: AgentRuleMatch): string[] => {
  if (match.facts === undefined) return []

  const names = new Set<string>()

  // SAFETY: FactPredicate is a closed JSON object structure.
  for (const factName of collectPredicateFactNames(match.facts as RuntimeType.JsonObject)) {
    if (factName.startsWith('tag.')) names.add(factName.slice('tag.'.length))
  }

  return [...names].sort((left, right) => left.localeCompare(right))
}

/** Returns true when `rule` or `match` carries a Fact predicate (conditional rule). */
export const isConditionalAgentRule = (input: { readonly match: AgentRuleMatch } | AgentRuleMatch): boolean =>
  'match' in input ? input.match.facts !== undefined : input.facts !== undefined

const validateManyTagValues = (
  predicate: FactPredicate,
  manyClassifiers: ReadonlyMap<string, ReadonlySet<string>>
): string | undefined => {
  if ('all' in predicate) {
    for (const child of predicate.all) {
      const error = validateManyTagValues(child, manyClassifiers)

      if (error !== undefined) return error
    }

    return undefined
  }

  if ('any' in predicate) {
    for (const child of predicate.any) {
      const error = validateManyTagValues(child, manyClassifiers)

      if (error !== undefined) return error
    }

    return undefined
  }

  if ('not' in predicate) return validateManyTagValues(predicate.not, manyClassifiers)

  if (!predicate.fact.startsWith('tag.')) return undefined

  const classifierName = predicate.fact.slice('tag.'.length)
  const allowed = manyClassifiers.get(classifierName)

  if (allowed === undefined) return undefined

  if ('has' in predicate && !allowed.has(predicate.has))
    return `Operator "has" on Fact "${predicate.fact}" references unknown tag "${predicate.has}"; expected one of: ${[...allowed].join(', ')}`

  if ('hasAny' in predicate) {
    for (const tag of predicate.hasAny) {
      if (!allowed.has(tag))
        return `Operator "hasAny" on Fact "${predicate.fact}" references unknown tag "${tag}"; expected one of: ${[...allowed].join(', ')}`
    }
  }

  return undefined
}

/**
 * Validates an Agent Rule's `match.facts` predicate against the Owner's effective Classifiers:
 * checks Fact existence, operator compatibility with Classifier cardinality, and closed tag membership.
 */
export const validateAgentRuleFactsAgainstClassifiers = (
  predicate: FactPredicate,
  classifiers: readonly AgentRuleClassifierRef[]
): string | undefined => {
  const extensions: Record<string, FactDefinition> = Object.fromEntries(Object.entries(WorkFactCatalogue))

  for (const classifier of classifiers) {
    extensions[`tag.${classifier.name}`] = classifierFactDefinition(classifier)
  }

  // SAFETY: FactPredicate is a closed JSON object structure.
  for (const factName of collectPredicateFactNames(predicate as RuntimeType.JsonObject)) {
    if (!factName.startsWith('budget.')) continue
    const parsed = parseBudgetFactName(factName)

    if (parsed === undefined)
      return `Invalid budget Fact "${factName}"; expected "budget.<budget-slug>.(spent|remaining|spent_share|complete|unpriced)"`

    extensions[factName] = budgetFactDefinition(parsed.field)
  }

  const catalogue = createFactCatalogue(extensions)
  // SAFETY: FactPredicate is a closed JSON object structure.
  const error = validateFactPredicate(predicate as RuntimeType.JsonObject, catalogue)

  if (error !== undefined) return error

  const manyClassifiers = new Map<string, ReadonlySet<string>>()

  for (const classifier of classifiers) {
    if (classifier.cardinality === 'many') {
      manyClassifiers.set(classifier.name, new Set(classifier.tags.map(tag => tag.name)))
    }
  }

  return manyClassifiers.size === 0 ? undefined : validateManyTagValues(predicate, manyClassifiers)
}

const stableJson = (value: RuntimeType.JsonValue | undefined): string => {
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item)).join(',')}]`

  if (RuntimeType.isJsonObject(value)) {
    const entries = Object.keys(value)
      .sort((left, right) => left.localeCompare(right))
      .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`)

    return `{${entries.join(',')}}`
  }

  return JSON.stringify(value)
}

/** Normalizes `match.agent`: deduplicates and sorts arrays; collapses a 1-element array to a string. */
export const normalizeAgentRuleMatch = (match: AgentRuleMatch): AgentRuleMatch => {
  const agents =
    match.agent === undefined
      ? undefined
      : Array.isArray(match.agent)
        ? [...new Set(match.agent)].sort((a, b) => a.localeCompare(b))
        : [match.agent]

  return {
    ...(agents === undefined ? undefined : { agent: agents.length === 1 ? agents[0] : agents }),
    ...(match.role === undefined ? undefined : { role: match.role }),
    ...(match.loop === undefined ? undefined : { loop: match.loop }),
    ...(match.facts === undefined ? undefined : { facts: match.facts })
  }
}

/** Canonical string key for exact-match comparison (handles single string vs 1-element array, array ordering, and predicate key order). */
export const canonicalAgentRuleMatch = (match: AgentRuleMatch): string => {
  const normalized = normalizeAgentRuleMatch(match)

  const agents =
    normalized.agent === undefined ? undefined : Array.isArray(normalized.agent) ? normalized.agent : [normalized.agent]

  const base = {
    ...(agents === undefined ? undefined : { agent: agents }),
    ...(normalized.role === undefined ? undefined : { role: normalized.role }),
    ...(normalized.loop === undefined ? undefined : { loop: normalized.loop }),
    // SAFETY: FactPredicate is a closed JSON object structure.
    ...(normalized.facts === undefined ? undefined : { facts: normalized.facts as RuntimeType.JsonObject })
  }

  return stableJson(base)
}

/** Short human-readable summary of an Agent Rule's match (for warnings, errors, and CLI output). */
export const formatAgentRuleMatch = (match: AgentRuleMatch): string => {
  const normalized = normalizeAgentRuleMatch(match)
  const parts: string[] = []

  if (normalized.agent !== undefined)
    parts.push(
      `agent=${Array.isArray(normalized.agent) ? normalized.agent.join(',') : RuntimeType.isString(normalized.agent) ? normalized.agent : ''}`
    )

  if (normalized.role !== undefined) parts.push(`role=${normalized.role}`)

  if (normalized.loop !== undefined) parts.push(`loop=${normalized.loop}`)

  if (normalized.facts !== undefined) {
    // SAFETY: FactPredicate is a closed JSON object structure.
    parts.push(`when ${stableJson(normalized.facts as RuntimeType.JsonObject)}`)
  }

  return parts.length === 0 ? 'all agents' : parts.join(' ')
}

/** Returns true when `match` matches the given resolved Agent (agent-family semantics), optional role, and optional loop. */
export const agentRuleMatches = (
  match: AgentRuleMatch,
  target: {
    readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
    readonly role?: string | undefined
    readonly loop?: string | undefined
  }
): boolean => {
  if (match.loop !== undefined && match.loop !== target.loop) return false

  if (match.role !== undefined && match.role !== target.role) return false

  if (match.agent === undefined) return true
  const targets = Array.isArray(match.agent) ? match.agent : [match.agent]

  return targets.some(id => matchesAgentFamily(target.agent, id))
}

/** Returns the unique Model Profile names referenced by an Agent Rule's `set.candidates`. */
export const agentRuleProfileNames = (set: AgentRuleSetInput | AgentRuleSet): string[] => {
  const names = new Set<string>()

  for (const candidate of set.candidates ?? []) {
    if (RuntimeType.isString(candidate)) names.add(candidate)
  }

  return [...names]
}

/** Returns the unique skill names referenced by an Agent Rule's `set.skills` (both `add` and `remove`). */
export const agentRuleSkillNames = (set: AgentRuleSetInput | AgentRuleSet): string[] => [
  ...new Set([...(set.skills?.add ?? []), ...(set.skills?.remove ?? [])])
]

/** Returns the unique Agent ids referenced by an Agent Rule's `match.agent`. */
export const agentRuleAgentNames = (match: AgentRuleMatch): string[] =>
  match.agent === undefined ? [] : [...new Set(Array.isArray(match.agent) ? match.agent : [match.agent])]

/** Formats a single Agent Rule flag for CLI output and Inbox Notifications. */
export const formatAgentRuleFlag = (flag: AgentRuleFlag): string => `${flag.kind}: ${flag.name}`

/** Formats a rule's flags deterministically for CLI output and Inbox Notifications. */
export const formatAgentRuleFlags = (flags: readonly AgentRuleFlag[]): string =>
  flags.map(formatAgentRuleFlag).join(', ')

const sameFlags = (left: readonly AgentRuleFlag[], right: readonly AgentRuleFlag[]): boolean =>
  left.length === right.length &&
  left.every((flag, index) => {
    const other = right[index]

    return other !== undefined && flag.kind === other.kind && flag.name === other.name && flag.since === other.since
  })

/**
 * Recomputes an Agent Rule's missing-Agent and missing-skill flags against the Owner's currently
 * provided Kit Agents and skills. Preserves existing `since` timestamps for flags that stay present.
 * `newlyFlagged` is true only when transitioning from zero flags to at least one flag.
 */
export const computeAgentRuleFlags = (input: {
  readonly match: AgentRuleMatch
  readonly set: AgentRuleSet
  readonly existing: readonly AgentRuleFlag[]
  readonly providedAgents: ReadonlySet<string>
  readonly providedSkills: ReadonlySet<string>
  readonly now: Date
}) => {
  const existingSince = new Map<string, string>()

  for (const flag of input.existing) existingSince.set(`${flag.kind}:${flag.name}`, flag.since)

  const nowIso = input.now.toISOString()
  const next: AgentRuleFlag[] = []

  for (const agentName of agentRuleAgentNames(input.match)) {
    if (input.providedAgents.has(agentName)) continue

    next.push({
      kind: 'agent_missing',
      name: agentName,
      since: existingSince.get(`agent_missing:${agentName}`) ?? nowIso
    })
  }

  for (const skillName of agentRuleSkillNames(input.set)) {
    if (input.providedSkills.has(skillName)) continue

    next.push({
      kind: 'skill_missing',
      name: skillName,
      since: existingSince.get(`skill_missing:${skillName}`) ?? nowIso
    })
  }

  next.sort((left, right) => {
    const byKind = left.kind.localeCompare(right.kind)

    return byKind !== 0 ? byKind : left.name.localeCompare(right.name)
  })

  return {
    flags: next,
    changed: !sameFlags(input.existing, next),
    newlyFlagged: input.existing.length === 0 && next.length > 0
  }
}

const sameSkillList = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean => {
  if (left === right) return true

  if (left === undefined || right === undefined) return false

  if (left.length !== right.length) return false

  return left.every((value, index) => value === right[index])
}

/** Applies a single rule's `skills` patch (`add`, then `remove`) to the resolved skill list so far. */
export const applyAgentRuleSkillsPatch = (current: readonly string[] | undefined, patch: AgentRuleSkillsPatch) => {
  let next = current === undefined ? undefined : [...current]

  for (const name of patch.add ?? []) {
    if (next === undefined) next = [name]
    else if (!next.includes(name)) next.push(name)
  }

  for (const name of patch.remove ?? []) {
    if (next !== undefined) next = next.filter(item => item !== name)
  }

  if (current === undefined && next !== undefined && next.length === 0) next = undefined

  return { skills: next, changed: !sameSkillList(current, next) }
}

/** Applies a rule's ordered list of instruction section patches to the resolved instructions so far. */
export const applyAgentRuleInstructionPatches = (
  current: string | undefined,
  patches: readonly AgentRuleInstructionPatch[]
) => {
  let next = current

  for (const patch of patches) {
    next = applyInstructionSectionPatch(next ?? '', patch.section, patch.text, patch.mode)
  }

  return { instructions: next, changed: next !== current }
}

export const AgentRuleSetFields = ['candidates', 'effort', 'skills', 'instructions'] as const

/** Fields an unconditional Agent Rule can set on an Agent. */
export type AgentRuleSetField = (typeof AgentRuleSetFields)[number]

/** Summary of an applied (or evaluated conditional) Agent Rule recorded on a Choice Record or `agent list`. */
export interface AppliedAgentRuleRef {
  readonly ruleId: string
  readonly revision: number
  readonly owner: AgentRuleOwner
  readonly fields: readonly AgentRuleSetField[]
  readonly skippedSkills?: readonly string[]
  /** Present on conditional rules considered at Step start: whether the Fact predicate matched. */
  readonly matched?: boolean
  /** Reason this rule was skipped without evaluating (e.g. `tag_fact_for_classifier`). */
  readonly skippedReason?: string
}

/** Summary of an expanded Model Profile recorded on a Choice Record or `agent list`. */
export interface ExpandedModelProfileRef {
  readonly name: string
  readonly profileId: string
  readonly revision: number
  readonly owner: ModelProfileOwner
}

/** Concrete candidate produced by an Agent Rule's `candidates`, keeping its rule or Profile source. */
export interface ResolvedRuleCandidate {
  readonly choice: AgentChoice & { readonly harness: string }
  readonly source:
    | { readonly kind: 'agent_rule'; readonly ruleId: string; readonly revision: number }
    | { readonly kind: 'profile'; readonly profileId: string; readonly revision: number }
    | { readonly kind: 'experiment_arm'; readonly experimentId: string; readonly arm: string }
  /** Where `choice.effort` came from when present. */
  readonly effortSource?: 'candidate' | 'effort_rule' | 'base'
}

export interface AgentRuleResolution {
  /** Applied rules in resolution order (Workspace unconditional, Workspace conditional, Team unconditional, Team conditional). */
  readonly rules: readonly AppliedAgentRuleRef[]
  /**
   * Every rule recorded for the Choice Record in resolution order: applied unconditional rules plus
   * every conditional rule considered (with `matched: true | false`).
   */
  readonly evaluatedRules: readonly AppliedAgentRuleRef[]
  /** Every Fact read by a considered conditional rule's predicate, with its value or `unknown`. */
  readonly readFacts: FactSnapshot
  /** True when at least one conditional rule was considered (matched or not). */
  readonly hasConditionalRules: boolean
  /** Winning `candidates` rule, if any matching rule set `candidates`. */
  readonly candidatesRule?: AppliedAgentRuleRef
  /** Expanded candidates from the winning `candidates` rule with effective effort filling entries without effort. */
  readonly candidates?: readonly ResolvedRuleCandidate[]
  /** Winning `effort` set by matching rules, if any matching rule set `effort`. */
  readonly effort?: AgentEffort
  /** Winning `effort` rule, if any matching rule set `effort`. */
  readonly effortRule?: AppliedAgentRuleRef
  /** Model Profiles expanded into `candidates`, unique in first-use order. */
  readonly profiles: readonly ExpandedModelProfileRef[]
  /** Profile names referenced by the winning `candidates` rule that were not found. */
  readonly missingProfiles: readonly string[]
  /** Resolved skills after applying all matching rules' `skills` patches, when at least one rule changed skills. */
  readonly skills?: readonly string[]
  /** Resolved instructions after applying all matching rules' `instructions` patches, when at least one rule changed instructions. */
  readonly instructions?: string
}

/**
 * Applies Agent Rules in declared ADR-0145 order:
 * 1. Workspace unconditional rules (in position order)
 * 2. Workspace conditional rules (in position order)
 * 3. Team unconditional rules (in position order)
 * 4. Team conditional rules (in position order)
 *
 * Every matching rule applies and a later field wins. Conditional rules are skipped when no
 * `facts` snapshot is supplied.
 * `effort` fills candidates that do not name an effort; it never overrides a candidate's own effort.
 * `skills` and `instructions` apply in resolution order (rule order, then patch list order)
 * and appear in `rules[].fields` only when the rule changed them.
 */
export const resolveAgentRules = (input: {
  readonly target: {
    readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
    readonly role?: string | undefined
    readonly loop?: string | undefined
  }
  readonly workspaceRules: readonly AgentRule[]
  readonly teamRules: readonly AgentRule[]
  readonly profiles: readonly ModelProfile[]
  readonly facts?: FactSnapshot | undefined
  readonly baseEffort?: AgentEffort | undefined
  readonly baseSkills?: readonly string[] | undefined
  readonly baseInstructions?: string | undefined
  /** Skills currently provided by the Owner's Kits. When supplied, missing skills in `add`/`remove` are skipped and recorded. */
  readonly providedSkills?: ReadonlySet<string> | undefined
  /** When true (e.g. for `classifier` / toolless classification Steps), any rule reading a `tag.*` Fact is skipped and recorded. */
  readonly skipTagFacts?: boolean | undefined
}): AgentRuleResolution => {
  const appliedRules: AppliedAgentRuleRef[] = []
  const evaluatedRules: AppliedAgentRuleRef[] = []
  const readFactsMap = new Map<string, FactSnapshot[string]>()
  let hasConditionalRules = false
  let winningCandidates: readonly AgentRuleCandidate[] | undefined
  let candidatesRule: AppliedAgentRuleRef | undefined
  let winningEffort: AgentEffort | undefined
  let effortRule: AppliedAgentRuleRef | undefined
  let currentSkills: readonly string[] | undefined = input.baseSkills
  let skillsChanged = false
  let currentInstructions: string | undefined = input.baseInstructions
  let instructionsChanged = false

  const orderedRules = [
    ...input.workspaceRules.filter(rule => rule.match.facts === undefined),
    ...input.workspaceRules.filter(rule => rule.match.facts !== undefined),
    ...input.teamRules.filter(rule => rule.match.facts === undefined),
    ...input.teamRules.filter(rule => rule.match.facts !== undefined)
  ]

  for (const rule of orderedRules) {
    if (!agentRuleMatches(rule.match, input.target)) continue

    let matched: boolean | undefined

    if (rule.match.facts !== undefined) {
      if (input.skipTagFacts === true && agentRuleClassifierNames(rule.match).length > 0) {
        hasConditionalRules = true
        evaluatedRules.push({
          ruleId: rule.id,
          revision: rule.revision,
          owner: rule.owner,
          fields: [],
          matched: false,
          skippedReason: 'tag_fact_for_classifier'
        })
        continue
      }

      if (input.facts === undefined) continue

      hasConditionalRules = true
      const evaluation = evaluate(rule.match.facts, input.facts)

      for (const factName of evaluation.facts) {
        if (!readFactsMap.has(factName)) readFactsMap.set(factName, readFact(input.facts, factName))

        for (const companion of budgetFactCompanionNames(factName)) {
          if (!readFactsMap.has(companion)) readFactsMap.set(companion, readFact(input.facts, companion))
        }
      }

      matched = evaluation.result

      if (!matched) {
        evaluatedRules.push({
          ruleId: rule.id,
          revision: rule.revision,
          owner: rule.owner,
          fields: [],
          matched: false
        })
        continue
      }
    }

    const fields: AgentRuleSetField[] = []
    const skippedSkills: string[] = []

    if (rule.set.candidates !== undefined) fields.push('candidates')

    if (rule.set.effort !== undefined) fields.push('effort')

    if (rule.set.skills !== undefined) {
      let effectivePatch = rule.set.skills

      if (input.providedSkills !== undefined) {
        const provided = input.providedSkills
        const add: string[] = []
        const remove: string[] = []

        for (const name of rule.set.skills.add ?? []) {
          if (provided.has(name)) add.push(name)
          else if (!skippedSkills.includes(name)) skippedSkills.push(name)
        }

        for (const name of rule.set.skills.remove ?? []) {
          if (provided.has(name)) remove.push(name)
          else if (!skippedSkills.includes(name)) skippedSkills.push(name)
        }

        effectivePatch = {
          ...(rule.set.skills.add === undefined ? undefined : { add }),
          ...(rule.set.skills.remove === undefined ? undefined : { remove })
        }
      }

      const patched = applyAgentRuleSkillsPatch(currentSkills, effectivePatch)

      currentSkills = patched.skills

      if (patched.changed) {
        fields.push('skills')
        skillsChanged = true
      }
    }

    if (rule.set.instructions !== undefined) {
      const patched = applyAgentRuleInstructionPatches(currentInstructions, rule.set.instructions)

      currentInstructions = patched.instructions

      if (patched.changed) {
        fields.push('instructions')
        instructionsChanged = true
      }
    }

    if (fields.length === 0 && skippedSkills.length === 0) {
      if (matched === true) {
        evaluatedRules.push({
          ruleId: rule.id,
          revision: rule.revision,
          owner: rule.owner,
          fields: [],
          matched: true
        })
      }

      continue
    }

    const ref: AppliedAgentRuleRef = {
      ruleId: rule.id,
      revision: rule.revision,
      owner: rule.owner,
      fields,
      ...(skippedSkills.length === 0 ? undefined : { skippedSkills }),
      ...(matched === undefined ? undefined : { matched })
    }

    appliedRules.push(ref)
    evaluatedRules.push(ref)

    if (rule.set.candidates !== undefined) {
      winningCandidates = rule.set.candidates
      candidatesRule = ref
    }

    if (rule.set.effort !== undefined) {
      winningEffort = rule.set.effort
      effortRule = ref
    }
  }

  const readFacts: FactSnapshot = Object.fromEntries(
    [...readFactsMap.entries()].sort(([left], [right]) => left.localeCompare(right))
  )

  const extra = {
    ...(skillsChanged && currentSkills !== undefined ? { skills: currentSkills } : undefined),
    ...(instructionsChanged && currentInstructions !== undefined ? { instructions: currentInstructions } : undefined)
  }

  const effectiveEffort = winningEffort ?? input.baseEffort

  if (winningCandidates === undefined || candidatesRule === undefined)
    return {
      rules: appliedRules,
      evaluatedRules,
      readFacts,
      hasConditionalRules,
      ...(winningEffort === undefined ? undefined : { effort: winningEffort }),
      ...(effortRule === undefined ? undefined : { effortRule }),
      profiles: [],
      missingProfiles: [],
      ...extra
    }

  const profileByName = new Map(input.profiles.map(profile => [profile.name, profile]))
  const candidates: ResolvedRuleCandidate[] = []
  const usedProfiles: ExpandedModelProfileRef[] = []
  const seenProfileIds = new Set<string>()
  const missingProfiles: string[] = []

  for (const entry of winningCandidates) {
    if (RuntimeType.isString(entry)) {
      const profile = profileByName.get(entry)

      if (profile === undefined) {
        if (!missingProfiles.includes(entry)) missingProfiles.push(entry)
        continue
      }

      if (!seenProfileIds.has(profile.id)) {
        seenProfileIds.add(profile.id)
        usedProfiles.push({
          name: profile.name,
          profileId: profile.id,
          revision: profile.revision,
          owner: profile.owner
        })
      }

      const effort =
        profile.effort ?? (antigravityRejectsEffort(profile.harness, profile.model) ? undefined : effectiveEffort)

      const effortSource =
        profile.effort !== undefined
          ? ('candidate' as const)
          : effort === undefined
            ? undefined
            : winningEffort !== undefined
              ? ('effort_rule' as const)
              : ('base' as const)

      candidates.push({
        choice: {
          harness: profile.harness,
          model: profile.model,
          ...(effort === undefined ? undefined : { effort })
        },
        source: {
          kind: 'profile',
          profileId: profile.id,
          revision: profile.revision
        },
        ...(effortSource === undefined ? undefined : { effortSource })
      })
    } else {
      const effort =
        entry.effort ?? (antigravityRejectsEffort(entry.harness, entry.model) ? undefined : effectiveEffort)

      const effortSource =
        entry.effort !== undefined
          ? ('candidate' as const)
          : effort === undefined
            ? undefined
            : winningEffort !== undefined
              ? ('effort_rule' as const)
              : ('base' as const)

      candidates.push({
        choice: {
          harness: entry.harness,
          ...(entry.model === undefined ? undefined : { model: entry.model }),
          ...(effort === undefined ? undefined : { effort })
        },
        source: {
          kind: 'agent_rule',
          ruleId: candidatesRule.ruleId,
          revision: candidatesRule.revision
        },
        ...(effortSource === undefined ? undefined : { effortSource })
      })
    }
  }

  return {
    rules: appliedRules,
    evaluatedRules,
    readFacts,
    hasConditionalRules,
    candidatesRule,
    candidates,
    ...(winningEffort === undefined ? undefined : { effort: winningEffort }),
    ...(effortRule === undefined ? undefined : { effortRule }),
    profiles: usedProfiles,
    missingProfiles,
    ...extra
  }
}

/** Returns rules scoped to a `loop` or `role` whose `agent` key matches the given Agent family. */
export const scopedAgentRulesForAgent = (
  rules: readonly AgentRule[],
  agent: { readonly id: string; readonly extendsChain: readonly string[] }
): AgentRule[] =>
  rules.filter(
    rule =>
      (rule.match.loop !== undefined || rule.match.role !== undefined) &&
      agentRuleMatches(rule.match.agent === undefined ? {} : { agent: rule.match.agent }, { agent })
  )

export const AgentRuleQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type AgentRuleQuery = (typeof AgentRuleQuery)['Type']

export const AgentRuleList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  items: Schema.Array(AgentRule)
})

export type AgentRuleList = (typeof AgentRuleList)['Type']

export const AgentRuleCreate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  match: AgentRuleMatch,
  set: AgentRuleSetInput
})

export type AgentRuleCreate = (typeof AgentRuleCreate)['Type']

export const AgentRuleUpdate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  match: Schema.optionalKey(AgentRuleMatch),
  set: Schema.optionalKey(AgentRuleSetUpdate)
})

export type AgentRuleUpdate = (typeof AgentRuleUpdate)['Type']

export const AgentRuleReorder = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  ruleIds: Schema.Array(Id)
})

export type AgentRuleReorder = (typeof AgentRuleReorder)['Type']

export const AgentRuleRestore = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type AgentRuleRestore = (typeof AgentRuleRestore)['Type']

export const AgentRuleDeleted = Schema.Struct({
  id: Id,
  owner: AgentRuleOwner,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  deleted: Schema.Literal(true),
  createdBy: Id,
  createdAt: Timestamp
})

export type AgentRuleDeleted = (typeof AgentRuleDeleted)['Type']

export const AgentRuleHistory = Schema.Struct({
  ruleId: Id,
  owner: AgentRuleOwner,
  deleted: Schema.Boolean,
  items: Schema.Array(AgentRuleRevision)
})

export type AgentRuleHistory = (typeof AgentRuleHistory)['Type']
