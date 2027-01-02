import type {
  AgentRuleSet,
  AgentRuleSetInput,
  Experiment,
  ExperimentArm,
  ExperimentArmInput,
  ExperimentArmSet,
  ExperimentCreate,
  ExperimentDesign,
  ExperimentGuardrail,
  ExperimentMatch,
  ExperimentMeasure,
  ExperimentMeasureVerdict,
  ExperimentQualityMeasure,
  ExperimentRevision,
  ExperimentShares,
  ExperimentStatus,
  ExperimentUnit,
  ExperimentUpdate,
  ExperimentVerdictDecision,
  ExperimentVerdictExcludedCounts,
  ExperimentVerdictInterval,
  ExperimentVeto,
  FactCatalogue,
  ReplaySample,
  SignalName
} from '@kitman/core'
import {
  antigravityRejectsEffort,
  DefaultExperimentErrorRate,
  experimentCurrentShares,
  experimentGuardrailSignalKind,
  experimentPerIntervalErrorRate,
  ExperimentQualityMeasures,
  ExperimentUnits,
  isClassifierArmSet,
  isSimilarArmSet,
  isValidExperimentErrorRate,
  PlatformFactCatalogue,
  SignalNames,
  validateExperimentCanarySteps,
  validateExperimentGuardrail,
  validateExperimentGuardrails,
  validateExperimentMeasureForDesign,
  validateExperimentShares,
  validateReplayExperimentSample
} from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createRuleDraftKey,
  formatRuleMatchSummary,
  formatRuleSetFacts,
  NoRuleEffortOption,
  parseCommaList,
  type RuleCandidateDraft,
  type RuleEffortChoice,
  type RuleInstructionDraft
} from './agent-rules'
import { signalLabel } from './agent-signals'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import { BrowserRequestError } from './browser-request'
import {
  draftToPredicate,
  emptyPredicateDraft,
  predicateToDraft,
  validatePredicateDraft,
  type PredicateDraft
} from './fact-predicates'

export const experimentFormDesigns = [
  'replay',
  'paired',
  'shadow',
  'split',
  'canary'
] as const satisfies readonly ExperimentDesign[]

export const experimentDesignOptions: readonly {
  readonly value: (typeof experimentFormDesigns)[number]
  readonly label: string
  readonly description: string
}[] = [
  {
    value: 'replay',
    label: 'Replay',
    description: 'Re-runs a fixed historical sample of completed Steps across every arm.'
  },
  {
    value: 'paired',
    label: 'Paired',
    description: 'Runs challenger arms alongside matching live Steps on the same commit.'
  },
  {
    value: 'shadow',
    label: 'Shadow',
    description: 'Records side-attempt outcomes without changing the live Step.'
  },
  {
    value: 'split',
    label: 'Split',
    description: 'Divides live Steps between arms by fixed integer percentage shares summing to 100.'
  },
  {
    value: 'canary',
    label: 'Canary',
    description: 'Shifts live Steps to one challenger arm in strictly increasing percentage steps.'
  }
]

export const isTrafficSplitDesign = (design: ExperimentDesign): design is 'split' | 'canary' =>
  design === 'split' || design === 'canary'

export const experimentGuardrailSignalOptions: readonly {
  readonly value: SignalName
  readonly label: string
  readonly kind: 'boolean' | 'numeric'
  readonly marginRangeLabel: string
}[] = SignalNames.flatMap(value => {
  const kind = experimentGuardrailSignalKind(value)

  if (kind === undefined) return []

  return [
    {
      value,
      label: signalLabel(value),
      kind,
      marginRangeLabel: kind === 'boolean' ? '[0, 1)' : '[0, 0.5)'
    }
  ]
})

export const guardrailMarginRangeLabel = (signal: string): string => {
  const kind = experimentGuardrailSignalKind(signal)

  return kind === 'boolean' ? '[0, 1)' : '[0, 0.5)'
}

export const guardrailMarginPlaceholder = (signal: string): string => {
  const kind = experimentGuardrailSignalKind(signal)

  return kind === 'boolean' ? '0.05' : '0.1'
}

const unitLabels: Readonly<Record<ExperimentUnit, string>> = {
  step: 'Step',
  run: 'Run',
  task: 'Task',
  person: 'Person'
}

export const experimentUnitOptions: readonly { readonly value: ExperimentUnit; readonly label: string }[] =
  ExperimentUnits.map(value => ({ value, label: unitLabels[value] }))

export const experimentSignalOptions: readonly { readonly value: SignalName; readonly label: string }[] =
  SignalNames.map(value => ({
    value,
    label: signalLabel(value)
  }))

export const experimentQualityMeasureOptions: readonly {
  readonly value: '' | ExperimentQualityMeasure
  readonly label: string
}[] = [
  { value: '', label: 'None' },
  ...ExperimentQualityMeasures.map(value => ({
    value,
    label: value === 'finding_fates' ? 'Finding fates (quality)' : value
  }))
]

export type ExperimentArmDraft = {
  readonly key: string
  name: string
  share: string | number
  candidates: RuleCandidateDraft[]
  effort: RuleEffortChoice
  skillsAddText: string
  skillsRemoveText: string
  instructions: RuleInstructionDraft[]
}

export type ExperimentGuardrailDraft = {
  readonly key: string
  signal: string
  margin: string | number
}

export type ExperimentSampleDraft = {
  since: string
  until: string
  limit: string | number
}

export type ExperimentMatchDraft = {
  agentsText: string
  exact: boolean
  role: string
  loop: string
  facts: PredicateDraft
}

export type ExperimentDraft = {
  name: string
  match: ExperimentMatchDraft
  design: ExperimentDesign
  unit: ExperimentUnit
  signals: SignalName[]
  quality: '' | ExperimentQualityMeasure
  sample: ExperimentSampleDraft
  stepsText: string
  guardrails: ExperimentGuardrailDraft[]
  errorRate: string | number
  baseline: string
  arms: ExperimentArmDraft[]
}

export type ExperimentFieldErrors = {
  name?: string
  match?: string
  facts?: string
  measure?: string
  sample?: string
  shares?: string
  steps?: string
  guardrails?: string
  guardrailErrors?: Record<string, string>
  errorRate?: string
  baseline?: string
  arms?: string
  armErrors?: Record<string, string>
}

const instructionSectionPattern = /^## \S[^\r\n]*$/u

export const emptyExperimentArmDraft = (name = '', share: string | number = ''): ExperimentArmDraft => ({
  key: createRuleDraftKey('arm'),
  name,
  share,
  candidates: [],
  effort: NoRuleEffortOption,
  skillsAddText: '',
  skillsRemoveText: '',
  instructions: []
})

export const emptyExperimentGuardrailDraft = (
  signal: string = experimentGuardrailSignalOptions[0]?.value ?? 'served',
  margin: string | number = ''
): ExperimentGuardrailDraft => ({
  key: createRuleDraftKey('gr'),
  signal,
  margin
})

export const emptyExperimentDraft = (): ExperimentDraft => ({
  name: '',
  match: {
    agentsText: '',
    exact: false,
    role: '',
    loop: '',
    facts: emptyPredicateDraft()
  },
  design: 'replay',
  unit: 'step',
  signals: ['latency.ms'],
  quality: '',
  sample: {
    since: '',
    until: '',
    limit: '20'
  },
  stepsText: '',
  guardrails: [],
  errorRate: String(DefaultExperimentErrorRate),
  baseline: 'control',
  arms: [emptyExperimentArmDraft('control'), emptyExperimentArmDraft('challenger')]
})

const armDraftFromExperimentArm = (arm: ExperimentArm, share?: number): ExperimentArmDraft => {
  if (isClassifierArmSet(arm.set) || isSimilarArmSet(arm.set)) {
    return emptyExperimentArmDraft(arm.name, share === undefined ? '' : String(share))
  }

  const ruleSet: AgentRuleSet = arm.set

  const candidates: RuleCandidateDraft[] = (ruleSet.candidates ?? []).map(entry =>
    RuntimeType.isString(entry)
      ? { key: createRuleDraftKey('cand'), kind: 'profile' as const, profileName: entry }
      : {
          key: createRuleDraftKey('cand'),
          kind: 'choice' as const,
          harness: entry.harness,
          model: entry.model ?? '',
          effort: entry.effort ?? NoRuleEffortOption
        }
  )

  const instructions: RuleInstructionDraft[] = (ruleSet.instructions ?? []).map(patch => ({
    key: createRuleDraftKey('instr'),
    section: patch.section,
    mode: patch.mode,
    text: patch.text
  }))

  return {
    key: createRuleDraftKey('arm'),
    name: arm.name,
    share: share === undefined ? '' : String(share),
    candidates,
    effort: ruleSet.effort ?? NoRuleEffortOption,
    skillsAddText: (ruleSet.skills?.add ?? []).join(', '),
    skillsRemoveText: (ruleSet.skills?.remove ?? []).join(', '),
    instructions
  }
}

export const draftHasNonRuleArms = (experiment: Experiment): boolean =>
  experiment.arms.some(arm => isClassifierArmSet(arm.set) || isSimilarArmSet(arm.set))

export const draftFromExperiment = (experiment: Experiment): ExperimentDraft => {
  const agents =
    experiment.match.agent === undefined
      ? []
      : Array.isArray(experiment.match.agent)
        ? experiment.match.agent
        : [experiment.match.agent]

  const knownSignals = new Set<string>(SignalNames)
  const signals = experiment.measure.signals.filter((name): name is SignalName => knownSignals.has(name))

  return {
    name: experiment.name,
    match: {
      agentsText: agents.join(', '),
      exact: experiment.match.exact === true,
      role: experiment.match.role ?? '',
      loop: experiment.match.loop ?? '',
      facts: predicateToDraft(experiment.match.facts)
    },
    design: experiment.design,
    unit: experiment.unit,
    signals,
    quality: experiment.measure.quality ?? '',
    sample: {
      since: experiment.sample?.since ?? '',
      until: experiment.sample?.until ?? '',
      limit: experiment.sample ? String(experiment.sample.limit) : ''
    },
    stepsText: experiment.steps ? experiment.steps.join(', ') : '',
    guardrails: (experiment.guardrails ?? []).map(entry =>
      emptyExperimentGuardrailDraft(entry.signal, String(entry.margin))
    ),
    errorRate: String(experiment.errorRate),
    baseline: experiment.baseline,
    arms: experiment.arms.map(arm => armDraftFromExperimentArm(arm, experiment.shares?.[arm.name]))
  }
}

/** Parses an error rate string into a finite number strictly between 0 and 1, or `undefined`. */
export const parseExperimentErrorRate = (raw: string | number | undefined): number | undefined => {
  if (raw === undefined) return undefined

  if (RuntimeType.isNumber(raw)) return isValidExperimentErrorRate(raw) ? raw : undefined

  const trimmed = raw.trim()

  if (trimmed.length === 0) return undefined

  const parsed = Number(trimmed)

  return isValidExperimentErrorRate(parsed) ? parsed : undefined
}

/** Number of measures (`m`) currently configured on an Experiment draft. */
export const experimentDraftMeasureCount = (draft: Pick<ExperimentDraft, 'signals' | 'quality'>): number =>
  draft.signals.length + (draft.quality === '' ? 0 : 1)

/** Number of challenger arms (`k = max(0, arms.length - 1)`) currently on an Experiment draft. */
export const experimentDraftChallengerCount = (draft: Pick<ExperimentDraft, 'arms'>): number =>
  Math.max(0, draft.arms.length - 1)

/** Live Bonferroni per-interval error rate `errorRate / (m * k)` for the draft, or `null`. */
export const experimentDraftPerIntervalErrorRate = (draft: ExperimentDraft): number | null => {
  const errorRate = parseExperimentErrorRate(draft.errorRate)

  if (errorRate === undefined) return null

  return experimentPerIntervalErrorRate({
    errorRate,
    measure: {
      signals: draft.signals,
      ...(draft.quality === '' ? undefined : { quality: draft.quality })
    },
    arms: draft.arms
  })
}

/** Formats a fractional error rate as percentage and decimal, e.g. `5% (0.05)`. */
export const formatErrorRateDisplay = (rate: number): string => {
  const percent = Number((rate * 100).toPrecision(6))
  const decimal = Number(rate.toPrecision(6))

  return `${percent}% (${decimal})`
}

export const formatPerIntervalDisplay = (rate: number | null): string =>
  rate === null ? 'n/a' : formatErrorRateDisplay(rate)

/** Normalizes a date/time input (ISO or `YYYY-MM-DDTHH:mm`) to an ISO-8601 timestamp string. */
export const normalizeTimestampInput = (raw: string): string | undefined => {
  const trimmed = raw.trim()

  if (trimmed.length === 0) return undefined

  const parsedMs = Date.parse(trimmed)

  if (!Number.isFinite(parsedMs)) return undefined

  return new Date(parsedMs).toISOString()
}

const parseSampleLimit = (raw: string | number): number => {
  if (RuntimeType.isNumber(raw)) return Number.isInteger(raw) ? raw : Number.NaN

  const trimmed = raw.trim()

  return trimmed.length > 0 && /^\d+$/u.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN
}

const parsePositiveInteger = (raw: string | number | undefined): number | undefined => {
  if (raw === undefined) return undefined

  if (RuntimeType.isNumber(raw)) return Number.isInteger(raw) && raw >= 1 ? raw : undefined

  const trimmed = raw.trim()

  if (trimmed.length === 0 || !/^\d+$/u.test(trimmed)) return undefined

  const parsed = Number.parseInt(trimmed, 10)

  return parsed >= 1 ? parsed : undefined
}

const parseGuardrailMargin = (raw: string | number | undefined): number | undefined => {
  if (raw === undefined) return undefined

  if (RuntimeType.isNumber(raw)) return Number.isFinite(raw) ? raw : undefined

  const trimmed = raw.trim()

  if (trimmed.length === 0) return undefined

  const parsed = Number(trimmed)

  return Number.isFinite(parsed) ? parsed : undefined
}

export type CanaryStepsParseResult =
  | { readonly steps: readonly number[]; readonly error?: undefined }
  | { readonly steps?: undefined; readonly error: string }

export const parseCanaryStepsInput = (raw: string): CanaryStepsParseResult => {
  const parts = raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)

  if (parts.length === 0) {
    return { error: 'Enter one or more comma-separated integer percent steps in [1, 100].' }
  }

  const steps: number[] = []

  for (const part of parts) {
    if (!/^\d+$/u.test(part)) {
      return { error: `Canary step "${part}" must be an integer percent in [1, 100].` }
    }

    steps.push(Number.parseInt(part, 10))
  }

  return { steps }
}

const buildShares = (draft: ExperimentDraft): ExperimentShares | undefined => {
  if (draft.design !== 'split') return undefined

  const shares: Record<string, number> = {}

  for (const arm of draft.arms) {
    const name = arm.name.trim()
    const value = parsePositiveInteger(arm.share)

    if (name.length === 0 || value === undefined) return undefined

    shares[name] = value
  }

  return shares
}

const buildCanarySteps = (draft: ExperimentDraft): number[] | undefined => {
  if (draft.design !== 'canary') return undefined

  const parsed = parseCanaryStepsInput(draft.stepsText)

  if (!parsed.steps) return undefined

  return [...parsed.steps]
}

const buildGuardrails = (draft: ExperimentDraft): ExperimentGuardrail[] | undefined => {
  if (!isTrafficSplitDesign(draft.design) || draft.guardrails.length === 0) return undefined

  const entries: ExperimentGuardrail[] = []

  for (const row of draft.guardrails) {
    const signal = row.signal.trim()
    const margin = parseGuardrailMargin(row.margin)

    if (signal.length === 0 || margin === undefined) return undefined

    entries.push({ signal, margin })
  }

  return entries
}

export const experimentDraftShareTotal = (draft: Pick<ExperimentDraft, 'arms'>): number | null => {
  let total = 0

  for (const arm of draft.arms) {
    const value = parsePositiveInteger(arm.share)

    if (value === undefined) return null

    total += value
  }

  return total
}

const buildSample = (sample: ExperimentSampleDraft): ReplaySample | undefined => {
  const since = normalizeTimestampInput(sample.since)
  const until = normalizeTimestampInput(sample.until)
  const limit = parseSampleLimit(sample.limit)

  if (since === undefined || !Number.isInteger(limit) || limit < 1) return undefined

  return {
    since,
    ...(until === undefined ? undefined : { until }),
    limit
  }
}

export const validateExperimentDraft = (
  draft: ExperimentDraft,
  options: {
    readonly catalogue?: FactCatalogue
    readonly tagOptions?: ReadonlyMap<string, readonly string[]>
    readonly classifiersUnavailable?: boolean
  } = {}
): ExperimentFieldErrors => {
  const errors: ExperimentFieldErrors = {}
  const name = draft.name.trim()

  if (name.length === 0) errors.name = 'Enter an Experiment name.'
  else if (name.length > 160) errors.name = 'Name must be 160 characters or fewer.'

  const agents = parseCommaList(draft.match.agentsText)

  if (agents.some(item => item.length > 120)) errors.match = 'Each Agent id must be 120 characters or fewer.'
  else if (draft.match.role.trim().length > 120) errors.match = 'Role must be 120 characters or fewer.'
  else if (draft.match.loop.trim().length > 120) errors.match = 'Loop must be 120 characters or fewer.'

  const factsError = validatePredicateDraft(draft.match.facts, options.catalogue ?? PlatformFactCatalogue, {
    required: false,
    ...(options.tagOptions === undefined ? undefined : { tagOptions: options.tagOptions }),
    ...(options.classifiersUnavailable === undefined
      ? undefined
      : { classifiersUnavailable: options.classifiersUnavailable })
  })

  if (factsError !== undefined) errors.facts = factsError

  if (experimentDraftMeasureCount(draft) === 0) {
    errors.measure = 'Choose at least one signal or quality measure.'
  } else {
    const measureDesignError = validateExperimentMeasureForDesign(draft.design, buildMeasure(draft))

    if (measureDesignError !== undefined) errors.measure = measureDesignError
  }

  const parsedErrorRate = parseExperimentErrorRate(draft.errorRate)

  if (parsedErrorRate === undefined) {
    errors.errorRate = 'Error rate must be a number strictly between 0 and 1 (cannot be 0 or 1).'
  }

  if (draft.design === 'replay') {
    const since = normalizeTimestampInput(draft.sample.since)
    const untilRaw = draft.sample.until.trim()
    const until = untilRaw.length === 0 ? undefined : normalizeTimestampInput(untilRaw)
    const limit = parseSampleLimit(draft.sample.limit)

    if (since === undefined) {
      errors.sample = 'Enter a valid start timestamp for the replay sample.'
    } else if (untilRaw.length > 0 && until === undefined) {
      errors.sample = 'Enter a valid end timestamp for the replay sample.'
    } else if (!Number.isInteger(limit) || limit < 1) {
      errors.sample = 'Enter a replay sample limit of at least 1.'
    } else {
      const sampleError = validateReplayExperimentSample('replay', {
        since,
        ...(until === undefined ? undefined : { until }),
        limit
      })

      if (sampleError !== undefined) errors.sample = sampleError
    }
  }

  const armErrors: Record<string, string> = {}

  if (draft.arms.length < 2) {
    errors.arms = 'An Experiment requires at least 2 arms.'
  }

  const seenArmNames = new Set<string>()

  for (const arm of draft.arms) {
    const armName = arm.name.trim()

    if (armName.length === 0) {
      armErrors[arm.key] = 'Enter a name for this arm.'
      continue
    }

    if (armName.length > 80) {
      armErrors[arm.key] = 'Arm name must be 80 characters or fewer.'
      continue
    }

    if (seenArmNames.has(armName)) {
      armErrors[arm.key] = `Duplicate arm name "${armName}".`
      continue
    }

    seenArmNames.add(armName)

    for (const candidate of arm.candidates) {
      if (candidate.kind === 'profile') {
        if (candidate.profileName.trim().length === 0) {
          armErrors[arm.key] = 'Choose a Model Profile for every profile candidate.'
          break
        }
      } else if (candidate.model.trim().length > 200) {
        armErrors[arm.key] = 'Model id must be 200 characters or fewer.'
        break
      }
    }

    if (armErrors[arm.key]) continue

    const skillNames = [...parseCommaList(arm.skillsAddText), ...parseCommaList(arm.skillsRemoveText)]

    if (skillNames.some(skill => skill.length > 128)) {
      armErrors[arm.key] = 'Each skill name must be 128 characters or fewer.'
      continue
    }

    for (const patch of arm.instructions) {
      const section = patch.section.trim()

      if (!instructionSectionPattern.test(section)) {
        armErrors[arm.key] = 'Each instruction section must start with "## " followed by a heading.'
        break
      }

      if (section.length > 200) {
        armErrors[arm.key] = 'Each instruction section must be 200 characters or fewer.'
        break
      }

      if (patch.text.length > 20_000) {
        armErrors[arm.key] = 'Each instruction patch must be 20,000 characters or fewer.'
        break
      }
    }
  }

  if (Object.keys(armErrors).length > 0) {
    errors.armErrors = armErrors
    errors.arms = errors.arms ?? 'Fix the highlighted arms before saving.'
  }

  const baseline = draft.baseline.trim()

  if (!seenArmNames.has(baseline)) {
    errors.baseline = 'Choose a baseline matching one of the arms.'
  }

  if (draft.design === 'split') {
    const shares: Record<string, number> = {}
    let missingShare = false

    for (const arm of draft.arms) {
      const armName = arm.name.trim()
      const value = parsePositiveInteger(arm.share)

      if (value === undefined) {
        errors.shares = `Enter an integer percent >= 1 for arm "${armName || '(unnamed arm)'}".`
        missingShare = true
        break
      }

      if (armName.length > 0) shares[armName] = value
    }

    if (!missingShare && !errors.arms) {
      const shareError = validateExperimentShares('split', buildArms(draft), shares, true)

      if (shareError !== undefined) errors.shares = shareError
    }
  }

  if (draft.design === 'canary') {
    if (draft.arms.length !== 2) {
      errors.steps = `Canary Experiments require exactly 2 arms (got ${draft.arms.length}).`
    } else {
      const parsedSteps = parseCanaryStepsInput(draft.stepsText)

      if (parsedSteps.error !== undefined) {
        errors.steps = parsedSteps.error
      } else {
        const stepError = validateExperimentCanarySteps('canary', buildArms(draft), parsedSteps.steps, true)

        if (stepError !== undefined) errors.steps = stepError
      }
    }
  }

  if (isTrafficSplitDesign(draft.design)) {
    const guardrailErrors: Record<string, string> = {}

    if (draft.guardrails.length === 0) {
      errors.guardrails = 'Add at least one guardrail with a signal and margin.'
    } else {
      const seenSignals = new Set<string>()
      const parsedGuardrails: { readonly signal: string; readonly margin?: number | undefined }[] = []

      for (const row of draft.guardrails) {
        const signal = row.signal.trim()
        const margin = parseGuardrailMargin(row.margin)

        if (signal.length === 0) {
          guardrailErrors[row.key] = 'Choose a guardrail Signal.'
          continue
        }

        if (seenSignals.has(signal)) {
          guardrailErrors[row.key] = `Duplicate guardrail signal "${signal}".`
          continue
        }

        seenSignals.add(signal)

        const entryError =
          margin === undefined
            ? `Guardrail "${signal}" requires a margin in ${guardrailMarginRangeLabel(signal)}.`
            : validateExperimentGuardrail({ signal, margin })

        if (entryError !== undefined) {
          guardrailErrors[row.key] = entryError
          continue
        }

        parsedGuardrails.push({ signal, margin })
      }

      if (Object.keys(guardrailErrors).length > 0) {
        errors.guardrailErrors = guardrailErrors
        errors.guardrails = 'Fix the highlighted guardrails before saving.'
      } else {
        const guardrailsError = validateExperimentGuardrails(draft.design, buildArms(draft), parsedGuardrails, true)

        if (guardrailsError !== undefined) errors.guardrails = guardrailsError
      }
    }
  }

  return errors
}

const buildMatch = (
  draft: ExperimentDraft,
  catalogue: FactCatalogue = PlatformFactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>
): ExperimentMatch => {
  const agents = parseCommaList(draft.match.agentsText)
  const role = draft.match.role.trim()
  const loop = draft.match.loop.trim()
  const facts = draftToPredicate(draft.match.facts, catalogue, tagOptions)

  return {
    ...(agents.length === 0 ? undefined : { agent: agents.length === 1 ? agents[0] : agents }),
    ...(draft.match.exact && agents.length > 0 ? { exact: true } : undefined),
    ...(role.length === 0 ? undefined : { role }),
    ...(loop.length === 0 ? undefined : { loop }),
    ...(facts === undefined ? undefined : { facts })
  }
}

const buildArmSet = (arm: ExperimentArmDraft): AgentRuleSetInput => {
  const candidates =
    arm.candidates.length === 0
      ? undefined
      : arm.candidates.map(candidate => {
          if (candidate.kind === 'profile') return candidate.profileName.trim()

          const model = candidate.model.trim()
          const rejectsEffort = antigravityRejectsEffort(candidate.harness, model || undefined)

          return {
            harness: candidate.harness,
            ...(model.length === 0 ? undefined : { model }),
            ...(candidate.effort === NoRuleEffortOption || rejectsEffort ? undefined : { effort: candidate.effort })
          }
        })

  const add = parseCommaList(arm.skillsAddText)
  const remove = parseCommaList(arm.skillsRemoveText)

  const skills =
    add.length === 0 && remove.length === 0
      ? undefined
      : {
          ...(add.length === 0 ? undefined : { add }),
          ...(remove.length === 0 ? undefined : { remove })
        }

  const instructions =
    arm.instructions.length === 0
      ? undefined
      : arm.instructions.map(patch => ({
          section: patch.section.trim(),
          mode: patch.mode,
          text: patch.text
        }))

  return {
    ...(candidates === undefined ? undefined : { candidates }),
    ...(arm.effort === NoRuleEffortOption ? undefined : { effort: arm.effort }),
    ...(skills === undefined ? undefined : { skills }),
    ...(instructions === undefined ? undefined : { instructions })
  }
}

const buildArms = (draft: ExperimentDraft): ExperimentArmInput[] =>
  draft.arms.map(arm => ({
    name: arm.name.trim(),
    set: buildArmSet(arm)
  }))

const buildMeasure = (draft: ExperimentDraft): ExperimentMeasure => ({
  signals: [...draft.signals],
  ...(draft.quality === '' ? undefined : { quality: draft.quality })
})

export const toExperimentCreatePayload = (
  draft: ExperimentDraft,
  teamId?: string,
  options: { readonly catalogue?: FactCatalogue; readonly tagOptions?: ReadonlyMap<string, readonly string[]> } = {}
): ExperimentCreate => {
  const sample = draft.design === 'replay' ? buildSample(draft.sample) : undefined
  const shares = draft.design === 'split' ? buildShares(draft) : undefined
  const steps = draft.design === 'canary' ? buildCanarySteps(draft) : undefined
  const guardrails = isTrafficSplitDesign(draft.design) ? buildGuardrails(draft) : undefined
  const errorRate = parseExperimentErrorRate(draft.errorRate) ?? DefaultExperimentErrorRate

  return {
    ...(teamId ? { teamId } : undefined),
    name: draft.name.trim(),
    match: buildMatch(draft, options.catalogue, options.tagOptions),
    arms: buildArms(draft),
    baseline: draft.baseline.trim(),
    design: draft.design,
    ...(shares === undefined ? undefined : { shares }),
    ...(steps === undefined ? undefined : { steps }),
    ...(guardrails === undefined ? undefined : { guardrails }),
    ...(sample === undefined ? undefined : { sample }),
    unit: draft.unit,
    measure: buildMeasure(draft),
    errorRate,
    stop: 'auto'
  }
}

export const toExperimentUpdatePayload = (
  draft: ExperimentDraft,
  teamId?: string,
  options: { readonly catalogue?: FactCatalogue; readonly tagOptions?: ReadonlyMap<string, readonly string[]> } = {}
): ExperimentUpdate => {
  const sample = draft.design === 'replay' ? (buildSample(draft.sample) ?? null) : null
  const shares = draft.design === 'split' ? (buildShares(draft) ?? null) : null
  const steps = draft.design === 'canary' ? (buildCanarySteps(draft) ?? null) : null
  const guardrails = isTrafficSplitDesign(draft.design) ? (buildGuardrails(draft) ?? null) : null
  const errorRate = parseExperimentErrorRate(draft.errorRate)

  return {
    ...(teamId ? { teamId } : undefined),
    name: draft.name.trim(),
    match: buildMatch(draft, options.catalogue, options.tagOptions),
    arms: buildArms(draft),
    baseline: draft.baseline.trim(),
    design: draft.design,
    shares,
    steps,
    guardrails,
    sample,
    unit: draft.unit,
    measure: buildMeasure(draft),
    ...(errorRate === undefined ? undefined : { errorRate }),
    stop: 'auto'
  }
}

export const experimentStatusColor = (status: ExperimentStatus): 'neutral' | 'info' | 'warning' | 'success' => {
  if (status === 'running') return 'info'

  if (status === 'concluded') return 'success'

  if (status === 'stopped') return 'warning'

  return 'neutral'
}

export const experimentRevisionActionColor = (
  action: ExperimentRevision['action']
): 'success' | 'neutral' | 'error' | 'info' | 'warning' => {
  if (action === 'created') return 'success'

  if (action === 'started') return 'info'

  if (action === 'advanced') return 'info'

  if (action === 'vetoed') return 'error'

  if (action === 'concluded') return 'success'

  if (action === 'stopped') return 'warning'

  if (action === 'deleted') return 'error'

  return 'neutral'
}

export const canaryCurrentStepIndex = (
  experiment: Pick<Experiment, 'design' | 'steps' | 'currentStepIndex'>
): number => {
  if (experiment.design !== 'canary' || !experiment.steps || experiment.steps.length === 0) return 0

  return Math.min(Math.max(0, experiment.currentStepIndex ?? 0), experiment.steps.length - 1)
}

export const isCanaryAtLastStep = (experiment: Pick<Experiment, 'design' | 'steps' | 'currentStepIndex'>): boolean => {
  if (experiment.design !== 'canary' || !experiment.steps || experiment.steps.length === 0) return true

  return canaryCurrentStepIndex(experiment) >= experiment.steps.length - 1
}

export const formatExperimentSharesSummary = (
  experiment: Pick<Experiment, 'design' | 'arms' | 'baseline' | 'shares' | 'steps' | 'currentStepIndex'>
): string | undefined => {
  const shares = experimentCurrentShares(experiment)

  if (!shares) return undefined

  return experiment.arms
    .filter(arm => shares[arm.name] !== undefined)
    .map(arm => `${arm.name} ${shares[arm.name]}%`)
    .join(' / ')
}

export const formatExperimentTrafficSummary = (
  experiment: Pick<Experiment, 'design' | 'arms' | 'baseline' | 'shares' | 'steps' | 'currentStepIndex'>
): string | undefined => {
  const sharesText = formatExperimentSharesSummary(experiment)

  if (!sharesText) return undefined

  if (experiment.design === 'canary' && experiment.steps && experiment.steps.length > 0) {
    const index = canaryCurrentStepIndex(experiment)
    const percent = experiment.steps[index]

    return `Step ${index + 1}/${experiment.steps.length} (${percent}%) · ${sharesText}`
  }

  return sharesText
}

export const formatExperimentVetoSummary = (veto: ExperimentVeto): string =>
  `${veto.signal} (margin ${veto.margin}) · ${veto.challenger} vs ${veto.baseline} · interval ${formatVerdictInterval(veto.interval)} · n=${veto.nPairs}`

export const formatExperimentMatchSummary = (match: ExperimentMatch): string => {
  const base = formatRuleMatchSummary(match)

  return match.exact === true ? `${base} (exact)` : base
}

export const formatExperimentArmSetFacts = (
  set: ExperimentArmSet
): readonly { readonly label: string; readonly value: string }[] => {
  if (isClassifierArmSet(set)) {
    const facts: { readonly label: string; readonly value: string }[] = []

    if (set.classifierRevision !== undefined) {
      facts.push({ label: 'Classifier revision', value: `r${set.classifierRevision}` })
    }

    if (set.neighbourExamples !== undefined) {
      facts.push({ label: 'Neighbour examples', value: set.neighbourExamples })
    }

    return facts
  }

  if (isSimilarArmSet(set)) {
    return [{ label: 'Similar mode', value: set.mode }]
  }

  return formatRuleSetFacts(set)
}

export const formatMeasureLabel = (measure: string): string => {
  if (measure === 'finding_fates') return 'Finding fates (quality)'

  if (measure === 'holds.hit') return 'holds.hit (quota)'

  return measure
}

export type VerdictBadgeMeta = {
  readonly label: string
  readonly color: 'success' | 'info' | 'error' | 'neutral'
}

export const verdictBadgeMeta = (decision: ExperimentVerdictDecision): VerdictBadgeMeta => {
  if (decision === 'better') return { label: 'Better', color: 'success' }

  if (decision === 'not_worse') return { label: 'Not worse', color: 'info' }

  if (decision === 'worse') return { label: 'Worse', color: 'error' }

  return { label: 'No difference shown yet', color: 'neutral' }
}

export const formatVerdictInterval = (interval: ExperimentVerdictInterval): string =>
  `[${interval.low.toFixed(4)}, ${interval.high.toFixed(4)}]`

export const formatExcludedCounts = (excluded: ExperimentVerdictExcludedCounts): string =>
  `${excluded.total} (incomplete=${excluded.incomplete}, arm_unavailable=${excluded.armUnavailable}, skipped=${excluded.skipped}, missing=${excluded.missingData})`

export const formatMeasureFloor = (entry: ExperimentMeasureVerdict): string =>
  entry.floor === undefined ? '—' : `${entry.floor.floor.toFixed(4)} (aaErrorRate ${entry.floor.errorRate})`

export const sortExperimentRevisionsNewestFirst = (
  revisions: readonly ExperimentRevision[]
): readonly ExperimentRevision[] => [...revisions].toSorted((a, b) => b.revision - a.revision)

export const experimentErrorMessage = <Failure>(error: Failure, fallback: string): string => {
  if (error instanceof BrowserRequestError && error.message.trim().length > 0) return error.message

  if (error instanceof Error && error.message.trim().length > 0) return error.message

  return fallback
}

const errorCodeOf = <Failure>(error: Failure): string | undefined => {
  if (!(error instanceof BrowserRequestError)) return undefined

  const cause = error.cause

  if (cause instanceof KitmanClientError && RuntimeType.isString(cause.code)) return cause.code

  if (!RuntimeType.isObject(cause) || cause === null) return undefined

  for (const container of [RuntimeType.jsonProperty(cause, 'data'), RuntimeType.jsonProperty(cause, 'value')]) {
    const body =
      RuntimeType.isObject(container) && container !== null ? RuntimeType.jsonProperty(container, 'error') : undefined

    const code = RuntimeType.isObject(body) && body !== null ? RuntimeType.jsonProperty(body, 'code') : undefined

    if (RuntimeType.isString(code)) return code
  }

  return undefined
}

/** True when the API rejected starting a quality A/B Experiment because no A/A has concluded yet. */
export const isExperimentAARequiredError = <Failure>(error: Failure): boolean => {
  if (errorCodeOf(error) === 'experiment_aa_required') return true

  const message = experimentErrorMessage(error, '').toLowerCase()

  return message.includes('until an a/a experiment') || message.includes('experiment_aa_required')
}

export const proposalQueuePath = '/knowledge?tab=proposals'
