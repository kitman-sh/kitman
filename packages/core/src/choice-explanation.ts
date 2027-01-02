import * as Schema from 'effect/Schema'
import { ChoiceRecord, type ChoiceRecordClassifierReason, type ChoiceSource } from './choice-record'
import { factPredicateNames, factPredicateWords, isWorkPathFact, type FactPredicate, type FactSnapshot } from './facts'
import type { StepRoutingSource } from './model-routing'
import { skippedReasonWords } from './step-fallback'

export const ChoiceExplanationSectionKinds = [
  'launched',
  'candidates',
  'rules_and_profiles',
  'conditional_rules',
  'classifiers',
  'experiment',
  'skipped',
  'facts',
  'no_record'
] as const

export const ChoiceExplanationSectionKind = Schema.Literals(ChoiceExplanationSectionKinds)

export type ChoiceExplanationSectionKind = (typeof ChoiceExplanationSectionKind)['Type']

export const ChoiceExplanationItem = Schema.Struct({
  label: Schema.String,
  detail: Schema.optionalKey(Schema.String)
})

export type ChoiceExplanationItem = (typeof ChoiceExplanationItem)['Type']

/**
 * A server-rendered explanation section. `kind` stays an open string so clients render
 * sections generically without breaking when later slices add new section kinds.
 */
export const ChoiceExplanationSection = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  items: Schema.Array(ChoiceExplanationItem)
})

export type ChoiceExplanationSection = (typeof ChoiceExplanationSection)['Type']

export const ChoiceExplanation = Schema.Struct({
  sections: Schema.Array(ChoiceExplanationSection)
})

export type ChoiceExplanation = (typeof ChoiceExplanation)['Type']

export const ChoiceExplainResponse = Schema.Struct({
  attemptId: Schema.String,
  runId: Schema.String,
  stepKey: Schema.String,
  agentId: Schema.String,
  record: Schema.NullOr(ChoiceRecord),
  reportedModel: Schema.optionalKey(Schema.String),
  explanation: ChoiceExplanation
})

export type ChoiceExplainResponse = (typeof ChoiceExplainResponse)['Type']

const routingSourceWords: Record<StepRoutingSource, string> = {
  'step-override': 'step override',
  'workspace-override': 'Workspace override',
  'kit-pin': 'Kit pin',
  auto: 'automatic routing',
  default: 'default routing'
}

const choiceSummary = (choice: {
  readonly harness?: string | undefined
  readonly model?: string | undefined
  readonly effort?: string | undefined
}) =>
  [
    choice.harness ?? 'default Harness',
    choice.model ?? 'default model',
    ...(choice.effort === undefined ? [] : [`${choice.effort} effort`])
  ].join(' · ')

/** Renders a `ChoiceSource` provenance entry in human-readable words. */
export const choiceSourceWords = (source: ChoiceSource): string => {
  switch (source.kind) {
    case 'kit_agent': {
      const setBy = (['harness', 'model', 'effort'] as const).flatMap(field =>
        source.fields[field] === undefined ? [] : [`${field} from ${source.fields[field]}`]
      )

      const base = `Kit ${source.kit}, agent ${source.agent}`

      return setBy.length === 0 ? base : `${base} (${setBy.join(', ')})`
    }

    case 'kit_fallback':
      return `Kit ${source.kit}, fallback #${source.index + 1} of agent ${source.agent}`
    case 'model_routing':
      return `Model routing (${routingSourceWords[source.source]}): role ${source.role}, domain ${source.domain}, posture ${source.posture}`
    case 'run_override':
      return 'Run override'
    case 'agent_rule':
      return `Agent Rule ${source.ruleId} (rev ${source.revision})`
    case 'profile':
      return `Model Profile ${source.profileId} (rev ${source.revision})`
    case 'experiment_arm':
      return `Experiment ${source.experimentId}, arm ${source.arm}`
    case 'unknown':
      return 'Unknown source'
  }
}

/** Key used in `ExplainChoiceRecordInput.rulePredicates` for a specific rule revision. */
export const choiceExplanationRuleKey = (ruleId: string, revision: number): string => `${ruleId}@${revision}`

/** Key used in `ExplainChoiceRecordInput.classifierNames` for a specific Classifier revision. */
export const choiceExplanationClassifierKey = (classifierId: string, revision: number): string =>
  `${classifierId}@${revision}`

export interface ExplainChoiceRecordInput {
  readonly record: ChoiceRecord | null
  readonly reportedModel?: string | undefined
  readonly facts?: FactSnapshot | undefined
  /** Immutable rule predicates keyed by `choiceExplanationRuleKey(ruleId, revision)`. */
  readonly rulePredicates?: Readonly<Record<string, FactPredicate>> | undefined
  /** Immutable Classifier names keyed by `choiceExplanationClassifierKey(classifierId, revision)`. */
  readonly classifierNames?: Readonly<Record<string, string>> | undefined
  /** Whether the viewer holds ForgeContentAccess to read repository file paths in path Facts. Fail-closed when omitted. */
  readonly canReadPaths?: boolean | undefined
}

const buildFactsSection = (
  facts: FactSnapshot | undefined,
  canReadPaths: boolean
): ChoiceExplanationSection | undefined => {
  if (facts === undefined) return undefined
  const entries = Object.entries(facts).sort(([left], [right]) => left.localeCompare(right))

  if (entries.length === 0) return undefined

  return {
    kind: 'facts',
    title: 'Facts',
    items: entries.map(([name, entry]) => {
      if (entry.status === 'unknown') return { label: name, detail: 'unknown' }

      if (isWorkPathFact(name) && !canReadPaths) {
        const count = Array.isArray(entry.value) ? entry.value.length : 1

        return { label: name, detail: `${count} (paths hidden)` }
      }

      if (Array.isArray(entry.value)) {
        return { label: name, detail: entry.value.length === 0 ? '(none)' : entry.value.join(', ') }
      }

      return { label: name, detail: String(entry.value) }
    })
  }
}

const classifierReasonWords = (reason: ChoiceRecordClassifierReason): string => {
  switch (reason.code) {
    case 'correction_matched':
      return `human correction matched${reason.tags === undefined || reason.tags.length === 0 ? '' : `: ${reason.tags.join(', ')}`}`
    case 'correction_outdated':
      return `human correction outdated${reason.tags === undefined || reason.tags.length === 0 ? '' : `: ${reason.tags.join(', ')}`}`
    case 'label_matched':
      return `human label matched${reason.labels === undefined || reason.labels.length === 0 ? '' : `: ${reason.labels.join(', ')}`}`
    case 'conflicting_labels':
      return `human conflicting labels${reason.labels === undefined || reason.labels.length === 0 ? '' : `: ${reason.labels.join(', ')}`}`
    case 'no_valid_labels':
      return reason.ignoredLabels === undefined || reason.ignoredLabels.length === 0
        ? 'human: no valid labels'
        : `human: ignored labels ${reason.ignoredLabels.join(', ')}`
    case 'no_task':
      return 'human: no task'
    case 'entry_matched': {
      const idx = reason.entryIndex === undefined ? '' : ` #${reason.entryIndex + 1}`
      const facts = reason.facts === undefined || reason.facts.length === 0 ? '' : ` from ${reason.facts.join(', ')}`

      return `static entry${idx} matched${facts}`
    }

    case 'no_match':
      return 'static: no match'
    default:
      return `${reason.stage}: ${reason.code}`
  }
}

/** Builds the ordered, human-readable explanation sections for a StepAttempt's Choice Record. */
export const explainChoiceRecord = (input: ExplainChoiceRecordInput): ChoiceExplanation => {
  const { record, reportedModel } = input

  const mergedFacts: FactSnapshot | undefined =
    input.facts === undefined && record?.facts === undefined
      ? undefined
      : {
          ...input.facts,
          ...record?.facts
        }

  const factsSection = buildFactsSection(mergedFacts, input.canReadPaths === true)

  if (record === null)
    return {
      sections: [
        {
          kind: 'no_record',
          title: 'No Choice Record',
          items: [
            { label: 'This attempt ran before Choice Records were recorded.' },
            ...(reportedModel === undefined ? [] : [{ label: 'Reported model', detail: reportedModel }])
          ]
        },
        ...(factsSection === undefined ? [] : [factsSection])
      ]
    }

  const sections: ChoiceExplanationSection[] = []

  if (record.claim !== undefined) {
    const { chosen } = record.claim

    const items: ChoiceExplanationItem[] = [
      {
        label: choiceSummary(chosen),
        ...(chosen.effortIgnored === true ? { detail: 'effort ignored by this Harness' } : undefined)
      }
    ]

    if (chosen.launchedModelId !== undefined && chosen.launchedModelId !== chosen.model)
      items.push({ label: 'Launched model id', detail: chosen.launchedModelId })

    if (reportedModel !== undefined && reportedModel !== chosen.model)
      items.push({ label: 'Reported model', detail: reportedModel })

    sections.push({
      kind: 'launched',
      title: 'Launched',
      items
    })
  }

  sections.push({
    kind: 'candidates',
    title: 'Candidates',
    items: record.candidates.map((candidate, index) => ({
      label: `${index + 1}. ${choiceSummary(candidate)}`,
      detail: choiceSourceWords(candidate.source)
    }))
  })

  const allRules = record.rules ?? []
  const appliedRules = allRules.filter(rule => rule.matched !== false)
  const conditionalRules = allRules.filter(rule => rule.matched !== undefined)
  const appliedProfiles = record.profiles ?? []

  const rulePredicates = input.rulePredicates
  const classifierNames = input.classifierNames

  const predicateFor = (ruleId: string, revision: number): FactPredicate | undefined => {
    if (rulePredicates === undefined) return undefined
    const key = choiceExplanationRuleKey(ruleId, revision)

    return Object.hasOwn(rulePredicates, key) ? rulePredicates[key] : undefined
  }

  const classifierNameFor = (classifierId: string, revision: number): string | undefined => {
    if (classifierNames === undefined) return undefined
    const key = choiceExplanationClassifierKey(classifierId, revision)

    return Object.hasOwn(classifierNames, key) ? classifierNames[key] : undefined
  }

  if (appliedRules.length > 0 || appliedProfiles.length > 0)
    sections.push({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [
        ...appliedRules.map(rule => {
          const predicate = predicateFor(rule.ruleId, rule.revision)
          const predicateText = predicate === undefined ? '' : ` · when ${factPredicateWords(predicate)}`

          return {
            label: `Rule ${rule.ruleId} (rev ${rule.revision})`,
            detail: `${rule.owner.teamId === undefined ? 'Workspace' : `Team ${rule.owner.teamId}`} · ${rule.fields.length === 0 ? 'no fields applied' : `set ${rule.fields.join(', ')}`}${predicateText}${rule.candidatesDropped === true ? ' (candidates dropped: provider terms not accepted)' : ''}${rule.skippedSkills === undefined || rule.skippedSkills.length === 0 ? '' : ` (skipped missing skills: ${rule.skippedSkills.join(', ')})`}`
          }
        }),
        ...appliedProfiles.map(profile => ({
          label: `Profile ${profile.name} (${profile.profileId}, rev ${profile.revision})`,
          detail: profile.owner.teamId === undefined ? 'Workspace' : `Team ${profile.owner.teamId}`
        }))
      ]
    })

  if (conditionalRules.length > 0)
    sections.push({
      kind: 'conditional_rules',
      title: 'Conditional rules',
      items: conditionalRules.map(rule => {
        const predicate = predicateFor(rule.ruleId, rule.revision)
        const predicateText = predicate === undefined ? '' : ` · when ${factPredicateWords(predicate)}`
        const readNames = predicate === undefined ? [] : factPredicateNames(predicate)
        const readText = readNames.length === 0 ? '' : ` · read ${readNames.join(', ')}`

        return {
          label: `Rule ${rule.ruleId} (rev ${rule.revision})`,
          detail: `${rule.owner.teamId === undefined ? 'Workspace' : `Team ${rule.owner.teamId}`} · ${rule.matched === true ? 'matched' : 'did not match'}${predicateText}${readText}${rule.matched === true && rule.fields.length > 0 ? ` · set ${rule.fields.join(', ')}` : ''}${rule.candidatesDropped === true ? ' (candidates dropped: provider terms not accepted)' : ''}${rule.skippedSkills === undefined || rule.skippedSkills.length === 0 ? '' : ` (skipped missing skills: ${rule.skippedSkills.join(', ')})`}`
        }
      })
    })

  const classifiers = record.classifiers ?? []

  if (classifiers.length > 0)
    sections.push({
      kind: 'classifiers',
      title: 'Classifiers',
      items: classifiers.map(classifier => {
        const name = classifierNameFor(classifier.classifierId, classifier.revision)

        const label =
          name === undefined
            ? `${classifier.classifierId} (rev ${classifier.revision})`
            : `${name} (${classifier.classifierId}, rev ${classifier.revision})`

        const tagText =
          classifier.tags === 'unknown'
            ? 'unknown'
            : classifier.tags.length === 0
              ? '(none)'
              : classifier.tags.join(', ')

        const stageText = classifier.stage === undefined ? '' : ` via ${classifier.stage}`

        const provenanceParts = [
          ...(classifier.waitOutcome === undefined ? [] : [`wait: ${classifier.waitOutcome}`]),
          ...(classifier.model === undefined ? [] : [`model: ${classifier.model}`]),
          ...(classifier.headSha === undefined ? [] : [`head: ${classifier.headSha}`]),
          ...(classifier.inputHash === undefined ? [] : [`input: ${classifier.inputHash}`]),
          ...(classifier.arm === undefined || classifier.arm.arm === null ? [] : [`arm: ${classifier.arm.arm}`]),
          ...(classifier.tentativeTags === undefined || classifier.tentativeTags.length === 0
            ? []
            : [`tentative: ${classifier.tentativeTags.join(', ')}`])
        ]

        const provenanceText = provenanceParts.length === 0 ? '' : ` · ${provenanceParts.join(' · ')}`

        const reasonText =
          classifier.reasons.length === 0 ? '' : ` (${classifier.reasons.map(classifierReasonWords).join('; ')})`

        return {
          label,
          detail: `${tagText}${stageText}${provenanceText}${reasonText}`
        }
      })
    })

  if (record.arm !== undefined)
    sections.push({
      kind: 'experiment',
      title: 'Experiment',
      items: [
        { label: 'Experiment', detail: record.arm.experimentId },
        { label: 'Arm', detail: record.arm.arm ?? 'none (live attempt)' },
        { label: 'Design', detail: record.arm.design },
        { label: 'Role', detail: record.arm.role },
        ...(record.arm.stepIndex === undefined ? [] : [{ label: 'Step index', detail: String(record.arm.stepIndex) }]),
        ...(record.arm.vetoed !== true
          ? []
          : [
              {
                label: 'Vetoed',
                detail:
                  record.arm.assignedArm === undefined
                    ? 'post-veto baseline run (excluded from analysis)'
                    : `redirected from ${record.arm.assignedArm} to baseline`
              }
            ]),
        ...(record.arm.unavailableReason === undefined
          ? []
          : [{ label: 'Unavailable', detail: record.arm.unavailableReason }]),
        ...(record.arm.pinnedProfiles === undefined || record.arm.pinnedProfiles.length === 0
          ? []
          : record.arm.pinnedProfiles.map(profile => ({
              label: `Pinned Profile ${profile.name}`,
              detail: `${profile.profileId}, rev ${profile.revision} (${profile.owner.teamId === undefined ? 'Workspace' : `Team ${profile.owner.teamId}`})`
            })))
      ]
    })

  if (record.claim !== undefined && record.claim.skipped.length > 0)
    sections.push({
      kind: 'skipped',
      title: 'Skipped',
      items: record.claim.skipped.map(skipped => ({
        label: choiceSummary(skipped),
        detail: `${skippedReasonWords[skipped.reason]}${skipped.until === undefined ? '' : ` (until ${skipped.until})`}`
      }))
    })

  if (factsSection !== undefined) sections.push(factsSection)

  return { sections }
}
