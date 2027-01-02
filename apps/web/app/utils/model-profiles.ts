import type {
  AgentEffort,
  ModelProfile,
  ModelProfileCreate,
  ModelProfileHarness,
  ModelProfileHistory,
  ModelProfileRevision,
  ModelProfileUpdate,
  RunnerHarnessUnknownModels,
  RunnerModelsList
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { AgentEfforts, PinnedHarnessIds } from '@kitman/core/browser'
import { harnessLabel } from './model-routing'
import { BrowserRequestError } from './browser-request'

/** Sentinel value representing an unset effort field in select inputs. */
export const NoEffortOption = 'none' as const

export type EffortChoice = AgentEffort | typeof NoEffortOption

export type ModelProfileDraft = {
  name: string
  harness: ModelProfileHarness
  model: string
  effort: EffortChoice
  contextWindow: string | number | undefined
}

export type ModelProfileFieldErrors = Partial<Record<keyof ModelProfileDraft, string>>

export type ModelProfileModelOption = {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly contextWindow?: number
}

export const modelProfileSlugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export const harnessOptions = PinnedHarnessIds.map(id => ({
  label: harnessLabel(id),
  value: id
}))

export const effortOptions: readonly { readonly label: string; readonly value: EffortChoice }[] = [
  { label: 'Default (none)', value: NoEffortOption },
  ...AgentEfforts.map(effort => ({ label: effort, value: effort }))
]

export const isValidModelProfileName = (name: string): boolean => {
  const trimmed = name.trim()

  return trimmed.length >= 1 && trimmed.length <= 80 && modelProfileSlugPattern.test(trimmed)
}

export const parseContextWindow = (
  raw: string | number | null | undefined
):
  | { readonly valid: true; readonly value: number | undefined }
  | { readonly valid: false; readonly message: string } => {
  if (raw === null || raw === undefined) return { valid: true, value: undefined }

  if (RuntimeType.isNumber(raw)) {
    if (!Number.isSafeInteger(raw) || raw < 1)
      return { valid: false, message: 'Enter a whole number greater than or equal to 1.' }

    return { valid: true, value: raw }
  }

  const trimmed = raw.trim()

  if (trimmed.length === 0) return { valid: true, value: undefined }

  if (!/^\d+$/u.test(trimmed)) return { valid: false, message: 'Enter a whole number greater than or equal to 1.' }

  const parsed = Number.parseInt(trimmed, 10)

  if (!Number.isSafeInteger(parsed) || parsed < 1)
    return { valid: false, message: 'Enter a whole number greater than or equal to 1.' }

  return { valid: true, value: parsed }
}

export const validateModelProfileDraft = (
  draft: ModelProfileDraft,
  options: { readonly requireName: boolean }
): ModelProfileFieldErrors => {
  const errors: ModelProfileFieldErrors = {}

  if (options.requireName) {
    if (draft.name.trim().length === 0) errors.name = 'Enter a profile name.'
    else if (!isValidModelProfileName(draft.name))
      errors.name = 'Use lowercase letters, numbers, and single hyphens (e.g. opus, code-review).'
  }

  const model = draft.model.trim()

  if (model.length === 0) errors.model = 'Choose or enter a model id.'
  else if (model.length > 200) errors.model = 'Model id must be 200 characters or fewer.'

  const contextWindow = parseContextWindow(draft.contextWindow)

  if (!contextWindow.valid) errors.contextWindow = contextWindow.message

  return errors
}

export const emptyModelProfileDraft = (harness: ModelProfileHarness = 'claude'): ModelProfileDraft => ({
  name: '',
  harness,
  model: '',
  effort: NoEffortOption,
  contextWindow: ''
})

export const draftFromModelProfile = (profile: ModelProfile): ModelProfileDraft => ({
  name: profile.name,
  harness: profile.harness,
  model: profile.model,
  effort: profile.effort ?? NoEffortOption,
  contextWindow: profile.contextWindow === undefined ? '' : String(profile.contextWindow)
})

const normalizeContextWindowText = (value: string | number | null | undefined) =>
  value === null || value === undefined ? '' : String(value).trim()

export const isSameDraft = (left: ModelProfileDraft, right: ModelProfileDraft): boolean =>
  left.name === right.name &&
  left.harness === right.harness &&
  left.model === right.model &&
  left.effort === right.effort &&
  normalizeContextWindowText(left.contextWindow) === normalizeContextWindowText(right.contextWindow)

export const toModelProfileCreatePayload = (draft: ModelProfileDraft, teamId?: string): ModelProfileCreate => {
  const contextWindow = parseContextWindow(draft.contextWindow)

  return {
    ...(teamId ? { teamId } : undefined),
    name: draft.name.trim(),
    harness: draft.harness,
    model: draft.model.trim(),
    ...(draft.effort === NoEffortOption ? undefined : { effort: draft.effort }),
    ...(contextWindow.valid && contextWindow.value !== undefined ? { contextWindow: contextWindow.value } : undefined)
  }
}

export const toModelProfileUpdatePayload = (draft: ModelProfileDraft, teamId?: string): ModelProfileUpdate => {
  const contextWindow = parseContextWindow(draft.contextWindow)

  return {
    ...(teamId ? { teamId } : undefined),
    harness: draft.harness,
    model: draft.model.trim(),
    effort: draft.effort === NoEffortOption ? null : draft.effort,
    contextWindow: contextWindow.valid && contextWindow.value !== undefined ? contextWindow.value : null
  }
}

export const isTeamOwnedProfile = (profile: ModelProfile): boolean => profile.owner.teamId !== undefined

/** True when a Team Profile shares its name with an active Workspace Profile. */
export const isTeamShadowProfile = (
  profile: ModelProfile,
  teamId: string,
  workspaceProfileNames: ReadonlySet<string>
): boolean => teamId.length > 0 && profile.owner.teamId !== undefined && workspaceProfileNames.has(profile.name)

export const modelProfileScopeLabel = (
  profile: ModelProfile,
  teamId: string,
  workspaceProfileNames: ReadonlySet<string>
): 'Workspace' | 'Team' | 'Team shadow' => {
  if (isTeamShadowProfile(profile, teamId, workspaceProfileNames)) return 'Team shadow'

  if (profile.owner.teamId !== undefined) return 'Team'

  return 'Workspace'
}

export const modelOptionsForHarness = (
  modelsList: RunnerModelsList | undefined,
  harness: string
): readonly ModelProfileModelOption[] => {
  const summary = modelsList?.harnesses.find(entry => entry.harness === harness)

  if (summary === undefined) return []

  return summary.models.map(model => {
    const runnerNames = model.runners.map(runner => runner.name).join(', ')

    const descriptionParts = [
      ...(model.label && model.label !== model.id ? [model.id] : []),
      ...(model.contextWindow !== undefined ? [`${formatContextWindow(model.contextWindow)} ctx`] : []),
      ...(runnerNames.length > 0 ? [`on ${runnerNames}`] : [])
    ]

    return {
      id: model.id,
      label: model.label ?? model.id,
      ...(descriptionParts.length > 0 ? { description: descriptionParts.join(' · ') } : undefined),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : undefined)
    }
  })
}

export const harnessUnknownRunners = (
  modelsList: RunnerModelsList | undefined,
  harness: string
): readonly RunnerHarnessUnknownModels[] =>
  modelsList?.harnesses.find(entry => entry.harness === harness)?.unknownOn ?? []

export const formatContextWindow = (value: number): string => value.toLocaleString('en-US')

export const sortRevisionsNewestFirst = (revisions: readonly ModelProfileRevision[]): readonly ModelProfileRevision[] =>
  [...revisions].toSorted((a, b) => b.revision - a.revision)

export const canRestoreRevision = (revision: ModelProfileRevision, history: ModelProfileHistory): boolean => {
  if (revision.action === 'deleted') return false

  if (history.deleted) return true

  const latest = history.items.reduce((max, item) => Math.max(max, item.revision), 0)

  return revision.revision !== latest
}

export const modelProfileActionColor = (
  action: ModelProfileRevision['action']
): 'success' | 'neutral' | 'error' | 'info' => {
  if (action === 'created') return 'success'

  if (action === 'deleted') return 'error'

  if (action === 'restored') return 'info'

  return 'neutral'
}

export const modelProfileErrorMessage = <Failure>(error: Failure, fallback: string): string => {
  if (error instanceof BrowserRequestError && error.message.trim().length > 0) return error.message

  if (error instanceof Error && error.message.trim().length > 0) return error.message

  return fallback
}
