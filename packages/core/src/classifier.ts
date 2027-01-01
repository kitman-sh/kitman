import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import { Id, Timestamp } from './common'
import { DefaultExperimentErrorRate, ExperimentErrorRate, isValidExperimentErrorRate } from './error-rate'
import {
  createFactCatalogue,
  evaluate,
  readFact,
  validateFactPredicate,
  WorkFactCatalogue,
  type FactCatalogue,
  type FactDefinition,
  type FactPredicate,
  type FactSnapshot,
  type FactValue
} from './facts'
import { ModelProfileDeletedRuleRef, ModelProfileName, ModelProfileOwner } from './model-profile'
import * as RuntimeType from './runtime-type'
import { jsonSchema } from './schema'

/** The Owner of a Classifier: the Workspace, or one of its Teams. */
export const ClassifierOwner = ModelProfileOwner

export type ClassifierOwner = (typeof ClassifierOwner)['Type']

/** Lowercase slug unique per Owner (shared slug rules with Model Profiles). */
export const ClassifierName = ModelProfileName

export type ClassifierName = (typeof ClassifierName)['Type']

/** Lowercase slug for a tag inside a Classifier's closed tag set. */
export const ClassifierTagName = ModelProfileName

export type ClassifierTagName = (typeof ClassifierTagName)['Type']

/** Whether a Classifier produces a single tag (`one`) or a set of tags (`many`). */
export const ClassifierCardinalities = ['one', 'many'] as const

export const ClassifierCardinality = Schema.Literals(ClassifierCardinalities)

export type ClassifierCardinality = (typeof ClassifierCardinality)['Type']

/** One tag in a Classifier's closed tag set, with a one-line description. */
export const ClassifierTag = Schema.Struct({
  name: ClassifierTagName,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

export type ClassifierTag = (typeof ClassifierTag)['Type']

/**
 * Fact catalogue permitted in static Classifier entries (ADR-0145):
 * built-in platform Facts plus `work.*` Facts. Neither `tag.*` nor `budget.*` is allowed,
 * so no Classifier can read another Classifier's tags.
 */
export const ClassifierFactCatalogue: FactCatalogue = createFactCatalogue(WorkFactCatalogue)

/** Collects every Fact name referenced inside a raw JSON predicate tree. */
export const collectPredicateFactNames = (value: RuntimeType.JsonValue | undefined): readonly string[] => {
  const names: string[] = []

  const visit = (node: RuntimeType.JsonValue | undefined): void => {
    if (!RuntimeType.isJsonObject(node)) return

    if (Object.hasOwn(node, 'all') && Array.isArray(node['all'])) {
      for (const child of node['all']) visit(child)

      return
    }

    if (Object.hasOwn(node, 'any') && Array.isArray(node['any'])) {
      for (const child of node['any']) visit(child)

      return
    }

    if (Object.hasOwn(node, 'not')) {
      visit(node['not'])

      return
    }

    if (Object.hasOwn(node, 'fact') && RuntimeType.isString(node['fact'])) {
      names.push(node['fact'])
    }
  }

  visit(value)

  return names
}

/** Validates a static Classifier entry's predicate, explicitly refusing any `tag.*` Fact reference. */
export const validateClassifierPredicate = (value: RuntimeType.JsonValue | undefined): string | undefined => {
  for (const factName of collectPredicateFactNames(value)) {
    if (factName.startsWith('tag.'))
      return `Static Classifier entry cannot read tag.* Fact "${factName}" (no Classifier may read another Classifier's tags)`
  }

  return validateFactPredicate(value, ClassifierFactCatalogue)
}

const isPlainObject = (value: unknown): value is RuntimeType.JsonObject =>
  RuntimeType.isObject(value) && value !== null && !Array.isArray(value)

/** Effect Schema for a `FactPredicate` inside a static Classifier entry. */
export const ClassifierFactPredicate: Schema.Codec<FactPredicate> = Schema.declareConstructor<FactPredicate>()(
  [],
  () => (value, _self, options) => {
    const error = isPlainObject(value) ? validateClassifierPredicate(value) : 'FactPredicate must be an object'

    if (error !== undefined) return Effect.fail(new SchemaIssue.InvalidValue({ message: error }, value, options))

    // SAFETY: validateClassifierPredicate verified the runtime value matches FactPredicate over ClassifierFactCatalogue.
    return Effect.succeed(value as FactPredicate)
  },
  {
    expected: 'ClassifierFactPredicate',
    toJsonSchema: () => ({
      type: 'object',
      description: 'Closed typed FactPredicate over platform and work.* Facts (tag.* Facts are forbidden).'
    })
  }
)

/** One ordered rule inside a Classifier's `static` stage. */
export const ClassifierStaticEntry = Schema.Struct({
  when: ClassifierFactPredicate,
  tags: Schema.Array(ClassifierTagName).check(Schema.isMinLength(1)),
  repoBinding: Schema.optionalKey(Id)
})

export type ClassifierStaticEntry = (typeof ClassifierStaticEntry)['Type']

export const ClassifierStageKinds = ['human', 'static', 'model'] as const

export const ClassifierStageKind = Schema.Literals(ClassifierStageKinds)

export type ClassifierStageKind = (typeof ClassifierStageKind)['Type']

/** Canonical order of input sources a Classifier model stage may declare (ADR-0145). */
export const ClassifierModelInputs = [
  'task.title',
  'task.description',
  'plan.ticket',
  'work.paths',
  'work.diff.stat',
  'work.diff.excerpt'
] as const

export const ClassifierModelInput = Schema.Literals(ClassifierModelInputs)

export type ClassifierModelInput = (typeof ClassifierModelInput)['Type']

/** Whether a Classifier model stage drives routing (`live`) or only records predictions (`shadow`). */
export const ClassifierModelModes = ['live', 'shadow'] as const

export const ClassifierModelMode = Schema.Literals(ClassifierModelModes)

export type ClassifierModelMode = (typeof ClassifierModelMode)['Type']

/** Status stored on a cacheable model stage outcome (`tags` or `unsure`). Failures and invalid Outputs are never cached. */
export const ClassifierModelCachedStatuses = ['tags', 'unsure'] as const

export const ClassifierModelCachedStatus = Schema.Literals(ClassifierModelCachedStatuses)

export type ClassifierModelCachedStatus = (typeof ClassifierModelCachedStatus)['Type']

/** Why a Run classification settled as `unknown`. */
export const ClassifierModelUnknownReasons = ['unsure', 'invalid_output', 'step_failed'] as const

export const ClassifierModelUnknownReason = Schema.Literals(ClassifierModelUnknownReasons)

export type ClassifierModelUnknownReason = (typeof ClassifierModelUnknownReason)['Type']

/** Lifecycle status of a `run_classifications` row. */
export const RunClassificationStatuses = ['pending', 'tags', 'unknown'] as const

export const RunClassificationStatus = Schema.Literals(RunClassificationStatuses)

export type RunClassificationStatus = (typeof RunClassificationStatus)['Type']

/** Formats the cache visibility partition key for a Run (ADR-0076): private Teams never share entries with other Teams. */
export const classifierVisibilityPartition = (input: {
  readonly workspaceId: string
  readonly privateTeamId?: string | null | undefined
}): string =>
  input.privateTeamId !== undefined && input.privateTeamId !== null
    ? `team:${input.privateTeamId}`
    : `workspace:${input.workspaceId}`

/** Human stage: reads Task labels of the form `<classifier>:<tag>`. */
export const ClassifierHumanStage = Schema.Struct({
  kind: Schema.Literal('human')
})

export type ClassifierHumanStage = (typeof ClassifierHumanStage)['Type']

/** Static stage: ordered entries over platform and work Facts. */
export const ClassifierStaticStage = Schema.Struct({
  kind: Schema.Literal('static'),
  entries: Schema.Array(ClassifierStaticEntry)
})

export type ClassifierStaticStage = (typeof ClassifierStaticStage)['Type']

/** Notice shown whenever a model stage is set to `live` without completing a shadow period. */
export const ClassifierShadowSkippedNotice =
  'Setting mode to live skips the shadow period and its agreement Experiment.'

/** Model stage: invokes the toolless `classifier` Agent over declared, redacted, budgeted inputs (ADR-0145). */
export const ClassifierModelStage = Schema.Struct({
  kind: Schema.Literal('model'),
  mode: ClassifierModelMode,
  inputs: Schema.Array(ClassifierModelInput).check(Schema.isMinLength(1)),
  agreementErrorRate: Schema.optionalKey(ExperimentErrorRate)
})

export type ClassifierModelStage = (typeof ClassifierModelStage)['Type']

/** Input model stage accepted on create/update: omitting `mode` defaults to `shadow` on add or re-input. */
export const ClassifierModelStageInput = Schema.Struct({
  kind: Schema.Literal('model'),
  mode: Schema.optionalKey(ClassifierModelMode),
  inputs: Schema.Array(ClassifierModelInput).check(Schema.isMinLength(1)),
  agreementErrorRate: Schema.optionalKey(ExperimentErrorRate)
})

export type ClassifierModelStageInput = (typeof ClassifierModelStageInput)['Type']

export const ClassifierStage = Schema.Union([ClassifierHumanStage, ClassifierStaticStage, ClassifierModelStage])

export type ClassifierStage = (typeof ClassifierStage)['Type']

export const ClassifierStageInput = Schema.Union([
  ClassifierHumanStage,
  ClassifierStaticStage,
  ClassifierModelStageInput
])

export type ClassifierStageInput = (typeof ClassifierStageInput)['Type']

export const defaultClassifierStages = (): readonly ClassifierStage[] => [
  { kind: 'human' },
  { kind: 'static', entries: [] }
]

/**
 * Validates the cross-field invariants of a Classifier definition:
 * - Closed tag set has at least 1 unique tag name.
 * - Stages are non-empty, unique, and ordered (`human` before `static`).
 * - Static entries cannot read any `tag.*` Fact and must use valid platform/work predicates.
 * - Static entries may only name tags from the closed tag set.
 * - `one`-cardinality static entries must name exactly 1 tag; `many` must name at least 1.
 *
 * Returns `undefined` when valid, or a descriptive error message.
 */
const collectTypedPredicateFactNames = (predicate: FactPredicate, out: string[]): void => {
  if ('all' in predicate) {
    for (const child of predicate.all) collectTypedPredicateFactNames(child, out)

    return
  }

  if ('any' in predicate) {
    for (const child of predicate.any) collectTypedPredicateFactNames(child, out)

    return
  }

  if ('not' in predicate) {
    collectTypedPredicateFactNames(predicate.not, out)

    return
  }

  out.push(predicate.fact)
}

const validateTypedClassifierPredicate = (predicate: FactPredicate): string | undefined => {
  const names: string[] = []

  collectTypedPredicateFactNames(predicate, names)

  for (const factName of names) {
    if (factName.startsWith('tag.'))
      return `Static Classifier entry cannot read tag.* Fact "${factName}" (no Classifier may read another Classifier's tags)`
  }

  // SAFETY: FactPredicate is a closed JSON object structure; validateFactPredicate validates every field against ClassifierFactCatalogue.
  return validateFactPredicate(predicate as RuntimeType.JsonObject, ClassifierFactCatalogue)
}

export const validateClassifierDefinition = (definition: {
  readonly name?: string
  readonly cardinality: ClassifierCardinality
  readonly tags: readonly ClassifierTag[]
  readonly stages: readonly (ClassifierStage | ClassifierStageInput)[]
}): string | undefined => {
  const label = definition.name === undefined ? 'Classifier' : `Classifier "${definition.name}"`

  if (definition.tags.length === 0) return `${label} must declare at least one tag`

  const tagSet = new Set<string>()

  for (const tag of definition.tags) {
    if (tagSet.has(tag.name)) return `${label} declares duplicate tag "${tag.name}"`
    tagSet.add(tag.name)
  }

  if (definition.stages.length === 0) return `${label} must declare at least one stage`

  const seenStages = new Set<ClassifierStageKind>()
  let lastStageOrder = -1

  for (const stage of definition.stages) {
    if (seenStages.has(stage.kind)) return `${label} declares duplicate stage "${stage.kind}"`
    seenStages.add(stage.kind)

    const order = ClassifierStageKinds.indexOf(stage.kind)

    if (order < lastStageOrder) return `${label} must order stages as human, static, then model`
    lastStageOrder = order

    if (stage.kind === 'model') {
      if (stage.inputs.length === 0) return `${label} model stage must declare at least one input`

      const seenInputs = new Set<ClassifierModelInput>()

      for (const input of stage.inputs) {
        if (seenInputs.has(input)) return `${label} model stage declares duplicate input "${input}"`
        seenInputs.add(input)
      }

      if (stage.agreementErrorRate !== undefined && !isValidExperimentErrorRate(stage.agreementErrorRate)) {
        return `${label} model stage agreementErrorRate must be a finite number strictly between 0 and 1`
      }
    }

    if (stage.kind === 'static') {
      for (const [entryIndex, entry] of stage.entries.entries()) {
        const predicateError = validateTypedClassifierPredicate(entry.when)

        if (predicateError !== undefined) return `${label} static entry [${entryIndex}]: ${predicateError}`

        if (definition.cardinality === 'one' && entry.tags.length !== 1)
          return `${label} static entry [${entryIndex}]: "one"-cardinality Classifier entry must name exactly 1 tag; got ${entry.tags.length}`

        if (definition.cardinality === 'many' && entry.tags.length === 0)
          return `${label} static entry [${entryIndex}]: "many"-cardinality Classifier entry must name at least 1 tag`

        for (const tagName of entry.tags) {
          if (!tagSet.has(tagName))
            return `${label} static entry [${entryIndex}]: tag "${tagName}" is outside the closed tag set (${[...tagSet].join(', ')})`
        }
      }
    }
  }

  return undefined
}

const checkClassifierDefinition = <
  T extends {
    readonly name?: string
    readonly cardinality: ClassifierCardinality
    readonly tags: readonly ClassifierTag[]
    readonly stages: readonly (ClassifierStage | ClassifierStageInput)[]
  }
>(
  value: T
): true | string => validateClassifierDefinition(value) ?? true

/** A Workspace- or Team-owned mapping from Facts to a closed set of tags (ADR-0145). */
export const Classifier = Schema.Struct({
  id: Id,
  owner: ClassifierOwner,
  name: ClassifierName,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  cardinality: ClassifierCardinality,
  tags: Schema.Array(ClassifierTag).check(Schema.isMinLength(1)),
  stages: Schema.Array(ClassifierStage).check(Schema.isMinLength(1)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdBy: Id,
  createdAt: Timestamp,
  /** Running shadow agreement Experiment id for the current shadow model stage, when present. */
  agreementExperimentId: Schema.optionalKey(Id),
  /** True when this save set a model stage to `live` directly, skipping the shadow period. */
  shadowSkipped: Schema.optionalKey(Schema.Boolean),
  /** Human-readable note explaining that setting `mode: 'live'` skipped the shadow period. */
  shadowSkippedNotice: Schema.optionalKey(Schema.String)
})

export type Classifier = (typeof Classifier)['Type']

export const ClassifierRevisionActions = ['created', 'updated', 'deleted', 'restored'] as const

export const ClassifierRevisionAction = Schema.Literals(ClassifierRevisionActions)

export type ClassifierRevisionAction = (typeof ClassifierRevisionAction)['Type']

/** An immutable revision written for every create, edit, delete or restore of a Classifier. */
export const ClassifierRevision = Schema.Struct({
  id: Id,
  classifierId: Id,
  owner: ClassifierOwner,
  name: ClassifierName,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  action: ClassifierRevisionAction,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  cardinality: ClassifierCardinality,
  tags: Schema.Array(ClassifierTag).check(Schema.isMinLength(1)),
  stages: Schema.Array(ClassifierStage).check(Schema.isMinLength(1)),
  restoredFromRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  createdBy: Id,
  createdAt: Timestamp
})

export type ClassifierRevision = (typeof ClassifierRevision)['Type']

export const ClassifierQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type ClassifierQuery = (typeof ClassifierQuery)['Type']

export const ClassifierList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  items: Schema.Array(Classifier)
})

export type ClassifierList = (typeof ClassifierList)['Type']

export const ClassifierCreate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  name: ClassifierName,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  cardinality: ClassifierCardinality,
  tags: Schema.Array(ClassifierTag).check(Schema.isMinLength(1)),
  stages: Schema.Array(ClassifierStageInput).check(Schema.isMinLength(1))
}).check(Schema.makeFilter(checkClassifierDefinition, { expected: 'valid Classifier definition' }))

export type ClassifierCreate = (typeof ClassifierCreate)['Type']

export const ClassifierUpdate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  description: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  cardinality: Schema.optionalKey(ClassifierCardinality),
  tags: Schema.optionalKey(Schema.Array(ClassifierTag).check(Schema.isMinLength(1))),
  stages: Schema.optionalKey(Schema.Array(ClassifierStageInput).check(Schema.isMinLength(1)))
})

export type ClassifierUpdate = (typeof ClassifierUpdate)['Type']

export interface ResolvedModelStageTransition {
  readonly stages: readonly ClassifierStage[]
  readonly startAgreementExperiment: boolean
  readonly stopAgreementExperiment: boolean
  readonly agreementErrorRate: number
  readonly shadowSkipped: boolean
}

const sameModelInputs = (left: readonly ClassifierModelInput[], right: readonly ClassifierModelInput[]): boolean => {
  const sortedLeft = [...new Set(left)].sort()
  const sortedRight = [...new Set(right)].sort()

  if (sortedLeft.length !== sortedRight.length) return false

  return sortedLeft.every((value, index) => value === sortedRight[index])
}

/**
 * Resolves model stage mode transitions and agreement Experiment lifecycle actions for create/update:
 * - Adding a model stage without `mode` stores it in `shadow` and starts an agreement Experiment.
 * - Changing a model stage's inputs puts it back in `shadow` and starts a new agreement Experiment
 *   unless the same edit explicitly sets `mode: 'live'`.
 * - Explicitly setting `mode: 'live'` on add, re-input, or transition from `shadow` sets `shadowSkipped: true`.
 */
export const resolveClassifierModelStageTransition = (input: {
  readonly previousStages?: readonly ClassifierStage[] | undefined
  readonly nextStages: readonly (ClassifierStage | ClassifierStageInput)[]
}): ResolvedModelStageTransition => {
  const prevModel = input.previousStages?.find((stage): stage is ClassifierModelStage => stage.kind === 'model')
  const nextModel = input.nextStages.find((stage): stage is ClassifierModelStageInput => stage.kind === 'model')

  if (nextModel === undefined) {
    return {
      stages: input.nextStages.map(stage => {
        if (stage.kind === 'model') throw new Error('unreachable')

        return stage
      }),
      startAgreementExperiment: false,
      stopAgreementExperiment: prevModel !== undefined,
      agreementErrorRate: DefaultExperimentErrorRate,
      shadowSkipped: false
    }
  }

  const isNewModelStage = prevModel === undefined
  const inputsChanged = prevModel !== undefined && !sameModelInputs(prevModel.inputs, nextModel.inputs)

  let mode: ClassifierModelMode
  let startAgreementExperiment = false
  let stopAgreementExperiment = false
  let shadowSkipped = false

  if (isNewModelStage || inputsChanged) {
    mode = nextModel.mode ?? 'shadow'
    stopAgreementExperiment = prevModel !== undefined
    startAgreementExperiment = mode === 'shadow'
    shadowSkipped = nextModel.mode === 'live'
  } else {
    // Same inputs on an existing model stage.
    mode = nextModel.mode ?? prevModel.mode

    if (prevModel.mode === 'shadow' && mode === 'live') {
      stopAgreementExperiment = true
      shadowSkipped = true
    } else if (prevModel.mode === 'live' && mode === 'shadow') {
      stopAgreementExperiment = true
      startAgreementExperiment = true
    } else if (
      mode === 'shadow' &&
      nextModel.agreementErrorRate !== undefined &&
      nextModel.agreementErrorRate !== prevModel.agreementErrorRate
    ) {
      stopAgreementExperiment = true
      startAgreementExperiment = true
    }
  }

  const resolvedErrorRate =
    nextModel.agreementErrorRate ?? (isNewModelStage || inputsChanged ? undefined : prevModel?.agreementErrorRate)

  const experimentErrorRate = resolvedErrorRate ?? DefaultExperimentErrorRate

  const resolvedStages: ClassifierStage[] = input.nextStages.map(stage => {
    if (stage.kind !== 'model') return stage

    return {
      kind: 'model',
      mode,
      inputs: [...stage.inputs],
      ...(resolvedErrorRate === undefined ? undefined : { agreementErrorRate: resolvedErrorRate })
    }
  })

  return {
    stages: resolvedStages,
    startAgreementExperiment,
    stopAgreementExperiment,
    agreementErrorRate: experimentErrorRate,
    shadowSkipped
  }
}

export const ClassifierRestore = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type ClassifierRestore = (typeof ClassifierRestore)['Type']

export const ClassifierDeleted = Schema.Struct({
  id: Id,
  owner: ClassifierOwner,
  name: ClassifierName,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  deleted: Schema.Literal(true),
  createdBy: Id,
  createdAt: Timestamp,
  /** When deleting a Team Classifier that shadowed a Workspace Classifier, lists the Team rules that now read the Workspace's Classifier. */
  shadowedRules: Schema.optionalKey(Schema.Array(ModelProfileDeletedRuleRef))
})

export type ClassifierDeleted = (typeof ClassifierDeleted)['Type']

export const ClassifierHistory = Schema.Struct({
  classifierId: Id,
  owner: ClassifierOwner,
  name: ClassifierName,
  deleted: Schema.Boolean,
  items: Schema.Array(ClassifierRevision)
})

export type ClassifierHistory = (typeof ClassifierHistory)['Type']

/** Fact name published for a Classifier: `tag.<name>`. */
export const classifierFactName = (name: string): string => `tag.${name}`

/** Typed Fact definition corresponding to a Classifier (`enum` for `one`, `string_set` for `many`). */
export const classifierFactDefinition = (classifier: {
  readonly description: string
  readonly cardinality: ClassifierCardinality
  readonly tags: readonly ClassifierTag[]
}): FactDefinition =>
  classifier.cardinality === 'one'
    ? {
        type: 'enum',
        values: classifier.tags.map(tag => tag.name),
        description: classifier.description
      }
    : {
        type: 'string_set',
        description: classifier.description
      }

/**
 * Resolves the effective Classifiers for an Owner: when `team` Classifiers are provided,
 * a Team Classifier shadows a Workspace Classifier of the same name.
 */
export const effectiveClassifiers = (listings: {
  readonly workspace: readonly Classifier[]
  readonly team?: readonly Classifier[]
}): Classifier[] => {
  const byName = new Map<string, Classifier>()

  for (const classifier of listings.workspace) byName.set(classifier.name, classifier)

  for (const classifier of listings.team ?? []) byName.set(classifier.name, classifier)

  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name))
}

/** Human correction attached to a Task for a specific Classifier (KIT-830). */
export interface ClassifyTaskCorrection {
  readonly tags: readonly string[]
  readonly classifierRevision?: number | undefined
  readonly by?: string | undefined
  readonly at?: string | undefined
}

/** Input fields for the Task portion of `classify`. */
export interface ClassifyTaskInput {
  readonly labels: readonly string[]
  /** Optional latest human correction for the Classifier being evaluated (read before labels). */
  readonly correction?: ClassifyTaskCorrection | undefined
}

/** Minimal Classifier fields needed by `classify`. */
export type ClassifyTarget = Pick<Classifier, 'name' | 'cardinality' | 'tags' | 'stages'>

/** Model stage classification outcome supplied to `classify` when `human` and `static` stages are `unknown`. */
export interface ClassifyModelInput {
  readonly mode: ClassifierModelMode
  readonly status: RunClassificationStatus
  readonly tags?: readonly string[] | undefined
  readonly unknownReason?: ClassifierModelUnknownReason | undefined
  readonly reason?: string | undefined
  readonly tentativeTags?: readonly string[] | undefined
  readonly model?: string | undefined
}

export type ClassifierReason =
  | {
      readonly stage: 'human'
      readonly code: 'correction_matched'
      readonly tags: readonly string[]
      readonly by?: string
      readonly at?: string
      readonly classifierRevision?: number
    }
  | {
      readonly stage: 'human'
      readonly code: 'correction_outdated'
      readonly tags: readonly string[]
      readonly by?: string
      readonly at?: string
      readonly classifierRevision?: number
    }
  | {
      readonly stage: 'human'
      readonly code: 'label_matched'
      readonly labels: readonly string[]
    }
  | {
      readonly stage: 'human'
      readonly code: 'conflicting_labels'
      readonly labels: readonly string[]
    }
  | {
      readonly stage: 'human'
      readonly code: 'no_valid_labels'
      readonly ignoredLabels: readonly string[]
    }
  | {
      readonly stage: 'human'
      readonly code: 'no_task'
    }
  | {
      readonly stage: 'static'
      readonly code: 'entry_matched'
      readonly entryIndex: number
      readonly tags: readonly string[]
      readonly facts: readonly string[]
      readonly repoBinding?: string
    }
  | {
      readonly stage: 'static'
      readonly code: 'no_match'
    }
  | {
      readonly stage: 'model'
      readonly code: 'model_tags' | 'shadow_mode' | 'unsure' | 'invalid_output' | 'step_failed' | 'pending'
      readonly mode?: ClassifierModelMode
      readonly tags?: readonly string[]
      readonly tentativeTags?: readonly string[]
      readonly unknownReason?: ClassifierModelUnknownReason
      readonly reason?: string
      readonly model?: string
    }

export type ClassifierResultValue =
  | { readonly status: 'unknown' }
  | { readonly status: 'known'; readonly value: string }
  | { readonly status: 'known'; readonly value: readonly string[] }

export interface ClassifierResult {
  readonly value: ClassifierResultValue
  readonly stage?: ClassifierStageKind
  readonly reasons: readonly ClassifierReason[]
}

interface ClassifierStageOutcome {
  readonly value: ClassifierResultValue
  readonly reasons: readonly ClassifierReason[]
}

const sortUnique = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort((left, right) => left.localeCompare(right))

/** Sorts and deduplicates a list of strings using locale-aware comparison. */
export const sortUniqueStrings = sortUnique

/**
 * Validates a human correction's tags against a Classifier's current closed tag set and cardinality.
 * Returns `undefined` when valid, or a descriptive error message.
 */
export const validateClassifierCorrection = (
  classifier: Pick<Classifier, 'name' | 'cardinality' | 'tags'>,
  tags: readonly string[]
): string | undefined => {
  const uniqueTags = sortUnique(tags)

  if (uniqueTags.length === 0) return `Correction for Classifier "${classifier.name}" must name at least one tag`

  const allowedTags = new Set(classifier.tags.map(tag => tag.name))

  for (const tag of uniqueTags) {
    if (!allowedTags.has(tag))
      return `Tag "${tag}" is outside Classifier "${classifier.name}" closed tag set (${[...allowedTags].join(', ')})`
  }

  if (classifier.cardinality === 'one' && uniqueTags.length !== 1)
    return `Classifier "${classifier.name}" has cardinality "one" and accepts exactly 1 tag; got ${uniqueTags.length}`

  return undefined
}

/** Returns true when a stored correction's tags fit the Classifier's current tag set and cardinality. */
export const isClassifierCorrectionValid = (
  classifier: Pick<Classifier, 'name' | 'cardinality' | 'tags'>,
  tags: readonly string[]
): boolean => validateClassifierCorrection(classifier, tags) === undefined

const evaluateHumanStage = (
  classifier: ClassifyTarget,
  allowedTags: ReadonlySet<string>,
  task: ClassifyTaskInput | undefined
): ClassifierStageOutcome => {
  if (task === undefined) {
    return {
      value: { status: 'unknown' },
      reasons: [{ stage: 'human', code: 'no_task' }]
    }
  }

  const extraReasons: ClassifierReason[] = []

  if (task.correction !== undefined && task.correction.tags.length > 0) {
    const correctionTags = sortUnique(task.correction.tags)

    const correctionMeta = {
      ...(task.correction.by === undefined ? undefined : { by: task.correction.by }),
      ...(task.correction.at === undefined ? undefined : { at: task.correction.at }),
      ...(task.correction.classifierRevision === undefined
        ? undefined
        : { classifierRevision: task.correction.classifierRevision })
    }

    if (isClassifierCorrectionValid(classifier, correctionTags)) {
      if (classifier.cardinality === 'one') {
        const [only] = correctionTags

        if (only !== undefined) {
          return {
            value: { status: 'known', value: only },
            reasons: [{ stage: 'human', code: 'correction_matched', tags: correctionTags, ...correctionMeta }]
          }
        }
      } else {
        return {
          value: { status: 'known', value: correctionTags },
          reasons: [{ stage: 'human', code: 'correction_matched', tags: correctionTags, ...correctionMeta }]
        }
      }
    }

    extraReasons.push({ stage: 'human', code: 'correction_outdated', tags: correctionTags, ...correctionMeta })
  }

  const prefix = `${classifier.name}:`
  const matchedTags = new Set<string>()
  const matchedLabels = new Set<string>()
  const ignoredLabels: string[] = []

  for (const label of task.labels) {
    if (!label.startsWith(prefix)) continue

    const tagName = label.slice(prefix.length)

    if (allowedTags.has(tagName)) {
      matchedTags.add(tagName)
      matchedLabels.add(label)
    } else {
      ignoredLabels.push(label)
    }
  }

  const sortedTags = sortUnique(matchedTags)
  const sortedLabels = sortUnique(matchedLabels)

  if (sortedTags.length === 0) {
    return {
      value: { status: 'unknown' },
      reasons: [...extraReasons, { stage: 'human', code: 'no_valid_labels', ignoredLabels: sortUnique(ignoredLabels) }]
    }
  }

  if (classifier.cardinality === 'one') {
    if (sortedTags.length === 1) {
      const [only] = sortedTags

      if (only !== undefined) {
        return {
          value: { status: 'known', value: only },
          reasons: [...extraReasons, { stage: 'human', code: 'label_matched', labels: sortedLabels }]
        }
      }
    }

    return {
      value: { status: 'unknown' },
      reasons: [...extraReasons, { stage: 'human', code: 'conflicting_labels', labels: sortedLabels }]
    }
  }

  return {
    value: { status: 'known', value: sortedTags },
    reasons: [...extraReasons, { stage: 'human', code: 'label_matched', labels: sortedLabels }]
  }
}

const repoBindingMatches = (snapshot: FactSnapshot, repoBinding: string): boolean => {
  const entry = readFact(snapshot, 'repo.binding')

  return entry.status === 'known' && entry.value === repoBinding
}

const evaluateStaticStage = (
  classifier: ClassifyTarget,
  stage: ClassifierStaticStage,
  snapshot: FactSnapshot
): ClassifierStageOutcome => {
  if (classifier.cardinality === 'one') {
    for (const [entryIndex, entry] of stage.entries.entries()) {
      if (entry.repoBinding !== undefined && !repoBindingMatches(snapshot, entry.repoBinding)) continue

      const evaluation = evaluate(entry.when, snapshot)

      if (!evaluation.result) continue

      const [only] = entry.tags

      if (only === undefined) continue

      const facts =
        entry.repoBinding === undefined ? evaluation.facts : sortUnique([...evaluation.facts, 'repo.binding'])

      return {
        value: { status: 'known', value: only },
        reasons: [
          {
            stage: 'static',
            code: 'entry_matched',
            entryIndex,
            tags: [only],
            facts,
            ...(entry.repoBinding === undefined ? undefined : { repoBinding: entry.repoBinding })
          }
        ]
      }
    }

    return {
      value: { status: 'unknown' },
      reasons: [{ stage: 'static', code: 'no_match' }]
    }
  }

  const collected = new Set<string>()
  const matchedReasons: ClassifierReason[] = []

  for (const [entryIndex, entry] of stage.entries.entries()) {
    if (entry.repoBinding !== undefined && !repoBindingMatches(snapshot, entry.repoBinding)) continue

    const evaluation = evaluate(entry.when, snapshot)

    if (!evaluation.result) continue

    for (const tagName of entry.tags) collected.add(tagName)

    const facts = entry.repoBinding === undefined ? evaluation.facts : sortUnique([...evaluation.facts, 'repo.binding'])

    matchedReasons.push({
      stage: 'static',
      code: 'entry_matched',
      entryIndex,
      tags: sortUnique(entry.tags),
      facts,
      ...(entry.repoBinding === undefined ? undefined : { repoBinding: entry.repoBinding })
    })
  }

  if (collected.size === 0) {
    return {
      value: { status: 'unknown' },
      reasons: [{ stage: 'static', code: 'no_match' }]
    }
  }

  return {
    value: { status: 'known', value: sortUnique(collected) },
    reasons: matchedReasons
  }
}

const evaluateModelStage = (
  classifier: ClassifyTarget,
  stage: ClassifierModelStage,
  allowedTags: ReadonlySet<string>,
  modelResult: ClassifyModelInput | undefined
): ClassifierStageOutcome => {
  if (modelResult === undefined) {
    return {
      value: { status: 'unknown' },
      reasons: []
    }
  }

  const mode = modelResult.mode ?? stage.mode

  if (modelResult.status === 'pending') {
    return {
      value: { status: 'unknown' },
      reasons: [{ stage: 'model', code: 'pending', mode }]
    }
  }

  if (modelResult.status === 'unknown') {
    const unknownReason = modelResult.unknownReason ?? 'unsure'

    return {
      value: { status: 'unknown' },
      reasons: [
        {
          stage: 'model',
          code: unknownReason,
          mode,
          unknownReason,
          ...(modelResult.reason === undefined ? undefined : { reason: modelResult.reason }),
          ...(modelResult.tentativeTags === undefined || modelResult.tentativeTags.length === 0
            ? undefined
            : { tentativeTags: sortUnique(modelResult.tentativeTags) }),
          ...(modelResult.model === undefined ? undefined : { model: modelResult.model })
        }
      ]
    }
  }

  const validTags = sortUnique((modelResult.tags ?? []).filter(tag => allowedTags.has(tag)))

  if (validTags.length === 0 || (classifier.cardinality === 'one' && validTags.length !== 1)) {
    return {
      value: { status: 'unknown' },
      reasons: [
        {
          stage: 'model',
          code: 'invalid_output',
          mode,
          unknownReason: 'invalid_output',
          ...(modelResult.reason === undefined ? undefined : { reason: modelResult.reason }),
          ...(validTags.length === 0 ? undefined : { tentativeTags: validTags }),
          ...(modelResult.model === undefined ? undefined : { model: modelResult.model })
        }
      ]
    }
  }

  if (mode === 'shadow') {
    return {
      value: { status: 'unknown' },
      reasons: [
        {
          stage: 'model',
          code: 'shadow_mode',
          mode: 'shadow',
          tags: validTags,
          ...(modelResult.reason === undefined ? undefined : { reason: modelResult.reason }),
          ...(modelResult.model === undefined ? undefined : { model: modelResult.model })
        }
      ]
    }
  }

  if (classifier.cardinality === 'one') {
    const [only] = validTags

    if (only !== undefined) {
      return {
        value: { status: 'known', value: only },
        reasons: [
          {
            stage: 'model',
            code: 'model_tags',
            mode: 'live',
            tags: validTags,
            ...(modelResult.reason === undefined ? undefined : { reason: modelResult.reason }),
            ...(modelResult.model === undefined ? undefined : { model: modelResult.model })
          }
        ]
      }
    }
  }

  return {
    value: { status: 'known', value: validTags },
    reasons: [
      {
        stage: 'model',
        code: 'model_tags',
        mode: 'live',
        tags: validTags,
        ...(modelResult.reason === undefined ? undefined : { reason: modelResult.reason }),
        ...(modelResult.model === undefined ? undefined : { model: modelResult.model })
      }
    ]
  }
}

/**
 * Evaluates a Classifier over a Fact snapshot, optional Task labels, and optional model stage outcome (ADR-0145).
 * Runs stages in declared order (`human`, `static`, `model`); the first non-unknown stage decides
 * and later stages are skipped. A `shadow`-mode model stage records its tags in `reasons` while
 * returning `unknown` so routing never depends on shadow predictions.
 */
export const classify = (
  classifier: ClassifyTarget,
  snapshot: FactSnapshot,
  task?: ClassifyTaskInput,
  modelResult?: ClassifyModelInput
): ClassifierResult => {
  const allowedTags = new Set(classifier.tags.map(tag => tag.name))
  const reasons: ClassifierReason[] = []

  for (const stage of classifier.stages) {
    if (stage.kind === 'model') {
      const outcome = evaluateModelStage(classifier, stage, allowedTags, modelResult)

      reasons.push(...outcome.reasons)

      if (outcome.value.status === 'known') {
        return {
          value: outcome.value,
          stage: 'model',
          reasons
        }
      }

      continue
    }

    const outcome =
      stage.kind === 'human'
        ? evaluateHumanStage(classifier, allowedTags, task)
        : evaluateStaticStage(classifier, stage, snapshot)

    reasons.push(...outcome.reasons)

    if (outcome.value.status === 'known') {
      return {
        value: outcome.value,
        stage: stage.kind,
        reasons
      }
    }
  }

  return {
    value: { status: 'unknown' },
    reasons
  }
}

/** Returns the typed FactValue to publish under `tag.<classifier.name>`. */
export const classifierResultToFactValue = (result: ClassifierResult): FactValue => {
  if (result.value.status === 'unknown') return { status: 'unknown' }

  return {
    status: 'known',
    value: Array.isArray(result.value.value) ? [...result.value.value] : result.value.value
  }
}

const classifierReasonMaxLength = 300

/**
 * Matches `OneSentence` in `kits/software-engineering/src/text-limits.ts` (non-test Kit files cannot import
 * `@kitman/core`), with a minimum length of 1, non-whitespace content, and no line breaks.
 */
export const ClassifierReasonText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(classifierReasonMaxLength),
  Schema.isPattern(/^[^\r\n]*\S[^\r\n]*$/u, {
    expected: 'a single non-blank line without line breaks'
  })
).annotate({ description: `One sentence, at most ${classifierReasonMaxLength} characters.` })

export interface ClassifierOutputSchemaInput {
  readonly tags: readonly (ClassifierTag | string)[]
  readonly cardinality: ClassifierCardinality
}

/**
 * Builds the closed Output schema for a `classifier` Agent Step from `{ tags, cardinality }`:
 * - `one`: `{ tag: <enum> | 'unsure', reason }`
 * - `many`: `{ tags: <enum>[], unsure?: true, reason }` (unique tags; non-empty unless `unsure: true`)
 */
export const classifierOutputSchema = (input: ClassifierOutputSchemaInput) => {
  const names = [...new Set(input.tags.map(tag => (RuntimeType.isString(tag) ? tag : tag.name)))]

  if (names.length === 0) throw new Error('classifierOutputSchema requires at least one tag')

  if (names.includes('unsure')) throw new Error('classifierOutputSchema tag set must not include reserved tag "unsure"')

  const [first, ...rest] = names

  if (first === undefined) throw new Error('classifierOutputSchema requires at least one tag')

  if (input.cardinality === 'one') {
    return Schema.Struct({
      tag: Schema.Literals([first, ...rest, 'unsure']),
      reason: ClassifierReasonText
    })
  }

  return Schema.Struct({
    tags: Schema.Array(Schema.Literals([first, ...rest])).check(
      Schema.makeFilter(values => new Set(values).size === values.length, {
        expected: 'unique tags',
        toJsonSchema: () => ({ uniqueItems: true })
      })
    ),
    unsure: Schema.optionalKey(Schema.Literal(true)),
    reason: ClassifierReasonText
  }).check(
    Schema.makeFilter(value => value.tags.length > 0 || value.unsure === true, {
      expected: 'at least one tag unless unsure is true',
      toJsonSchema: () => ({
        anyOf: [{ required: ['unsure'] }, { properties: { tags: { minItems: 1 } } }]
      })
    })
  )
}

/** Closed draft 2020-12 JSON Schema for `classifierOutputSchema` (`additionalProperties: false`). */
export const classifierOutputJsonSchema = (input: ClassifierOutputSchemaInput): RuntimeType.JsonObject =>
  // SAFETY: `jsonSchema` produces a draft 2020-12 JSON Schema object with closed objects.
  jsonSchema(classifierOutputSchema(input)) as RuntimeType.JsonObject

export type ParsedClassifierModelOutput =
  | { readonly kind: 'tags'; readonly tags: readonly string[]; readonly reason: string }
  | { readonly kind: 'unsure'; readonly reason: string; readonly tentativeTags?: readonly string[] }
  | { readonly kind: 'invalid_output'; readonly reason: string; readonly tentativeTags?: readonly string[] }

const extractStringList = (value: RuntimeType.JsonValue | undefined): string[] => {
  if (!Array.isArray(value)) return []

  const items: string[] = []

  for (const entry of value) {
    if (RuntimeType.isString(entry) && entry.trim().length > 0) items.push(entry)
  }

  return sortUnique(items)
}

const extractRawTentativeTags = (rawOutput: RuntimeType.JsonValue | undefined): readonly string[] | undefined => {
  if (!RuntimeType.isJsonObject(rawOutput)) return undefined

  const collected = new Set<string>()

  for (const tag of extractStringList(rawOutput['tentativeTags'])) collected.add(tag)

  for (const tag of extractStringList(rawOutput['tags'])) collected.add(tag)

  if (RuntimeType.isString(rawOutput['tag']) && rawOutput['tag'].trim().length > 0 && rawOutput['tag'] !== 'unsure') {
    collected.add(rawOutput['tag'])
  }

  return collected.size === 0 ? undefined : sortUnique(collected)
}

const extractRawReason = (rawOutput: RuntimeType.JsonValue | undefined): string | undefined => {
  if (!RuntimeType.isJsonObject(rawOutput)) return undefined

  const raw = rawOutput['reason']

  return RuntimeType.isString(raw) && raw.trim().length > 0 ? raw.trim().slice(0, classifierReasonMaxLength) : undefined
}

/**
 * Validates raw output from a `classifier` Agent Step against `classifierOutputSchema({ tags, cardinality })`.
 * - Valid tag(s) -> `{ kind: 'tags', tags, reason }` (cacheable).
 * - Valid `unsure` -> `{ kind: 'unsure', reason, tentativeTags? }` (cacheable).
 * - Invalid output -> `{ kind: 'invalid_output', reason, tentativeTags? }` (never cacheable).
 */
export const parseClassifierModelOutput = (
  input: ClassifierOutputSchemaInput,
  rawOutput: RuntimeType.JsonValue | undefined,
  fallbackReason = 'Classifier Output failed schema validation.'
): ParsedClassifierModelOutput => {
  const schema = classifierOutputSchema(input)
  const decoded = Schema.decodeUnknownResult(schema)(rawOutput, { onExcessProperty: 'error' })

  if (Result.isFailure(decoded)) {
    const tentativeTags = extractRawTentativeTags(rawOutput)
    const reason = extractRawReason(rawOutput) ?? fallbackReason

    return {
      kind: 'invalid_output',
      reason,
      ...(tentativeTags === undefined ? undefined : { tentativeTags })
    }
  }

  const value = decoded.success

  if (input.cardinality === 'one' && 'tag' in value && RuntimeType.isString(value.tag)) {
    if (value.tag === 'unsure') {
      const tentativeTags = extractRawTentativeTags(rawOutput)

      return {
        kind: 'unsure',
        reason: value.reason,
        ...(tentativeTags === undefined ? undefined : { tentativeTags })
      }
    }

    return {
      kind: 'tags',
      tags: [value.tag],
      reason: value.reason
    }
  }

  if ('tags' in value && Array.isArray(value.tags)) {
    const tags = sortUnique(value.tags.filter((tag): tag is string => RuntimeType.isString(tag)))

    if ('unsure' in value && value.unsure === true) {
      return {
        kind: 'unsure',
        reason: value.reason,
        ...(tags.length === 0 ? undefined : { tentativeTags: tags })
      }
    }

    return {
      kind: 'tags',
      tags,
      reason: value.reason
    }
  }

  return {
    kind: 'invalid_output',
    reason: fallbackReason
  }
}

/** Request body to set, replace, or clear (`tags: null`) a human Classifier tag correction on a Task (KIT-830). */
export const ClassifierCorrectionRequest = Schema.Struct({
  classifier: ClassifierName,
  tags: Schema.Union([Schema.Array(ClassifierTagName).check(Schema.isMinLength(1)), Schema.Null])
})

export type ClassifierCorrectionRequest = (typeof ClassifierCorrectionRequest)['Type']

/** Stored append-only human correction record returned when setting, replacing, or clearing a correction. */
export const ClassifierCorrectionResult = Schema.Struct({
  taskId: Id,
  classifierId: Id,
  classifierName: ClassifierName,
  classifierRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tags: Schema.Union([Schema.Array(Schema.String), Schema.Null]),
  by: Schema.String,
  at: Timestamp
})

export type ClassifierCorrectionResult = (typeof ClassifierCorrectionResult)['Type']

/** Latest active (non-cleared) human correction shown on a Task's Classifier tag entry. */
export const TaskClassifierCorrectionEntry = Schema.Struct({
  taskId: Id,
  classifierId: Id,
  classifierRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tags: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  by: Schema.String,
  at: Timestamp,
  outdated: Schema.Boolean
})

export type TaskClassifierCorrectionEntry = (typeof TaskClassifierCorrectionEntry)['Type']

export const TaskClassifierReason = Schema.Struct({
  stage: ClassifierStageKind,
  code: Schema.String,
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
  ignoredLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  entryIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  tentativeTags: Schema.optionalKey(Schema.Array(Schema.String)),
  facts: Schema.optionalKey(Schema.Array(Schema.String)),
  repoBinding: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(ClassifierModelMode),
  unknownReason: Schema.optionalKey(ClassifierModelUnknownReason),
  reason: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
  classifierRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type TaskClassifierReason = (typeof TaskClassifierReason)['Type']

export const TaskClassifierHumanResult = Schema.Struct({
  source: Schema.Literals(['correction', 'labels', 'none']),
  tags: Schema.Union([Schema.Literal('unknown'), Schema.Array(Schema.String)]),
  outdated: Schema.Boolean,
  reasons: Schema.Array(TaskClassifierReason)
})

export type TaskClassifierHumanResult = (typeof TaskClassifierHumanResult)['Type']

export const TaskClassifierModelExcerpt = Schema.Literals(['included', 'left_out', 'none'])

export const TaskClassifierModelResult = Schema.Struct({
  runId: Id,
  classifierRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  headSha: Schema.optionalKey(Schema.String),
  runHeadSha: Schema.optionalKey(Schema.String),
  excerpt: TaskClassifierModelExcerpt,
  mode: ClassifierModelMode,
  status: RunClassificationStatus,
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  unknownReason: Schema.optionalKey(ClassifierModelUnknownReason),
  reason: Schema.optionalKey(Schema.String),
  tentativeTags: Schema.optionalKey(Schema.Array(Schema.String)),
  model: Schema.optionalKey(Schema.String),
  at: Timestamp,
  stale: Schema.Boolean,
  redacted: Schema.optionalKey(Schema.Literal(true))
})

export type TaskClassifierModelResult = (typeof TaskClassifierModelResult)['Type']

/** Ranked neighbour Task with human-stage tags for this Classifier revision, shown as a few-shot reference (KIT-890). */
export const TaskClassifierNeighbour = Schema.Struct({
  taskId: Id,
  title: Schema.String,
  link: Schema.String,
  tags: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type TaskClassifierNeighbour = (typeof TaskClassifierNeighbour)['Type']

export const TaskClassifierTagEntry = Schema.Struct({
  classifier: Schema.Struct({
    id: Id,
    owner: ClassifierOwner,
    name: ClassifierName,
    description: Schema.String,
    cardinality: ClassifierCardinality,
    tags: Schema.Array(ClassifierTag),
    stages: Schema.Array(ClassifierStage),
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
  }),
  stage: Schema.optionalKey(ClassifierStageKind),
  tags: Schema.Union([Schema.Literal('unknown'), Schema.Array(Schema.String)]),
  reasons: Schema.Array(TaskClassifierReason),
  human: TaskClassifierHumanResult,
  correction: Schema.optionalKey(TaskClassifierCorrectionEntry),
  model: Schema.optionalKey(TaskClassifierModelResult),
  tentativeTags: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Tagged neighbour Tasks surfaced by `similar()` in rank order (never sets a tag). */
  neighbours: Schema.optionalKey(Schema.Array(TaskClassifierNeighbour))
})

export type TaskClassifierTagEntry = (typeof TaskClassifierTagEntry)['Type']

export const TaskClassifierTagsResponse = Schema.Struct({
  workspaceId: Id,
  taskId: Id,
  teamId: Id,
  canCorrect: Schema.Boolean,
  items: Schema.Array(TaskClassifierTagEntry)
})

export type TaskClassifierTagsResponse = (typeof TaskClassifierTagsResponse)['Type']
