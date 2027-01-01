import type {
  AgentEffort,
  Classifier,
  ClassifierCardinality,
  ClassifierCreate,
  ClassifierHistory,
  ClassifierModelInput,
  ClassifierModelMode,
  ClassifierModelStage,
  ClassifierRevision,
  ClassifierStage,
  ClassifierStaticEntry,
  ClassifierUpdate,
  ResolvedProgramAgent,
  RunnerModelsList,
  RunnerModelsOfferer
} from '@kitman/core'
import {
  ClassifierCardinalities,
  ClassifierFactCatalogue,
  ClassifierModelInputs,
  ClassifierModelModes,
  ClassifierShadowSkippedNotice,
  DefaultExperimentErrorRate,
  ExperimentErrorRateHelp,
  factPredicateWords,
  isValidExperimentErrorRate
} from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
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

export type ClassifierModelStageDraft = {
  mode: ClassifierModelMode
  inputs: ClassifierModelInput[]
  agreementErrorRate?: string | number | undefined
}

export type ClassifierDraft = {
  name: string
  description: string
  cardinality: ClassifierCardinality
  humanStage: boolean
  tags: ClassifierTagDraft[]
  staticEntries: ClassifierStaticEntryDraft[]
  modelStage?: ClassifierModelStageDraft | undefined
}

export type ClassifierFieldErrors = {
  name?: string
  description?: string
  tags?: string
  staticEntries?: string
  entryErrors?: Record<string, string>
  modelStage?: string
  agreementErrorRate?: string
}

export const classifierModelModeOptions: readonly {
  readonly label: string
  readonly value: ClassifierModelMode
  readonly description: string
}[] = ClassifierModelModes.map(value => ({
  label: value === 'shadow' ? 'Shadow' : 'Live',
  value,
  description:
    value === 'shadow'
      ? 'Records predictions without affecting routing.'
      : 'Tags work when human and static stages are unknown.'
}))

const classifierModelInputMeta: Readonly<
  Record<ClassifierModelInput, { readonly label: string; readonly disclosure: string }>
> = {
  'task.title': {
    label: 'Task title',
    disclosure: 'Discloses the Task title. Secrets are redacted before sending.'
  },
  'task.description': {
    label: 'Task description',
    disclosure: 'Discloses the Task description text. Secrets are redacted before sending.'
  },
  'plan.ticket': {
    label: 'Plan ticket',
    disclosure: 'Discloses the plan ticket summary and details. Secrets are redacted before sending.'
  },
  'work.paths': {
    label: 'Work paths',
    disclosure: 'Discloses changed or planned file paths (sorted). Secrets are redacted before sending.'
  },
  'work.diff.stat': {
    label: 'Diff stat',
    disclosure:
      'Discloses changed file paths and line counts (+/-), without patch text. Secrets are redacted before sending.'
  },
  'work.diff.excerpt': {
    label: 'Diff excerpt',
    disclosure:
      'Repository content: discloses unified diff patch hunks from the change, budgeted to fit the smallest known candidate context window. Secrets are redacted before sending.'
  }
}

export const classifierModelInputOptions: readonly {
  readonly value: ClassifierModelInput
  readonly label: string
  readonly disclosure: string
}[] = ClassifierModelInputs.map(value => ({
  value,
  ...classifierModelInputMeta[value]
}))

/** Canonical, deduplicated copy of selected model stage inputs. */
export const normalizeClassifierModelInputs = (inputs: readonly ClassifierModelInput[]): ClassifierModelInput[] => {
  const selected = new Set<ClassifierModelInput>(inputs)

  return ClassifierModelInputs.filter(input => selected.has(input))
}

/** A new model stage always starts in `shadow` mode (ADR-0145) with the default agreement error rate. */
export const emptyClassifierModelStageDraft = (): ClassifierModelStageDraft => ({
  mode: 'shadow',
  inputs: [],
  agreementErrorRate: String(DefaultExperimentErrorRate)
})

export { ClassifierShadowSkippedNotice, ExperimentErrorRateHelp }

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
    ...(modelStage === undefined
      ? undefined
      : {
          modelStage: {
            mode: modelStage.mode,
            inputs: normalizeClassifierModelInputs(modelStage.inputs),
            agreementErrorRate: modelStage.agreementErrorRate === undefined ? '' : String(modelStage.agreementErrorRate)
          }
        })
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

  if (draft.modelStage !== undefined) {
    const validModes = new Set<string>(ClassifierModelModes)
    const validInputs = new Set<string>(ClassifierModelInputs)

    if (!validModes.has(draft.modelStage.mode)) {
      errors.modelStage = 'Choose either shadow or live mode.'
    } else if (draft.modelStage.inputs.length === 0) {
      errors.modelStage = 'Select at least one input for the model stage.'
    } else if (draft.modelStage.inputs.some(input => !validInputs.has(input))) {
      errors.modelStage = 'Model stage inputs must come from the closed input list.'
    } else if (draft.modelStage.mode === 'shadow') {
      const rawRate = draft.modelStage.agreementErrorRate
      const trimmedRate = RuntimeType.isString(rawRate) ? rawRate.trim() : ''
      const hasRate = RuntimeType.isNumber(rawRate) || trimmedRate.length > 0

      if (hasRate) {
        const parsedRate = RuntimeType.isNumber(rawRate) ? rawRate : Number(trimmedRate)

        if (!isValidExperimentErrorRate(parsedRate)) {
          errors.agreementErrorRate =
            'Agreement error rate must be a number strictly between 0 and 1 (cannot be 0 or 1).'
          errors.modelStage = errors.agreementErrorRate
        }
      }
    }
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
    const isShadow = draft.modelStage.mode === 'shadow'
    const rawRate = isShadow ? draft.modelStage.agreementErrorRate : undefined
    const trimmedRate = RuntimeType.isString(rawRate) ? rawRate.trim() : ''

    const parsedRate = RuntimeType.isNumber(rawRate)
      ? rawRate
      : trimmedRate.length > 0
        ? Number(trimmedRate)
        : undefined

    stages.push({
      kind: 'model',
      mode: draft.modelStage.mode,
      inputs: normalizeClassifierModelInputs(draft.modelStage.inputs),
      ...(isShadow && parsedRate !== undefined && isValidExperimentErrorRate(parsedRate)
        ? { agreementErrorRate: parsedRate }
        : undefined)
    })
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

export const classifierModelStageOf = (classifier: {
  readonly stages: readonly ClassifierStage[]
}): ClassifierModelStage | undefined =>
  classifier.stages.find((stage): stage is ClassifierModelStage => stage.kind === 'model')

export const formatClassifierModelSummary = (stage: ClassifierModelStage): string => {
  const rate = stage.agreementErrorRate === undefined ? '' : ` · errorRate ${stage.agreementErrorRate}`

  return `${stage.mode} · ${stage.inputs.join(', ')}${rate}`
}

export type ClassifierAgentCandidate = {
  readonly harness?: string | undefined
  readonly model?: string | undefined
  readonly effort?: AgentEffort | undefined
  readonly isFallback: boolean
}

export type ClassifierCandidateToollessStatus = {
  readonly candidate: ClassifierAgentCandidate
  readonly label: string
  readonly canRunToolless: boolean
  readonly runners: readonly RunnerModelsOfferer[]
  readonly reason?: 'no_toolless_runner' | 'model_not_offered' | undefined
}

export type ClassifierToollessEvaluation = {
  readonly candidates: readonly ClassifierCandidateToollessStatus[]
  readonly canRunToolless: boolean
  readonly eligibleRunners: readonly RunnerModelsOfferer[]
}

export const classifierAgentCandidates = (
  agent: ResolvedProgramAgent | undefined
): readonly ClassifierAgentCandidate[] => {
  if (agent === undefined) return []

  const primary: ClassifierAgentCandidate = {
    ...(agent.harness === undefined ? undefined : { harness: agent.harness }),
    ...(agent.model === undefined ? undefined : { model: agent.model }),
    ...(agent.effort === undefined ? undefined : { effort: agent.effort }),
    isFallback: false
  }

  const fallbacks: ClassifierAgentCandidate[] = (agent.fallbacks ?? []).map(fallback => ({
    ...(fallback.harness === undefined ? undefined : { harness: fallback.harness }),
    ...(fallback.model === undefined ? undefined : { model: fallback.model }),
    ...(fallback.effort === undefined ? undefined : { effort: fallback.effort }),
    isFallback: true
  }))

  return [primary, ...fallbacks]
}

export const formatClassifierCandidate = (candidate: ClassifierAgentCandidate): string =>
  [
    candidate.harness ?? 'default Harness',
    candidate.model ?? 'default model',
    ...(candidate.effort === undefined ? [] : [`${candidate.effort} effort`])
  ].join(' · ')

const sortOfferers = (offerers: Iterable<RunnerModelsOfferer>): RunnerModelsOfferer[] => {
  const byId = new Map<string, RunnerModelsOfferer>()

  for (const offerer of offerers) byId.set(offerer.runnerId, offerer)

  return [...byId.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.runnerId.localeCompare(right.runnerId)
  )
}

const matchingToollessRunnersForSummary = (
  summary: RunnerModelsList['harnesses'][number],
  model: string | undefined
): readonly RunnerModelsOfferer[] => {
  const toolless = summary.toollessRunners ?? []

  if (toolless.length === 0 || model === undefined) return toolless

  const modelOffering = summary.models.find(entry => entry.id === model)
  const modelRunnerIds = new Set((modelOffering?.runners ?? []).map(runner => runner.runnerId))
  const unknownRunnerIds = new Set(summary.unknownOn.map(runner => runner.runnerId))

  return toolless.filter(runner => modelRunnerIds.has(runner.runnerId) || unknownRunnerIds.has(runner.runnerId))
}

/** Evaluates which counted Runners from `runners.models` can run each resolved `classifier` Agent candidate toolless. */
export const evaluateClassifierToollessSupport = (
  agent: ResolvedProgramAgent | undefined,
  modelsList: RunnerModelsList | undefined
): ClassifierToollessEvaluation => {
  const candidates = classifierAgentCandidates(agent)
  const allEligible = new Map<string, RunnerModelsOfferer>()

  const statuses: ClassifierCandidateToollessStatus[] = candidates.map(candidate => {
    const label = formatClassifierCandidate(candidate)

    if (modelsList === undefined) {
      return { candidate, label, canRunToolless: false, runners: [], reason: 'no_toolless_runner' }
    }

    if (candidate.harness !== undefined) {
      const summary = modelsList.harnesses.find(entry => entry.harness === candidate.harness)
      const toolless = summary?.toollessRunners ?? []

      if (summary === undefined || toolless.length === 0) {
        return { candidate, label, canRunToolless: false, runners: [], reason: 'no_toolless_runner' }
      }

      const matching = sortOfferers(matchingToollessRunnersForSummary(summary, candidate.model))

      if (matching.length === 0) {
        return { candidate, label, canRunToolless: false, runners: [], reason: 'model_not_offered' }
      }

      for (const runner of matching) allEligible.set(runner.runnerId, runner)

      return { candidate, label, canRunToolless: true, runners: matching }
    }

    const toollessAny = modelsList.harnesses.flatMap(entry => entry.toollessRunners ?? [])

    if (toollessAny.length === 0) {
      return { candidate, label, canRunToolless: false, runners: [], reason: 'no_toolless_runner' }
    }

    const matching = sortOfferers(
      modelsList.harnesses.flatMap(entry => matchingToollessRunnersForSummary(entry, candidate.model))
    )

    if (matching.length === 0) {
      return { candidate, label, canRunToolless: false, runners: [], reason: 'model_not_offered' }
    }

    for (const runner of matching) allEligible.set(runner.runnerId, runner)

    return { candidate, label, canRunToolless: true, runners: matching }
  })

  return {
    candidates: statuses,
    canRunToolless: statuses.some(status => status.canRunToolless),
    eligibleRunners: sortOfferers(allEligible.values())
  }
}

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
