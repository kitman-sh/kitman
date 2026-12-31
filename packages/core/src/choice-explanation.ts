import * as Schema from 'effect/Schema'
import { ChoiceRecord, type ChoiceSource } from './choice-record'
import type { StepRoutingSource } from './model-routing'
import { skippedReasonWords } from './step-fallback'

export const ChoiceExplanationSectionKinds = [
  'launched',
  'candidates',
  'rules_and_profiles',
  'skipped',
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
    case 'unknown':
      return 'Unknown source'
  }
}

export interface ExplainChoiceRecordInput {
  readonly record: ChoiceRecord | null
  readonly reportedModel?: string | undefined
}

/** Builds the ordered, human-readable explanation sections for a StepAttempt's Choice Record. */
export const explainChoiceRecord = (input: ExplainChoiceRecordInput): ChoiceExplanation => {
  const { record, reportedModel } = input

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
        }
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

  const appliedRules = record.rules ?? []
  const appliedProfiles = record.profiles ?? []

  if (appliedRules.length > 0 || appliedProfiles.length > 0)
    sections.push({
      kind: 'rules_and_profiles',
      title: 'Rules and Profiles',
      items: [
        ...appliedRules.map(rule => ({
          label: `Rule ${rule.ruleId} (rev ${rule.revision})`,
          detail: `${rule.owner.teamId === undefined ? 'Workspace' : `Team ${rule.owner.teamId}`} · ${rule.fields.length === 0 ? 'no fields applied' : `set ${rule.fields.join(', ')}`}${rule.candidatesDropped === true ? ' (candidates dropped: provider terms not accepted)' : ''}${rule.skippedSkills === undefined || rule.skippedSkills.length === 0 ? '' : ` (skipped missing skills: ${rule.skippedSkills.join(', ')})`}`
        })),
        ...appliedProfiles.map(profile => ({
          label: `Profile ${profile.name} (${profile.profileId}, rev ${profile.revision})`,
          detail: profile.owner.teamId === undefined ? 'Workspace' : `Team ${profile.owner.teamId}`
        }))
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

  return { sections }
}
