import type {
  Session,
  SessionUpdate,
  Task,
  TaskAsset,
  TaskDependencyView,
  TaskLink,
  TaskThreadEntry
} from '@kitman/core'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { testRender } from '@opentui/solid'
import { createSignal } from 'solid-js'
import { QuestionAnswer } from './question-answer'
import { AssetList } from './asset-list'
import { LinkList } from './link-list'
import { ThreadTimeline, openQuestionIds, sourceSessionLabel } from './thread-timeline'
import { TasksScreen } from '../screens/tasks'

const task: Task = {
  id: 'task-1',
  taskKey: 'KIT-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  number: 1,
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  revision: 1,
  title: 'Implement collaboration hub',
  state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' },
  projectedStatus: shownTaskStatus({ name: 'In Progress', category: 'started' }),
  acceptanceCriteria: [],
  labels: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const entries: readonly TaskThreadEntry[] = [
  {
    id: 'question-123456789',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    sessionId: 'session-123456789',
    sourceSession: {
      id: 'session-123456789',
      actorType: 'agent',
      agentIdentityId: 'agent-1',
      agentName: 'Hermes',
      runtimeProfile: 'local-tui',
      modelProvider: 'openai',
      modelName: 'gpt-5.5',
      startedAt: '2026-01-01T00:00:00.000Z'
    },
    kind: 'question',
    content: 'Which branch should I target?',
    metadata: {},
    actorType: 'agent',
    actorId: 'agent-1',
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'answer-1',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    kind: 'answer',
    replyToEntryId: 'answered-question',
    content: 'Use main for the answered question.',
    metadata: {},
    actorType: 'human',
    actorId: 'user-1',
    createdAt: '2026-01-01T00:01:00.000Z'
  },
  {
    id: 'answered-question',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    kind: 'question',
    content: 'This question is already answered.',
    metadata: {},
    actorType: 'agent',
    actorId: 'agent-1',
    createdAt: '2026-01-01T00:02:00.000Z'
  }
]

const links: readonly TaskLink[] = [
  {
    id: 'link-1',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    kind: 'merge_request',
    url: 'https://gitlab.example.com/project/merge_requests/1',
    title: 'Draft MR',
    provider: 'gitlab',
    metadata: {},
    createdByActorType: 'agent',
    createdByActorId: 'agent-1',
    createdAt: '2026-01-01T00:03:00.000Z'
  }
]

const assets: readonly TaskAsset[] = [
  {
    id: 'asset-1',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    filename: 'report.txt',
    contentType: 'text/plain',
    byteSize: 11,
    checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    status: 'available',
    createdByActorType: 'agent',
    createdByActorId: 'agent-1',
    createdAt: '2026-01-01T00:04:00.000Z',
    updatedAt: '2026-01-01T00:04:00.000Z'
  }
]

const sessions: readonly Session[] = [
  {
    id: 'session-visible-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    actorType: 'agent',
    actorId: 'agent-1',
    agentName: 'Hermes',
    status: 'active',
    summary: 'Dogfood handoff session',
    startedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
]

const sessionUpdates: readonly SessionUpdate[] = [
  {
    id: 'update-visible-1',
    sessionId: 'session-visible-1',
    taskId: 'task-1',
    kind: 'decision',
    content: 'Surface SessionUpdate IDs in the TUI.',
    metadata: {},
    createdAt: '2026-01-01T00:01:00.000Z'
  }
]

const dependencies: readonly TaskDependencyView[] = [
  {
    id: 'dependency-1',
    workspaceId: 'ws_1',
    dependentTask: {
      redacted: false,
      taskId: 'task-1',
      teamId: 'team-1',
      taskKey: 'KIT-1',
      title: 'Implement collaboration hub',
      state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
    },
    blockingTask: {
      redacted: true,
      taskId: 'task-2',
      teamId: 'team-2'
    },
    reason: 'Needs hidden Team work first.',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
]

if (openQuestionIds(entries).join(',') !== 'question-123456789') {
  throw new Error('Open question derivation did not exclude answered questions')
}

const firstSourceSession = entries[0]?.sourceSession

if (!firstSourceSession || sourceSessionLabel(firstSourceSession) !== 'Hermes | local-tui | openai/gpt-5.5') {
  throw new Error(
    `Unexpected source Session label: ${firstSourceSession ? sourceSessionLabel(firstSourceSession) : 'missing'}`
  )
}

const [answers, setAnswers] = createSignal<string[]>([])

const result = await testRender(
  () => (
    <box flexDirection="column" gap={1}>
      <ThreadTimeline entries={entries} />
      <QuestionAnswer
        question={entries[0]}
        draft="Use main."
        editing
        onAnswer={(questionEntryId, content) => setAnswers([...answers(), `${questionEntryId}:${content}`])}
      />
      <LinkList links={links} />
      <AssetList assets={assets} />
      <TasksScreen
        tasks={[task]}
        selectedTask={task}
        threadEntries={entries}
        links={links}
        assets={assets}
        sessions={sessions}
        sessionUpdates={sessionUpdates}
        dependencies={dependencies}
        answerDraft="Use main."
        onAnswer={(questionEntryId, content) => setAnswers([...answers(), `screen:${questionEntryId}:${content}`])}
      />
    </box>
  ),
  { width: 160, height: 100 }
)

try {
  await result.renderOnce()
  const frame = result.captureCharFrame()

  if (!frame.includes('Open question needs answer.')) throw new Error('Thread timeline did not highlight open question')

  if (!frame.includes('Hermes | local-tui')) throw new Error('Thread timeline did not render source Session label')

  if (!frame.includes('State:')) throw new Error('Task detail did not render Task state')

  if (!frame.includes('session-visible-1')) throw new Error('Task detail did not render Session IDs')

  if (!frame.includes('update-visible-1')) throw new Error('Task detail did not render SessionUpdate IDs')

  if (!frame.includes('[redacted] task-2 (team-2)'))
    throw new Error('Task detail did not render redacted dependency stubs')

  if (!frame.includes('Built after: 1')) throw new Error('Task detail did not render build order')

  if (!frame.includes('Draft MR')) throw new Error('Link list did not render delivery artifact')

  if (!frame.includes('report.txt')) throw new Error('Asset list did not render Task assets')

  if (!frame.includes('agent:agent-1')) throw new Error('Asset list did not render asset actor attribution')

  result.mockInput.pressKey('\r', { meta: true })

  if (!answers().some(answer => answer.endsWith('question-123456789:Use main.')))
    throw new Error(`Question answer callback was not invoked: ${answers().join(',')}`)
} finally {
  result.renderer.destroy()
}

const overflowEntry = entries[0]

if (!overflowEntry) throw new Error('Missing overflow thread fixture')

const overflowLink = links[0]

const overflowAsset = assets[0]

if (!overflowLink || !overflowAsset) throw new Error('Missing overflow collaboration fixtures')

const overflowingThreadEntries: readonly TaskThreadEntry[] = [
  {
    ...overflowEntry,
    id: 'overflow-question',
    content: Array.from({ length: 24 }, (_, index) => `thread-overflow-line-${index}`).join('\n')
  }
]

const overflowResult = await testRender(
  () => (
    <TasksScreen
      tasks={[task]}
      selectedTask={task}
      threadEntries={overflowingThreadEntries}
      links={[{ ...overflowLink, title: 'Links panel remains visible' }]}
      assets={[{ ...overflowAsset, filename: 'asset-panel-remains-visible.txt' }]}
      answerDraft="A long draft answer that should stay inside the answer panel"
    />
  ),
  { width: 90, height: 40 }
)

try {
  await overflowResult.renderOnce()
  const frame = overflowResult.captureCharFrame()

  if (frame.includes('thread-overflow-line-23'))
    throw new Error(`Thread content escaped its panel instead of requiring scroll:\n${frame}`)

  if (!frame.includes('Links')) throw new Error(`Links panel was hidden by overflowing thread content:\n${frame}`)

  if (!frame.includes('Assets')) throw new Error(`Assets panel was hidden by overflowing thread content:\n${frame}`)
} finally {
  overflowResult.renderer.destroy()
}

process.stdout.write('TUI collaboration smoke ok\n')
