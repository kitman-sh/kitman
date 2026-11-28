import {
  type ContextPackResult,
  type Decision,
  type Memory,
  type Proposal,
  type RepoBinding,
  type Session,
  type SessionUpdate,
  type Task,
  type TaskAsset,
  type TaskDependencyView,
  type TaskDependencyTaskReference,
  type TaskExecutionRecord,
  type TaskLink,
  type TaskThreadEntry
} from '@kitman/core'
import { AssetList } from '../components/asset-list'
import { LinkList } from '../components/link-list'
import { QuestionAnswer } from '../components/question-answer'
import { ScrollableLinesPanel, type PanelLine } from '../components/scrollable-panel'
import { openQuestionIds, ThreadTimeline } from '../components/thread-timeline'

export type WorkPanel = 'tasks' | 'detail' | 'thread' | 'answer' | 'links' | 'assets'

type TasksScreenProps = {
  readonly tasks: readonly Task[]
  readonly selectedTask: Task | undefined
  readonly boardFilter?: string | undefined
  readonly threadEntries: readonly TaskThreadEntry[]
  readonly links: readonly TaskLink[]
  readonly assets: readonly TaskAsset[]
  readonly dependencies?: readonly TaskDependencyView[] | undefined
  readonly sessions?: readonly Session[] | undefined
  readonly sessionUpdates?: readonly SessionUpdate[] | undefined
  readonly executionRecord?: TaskExecutionRecord | undefined
  readonly contextPacks?: readonly ContextPackResult[] | undefined
  readonly memories?: readonly Memory[] | undefined
  readonly proposals?: readonly Proposal[] | undefined
  readonly decisions?: readonly Decision[] | undefined
  readonly repoBindings?: readonly RepoBinding[] | undefined
  readonly repoBindingsError?: string | undefined
  readonly liveState?: string | undefined
  readonly answerDraft?: string | undefined
  readonly answerEditing?: boolean | undefined
  readonly focusedPanel?: WorkPanel | undefined
  readonly scrollOffsets?: Partial<Record<WorkPanel, number>> | undefined
  readonly onAnswerDraftChange?: ((draft: string) => void) | undefined
  readonly onAnswer?: ((questionEntryId: string, content: string) => void) | undefined
}

export function TasksScreen(props: TasksScreenProps) {
  const openQuestion = () => {
    const openIds = new Set(openQuestionIds(props.threadEntries))

    return props.threadEntries.find(entry => openIds.has(entry.id))
  }

  if (props.tasks.length === 0) {
    return (
      <box flexDirection="row" gap={1} width="100%" height="100%" overflow="hidden">
        <ScrollableLinesPanel
          title="Tasks"
          width="35%"
          focused={props.focusedPanel === 'tasks'}
          lines={[{ text: props.boardFilter ? `Filter: ${props.boardFilter}` : 'No Tasks yet.' }]}
          visibleLineCount={20}
        />
        <ScrollableLinesPanel
          title="Next step"
          width="65%"
          borderColor="cyan"
          focused={props.focusedPanel === 'detail'}
          lines={emptyTeamLines()}
          scrollOffset={props.scrollOffsets?.detail}
          visibleLineCount={20}
        />
      </box>
    )
  }

  return (
    <box flexDirection="row" gap={1} width="100%" height="100%" overflow="hidden">
      <ScrollableLinesPanel
        title="Tasks"
        width="35%"
        focused={props.focusedPanel === 'tasks'}
        lines={taskLines(props.tasks, props.selectedTask, props.boardFilter ?? '')}
        scrollOffset={props.scrollOffsets?.tasks}
        visibleLineCount={24}
        emptyText="No Tasks in this Team."
      />
      <box flexDirection="column" width="65%" height="100%" flexGrow={1} flexShrink={1} overflow="hidden" gap={1}>
        {props.selectedTask ? (
          <ScrollableLinesPanel
            title="Detail"
            borderColor="cyan"
            focused={props.focusedPanel === 'detail'}
            height={12}
            flexShrink={0}
            lines={detailLines({
              task: props.selectedTask,
              threadEntries: props.threadEntries,
              sessions: props.sessions ?? [],
              sessionUpdates: props.sessionUpdates ?? [],
              dependencies: props.dependencies ?? [],
              executionRecord: props.executionRecord,
              contextPacks: props.contextPacks ?? [],
              memories: props.memories ?? [],
              proposals: props.proposals ?? [],
              decisions: props.decisions ?? [],
              repoBindings: props.repoBindings ?? [],
              repoBindingsError: props.repoBindingsError,
              liveState: props.liveState,
              links: props.links,
              assets: props.assets
            })}
            scrollOffset={props.scrollOffsets?.detail}
            visibleLineCount={10}
          />
        ) : (
          <ScrollableLinesPanel
            title="Detail"
            focused={props.focusedPanel === 'detail'}
            height={8}
            flexShrink={0}
            lines={[{ text: 'Select a Task.' }]}
            scrollOffset={props.scrollOffsets?.detail}
            visibleLineCount={4}
          />
        )}
        <ThreadTimeline
          entries={props.threadEntries}
          focused={props.focusedPanel === 'thread'}
          flexGrow={4}
          flexShrink={1}
          minHeight={6}
          scrollOffset={props.scrollOffsets?.thread}
          visibleLineCount={10}
        />
        <QuestionAnswer
          question={openQuestion()}
          draft={props.answerDraft ?? ''}
          editing={props.answerEditing === true}
          focused={props.focusedPanel === 'answer'}
          flexGrow={1}
          flexShrink={1}
          minHeight={5}
          {...(props.onAnswerDraftChange ? { onDraftChange: props.onAnswerDraftChange } : {})}
          onAnswer={(questionEntryId, content) => props.onAnswer?.(questionEntryId, content)}
        />
        <LinkList
          links={props.links}
          focused={props.focusedPanel === 'links'}
          flexGrow={1}
          flexShrink={1}
          minHeight={3}
          scrollOffset={props.scrollOffsets?.links}
        />
        <AssetList
          assets={props.assets}
          focused={props.focusedPanel === 'assets'}
          flexGrow={1}
          flexShrink={1}
          minHeight={3}
          scrollOffset={props.scrollOffsets?.assets}
        />
      </box>
    </box>
  )
}

function emptyTeamLines(): readonly PanelLine[] {
  return [
    { text: 'No Tasks yet' },
    { text: 'Tasks come from your tracker, a plan, or `kitman run start <loop> "<words>"`.' },
    { text: 'R: refresh    Q: quit' }
  ]
}

function taskLines(tasks: readonly Task[], selectedTask: Task | undefined, boardFilter: string): readonly PanelLine[] {
  return [
    { text: 'j/k select | / filter', fg: '#94A3B8' },
    ...(boardFilter.length > 0 ? [{ text: `Filter: ${boardFilter}`, fg: '#FACC15' }] : []),
    ...tasks.map(task => {
      const selected = task.id === selectedTask?.id

      return { text: taskListLine(task, selected), fg: selected ? '#22C55E' : '#F8FAFC' }
    })
  ]
}

type DetailLinesInput = {
  readonly task: Task
  readonly threadEntries: readonly TaskThreadEntry[]
  readonly sessions: readonly Session[]
  readonly sessionUpdates: readonly SessionUpdate[]
  readonly dependencies: readonly TaskDependencyView[]
  readonly executionRecord: TaskExecutionRecord | undefined
  readonly contextPacks: readonly ContextPackResult[]
  readonly memories: readonly Memory[]
  readonly proposals: readonly Proposal[]
  readonly decisions: readonly Decision[]
  readonly repoBindings: readonly RepoBinding[]
  readonly repoBindingsError: string | undefined
  readonly liveState: string | undefined
  readonly links: readonly TaskLink[]
  readonly assets: readonly TaskAsset[]
}

function detailLines(input: DetailLinesInput): readonly PanelLine[] {
  const {
    task,
    threadEntries,
    sessions,
    sessionUpdates,
    dependencies,
    executionRecord,
    contextPacks,
    memories,
    proposals,
    decisions,
    repoBindings,
    repoBindingsError,
    liveState: _liveState,
    links,
    assets
  } = input

  return [
    { text: taskTitleLine(task, sessions, sessionUpdates) },
    { text: taskDetailStatusLine(task) },
    { text: taskDetailSessionsLine(sessions) },
    { text: dependencySummaryLine(dependencies), fg: '#94A3B8' },
    ...(task.description
      ? [{ text: `Description: ${compactText(task.description, 120)}` }]
      : [{ text: 'Description: none', fg: '#94A3B8' }]),
    { text: taskCoreSourceLine(task) },
    { text: acceptanceCollaborationLine(task, threadEntries) },
    { text: executionContextMemoryDeliveryLine(executionRecord, contextPacks, memories, links, assets) },
    {
      text: runtimeReadinessLine(repoBindings, repoBindingsError),
      fg:
        repoBindingsError === undefined && repoBindings.some(binding => binding.status === 'active')
          ? '#22C55E'
          : '#FACC15'
    },
    { text: taskTimestampsLine(task) },
    ...(task.promise === undefined ? [] : [{ text: `Promise: ${compactText(task.promise, 120)}` }]),
    { text: taskAcceptanceLine(task) },
    ...(task.outOfScope === undefined ? [] : [{ text: taskOutOfScopeLine(task.outOfScope) }]),
    { text: collaborationSummaryLine(threadEntries) },
    { text: executionRecordSummaryLine(executionRecord) },
    { text: contextPackSummaryLine(contextPacks) },
    { text: contextRefreshLine(contextPacks.length) },
    { text: memorySummaryLine(memories) },
    {
      text: proposalReviewSummaryLine(proposals),
      fg: proposals.some(proposal => proposal.status === 'proposed' || proposal.status === 'in_review')
        ? '#FACC15'
        : '#94A3B8'
    },
    { text: decisionContextSummaryLine(decisions), fg: decisions.length > 0 ? '#38BDF8' : '#94A3B8' },
    { text: deliverySummaryLine(links, assets) },
    ...sessions.slice(0, 3).map(session => ({ text: pastSessionLine(session), fg: '#94A3B8' }))
  ]
}

function taskListLine(task: Task, selected: boolean) {
  return `${selected ? '>' : ' '} ${task.taskKey} ${task.title} [${task.state.name}]`
}

function taskTitleLine(task: Task, sessions: readonly Session[], updates: readonly SessionUpdate[]) {
  const markers = [
    sessions[0] === undefined ? undefined : `Session ${sessions[0].id}`,
    updates[0] === undefined ? undefined : `Update ${updates[0].id}`
  ].filter((marker): marker is string => marker !== undefined)

  return markers.length === 0 ? task.title : `${task.title} | ${markers.join(' | ')}`
}

function taskDetailStatusLine(task: Task) {
  return `State: ${task.state.name} | Priority: ${task.priority}`
}

function taskTimestampsLine(task: Task) {
  return `Created: ${compactTimestamp(task.createdAt)} | Updated: ${compactTimestamp(task.updatedAt)}`
}

function taskAcceptanceLine(task: Task) {
  if (task.acceptanceCriteria.length === 0) return 'Acceptance criteria: none'

  return `Acceptance criteria: ${task.acceptanceCriteria.length} | ${compactText(task.acceptanceCriteria.join('; '), 120)}`
}

function taskOutOfScopeLine(outOfScope: readonly string[]) {
  return `Out of scope: ${outOfScope.length} | ${compactText(outOfScope.join('; '), 120)}`
}

function collaborationSummaryLine(entries: readonly TaskThreadEntry[]) {
  const openQuestions = openQuestionIds(entries).length
  const blockers = countKind(entries, 'blocker')
  const decisions = countKind(entries, 'decision')
  const findings = countKind(entries, 'finding')
  const handoffs = countKind(entries, 'handoff')

  return `Collaboration: ${entries.length} entries | ${openQuestions} open questions | ${blockers} blockers | ${decisions} decisions | ${findings} findings | ${handoffs} handoffs`
}

function executionRecordSummaryLine(executionRecord: TaskExecutionRecord | undefined) {
  const entries = executionRecord?.items ?? []
  const attempts = entries.filter(entry => entry.kind === 'step_attempt')
  const running = attempts.filter(entry => entry.stepAttempt.status === 'running').length
  const failed = attempts.filter(entry => entry.stepAttempt.status === 'failed').length
  const completed = attempts.filter(entry => entry.stepAttempt.status === 'completed').length

  return `Execution record: ${entries.length} entries | ${attempts.length} attempts | ${running} running | ${failed} failed | ${completed} completed`
}

function contextPackSummaryLine(contextPacks: readonly ContextPackResult[]) {
  if (contextPacks.length === 0) return 'ContextPacks: none loaded'

  return `ContextPacks: ${contextPacks.map(pack => `${pack.mode}:${pack.contextPackId}`).join(', ')}`
}

function contextRefreshLine(contextPackCount: number) {
  const refetch = contextPackCount > 0 ? 'latest fetched' : 'not generated yet'

  return `Context state: ${refetch} | refreshes when the Task detail reloads`
}

function memorySummaryLine(memories: readonly Memory[]) {
  if (memories.length === 0) return 'Memory: none visible'
  const accepted = memories.filter(memory => memory.status === 'accepted').length
  const proposed = memories.filter(memory => memory.status === 'proposed').length
  const scopes = [...new Set(memories.map(memory => memory.scopeType))].join(', ')

  return `Memory: ${memories.length} visible | ${accepted} accepted | ${proposed} proposed | scopes ${scopes}`
}

function proposalReviewSummaryLine(proposals: readonly Proposal[]) {
  if (proposals.length === 0) return 'Proposals: none visible'

  const reviewable = proposals.filter(
    proposal => proposal.status === 'proposed' || proposal.status === 'in_review'
  ).length

  const latest = proposals[0]
  const latestLabel = latest === undefined ? '' : ` | latest ${latest.status} ${compactText(latest.title, 80)}`

  return `Proposals: ${proposals.length} visible | ${reviewable} reviewable${latestLabel}`
}

function decisionContextSummaryLine(decisions: readonly Decision[]) {
  if (decisions.length === 0) return 'Decisions: none active'
  const latest = decisions[0]
  const latestLabel = latest === undefined ? '' : ` | latest ${compactText(latest.title, 80)}`

  return `Decisions: ${decisions.length} active${latestLabel}`
}

function deliverySummaryLine(links: readonly TaskLink[], assets: readonly TaskAsset[]) {
  return `Delivery: ${links.length} links | ${assets.length} assets | downloads require explicit URL request`
}

function countKind(entries: readonly TaskThreadEntry[], kind: TaskThreadEntry['kind']) {
  return entries.filter(entry => entry.kind === kind).length
}

function compactTimestamp(value: string) {
  return value.slice(0, 16).replace('T', ' ')
}

function compactText(value: string, maxLength: number) {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`
}

function taskDetailSessionsLine(sessions: readonly Session[]) {
  return `Previous sessions: ${sessions.length}`
}

function dependencySummaryLine(dependencies: readonly TaskDependencyView[]) {
  const first = dependencies[0]

  return `Built after: ${dependencies.length}${first === undefined ? '' : ` | ${dependencyTaskShortLabel(first.blockingTask)}`}`
}

function dependencyTaskShortLabel(task: TaskDependencyTaskReference) {
  if (task.redacted)
    return `[redacted] ${task.taskId ?? 'hidden-task'}${task.teamId === undefined ? '' : ` (${task.teamId})`}`

  return task.title
}

function taskCoreSourceLine(task: Task) {
  const labels = task.labels.length > 0 ? task.labels.join(', ') : 'none'

  return `Key: ${task.taskKey} | Labels: ${labels}`
}

function acceptanceCollaborationLine(task: Task, entries: readonly TaskThreadEntry[]) {
  const openQuestions = openQuestionIds(entries).length
  const blockers = countKind(entries, 'blocker')
  const decisions = countKind(entries, 'decision')
  const findings = countKind(entries, 'finding')
  const handoffs = countKind(entries, 'handoff')

  return `Acceptance criteria: ${task.acceptanceCriteria.length} | Collab: ${entries.length} | open ${openQuestions} | blockers ${blockers} | decisions ${decisions} | findings ${findings} | handoffs ${handoffs}`
}

function executionContextMemoryDeliveryLine(
  executionRecord: TaskExecutionRecord | undefined,
  contextPacks: readonly ContextPackResult[],
  memories: readonly Memory[],
  links: readonly TaskLink[],
  assets: readonly TaskAsset[]
) {
  const context =
    contextPacks.length === 0 ? 'none' : contextPacks.map(pack => `${pack.mode}:${pack.contextPackId}`).join(',')

  return `Execution record: ${executionRecord?.items.length ?? 0} | Memory:${memories.length} | Delivery:${links.length}L/${assets.length}A | ContextPacks:${context}`
}

function runtimeReadinessLine(repoBindings: readonly RepoBinding[], repoBindingsError: string | undefined) {
  if (repoBindingsError !== undefined)
    return `Runtime readiness: RepoBinding list unavailable | ${compactText(repoBindingsError, 80)}`
  const active = repoBindings.filter(binding => binding.status === 'active')

  if (active.length === 0)
    return 'Runtime readiness: RepoBinding missing | add repo/config/tools before local ready or remote pickup'
  const repos = active.map(binding => `${binding.provider}:${binding.owner}/${binding.name}`).join(',')

  return `Runtime readiness: ${repos} | Runners need matching healthy capabilities`
}

function pastSessionLine(session: Session) {
  const actor = session.agentName ?? session.actorName ?? session.actorType

  return `  past | ${session.id} | ${session.status} | ${actor}${session.summary ? ` | ${session.summary}` : ''}`
}
