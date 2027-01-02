import * as RuntimeType from '@kitman/core/runtime-type'
import type { AuditEvent, Me } from '@kitman/core'
import { taskPath } from './canonical-routes'

export type AuditTone = 'neutral' | 'primary' | 'success' | 'warning' | 'error'

export interface AuditFilterOption {
  readonly label: string
  readonly value: string
  readonly description?: string
}

export interface AuditPresentationLookup {
  readonly tasks?: readonly { readonly taskId: string; readonly title: string }[]
  readonly teams?: readonly { readonly id: string; readonly name: string }[]
  readonly people?: readonly { readonly id: string; readonly name: string }[]
  readonly teamName?: string
  readonly workspaceName?: string
}

export interface AuditSearchFilters {
  readonly search?: string
  readonly actor?: string
  readonly action?: string
  readonly target?: string
  readonly team?: string
  readonly workspace?: string
  readonly task?: string
  readonly loop?: string
  readonly proposal?: string
  readonly risk?: 'all' | 'high' | 'medium' | 'low'
  readonly date?: 'all' | '24h' | '7d' | '30d'
}

export type AuditWindowState = 'results' | 'incomplete-empty' | 'exact-empty'

export function auditWindowState(visibleCount: number, hasNextPage: boolean): AuditWindowState {
  if (visibleCount > 0) return 'results'

  return hasNextPage ? 'incomplete-empty' : 'exact-empty'
}

export function auditEventCountLabel(shownCount: number, hasNextPage: boolean) {
  return hasNextPage ? `Showing ${shownCount}` : String(shownCount)
}

/** What a person said to their own agent that decided this, and the agent's session, when its client named one. */
export interface AuditedThroughAgent {
  readonly agentName: string
  readonly personsWords: string
  readonly agentSession?: string
}

export interface AuditPresentation {
  readonly event: AuditEvent
  readonly actorLabel: string
  readonly actorDetail: string
  readonly actorTone: AuditTone
  readonly actionLabel: string
  readonly targetLabel: string
  readonly targetDetail: string
  readonly targetLink: string
  readonly safeSummary: string
  readonly beforeAfterSummary: string
  readonly riskLabel?: string
  readonly riskTone?: AuditTone
  readonly scopeSummary: string
  readonly throughAgent?: AuditedThroughAgent
  readonly exportAllowed: boolean
  readonly exportReason: string
}

function sentenceCase(value: string) {
  const words = value
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/[._]+/g, ' ')
    .trim()
    .toLowerCase()

  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`.replace(/\bmcp\b/gi, 'MCP')
}

const actionLabels = new Map([
  ['vision.pm_turned_on', 'PM turned on'],
  ['vision.pm_turned_off', 'PM turned off'],
  ['vision.shape_requested', 'PM asked to shape'],
  ['mission.pm_turned_on', 'PM turned on'],
  ['mission.pm_turned_off', 'PM turned off'],
  ['vision.measure_added', 'Measure added'],
  ['vision.measure_updated', 'Measure changed'],
  ['vision.measure_removed', 'Measure removed'],
  ['surface_offer_declined', 'Surface declined'],
  ['surface_offer_reopened', 'Surface offered again']
])

export function auditActionLabel(action: string) {
  return actionLabels.get(action) ?? sentenceCase(action)
}

function uniqueOptions(options: readonly AuditFilterOption[]) {
  const seen = new Set<string>()

  return options.filter(option => {
    if (seen.has(option.value)) return false
    seen.add(option.value)

    return true
  })
}

function stringMetadata<MetadataType extends object>(metadata: MetadataType, key: string) {
  const value = RuntimeType.jsonProperty(metadata, key)

  return RuntimeType.isString(value) && value.trim().length > 0 ? value : undefined
}

function isOpaqueId(value: string) {
  return /^019[a-z0-9-]{20,}$/.test(value) || /^[a-z]+_[a-z0-9_-]{8,}$/i.test(value)
}

function containsDiagnosticId(value: string) {
  return (
    value.split(/\s+/).some(token => isOpaqueId(token.replace(/[^\w-]/g, ''))) ||
    /\b(?:step-attempt|agent|run|loop|placement|profile|team|proposal|runner|task-view|task|user|view|workflow)-[a-z0-9_-]+\b/i.test(
      value
    )
  )
}

function meUserId(me?: Me) {
  return me && 'userId' in me ? me.userId : undefined
}

function lookupTaskTitle(taskId: string | undefined, lookup?: AuditPresentationLookup) {
  if (!taskId) return

  return lookup?.tasks?.find(task => task.taskId === taskId)?.title
}

function lookupTeamName(teamId: string | undefined, lookup?: AuditPresentationLookup) {
  if (!teamId) return

  return lookup?.teams?.find(team => team.id === teamId)?.name
}

const decidedKinds = new Map([
  ['vision', 'Vision'],
  ['mission', 'Mission'],
  ['vision_measure', 'Measure']
])

function entityDisplay(event: AuditEvent, lookup?: AuditPresentationLookup) {
  if (event.entityType === 'task') return lookupTaskTitle(event.entityId, lookup) ?? 'Task'

  if (event.entityType === 'proposal') return 'Proposal'

  if (event.entityType === 'loop_change') return 'Loop change'

  if (event.entityType === 'run') return 'Loop run'

  if (event.entityType === 'mcp_approval') return 'MCP tool call'

  if (event.entityType === 'workspace') return lookup?.workspaceName ?? 'Workspace'

  if (event.entityType === 'team') return lookupTeamName(event.entityId, lookup) ?? lookup?.teamName ?? 'Team'

  const kind = decidedKinds.get(event.entityType)
  const title = stringMetadata(event.metadata, 'title')

  if (kind !== undefined) return title === undefined ? kind : `${kind}: ${title}`

  return sentenceCase(event.entityType)
}

function safeMetadataPairs<MetadataType extends object>(metadata: MetadataType, lookup?: AuditPresentationLookup) {
  const blocked = new Set([
    'content',
    'contentMarkdown',
    'raw',
    'rawDiff',
    'payload',
    'secret',
    'token',
    'password',
    'summary',
    'safeSummary',
    'title',
    'agentName',
    'agentSession',
    'personsWords'
  ])

  return Object.entries(metadata)
    .filter(
      ([key, value]) =>
        !blocked.has(key) &&
        (RuntimeType.isString(value) || RuntimeType.isNumber(value) || RuntimeType.isBoolean(value))
    )
    .map(([key, value]) => {
      const stringValue = String(value)

      if (key === 'taskId')
        return lookupTaskTitle(stringValue, lookup)
          ? (['Task', lookupTaskTitle(stringValue, lookup)] as const)
          : undefined

      if (key === 'teamId')
        return lookupTeamName(stringValue, lookup)
          ? (['Team', lookupTeamName(stringValue, lookup)] as const)
          : undefined

      if (key.toLowerCase().endsWith('id')) return

      if (RuntimeType.isString(value) && containsDiagnosticId(value)) return

      if (RuntimeType.isString(value) && isOpaqueId(value)) return

      return [sentenceCase(key), stringValue] as const
    })
    .filter((pair): pair is readonly [string, string] => pair !== undefined)
    .slice(0, 4)
    .map(([key, value]) => `${key}: ${value}`)
}

export function auditedThroughAgent(event: AuditEvent): AuditedThroughAgent | undefined {
  const agentName = stringMetadata(event.metadata, 'agentName')
  const personsWords = stringMetadata(event.metadata, 'personsWords')
  const agentSession = stringMetadata(event.metadata, 'agentSession')

  if (event.actorType !== 'delegated_agent' || agentName === undefined || personsWords === undefined) return

  return { agentName, personsWords, ...(agentSession === undefined ? undefined : { agentSession }) }
}

export function auditActorPresentation(event: AuditEvent, me?: Me, lookup?: AuditPresentationLookup) {
  const userId = meUserId(me)
  const through = auditedThroughAgent(event)

  if (through !== undefined) {
    const isMine = event.delegatedByUserId === userId || event.delegatedByUserId === me?.actorId
    const name = lookup?.people?.find(person => person.id === event.delegatedByUserId)?.name

    return {
      label: `${name ?? (isMine ? 'You' : 'Human user')}, through ${through.agentName}`,
      detail: `${through.agentName} said ${isMine ? 'you' : 'they'} decided this in ${isMine ? 'your' : 'their'} conversation. Kitman cannot check that.`,
      tone: 'primary' as const
    }
  }

  if (event.actorType === 'delegated_agent') {
    return {
      label: 'Delegated agent',
      detail:
        event.delegatedByUserId === userId || event.delegatedByUserId === me?.actorId
          ? 'Delegated by you'
          : 'Delegated execution',
      tone: 'primary' as const
    }
  }

  if (event.actorType === 'agent') {
    return {
      label: 'Agent authentication',
      detail: 'Autonomous agent action',
      tone: 'warning' as const
    }
  }

  const isCurrentActor = event.actorId === me?.actorId || event.actorId === userId

  const memberName = lookup?.people?.find(person => person.id === event.actorId)?.name

  return {
    label: memberName ?? (isCurrentActor ? 'You' : 'Human user'),
    detail: isCurrentActor ? 'Your browser session' : 'Human session action',
    tone: 'success' as const
  }
}

export function auditTargetLink(event: AuditEvent) {
  if (event.entityType === 'task') return taskPath(event.entityId)

  if (event.entityType === 'proposal' || event.entityType === 'loop_change') return '/knowledge?tab=proposals'

  if (event.entityType === 'vision') return `/visions/${encodeURIComponent(event.entityId)}`

  if (event.entityType === 'mission') return `/missions/${encodeURIComponent(event.entityId)}`

  if (event.entityType === 'vision_measure' && RuntimeType.isString(event.metadata.visionId))
    return `/visions/${encodeURIComponent(event.metadata.visionId)}`

  if (event.entityType === 'run') return `/loops?run=${encodeURIComponent(event.entityId)}`

  return `/settings/audit?entityType=${encodeURIComponent(event.entityType)}&entityId=${encodeURIComponent(event.entityId)}`
}

export function auditRiskPresentation(event: AuditEvent) {
  const risk = stringMetadata(event.metadata, 'risk') ?? stringMetadata(event.metadata, 'riskLevel')

  if (risk === 'high') return { label: 'High risk', tone: 'error' as const }

  if (risk === 'medium') return { label: 'Medium risk', tone: 'warning' as const }

  if (risk === 'low') return { label: 'Low risk', tone: 'success' as const }
}

export function auditSafeSummary(event: AuditEvent, lookup?: AuditPresentationLookup) {
  const metadataSummary = [
    stringMetadata(event.metadata, 'summary'),
    stringMetadata(event.metadata, 'safeSummary'),
    stringMetadata(event.metadata, 'title')
  ].find(value => value && !containsDiagnosticId(value))

  const summary = metadataSummary ?? `${auditActionLabel(event.action)} on ${entityDisplay(event, lookup)}`

  const pairs = safeMetadataPairs(event.metadata, lookup)

  return pairs.length > 0 ? `${summary}. ${pairs.join('; ')}` : summary
}

export function auditBeforeAfterSummary(event: AuditEvent) {
  const from = stringMetadata(event.metadata, 'from') ?? stringMetadata(event.metadata, 'before')
  const to = stringMetadata(event.metadata, 'to') ?? stringMetadata(event.metadata, 'after')

  const changedFields = Array.isArray(event.metadata.changedFields)
    ? event.metadata.changedFields.filter((field): field is string => RuntimeType.isString(field)).slice(0, 5)
    : []

  if ((from && containsDiagnosticId(from)) || (to && containsDiagnosticId(to)))
    return 'Before/after values are summarized or omitted for safety.'

  if (from || to) return `${from ?? 'previous'} -> ${to ?? 'current'}`

  if (changedFields.length > 0) return `Changed fields: ${changedFields.join(', ')}`

  return 'Before/after values are summarized or omitted for safety.'
}

export function auditScopeSummary(event: AuditEvent, lookup?: AuditPresentationLookup) {
  const teamId = stringMetadata(event.metadata, 'teamId')
  const taskId = event.entityType === 'task' ? event.entityId : stringMetadata(event.metadata, 'taskId')
  const proposalId = event.entityType === 'proposal' ? event.entityId : stringMetadata(event.metadata, 'proposalId')
  const runId = event.entityType === 'run' ? event.entityId : stringMetadata(event.metadata, 'runId')
  const teamName = lookupTeamName(teamId, lookup)
  const taskTitle = lookupTaskTitle(taskId, lookup)
  let teamLabel = lookup?.teamName

  if (teamId && teamLabel === undefined) teamLabel = 'Team'

  if (teamName) teamLabel = `Team: ${teamName}`
  let taskLabel: string | undefined

  if (taskId) taskLabel = 'Task'

  if (taskTitle) taskLabel = `Task: ${taskTitle}`

  return [
    lookup?.workspaceName ?? 'Workspace',
    teamLabel,
    taskLabel,
    proposalId ? 'Proposal' : undefined,
    runId ? 'Loop run' : undefined
  ]
    .filter(Boolean)
    .join(' / ')
}

export function canExportAudit(me?: Me) {
  const role = me?.workspaceRole?.toLowerCase()

  if (role === 'owner' || role === 'admin')
    return { allowed: true, reason: 'Workspace administrators can export this safe audit view.' }

  return { allowed: false, reason: 'Export requires a workspace admin role.' }
}

export type AuditReach = 'everyone' | 'task' | 'mine'

/** Whose events the person may list: an admin everyone's, anyone else a Task's whole history or only their own. */
export function auditReach(me: Me | undefined, entity: { readonly type: string; readonly id: string }): AuditReach {
  if (canExportAudit(me).allowed) return 'everyone'

  return entity.type === 'task' && entity.id !== '' ? 'task' : 'mine'
}

export function presentAuditEvent(event: AuditEvent, me?: Me, lookup?: AuditPresentationLookup): AuditPresentation {
  const actor = auditActorPresentation(event, me, lookup)
  const risk = auditRiskPresentation(event)
  const exportState = canExportAudit(me)
  const target = entityDisplay(event, lookup)
  const throughAgent = auditedThroughAgent(event)

  return {
    event,
    actorLabel: actor.label,
    actorDetail: actor.detail,
    actorTone: actor.tone,
    actionLabel: auditActionLabel(event.action),
    targetLabel: event.entityType === 'task' ? `Task: ${target}` : target,
    targetDetail: event.entityType === 'task' ? `Task: ${target}` : sentenceCase(event.entityType),
    targetLink: auditTargetLink(event),
    safeSummary: auditSafeSummary(event, lookup),
    beforeAfterSummary: auditBeforeAfterSummary(event),
    riskLabel: risk?.label,
    riskTone: risk?.tone,
    scopeSummary: auditScopeSummary(event, lookup),
    ...(throughAgent === undefined ? undefined : { throughAgent }),
    exportAllowed: exportState.allowed,
    exportReason: exportState.reason
  }
}

export function auditActionFilterOptions(events: readonly Pick<AuditEvent, 'action'>[]): AuditFilterOption[] {
  return uniqueOptions(
    events.map(event => ({
      label: auditActionLabel(event.action),
      value: event.action
    }))
  ).sort((left, right) => left.label.localeCompare(right.label))
}

function contains(value: string, needle: string) {
  return value.toLowerCase().includes(needle.toLowerCase())
}

function withinDate(createdAt: string, date: AuditSearchFilters['date']) {
  if (!date || date === 'all') return true

  const daysByRange = {
    '24h': 1,
    '7d': 7,
    '30d': 30
  } satisfies Record<Exclude<NonNullable<AuditSearchFilters['date']>, 'all'>, number>

  const days = daysByRange[date]

  return Date.parse(createdAt) >= Date.now() - days * 24 * 60 * 60 * 1000
}

export function filterAuditEvents(
  events: readonly AuditEvent[],
  filters: AuditSearchFilters,
  lookup?: AuditPresentationLookup,
  me?: Me
) {
  return events.filter(event => {
    const presented = presentAuditEvent(event, me, lookup)

    const haystack = [
      presented.actorLabel,
      presented.actorDetail,
      presented.actionLabel,
      presented.targetLabel,
      presented.safeSummary,
      presented.beforeAfterSummary,
      presented.scopeSummary,
      presented.throughAgent?.personsWords ?? ''
    ].join(' ')

    if (filters.search && !contains(haystack, filters.search)) return false

    if (
      filters.actor &&
      !contains(`${event.actorType} ${event.actorId} ${event.delegatedByUserId ?? ''}`, filters.actor)
    )
      return false

    if (filters.action && !contains(event.action, filters.action)) return false

    if (filters.target && !contains(`${presented.targetLabel} ${presented.targetDetail}`, filters.target)) return false

    if (
      filters.team &&
      !contains(
        `${event.entityType === 'team' ? event.entityId : ''} ${stringMetadata(event.metadata, 'teamId') ?? ''}`,
        filters.team
      )
    )
      return false

    if (filters.workspace && !contains(event.workspaceId, filters.workspace)) return false

    if (
      filters.task &&
      !contains(
        `${event.entityType === 'task' ? event.entityId : ''} ${stringMetadata(event.metadata, 'taskId') ?? ''}`,
        filters.task
      )
    )
      return false

    if (
      filters.loop &&
      !contains(
        `${event.entityType === 'run' ? event.entityId : ''} ${stringMetadata(event.metadata, 'runId') ?? ''} ${stringMetadata(event.metadata, 'loopId') ?? ''}`,
        filters.loop
      )
    )
      return false

    if (
      filters.proposal &&
      !contains(
        `${event.entityType === 'proposal' ? event.entityId : ''} ${stringMetadata(event.metadata, 'proposalId') ?? ''}`,
        filters.proposal
      )
    )
      return false

    if (
      filters.risk &&
      filters.risk !== 'all' &&
      auditRiskPresentation(event)?.label.toLowerCase() !== `${filters.risk} risk`
    )
      return false

    if (!withinDate(event.createdAt, filters.date)) return false

    return true
  })
}
