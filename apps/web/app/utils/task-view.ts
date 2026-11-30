import type { TaskThreadEntry, TaskThreadReaction } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { TeamTask, TeamTaskBatch, TeamTaskHistory, TeamTaskList, TeamTaskRelations } from '@kitman-sh/sdk/effect'
import { formatKitmanDate } from '~~/shared/types/date-format'

type State = TeamTaskList['states'][number]

export type TaskGroup = { readonly state: State; readonly tasks: readonly TeamTask[] }

const categoryOrder = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate']

const byState = (left: State, right: State) =>
  categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category) || left.position - right.position

const bySortKey = (left: TeamTask, right: TeamTask) =>
  left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0

/** A Team's Tasks grouped by state, states in category then workflow order, and Tasks in sort order; empty states are left out. */
export const groupTasks = (states: readonly State[], tasks: readonly TeamTask[]): readonly TaskGroup[] =>
  states.toSorted(byState).flatMap(state => {
    const inState = tasks.filter(task => task.state.id === state.id).toSorted(bySortKey)

    return inState.length > 0 ? [{ state, tasks: inState }] : []
  })

/** How a state agents pick Tasks up in is marked wherever it appears. */
export const agentMark = { icon: 'i-lucide-bot', label: 'Agents pick up Tasks here' } as const

export const taskStateIcons: Record<TeamTask['state']['category'], string> = {
  triage: 'i-lucide-inbox',
  backlog: 'i-lucide-circle-dashed',
  unstarted: 'i-lucide-circle',
  started: 'i-lucide-circle-dot',
  completed: 'i-lucide-circle-check',
  canceled: 'i-lucide-circle-x',
  duplicate: 'i-lucide-copy'
}

/** A state as a menu item, with the agent mark when agents pick Tasks up there. */
export const stateItem = (state: Pick<State, 'id' | 'name' | 'agentPickup'>) => ({
  label: state.name,
  value: state.id,
  ...(state.agentPickup ? { icon: agentMark.icon } : undefined)
})

const batchLabels = {
  changeState: tasks => `Move ${tasks}`,
  setPriority: tasks => `Set Priority of ${tasks}`,
  setType: tasks => `Set Type of ${tasks}`,
  assign: tasks => `Assign ${tasks}`,
  addLabels: tasks => `Label ${tasks}`,
  removeLabels: tasks => `Unlabel ${tasks}`,
  setRepository: tasks => `Set Repository of ${tasks}`,
  moveToTeam: tasks => `Move ${tasks} to a Team`
} satisfies Record<TeamTaskBatch['command']['kind'], (tasks: string) => string>

export const batchLabel = (kind: TeamTaskBatch['command']['kind'], count: number) =>
  batchLabels[kind](count === 1 ? '1 Task' : `${count} Tasks`)

/** Where the Task page should be once it knows the Task's current key, or nothing when it is already there. */
export const currentTaskPath = (routeKey: string, task: Pick<TeamTask, 'key'>) =>
  routeKey === task.key ? undefined : `/work/tasks/${encodeURIComponent(task.key)}`

/** A git branch name for the Task, led by its key. */
export const branchName = (task: Pick<TeamTask, 'key' | 'title'>) => {
  const words = task.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
    .replace(/-$/, '')

  return words.length === 0 ? task.key.toLowerCase() : `${task.key.toLowerCase()}-${words}`
}

export type TimelineItem =
  | { readonly kind: 'change'; readonly at: string; readonly entry: TeamTaskHistory['items'][number] }
  | {
      readonly kind: 'comment'
      readonly at: string
      readonly entry: TaskThreadEntry
      readonly replies: readonly TaskThreadEntry[]
    }

const byTime = (left: { readonly at: string }, right: { readonly at: string }) =>
  Date.parse(left.at) - Date.parse(right.at)

/** History and thread entries in one timeline, oldest first; a reply sits under the entry it answers when that is shown. */
export const timeline = (
  history: TeamTaskHistory['items'],
  thread: readonly TaskThreadEntry[]
): readonly TimelineItem[] => {
  const shown = new Set(thread.map(entry => entry.id))
  const answers = (entry: TaskThreadEntry) => entry.replyToEntryId !== undefined && shown.has(entry.replyToEntryId)

  const repliesTo = (id: string) =>
    thread
      .filter(reply => reply.replyToEntryId === id)
      .toSorted((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))

  return [
    ...history.map(entry => ({ kind: 'change' as const, at: entry.occurredAt, entry })),
    ...thread.flatMap(entry =>
      answers(entry) ? [] : [{ kind: 'comment' as const, at: entry.createdAt, entry, replies: repliesTo(entry.id) }]
    )
  ].toSorted(byTime)
}

const reactionWords = {
  thumbs_up: ['👍', 'thumbs up'],
  thumbs_down: ['👎', 'thumbs down'],
  heart: ['❤️', 'heart'],
  laugh: ['😄', 'laugh'],
  hooray: ['🎉', 'hooray'],
  confused: ['😕', 'confused'],
  eyes: ['👀', 'eyes'],
  rocket: ['🚀', 'rocket']
} satisfies Record<TaskThreadReaction, readonly [string, string]>

export const reactionEmoji = (reaction: TaskThreadReaction) => reactionWords[reaction][0]

export const reactionLabel = (reaction: TaskThreadReaction) => reactionWords[reaction][1]

/** A reaction toggle's accessible name, such as "thumbs up, 2, you reacted". */
export const reactionName = (reaction: TaskThreadReaction, count: number, reacted: boolean) =>
  [reactionLabel(reaction), count, ...(reacted ? ['you reacted'] : [])].join(', ')

type Named = { readonly id: string; readonly name: string }

const none = 'none'

const choice = (empty: string, options: readonly Named[], value: string | undefined) => {
  const items = [{ label: empty, value: none }, ...options.map(option => ({ label: option.name, value: option.id }))]

  return { items, value: value ?? none, shown: items.find(item => item.value === (value ?? none))?.label ?? empty }
}

/** The property panel's planning fields: a Milestone only from the Task's own Project, and the Repository on its own. */
export const planProperties = (
  task: Partial<Pick<TeamTask, 'projectId' | 'milestoneId' | 'repoBindingId'>>,
  projects: readonly (Named & { readonly milestones: readonly Named[] })[],
  repositories: readonly Named[]
) => ({
  project: { label: 'Project', ...choice('No project', projects, task.projectId) },
  milestone: {
    label: 'Milestone',
    disabled: task.projectId === undefined,
    ...choice(
      'No milestone',
      projects.find(project => project.id === task.projectId)?.milestones ?? [],
      task.milestoneId
    )
  },
  repository: { label: 'Repository', ...choice('No repository', repositories, task.repoBindingId) }
})

/** Where a thread entry a Run wrote leads: the artifact it names, else the Run. */
export const runLink = (metadata: TaskThreadEntry['metadata']) => {
  const { runId, artifactId } = metadata

  if (!RuntimeType.isString(runId)) return undefined

  return RuntimeType.isString(artifactId)
    ? { to: `/runs/${runId}#artifact-${artifactId}`, label: 'Open the artifact' }
    : { to: `/runs/${runId}`, label: 'Open the Run' }
}

export const priorities = [
  { value: 'none', label: 'No priority', icon: 'i-lucide-signal-zero' },
  { value: 'urgent', label: 'Urgent', icon: 'i-lucide-alert-octagon' },
  { value: 'high', label: 'High', icon: 'i-lucide-signal-high' },
  { value: 'medium', label: 'Medium', icon: 'i-lucide-signal-medium' },
  { value: 'low', label: 'Low', icon: 'i-lucide-signal-low' }
] as const

export const priorityLabel = (priority: TeamTask['priority']) =>
  priorities.find(candidate => candidate.value === priority)?.label ?? priority

type Change = TeamTaskHistory['items'][number]['change']

/** Names for the ids a history entry mentions. */
export type Names = {
  readonly state: (stateId: string) => string
  readonly person: (userId: string) => string
  readonly repository: (repoBindingId: string) => string
  readonly label: (labelId: string) => string
  readonly project: (projectId: string) => string
  readonly milestone: (milestoneId: string) => string
  readonly type: (typeId: string) => string
  /** A Task's key, when the page knows it. */
  readonly task: (taskId: string) => string | undefined
}

/** What a history entry did, as a sentence after the actor's name. */
export const describeChange = (change: Change, names: Names): string => {
  switch (change.event) {
    case 'TaskCreated':
      return 'created the Task'
    case 'TaskEdited':
      return [
        ...(change.title === undefined ? [] : [`renamed it to “${change.title}”`]),
        ...(change.description === undefined
          ? []
          : [change.description === '' ? 'removed the description' : 'edited the description']),
        ...(change.acceptanceCriteria === undefined ? [] : ['edited the Acceptance Criteria']),
        ...(change.promise === undefined ? [] : [change.promise === '' ? 'removed the Promise' : 'edited the Promise']),
        ...(change.outOfScope === undefined ? [] : ['edited what is out of scope'])
      ].join(' and ')
    case 'TaskStateChanged':
      return `moved it from ${names.state(change.fromStateId)} to ${names.state(change.toStateId)}${change.reason === undefined ? '' : `: “${change.reason}”`}`
    case 'TaskPrioritySet':
      return change.to === 'none' ? 'removed the Priority' : `set Priority to ${priorityLabel(change.to)}`
    case 'TaskAssigned':
      return `assigned it to ${names.person(change.assigneeId)}`
    case 'TaskUnassigned':
      return `unassigned ${names.person(change.previousAssigneeId)}`
    case 'TaskRepositorySet':
      return change.repoBindingId === undefined
        ? `took it out of ${change.previousRepoBindingId === undefined ? 'its repository' : names.repository(change.previousRepoBindingId)}`
        : `put it in ${names.repository(change.repoBindingId)}`
    case 'TaskReordered':
      return 'reordered it'
    case 'TaskLabelsChanged':
      return [
        ...(change.added.length === 0 ? [] : [`added ${labelsPhrase(change.added, names)}`]),
        ...(change.removed.length === 0 ? [] : [`removed ${labelsPhrase(change.removed, names)}`])
      ].join(' and ')
    case 'TaskPlanned':
      return describePlan(change, names)
    case 'TaskTypeChanged':
      return `changed its Type from ${names.type(change.previousTypeId)} to ${names.type(change.typeId)}`
    case 'TaskParentSet':
      if (change.parentId === undefined) {
        const previous = change.previousParentId === undefined ? undefined : names.task(change.previousParentId)

        return previous === undefined ? 'took it out of its parent' : `took it out of ${previous}`
      }

      return `made it a sub-task of ${names.task(change.parentId) ?? 'another Task'}`
    case 'TaskSnoozed':
      return `snoozed it until ${formatKitmanDate(change.until)}`
    case 'TaskUnsnoozed':
      return 'woke it from its snooze'
    case 'TaskMovedTeam':
      return `moved it from ${change.fromKey} to ${change.toKey}, into ${names.state(change.toStateId)}`
    case 'TriageRuleApplied':
      return 'matched it in Triage'
    case 'TaskRelated':
    case 'TaskUnrelated':
      return relationSentences[change.kind][change.inverse ? 1 : 0][change.event === 'TaskRelated' ? 0 : 1](
        change.otherTask.key
      )
  }
}

type Sentence = (key: string) => string

type RelationKind = TeamTaskRelations['items'][number]['kind']

/** By kind, then as the Task or its related end, the sentences for relating and for unrelating. */
const relationSentences: Record<RelationKind, readonly [readonly [Sentence, Sentence], readonly [Sentence, Sentence]]> =
  {
    blocks: [
      [key => `marked it as blocking ${key}`, key => `removed that it blocks ${key}`],
      [key => `marked it as blocked by ${key}`, key => `removed that it is blocked by ${key}`]
    ],
    related: [
      [key => `related it to ${key}`, key => `unrelated it from ${key}`],
      [key => `related it to ${key}`, key => `unrelated it from ${key}`]
    ],
    duplicate: [
      [key => `marked it as a duplicate of ${key}`, key => `removed that it duplicates ${key}`],
      [key => `marked ${key} as a duplicate of it`, key => `removed that ${key} duplicates it`]
    ]
  }

/** How a Relation reads from the Task that lists it. */
export const relationLabel = (kind: RelationKind, inverse: boolean) =>
  ({
    blocks: inverse ? 'Blocked by' : 'Blocks',
    related: 'Related',
    duplicate: inverse ? 'Duplicated by' : 'Duplicate of'
  })[kind]

/** `blocked-by` is a `blocks` Relation from the other Task. */
export type RelationAdd = 'blocked-by' | 'blocks' | 'related' | 'duplicate'

const relationRowOrder = [
  { label: 'Blocked by', add: 'blocked-by' },
  { label: 'Blocks', add: 'blocks' },
  { label: 'Related', add: 'related' },
  { label: 'Duplicate of', add: 'duplicate' },
  { label: 'Duplicated by', add: undefined }
] as const satisfies readonly { label: string; add: RelationAdd | undefined }[]

export const relationRows = <Item extends { readonly kind: RelationKind; readonly inverse: boolean }>(
  items: readonly Item[]
) =>
  relationRowOrder.flatMap(({ label, add }) => {
    const held = items.filter(item => relationLabel(item.kind, item.inverse) === label)

    return add === undefined && held.length === 0 ? [] : [{ label, items: held, add }]
  })

export const assigneeShown = (
  personName: string | undefined,
  agent: { readonly loop: { readonly title: string } } | undefined
) =>
  personName !== undefined
    ? { label: personName, kind: 'person' as const }
    : agent !== undefined
      ? { label: `${agent.loop.title} agent`, kind: 'agent' as const }
      : { label: 'Unassigned', kind: 'nobody' as const }

const milestoneCauses = {
  started: 'as its Run started',
  completed: 'as its Run completed',
  failed: 'as its Run failed',
  blocked: 'as its Run was blocked',
  change_request_opened: 'as its ChangeRequest opened',
  merged: 'as its ChangeRequest merged',
  released: 'as a Release shipped it'
}

/** Who made a change in a Triage Rule's or triage duty's name, rather than Kitman's. */
export const causeActor = (cause: TeamTaskHistory['items'][number]['cause']) => {
  if (cause.kind === 'triage_rule') return `Triage Rule “${cause.ruleName}”`

  return cause.kind === 'triage_responsibility' ? 'Triage duty' : undefined
}

type HistoryEntry = TeamTaskHistory['items'][number]

const changeIcons = {
  TaskCreated: 'i-lucide-circle-plus',
  TaskEdited: 'i-lucide-pencil',
  TaskStateChanged: 'i-lucide-circle-arrow-right',
  TaskMovedTeam: 'i-lucide-circle-arrow-right',
  TaskPlanned: 'i-lucide-folder-kanban',
  TaskPrioritySet: 'i-lucide-signal',
  TaskAssigned: 'i-lucide-user-round',
  TaskUnassigned: 'i-lucide-user-round-x',
  TaskRepositorySet: 'i-lucide-git-branch',
  TaskLabelsChanged: 'i-lucide-tag',
  TaskTypeChanged: 'i-lucide-shapes',
  TaskParentSet: 'i-lucide-list-tree',
  TaskRelated: 'i-lucide-link',
  TaskUnrelated: 'i-lucide-unlink',
  TaskReordered: 'i-lucide-arrow-up-down',
  TaskSnoozed: 'i-lucide-alarm-clock',
  TaskUnsnoozed: 'i-lucide-alarm-clock-off',
  TriageRuleApplied: 'i-lucide-inbox'
} satisfies Record<Change['event'], string>

const causeIcons: Partial<Record<HistoryEntry['cause']['kind'], string>> = {
  change_request: 'i-lucide-git-pull-request',
  release: 'i-lucide-rocket'
}

/** An Activity entry's icon: the Run, ChangeRequest or Release milestone that caused it, else what it changed. */
export const activityIcon = (entry: Pick<HistoryEntry, 'change' | 'cause'>) => {
  if (describeCause(entry.cause) !== undefined) return causeIcons[entry.cause.kind] ?? 'i-lucide-play'

  return changeIcons[entry.change.event]
}

export type ActorLookups = {
  readonly person: (userId: string) => string | undefined
  /** A Run's Loop title, when the reader may read the Run. */
  readonly run: (runId: string) => string | undefined
  readonly runner: (agentIdentityId: string) => { readonly id: string; readonly name: string } | undefined
}

export type ActivityActor = { readonly label: string; readonly to?: string }

const runActorPrefix = 'run:'

export const actorRunId = (actorId: string) =>
  actorId.startsWith(runActorPrefix) ? actorId.slice(runActorPrefix.length) : undefined

export const activityActor = (
  actor: { readonly type: 'human' | 'agent' | 'delegated_agent' | 'system'; readonly id: string },
  lookups: ActorLookups,
  cause?: HistoryEntry['cause']
): ActivityActor => {
  const named = cause === undefined ? undefined : causeActor(cause)

  if (named !== undefined) return { label: named }

  if (actor.type === 'human') return { label: lookups.person(actor.id) ?? 'Someone' }

  if (actor.type === 'system') return { label: 'Kitman' }

  const runId = actorRunId(actor.id)

  if (runId !== undefined) {
    const loop = lookups.run(runId)

    return { label: loop === undefined ? 'A Run' : `The ${loop} Run`, to: `/runs/${encodeURIComponent(runId)}` }
  }

  const runner = lookups.runner(actor.id)

  return runner === undefined
    ? { label: 'An agent' }
    : { label: runner.name, to: `/runners?runner=${encodeURIComponent(runner.id)}` }
}

/** Undefined when the actor already links to the same Run. */
export const causeRunPath = (cause: HistoryEntry['cause'], actor: ActivityActor) => {
  const path = cause.kind === 'run' ? `/runs/${encodeURIComponent(cause.runId)}` : undefined

  return path === actor.to ? undefined : path
}

/** A note's Run link, unless its author already links to the same page. */
export const noteRunLink = (metadata: TaskThreadEntry['metadata'], author: ActivityActor) => {
  const link = runLink(metadata)

  return link?.to === author.to ? undefined : link
}

/** Why a history entry happened, when a Run, ChangeRequest or Release reaching a milestone caused it. */
export const describeCause = (cause: TeamTaskHistory['items'][number]['cause']) => {
  if (cause.kind === 'release' && cause.release !== undefined)
    return `as Release ${cause.release.tag} of ${cause.release.repository} shipped it`

  return 'milestone' in cause && cause.milestone !== undefined ? milestoneCauses[cause.milestone] : undefined
}

const describePlan = (change: Extract<Change, { event: 'TaskPlanned' }>, names: Names) => {
  if (change.projectId === undefined)
    return `took it out of the Project ${names.project(change.previousProjectId ?? '')}`

  if (change.milestoneId !== undefined)
    return `put it in the Project ${names.project(change.projectId)}, Milestone ${names.milestone(change.milestoneId)}`

  return change.projectId === change.previousProjectId && change.previousMilestoneId !== undefined
    ? `took it out of the Milestone ${names.milestone(change.previousMilestoneId)}`
    : `put it in the Project ${names.project(change.projectId)}`
}

const labelsPhrase = (ids: readonly string[], names: Names) => {
  const named = ids.map(names.label)

  return named.length === 1
    ? `the Label ${named[0]}`
    : `the Labels ${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
}
