import type {
  Classifier,
  ClassifierCardinality,
  ClassifierCreate,
  ClassifierHistory,
  ClassifierModelStage,
  ClassifierRevision,
  ClassifierStage,
  ClassifierStaticEntry,
  ClassifierUpdate
} from '@kitman/core'
import { ClassifierCardinalities, ClassifierFactCatalogue, factPredicateWords } from '@kitman/core/browser'
import { BrowserRequestError } from './browser-request'
import {
  createPredicateKey,
  draftToPredicate,
  emptyPredicateDraft,
  emptyPredicateLeafDraft,
  predicateToDraft,
  validatePredicateDraft,
  type PredicateDraft
} from './fact-predicates'

export const classifierSlugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export type ClassifierTagDraft = {
  readonly key: string
  name: string
  description: string
}

export type ClassifierStaticEntryDraft = {
  readonly key: string
  when: PredicateDraft
  tags: string[]
  repoBinding: string
}

export type ClassifierDraft = {
  name: string
  description: string
  cardinality: ClassifierCardinality
  humanStage: boolean
  tags: ClassifierTagDraft[]
  staticEntries: ClassifierStaticEntryDraft[]
  /** Preserved verbatim on edit until the UI exposes model-stage editing. */
  modelStage?: ClassifierModelStage | undefined
}

export type ClassifierFieldErrors = {
  name?: string
  description?: string
  tags?: string
  staticEntries?: string
  entryErrors?: Record<string, string>
}

export const classifierCardinalityOptions: readonly {
  readonly label: string
  readonly value: ClassifierCardinality
}[] = ClassifierCardinalities.map(value => ({
  label: value === 'one' ? 'One tag' : 'Many tags',
  value
}))

export const isValidClassifierSlug = (name: string): boolean => {
  const trimmed = name.trim()

  return trimmed.length >= 1 && trimmed.length <= 80 && classifierSlugPattern.test(trimmed)
}

export const emptyClassifierTagDraft = (name = '', description = ''): ClassifierTagDraft => ({
  key: createPredicateKey('tag'),
  name,
  description
})

export const emptyClassifierStaticEntryDraft = (): ClassifierStaticEntryDraft => ({
  key: createPredicateKey('entry'),
  when: {
    combinator: 'all',
    items: [emptyPredicateLeafDraft(ClassifierFactCatalogue, 'work.paths.planned')]
  },
  tags: [],
  repoBinding: ''
})

export const emptyClassifierDraft = (): ClassifierDraft => ({
  name: '',
  description: '',
  cardinality: 'one',
  humanStage: true,
  tags: [emptyClassifierTagDraft()],
  staticEntries: []
})

export const draftFromClassifier = (classifier: Classifier): ClassifierDraft => {
  const humanStage = classifier.stages.some(stage => stage.kind === 'human')
  const staticStage = classifier.stages.find(stage => stage.kind === 'static')
  const modelStage = classifier.stages.find((stage): stage is ClassifierModelStage => stage.kind === 'model')

  return {
    name: classifier.name,
    description: classifier.description,
    cardinality: classifier.cardinality,
    humanStage,
    tags: classifier.tags.map(tag => emptyClassifierTagDraft(tag.name, tag.description)),
    staticEntries: (staticStage?.entries ?? []).map(entry => ({
      key: createPredicateKey('entry'),
      when: predicateToDraft(entry.when),
      tags: [...entry.tags],
      repoBinding: entry.repoBinding ?? ''
    })),
    ...(modelStage === undefined ? undefined : { modelStage: { ...modelStage, inputs: [...modelStage.inputs] } })
  }
}

export const classifierDefinedTagNames = (draft: ClassifierDraft): readonly string[] => {
  const seen = new Set<string>()
  const names: string[] = []

  for (const tag of draft.tags) {
    const trimmed = tag.name.trim()

    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    names.push(trimmed)
  }

  return names
}

export const validateClassifierDraft = (
  draft: ClassifierDraft,
  options: { readonly requireName: boolean }
): ClassifierFieldErrors => {
  const errors: ClassifierFieldErrors = {}

  if (options.requireName) {
    if (draft.name.trim().length === 0) errors.name = 'Enter a Classifier name.'
    else if (!isValidClassifierSlug(draft.name))
      errors.name = 'Use lowercase letters, numbers, and single hyphens (e.g. area, risk-level).'
  }

  const description = draft.description.trim()

  if (description.length === 0) errors.description = 'Enter a short description.'
  else if (description.length > 1000) errors.description = 'Description must be 1,000 characters or fewer.'

  if (draft.tags.length === 0) {
    errors.tags = 'Declare at least one tag.'
  } else {
    const seenTags = new Set<string>()

    for (const tag of draft.tags) {
      const name = tag.name.trim()
      const desc = tag.description.trim()

      if (name.length === 0 || !isValidClassifierSlug(name)) {
        errors.tags = 'Every tag needs a lowercase slug (e.g. frontend, api).'
        break
      }

      if (seenTags.has(name)) {
        errors.tags = `Duplicate tag "${name}".`
        break
      }

      seenTags.add(name)

      if (desc.length === 0) {
        errors.tags = `Enter a description for tag "${name}".`
        break
      }

      if (desc.length > 500) {
        errors.tags = `Description for tag "${name}" must be 500 characters or fewer.`
        break
      }
    }
  }

  const validTagSet = new Set(classifierDefinedTagNames(draft))
  const entryErrors: Record<string, string> = {}

  for (const [index, entry] of draft.staticEntries.entries()) {
    const predicateError = validatePredicateDraft(entry.when, ClassifierFactCatalogue, { required: true })

    if (predicateError !== undefined) {
      entryErrors[entry.key] = predicateError
      continue
    }

    const chosenTags = entry.tags.filter(tag => tag.trim().length > 0)

    if (draft.cardinality === 'one' && chosenTags.length !== 1) {
      entryErrors[entry.key] = `Entry #${index + 1} must pick exactly 1 tag for a "one"-cardinality Classifier.`
      continue
    }

    if (draft.cardinality === 'many' && chosenTags.length === 0) {
      entryErrors[entry.key] = `Entry #${index + 1} must pick at least 1 tag.`
      continue
    }

    const unknownTag = chosenTags.find(tag => !validTagSet.has(tag))

    if (unknownTag !== undefined) {
      entryErrors[entry.key] = `Tag "${unknownTag}" is not in this Classifier's tag set.`
    }
  }

  if (Object.keys(entryErrors).length > 0) {
    errors.entryErrors = entryErrors
    errors.staticEntries = 'Fix the highlighted static entries before saving.'
  }

  return errors
}

const buildStages = (draft: ClassifierDraft): ClassifierStage[] => {
  const entries: ClassifierStaticEntry[] = []

  for (const entry of draft.staticEntries) {
    const when = draftToPredicate(entry.when, ClassifierFactCatalogue)

    if (when === undefined) continue
    const repoBinding = entry.repoBinding.trim()

    entries.push({
      when,
      tags: entry.tags.map(tag => tag.trim()).filter(tag => tag.length > 0),
      ...(repoBinding.length === 0 ? undefined : { repoBinding })
    })
  }

  const stages: ClassifierStage[] = []

  if (draft.humanStage) stages.push({ kind: 'human' })

  if (entries.length > 0 || (!draft.humanStage && draft.modelStage === undefined)) {
    stages.push({ kind: 'static', entries })
  }

  if (draft.modelStage !== undefined) {
    stages.push({ kind: 'model', mode: draft.modelStage.mode, inputs: [...draft.modelStage.inputs] })
  }

  return stages
}

export const toClassifierCreatePayload = (draft: ClassifierDraft, teamId?: string): ClassifierCreate => ({
  ...(teamId ? { teamId } : undefined),
  name: draft.name.trim(),
  description: draft.description.trim(),
  cardinality: draft.cardinality,
  tags: draft.tags.map(tag => ({ name: tag.name.trim(), description: tag.description.trim() })),
  stages: buildStages(draft)
})

export const toClassifierUpdatePayload = (draft: ClassifierDraft, teamId?: string): ClassifierUpdate => ({
  ...(teamId ? { teamId } : undefined),
  description: draft.description.trim(),
  cardinality: draft.cardinality,
  tags: draft.tags.map(tag => ({ name: tag.name.trim(), description: tag.description.trim() })),
  stages: buildStages(draft)
})

export const isTeamOwnedClassifier = (classifier: Classifier): boolean => classifier.owner.teamId !== undefined

/** True when a Team Classifier shares its name with an active Workspace Classifier. */
export const isTeamShadowClassifier = (
  classifier: Classifier,
  teamId: string,
  workspaceClassifierNames: ReadonlySet<string>
): boolean =>
  teamId.length > 0 && classifier.owner.teamId !== undefined && workspaceClassifierNames.has(classifier.name)

export const classifierScopeLabel = (
  classifier: Classifier,
  teamId: string,
  workspaceClassifierNames: ReadonlySet<string>
): 'Workspace' | 'Team' | 'Team shadow' => {
  if (isTeamShadowClassifier(classifier, teamId, workspaceClassifierNames)) return 'Team shadow'

  if (classifier.owner.teamId !== undefined) return 'Team'

  return 'Workspace'
}

export const formatClassifierStaticSummary = (entry: ClassifierStaticEntry): string =>
  `when ${factPredicateWords(entry.when)} → ${entry.tags.join(', ')}`

export const classifierStaticEntriesOf = (classifier: { readonly stages: readonly ClassifierStage[] }) =>
  classifier.stages.find(stage => stage.kind === 'static')?.entries ?? []

export const sortClassifierRevisionsNewestFirst = (
  revisions: readonly ClassifierRevision[]
): readonly ClassifierRevision[] => [...revisions].toSorted((a, b) => b.revision - a.revision)

export const canRestoreClassifierRevision = (revision: ClassifierRevision, history: ClassifierHistory): boolean => {
  if (revision.action === 'deleted') return false

  if (history.deleted) return true

  const latest = history.items.reduce((max, item) => Math.max(max, item.revision), 0)

  return revision.revision !== latest
}

export const classifierActionColor = (
  action: ClassifierRevision['action']
): 'success' | 'neutral' | 'error' | 'info' => {
  if (action === 'created') return 'success'

  if (action === 'deleted') return 'error'

  if (action === 'restored') return 'info'

  return 'neutral'
}

export const classifierErrorMessage = <Failure>(error: Failure, fallback: string): string => {
  if (error instanceof BrowserRequestError && error.message.trim().length > 0) return error.message

  if (error instanceof Error && error.message.trim().length > 0) return error.message

  return fallback
}

export const emptyPredicateDraftForClassifier = emptyPredicateDraft
