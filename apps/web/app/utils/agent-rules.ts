import type {
  AgentEffort,
  AgentFieldSource,
  AgentRule,
  AgentRuleCandidate,
  AgentRuleCandidateInput,
  AgentRuleCreate,
  AgentRuleFlag,
  AgentRuleHistory,
  AgentRuleInstructionMode,
  AgentRuleInstructionPatch,
  AgentRuleMatch,
  AgentRuleRevision,
  AgentRuleSet,
  AgentRuleSetInput,
  AgentRuleSetUpdate,
  AgentRuleUpdate,
  FactCatalogue,
  ModelProfileHarness
} from '@kitman/core'
import {
  AgentEfforts,
  AgentRuleInstructionModes,
  antigravityRejectsEffort,
  factPredicateWords,
  formatAgentRuleFlag,
  formatAgentRuleMatch,
  normalizeAgentRuleMatch,
  PinnedHarnessIds,
  PlatformFactCatalogue
} from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { BrowserRequestError } from './browser-request'
import {
  draftToPredicate,
  emptyPredicateDraft,
  predicateToDraft,
  validatePredicateDraft,
  type PredicateDraft
} from './fact-predicates'
import { harnessLabel } from './model-routing'

/** Sentinel value representing an unset effort field in select inputs. */
export const NoRuleEffortOption = 'none' as const

export type RuleEffortChoice = AgentEffort | typeof NoRuleEffortOption

export type RuleCandidateDraft =
  | {
      readonly key: string
      readonly kind: 'profile'
      profileName: string
    }
  | {
      readonly key: string
      readonly kind: 'choice'
      harness: ModelProfileHarness
      model: string
      effort: RuleEffortChoice
    }

export type RuleInstructionDraft = {
  readonly key: string
  section: string
  mode: AgentRuleInstructionMode
  text: string
}

export type AgentRuleDraft = {
  agentsText: string
  role: string
  loop: string
  facts: PredicateDraft
  candidates: RuleCandidateDraft[]
  effort: RuleEffortChoice
  skillsAddText: string
  skillsRemoveText: string
  instructions: RuleInstructionDraft[]
}

export type AgentRuleFieldErrors = {
  agents?: string
  role?: string
  loop?: string
  facts?: string
  candidates?: string
  skills?: string
  instructions?: string
}

export const ruleHarnessOptions = PinnedHarnessIds.map(id => ({
  label: harnessLabel(id),
  value: id
}))

export const ruleEffortOptions: readonly { readonly label: string; readonly value: RuleEffortChoice }[] = [
  { label: 'Default (none)', value: NoRuleEffortOption },
  ...AgentEfforts.map(effort => ({ label: effort, value: effort }))
]

export const ruleInstructionModeOptions: readonly {
  readonly label: string
  readonly value: AgentRuleInstructionMode
}[] = AgentRuleInstructionModes.map(mode => ({
  label: mode === 'append' ? 'Append' : 'Replace',
  value: mode
}))

let nextDraftKey = 0

export const createRuleDraftKey = (prefix: string): string => {
  nextDraftKey += 1

  return `${prefix}-${nextDraftKey}`
}

export const emptyProfileCandidateDraft = (profileName = ''): Extract<RuleCandidateDraft, { kind: 'profile' }> => ({
  key: createRuleDraftKey('cand'),
  kind: 'profile',
  profileName
})

export const emptyChoiceCandidateDraft = (
  harness: ModelProfileHarness = 'claude'
): Extract<RuleCandidateDraft, { kind: 'choice' }> => ({
  key: createRuleDraftKey('cand'),
  kind: 'choice',
  harness,
  model: '',
  effort: NoRuleEffortOption
})

export const emptyInstructionPatchDraft = (): RuleInstructionDraft => ({
  key: createRuleDraftKey('instr'),
  section: '## ',
  mode: 'append',
  text: ''
})

export const emptyAgentRuleDraft = (): AgentRuleDraft => ({
  agentsText: '',
  role: '',
  loop: '',
  facts: emptyPredicateDraft(),
  candidates: [],
  effort: NoRuleEffortOption,
  skillsAddText: '',
  skillsRemoveText: '',
  instructions: []
})

export const draftFromAgentRule = (rule: AgentRule): AgentRuleDraft => {
  const agents =
    rule.match.agent === undefined ? [] : Array.isArray(rule.match.agent) ? rule.match.agent : [rule.match.agent]

  const candidates: RuleCandidateDraft[] = (rule.set.candidates ?? []).map(entry =>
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

  const instructions: RuleInstructionDraft[] = (rule.set.instructions ?? []).map(patch => ({
    key: createRuleDraftKey('instr'),
    section: patch.section,
    mode: patch.mode,
    text: patch.text
  }))

  return {
    agentsText: agents.join(', '),
    role: rule.match.role ?? '',
    loop: rule.match.loop ?? '',
    facts: predicateToDraft(rule.match.facts),
    candidates,
    effort: rule.set.effort ?? NoRuleEffortOption,
    skillsAddText: (rule.set.skills?.add ?? []).join(', '),
    skillsRemoveText: (rule.set.skills?.remove ?? []).join(', '),
    instructions
  }
}

export const parseCommaList = (raw: string): string[] => {
  const seen = new Set<string>()
  const result: string[] = []

  for (const part of raw.split(',')) {
    const trimmed = part.trim()

    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }

  return result
}

const instructionSectionPattern = /^## \S[^\r\n]*$/u

export const validateAgentRuleDraft = (
  draft: AgentRuleDraft,
  options: {
    readonly catalogue?: FactCatalogue
    readonly tagOptions?: ReadonlyMap<string, readonly string[]>
    readonly classifiersUnavailable?: boolean
  } = {}
): AgentRuleFieldErrors => {
  const errors: AgentRuleFieldErrors = {}
  const agents = parseCommaList(draft.agentsText)

  if (agents.some(name => name.length > 120)) errors.agents = 'Each Agent id must be 120 characters or fewer.'

  if (draft.role.trim().length > 120) errors.role = 'Role must be 120 characters or fewer.'

  if (draft.loop.trim().length > 120) errors.loop = 'Loop must be 120 characters or fewer.'

  const factsError = validatePredicateDraft(draft.facts, options.catalogue ?? PlatformFactCatalogue, {
    required: false,
    ...(options.tagOptions === undefined ? undefined : { tagOptions: options.tagOptions }),
    ...(options.classifiersUnavailable === undefined
      ? undefined
      : { classifiersUnavailable: options.classifiersUnavailable })
  })

  if (factsError !== undefined) errors.facts = factsError

  for (const candidate of draft.candidates) {
    if (candidate.kind === 'profile') {
      if (candidate.profileName.trim().length === 0) {
        errors.candidates = 'Choose a Model Profile for every profile candidate.'
        break
      }
    } else if (candidate.model.trim().length > 200) {
      errors.candidates = 'Model id must be 200 characters or fewer.'
      break
    }
  }

  const skillNames = [...parseCommaList(draft.skillsAddText), ...parseCommaList(draft.skillsRemoveText)]

  if (skillNames.some(name => name.length > 128)) errors.skills = 'Each skill name must be 128 characters or fewer.'

  for (const patch of draft.instructions) {
    const section = patch.section.trim()

    if (!instructionSectionPattern.test(section)) {
      errors.instructions = 'Each instruction section must start with "## " followed by a heading.'
      break
    }

    if (section.length > 200) {
      errors.instructions = 'Each instruction section must be 200 characters or fewer.'
      break
    }

    if (patch.text.length > 20_000) {
      errors.instructions = 'Each instruction patch must be 20,000 characters or fewer.'
      break
    }
  }

  return errors
}

const buildMatch = (
  draft: AgentRuleDraft,
  catalogue: FactCatalogue = PlatformFactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>
): AgentRuleMatch => {
  const agents = parseCommaList(draft.agentsText)
  const role = draft.role.trim()
  const loop = draft.loop.trim()
  const facts = draftToPredicate(draft.facts, catalogue, tagOptions)

  return {
    ...(agents.length === 0 ? undefined : { agent: agents.length === 1 ? agents[0] : agents }),
    ...(role.length === 0 ? undefined : { role }),
    ...(loop.length === 0 ? undefined : { loop }),
    ...(facts === undefined ? undefined : { facts })
  }
}

const buildCandidates = (draft: AgentRuleDraft): AgentRuleCandidateInput[] | undefined => {
  if (draft.candidates.length === 0) return undefined

  return draft.candidates.map(candidate => {
    if (candidate.kind === 'profile') return candidate.profileName.trim()

    const model = candidate.model.trim()
    const rejectsEffort = antigravityRejectsEffort(candidate.harness, model || undefined)

    return {
      harness: candidate.harness,
      ...(model.length === 0 ? undefined : { model }),
      ...(candidate.effort === NoRuleEffortOption || rejectsEffort ? undefined : { effort: candidate.effort })
    }
  })
}

const buildSkills = (draft: AgentRuleDraft) => {
  const add = parseCommaList(draft.skillsAddText)
  const remove = parseCommaList(draft.skillsRemoveText)

  if (add.length === 0 && remove.length === 0) return undefined

  return {
    ...(add.length === 0 ? undefined : { add }),
    ...(remove.length === 0 ? undefined : { remove })
  }
}

const buildInstructions = (draft: AgentRuleDraft): AgentRuleInstructionPatch[] | undefined => {
  if (draft.instructions.length === 0) return undefined

  return draft.instructions.map(patch => ({
    section: patch.section.trim(),
    mode: patch.mode,
    text: patch.text
  }))
}

export const toAgentRuleCreatePayload = (
  draft: AgentRuleDraft,
  teamId?: string,
  options: { readonly catalogue?: FactCatalogue; readonly tagOptions?: ReadonlyMap<string, readonly string[]> } = {}
): AgentRuleCreate => {
  const candidates = buildCandidates(draft)
  const skills = buildSkills(draft)
  const instructions = buildInstructions(draft)

  const set: AgentRuleSetInput = {
    ...(candidates === undefined ? undefined : { candidates }),
    ...(draft.effort === NoRuleEffortOption ? undefined : { effort: draft.effort }),
    ...(skills === undefined ? undefined : { skills }),
    ...(instructions === undefined ? undefined : { instructions })
  }

  return {
    ...(teamId ? { teamId } : undefined),
    match: buildMatch(draft, options.catalogue, options.tagOptions),
    set
  }
}

export const toAgentRuleUpdatePayload = (
  draft: AgentRuleDraft,
  teamId?: string,
  options: { readonly catalogue?: FactCatalogue; readonly tagOptions?: ReadonlyMap<string, readonly string[]> } = {}
): AgentRuleUpdate => {
  const candidates = buildCandidates(draft)
  const skills = buildSkills(draft)
  const instructions = buildInstructions(draft)

  const set: AgentRuleSetUpdate = {
    candidates: candidates ?? null,
    effort: draft.effort === NoRuleEffortOption ? null : draft.effort,
    skills: skills ?? null,
    instructions: instructions ?? null
  }

  return {
    ...(teamId ? { teamId } : undefined),
    match: buildMatch(draft, options.catalogue, options.tagOptions),
    set
  }
}

export const formatRuleCandidate = (candidate: AgentRuleCandidate): string => {
  if (RuntimeType.isString(candidate)) return `profile:${candidate}`

  return [candidate.harness, candidate.model, candidate.effort].filter(part => part !== undefined).join(' · ')
}

export const formatRuleMatchSummary = (match: AgentRuleMatch): string => {
  if (match.facts === undefined) return formatAgentRuleMatch(match)

  const normalized = normalizeAgentRuleMatch(match)
  const parts: string[] = []

  if (normalized.agent !== undefined)
    parts.push(
      `agent=${Array.isArray(normalized.agent) ? normalized.agent.join(',') : RuntimeType.isString(normalized.agent) ? normalized.agent : ''}`
    )

  if (normalized.role !== undefined) parts.push(`role=${normalized.role}`)

  if (normalized.loop !== undefined) parts.push(`loop=${normalized.loop}`)

  parts.push(`when ${factPredicateWords(match.facts)}`)

  return parts.join(' ')
}

export const formatRuleSetFacts = (
  set: AgentRuleSet
): readonly { readonly label: string; readonly value: string }[] => {
  const facts: { readonly label: string; readonly value: string }[] = []

  if (set.candidates !== undefined && set.candidates.length > 0)
    facts.push({ label: 'Candidates', value: set.candidates.map(formatRuleCandidate).join(', ') })

  if (set.effort !== undefined) facts.push({ label: 'Effort', value: set.effort })

  if (set.skills !== undefined) {
    const parts = [
      ...(set.skills.add ?? []).map(name => `+${name}`),
      ...(set.skills.remove ?? []).map(name => `-${name}`)
    ]

    if (parts.length > 0) facts.push({ label: 'Skills', value: parts.join(', ') })
  }

  if (set.instructions !== undefined && set.instructions.length > 0)
    facts.push({
      label: 'Instructions',
      value: set.instructions.map(patch => `${patch.mode} ${patch.section}`).join(', ')
    })

  return facts
}

export const formatRuleFlagReason = (flag: AgentRuleFlag): string => {
  if (flag.kind === 'agent_missing') return `Agent "${flag.name}" is not provided by any Kit in this scope.`

  return `Skill "${flag.name}" is not provided by any Kit in this scope.`
}

export const formatRuleFlagBadge = (flag: AgentRuleFlag): string => formatAgentRuleFlag(flag)

export const ruleOrderChanged = (orderedIds: readonly string[], serverRules: readonly AgentRule[]): boolean => {
  if (orderedIds.length !== serverRules.length) return false

  return serverRules.some((rule, index) => orderedIds[index] !== rule.id)
}

export const moveRuleId = (ids: readonly string[], fromIndex: number, toIndex: number): string[] => {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= ids.length || toIndex >= ids.length)
    return [...ids]

  const next = [...ids]
  const [moved] = next.splice(fromIndex, 1)

  if (moved === undefined) return [...ids]

  next.splice(toIndex, 0, moved)

  return next
}

export const sortRuleRevisionsNewestFirst = (revisions: readonly AgentRuleRevision[]): readonly AgentRuleRevision[] =>
  [...revisions].toSorted((a, b) => b.revision - a.revision)

export const canRestoreRuleRevision = (revision: AgentRuleRevision, history: AgentRuleHistory): boolean => {
  if (revision.action === 'deleted') return false

  if (history.deleted) return true

  const latest = history.items.reduce((max, item) => Math.max(max, item.revision), 0)

  return revision.revision !== latest
}

export const ruleRevisionActionColor = (
  action: AgentRuleRevision['action']
): 'success' | 'neutral' | 'error' | 'info' | 'warning' => {
  if (action === 'created') return 'success'

  if (action === 'deleted') return 'error'

  if (action === 'restored') return 'info'

  if (action === 'reordered') return 'warning'

  return 'neutral'
}

export const agentRuleErrorMessage = <Failure>(error: Failure, fallback: string): string => {
  if (error instanceof BrowserRequestError && error.message.trim().length > 0) return error.message

  if (error instanceof Error && error.message.trim().length > 0) return error.message

  return fallback
}

export const formatFieldSource = (
  source: AgentFieldSource | undefined
): { readonly label: string; readonly color: 'neutral' | 'primary'; readonly title?: string } | undefined => {
  if (source === undefined) return undefined

  if (source.kind === 'layer') return { label: source.layer, color: 'neutral', title: `From the ${source.layer} layer` }

  if (source.kind === 'agent_rule') {
    const scope = source.owner.teamId === undefined ? 'Workspace' : 'Team'

    return {
      label: `rule ${source.ruleId}@r${source.revision}`,
      color: 'primary',
      title: `Set by ${scope} rule ${source.ruleId} (r${source.revision})`
    }
  }

  const ruleScope = source.ruleOwner.teamId === undefined ? 'Workspace' : 'Team'
  const profileScope = source.owner.teamId === undefined ? 'Workspace' : 'Team'

  return {
    label: `profile ${source.name}@r${source.revision} (rule ${source.ruleId})`,
    color: 'primary',
    title: `Set by ${ruleScope} rule ${source.ruleId} (r${source.ruleRevision}) expanding ${profileScope} Profile ${source.name} (r${source.revision})`
  }
}
