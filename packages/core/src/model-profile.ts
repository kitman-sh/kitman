import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { AgentEfforts, type AgentEffort } from './loop-layers'
import { PinnedHarnessIds, type RunnerHarnessModelsSummary } from './runner'

/** The Owner of a Model Profile: the Workspace, or one of its Teams. */
export const ModelProfileOwner = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id)
})

export type ModelProfileOwner = (typeof ModelProfileOwner)['Type']

/** Lowercase slug unique per Owner. */
export const ModelProfileName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
)

export type ModelProfileName = (typeof ModelProfileName)['Type']

/** A Harness id with a Kitman adapter. */
export const ModelProfileHarness = Schema.Literals(PinnedHarnessIds)

export type ModelProfileHarness = (typeof ModelProfileHarness)['Type']

export const isKnownHarness = (harness: string): harness is ModelProfileHarness =>
  PinnedHarnessIds.some(candidate => candidate === harness)

/** Antigravity models that reject `--effort` and take no effort suffix. */
export const AntigravityEffortUnsupportedModels = ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'] as const

/** Antigravity effort-suffixed model IDs (`agy` 1.6.6 rejects `--effort` alongside these). */
export const AntigravityEffortSuffixPattern = /-(?:low|medium|high|xhigh)$/

/** Whether `antigravity` rejects a separate `effort` flag for the given model id (`agy` 1.6.6). */
export const antigravityRejectsEffort = (harness?: string, model?: string): boolean =>
  harness === 'antigravity' &&
  model !== undefined &&
  (AntigravityEffortUnsupportedModels.some(unsupported => unsupported === model) ||
    AntigravityEffortSuffixPattern.test(model))

/**
 * The model id Antigravity would launch for a given Profile model and optional effort.
 * Leaves already-suffixed models and effort-unsupported models unchanged.
 */
export const antigravityLaunchModel = (model: string, effort?: AgentEffort): string => {
  if (effort === undefined) return model

  if (
    AntigravityEffortUnsupportedModels.some(unsupported => unsupported === model) ||
    AntigravityEffortSuffixPattern.test(model)
  )
    return model

  return `${model}-${effort}`
}

/**
 * Whether an Antigravity model (at optional effort) is offered by the listed model ids:
 * matches the launched id, or the unsuffixed base model when the harness lists it unsuffixed.
 */
export const antigravityModelOffered = (
  offeredIds: readonly string[],
  model: string,
  effort?: AgentEffort
): boolean => {
  const launched = antigravityLaunchModel(model, effort)

  return offeredIds.includes(launched) || (launched !== model && offeredIds.includes(model))
}

/** The model id a Harness would launch for this Profile choice. */
export const profileLaunchModel = (harness: string, model: string, effort?: AgentEffort): string =>
  harness === 'antigravity' ? antigravityLaunchModel(model, effort) : model

/** A named Harness, model and optional effort owned by a Workspace or Team (ADR-0145). */
export const ModelProfile = Schema.Struct({
  id: Id,
  owner: ModelProfileOwner,
  name: ModelProfileName,
  harness: ModelProfileHarness,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdBy: Id,
  createdAt: Timestamp
})

export type ModelProfile = (typeof ModelProfile)['Type']

export const ModelProfileRevisionActions = ['created', 'updated', 'deleted', 'restored'] as const

export const ModelProfileRevisionAction = Schema.Literals(ModelProfileRevisionActions)

export type ModelProfileRevisionAction = (typeof ModelProfileRevisionAction)['Type']

/** An immutable revision written for every create, edit, delete or restore of a Model Profile. */
export const ModelProfileRevision = Schema.Struct({
  id: Id,
  profileId: Id,
  owner: ModelProfileOwner,
  name: ModelProfileName,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  action: ModelProfileRevisionAction,
  harness: ModelProfileHarness,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  restoredFromRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  createdBy: Id,
  createdAt: Timestamp
})

export type ModelProfileRevision = (typeof ModelProfileRevision)['Type']

export const ModelProfileWarningCodes = ['model_not_offered', 'harness_models_unknown', 'harness_not_offered'] as const

export const ModelProfileWarningCode = Schema.Literals(ModelProfileWarningCodes)

export type ModelProfileWarningCode = (typeof ModelProfileWarningCode)['Type']

/** Warning emitted when saving/restoring a Model Profile whose launch model could not be verified on online Runners. */
export const ModelProfileWarning = Schema.Struct({
  code: ModelProfileWarningCode,
  message: Schema.String,
  launchModel: Schema.String,
  matchingModels: Schema.optionalKey(Schema.Array(Schema.String))
})

export type ModelProfileWarning = (typeof ModelProfileWarning)['Type']

/**
 * Validates a Profile's launch model against the `runners.models` summary for its Harness.
 * Returns `undefined` when a counted Runner lists the launch model, otherwise a warning.
 */
export const checkModelProfileAgainstSummary = (
  choice: { readonly harness: string; readonly model: string; readonly effort?: AgentEffort },
  summary: RunnerHarnessModelsSummary | undefined
): ModelProfileWarning | undefined => {
  const launchModel = profileLaunchModel(choice.harness, choice.model, choice.effort)

  if (summary === undefined || (summary.models.length === 0 && summary.unknownOn.length === 0))
    return {
      code: 'harness_not_offered',
      launchModel,
      message: `No online Runner eligible for this Owner offers Harness "${choice.harness}".`
    }

  if (summary.models.length === 0 && summary.unknownOn.length > 0)
    return {
      code: 'harness_models_unknown',
      launchModel,
      message: `Could not check "${launchModel}" because the model list for Harness "${choice.harness}" is unknown on every counted Runner.`
    }

  const listedIds = summary.models.map(entry => entry.id)

  const offered =
    choice.harness === 'antigravity'
      ? antigravityModelOffered(listedIds, choice.model, choice.effort)
      : listedIds.includes(launchModel)

  if (offered) return undefined

  const base =
    choice.harness === 'antigravity' ? choice.model.replace(AntigravityEffortSuffixPattern, '') : choice.model

  const matchingModels = listedIds.filter(id => id === base || id.startsWith(`${base}-`) || id.startsWith(`${base}/`))

  return {
    code: 'model_not_offered',
    launchModel,
    ...(matchingModels.length > 0 ? { matchingModels } : undefined),
    message:
      matchingModels.length > 0
        ? `No counted Runner offers "${launchModel}" for Harness "${choice.harness}". Listed models sharing prefix "${base}": ${matchingModels.join(', ')}.`
        : `No counted Runner offers "${launchModel}" for Harness "${choice.harness}".`
  }
}

/**
 * Resolves the effective Model Profiles for an Owner: when `team` Profiles are provided,
 * a Team Profile shadows a Workspace Profile of the same name.
 */
export const effectiveModelProfiles = (listings: {
  readonly workspace: readonly ModelProfile[]
  readonly team?: readonly ModelProfile[]
}): ModelProfile[] => {
  const byName = new Map<string, ModelProfile>()

  for (const profile of listings.workspace) byName.set(profile.name, profile)

  for (const profile of listings.team ?? []) byName.set(profile.name, profile)

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export const ModelProfileQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type ModelProfileQuery = (typeof ModelProfileQuery)['Type']

export const ModelProfileList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  items: Schema.Array(ModelProfile)
})

export type ModelProfileList = (typeof ModelProfileList)['Type']

export const ModelProfileCreate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  name: ModelProfileName,
  harness: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type ModelProfileCreate = (typeof ModelProfileCreate)['Type']

export const ModelProfileUpdate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  effort: Schema.optionalKey(Schema.NullOr(Schema.Literals(AgentEfforts))),
  contextWindow: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))))
})

export type ModelProfileUpdate = (typeof ModelProfileUpdate)['Type']

export const ModelProfileRestore = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type ModelProfileRestore = (typeof ModelProfileRestore)['Type']

export const ModelProfileSaved = Schema.Struct({
  profile: ModelProfile,
  warnings: Schema.Array(ModelProfileWarning)
})

export type ModelProfileSaved = (typeof ModelProfileSaved)['Type']

/** Summary of an active Agent Rule affected by deleting a Model Profile. */
export const ModelProfileDeletedRuleRef = Schema.Struct({
  id: Id,
  owner: ModelProfileOwner,
  summary: Schema.String
})

export type ModelProfileDeletedRuleRef = (typeof ModelProfileDeletedRuleRef)['Type']

export const ModelProfileDeleted = Schema.Struct({
  id: Id,
  owner: ModelProfileOwner,
  name: ModelProfileName,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  deleted: Schema.Literal(true),
  createdBy: Id,
  createdAt: Timestamp,
  /** When deleting a Team Profile that shadowed a Workspace Profile, lists the Team rules that now resolve to the Workspace Profile. */
  shadowedRules: Schema.optionalKey(Schema.Array(ModelProfileDeletedRuleRef))
})

export type ModelProfileDeleted = (typeof ModelProfileDeleted)['Type']

export const ModelProfileHistory = Schema.Struct({
  profileId: Id,
  owner: ModelProfileOwner,
  name: ModelProfileName,
  deleted: Schema.Boolean,
  items: Schema.Array(ModelProfileRevision)
})

export type ModelProfileHistory = (typeof ModelProfileHistory)['Type']
