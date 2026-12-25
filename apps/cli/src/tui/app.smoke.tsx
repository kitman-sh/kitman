import { TestFailure } from '@kitman/core/test-failure'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import { testRender } from '@opentui/solid'
import {
  LiveEventTypes,
  type ContextPackResult,
  type LiveEvent,
  type Memory,
  type Session,
  type Task,
  type TaskAsset,
  type TaskDependencyView,
  type TaskExecutionRecord,
  type TaskLink,
  type TaskThreadEntry
} from '@kitman/core'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { applyLiveEvents, createLiveProjectionState } from '@kitman/live'
import * as BunServices from '@effect/platform-bun/BunServices'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Console from 'effect/Console'
import * as FileSystem from 'effect/FileSystem'
import { KitmanTuiApp, type KitmanTuiRuntime, type TuiStartupSnapshot } from './app'
import { TasksScreen } from './screens/tasks'
import { waitForFrame } from './smoke-support'

function main() {
  return Effect.gen(function* () {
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
      title: 'Fix real TUI wiring',
      description: 'Expose enough Task detail to supervise agent work from the terminal.',
      state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' },
      projectedStatus: shownTaskStatus({ name: 'In Progress', category: 'started' }),
      acceptanceCriteria: ['Detail shows execution state', 'Detail shows context and memory state'],
      labels: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }

    const secondTask: Task = {
      ...task,
      id: 'task-2',
      title: 'Second selectable Task',
      state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' },
      projectedStatus: shownTaskStatus({ name: 'Todo', category: 'unstarted' })
    }

    const blockedTask: Task = {
      ...task,
      id: 'task-blocked',
      title: 'Blocked dependency Task',
      state: { id: 'team-1:Blocked', name: 'Blocked', category: 'unstarted' }
    }

    const reviewTask: Task = {
      ...task,
      id: 'task-review',
      title: 'Review ready Task',
      state: { id: 'team-1:In Review', name: 'In Review', category: 'started' }
    }

    const backlogTask: Task = {
      ...task,
      id: 'task-backlog',
      title: 'Backlog triage Task',
      state: { id: 'team-1:Backlog', name: 'Backlog', category: 'backlog' }
    }

    const entries: readonly TaskThreadEntry[] = [
      {
        id: 'question-1',
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'question',
        content: 'Which functionality should be visible?',
        metadata: {},
        actorType: 'agent',
        actorId: 'agent-1',
        createdAt: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 'decision-1',
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'decision',
        content: 'Render rich detail in the existing scrollable detail panel.',
        metadata: {},
        actorType: 'human',
        actorId: 'user-1',
        delegatedByUserId: 'user-owner',
        createdAt: '2026-01-01T00:01:00.000Z'
      },
      {
        id: 'blocker-1',
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'blocker',
        content: 'Needs dependency data.',
        metadata: {},
        actorType: 'agent',
        actorId: 'agent-1',
        createdAt: '2026-01-01T00:02:00.000Z'
      },
      {
        id: 'finding-1',
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'finding',
        content: 'Task detail can reuse typed SDK methods.',
        metadata: {},
        actorType: 'agent',
        actorId: 'agent-1',
        createdAt: '2026-01-01T00:03:00.000Z'
      },
      {
        id: 'handoff-1',
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'handoff',
        content: 'Continue with render coverage.',
        metadata: {},
        actorType: 'agent',
        actorId: 'agent-1',
        createdAt: '2026-01-01T00:04:00.000Z'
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

    const dependency: TaskDependencyView = {
      id: 'dependency-1',
      workspaceId: 'ws_1',
      dependentTask: {
        redacted: false,
        taskId: 'task-1',
        teamId: 'team-1',
        taskKey: 'KIT-1',
        title: 'Fix real TUI wiring',
        state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' }
      },
      blockingTask: {
        redacted: false,
        taskId: 'task-2',
        teamId: 'team-1',
        taskKey: 'KIT-2',
        title: 'Prepare dependency service',
        state: { id: 'team-1:In Review', name: 'In Review', category: 'started' }
      },
      reason: 'Needs dependency reads first.',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }

    const pastSession: Session = {
      id: 'session-past-1',
      workspaceId: 'ws_1',
      teamId: 'team-1',
      taskId: 'task-1',
      actorType: 'agent',
      actorId: 'agent-1',
      actorName: 'Hermes',
      status: 'ended',
      summary: 'Previous implementation pass completed.',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:10:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:10:00.000Z'
    }

    const executionRecord: TaskExecutionRecord = {
      taskId: 'task-1',
      items: [
        {
          id: 'session:session-past-1',
          taskId: 'task-1',
          occurredAt: '2026-01-01T00:00:00.000Z',
          kind: 'session',
          session: {
            id: 'session-past-1',
            actorType: 'human',
            actorId: 'user-1',
            status: 'ended',
            startedAt: '2026-01-01T00:00:00.000Z',
            endedAt: '2026-01-01T00:10:00.000Z',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:10:00.000Z'
          }
        }
      ],
      pageInfo: { limit: 100, hasNextPage: false },
      freshness: { generatedAt: '2026-01-01T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
    }

    const contextPacks: readonly ContextPackResult[] = [
      {
        contextPackId: 'context-pack-latest',
        mode: 'implementation',
        contentMarkdown: '# Context'
      }
    ]

    const memories: readonly Memory[] = [
      {
        id: 'memory-task-1',
        workspaceId: 'ws_1',
        scopeType: 'task',
        scopeId: 'task-1',
        kind: 'rule',
        content: 'Task detail should stay scrollable.',
        status: 'accepted',
        confidence: 'high',
        createdByActorType: 'human',
        createdByActorId: 'user-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 'memory-team-1',
        workspaceId: 'ws_1',
        scopeType: 'team',
        scopeId: 'team-1',
        kind: 'rule',
        content: 'Use Kitman glossary terms.',
        status: 'proposed',
        confidence: 'medium',
        createdByActorType: 'agent',
        createdByActorId: 'agent-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]

    const submittedAnswers: string[] = []

    let teamLoadCount = 0

    const fs = yield* FileSystem.FileSystem
    const uploadDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-tui-upload-' })

    const uploadPath = `${uploadDirectory}/pasted-asset.txt`

    yield* fs.writeFileString(uploadPath, 'asset from pasted path')

    const uploadedAssets: TaskAsset[] = []

    const pastedLinks: TaskLink[] = []

    const pastedThreadEntries: TaskThreadEntry[] = []

    const assetUploads: string[] = []

    const linkPastes: string[] = []

    const threadPastes: string[] = []

    const configuredProfiles: string[] = []

    let configuredProfileId = 'custom'

    const runtime: KitmanTuiRuntime = {
      loadTeam: () =>
        Effect.sync(() => {
          teamLoadCount += 1

          return {
            apiUrl: 'https://api.kitman.test',
            teamId: 'team-1',
            tasks: [task, secondTask, blockedTask, reviewTask, backlogTask]
          }
        }),
      loadDetails: () =>
        Effect.sync(() => ({
          task,
          threadEntries: [...entries, ...pastedThreadEntries],
          links: [...links, ...pastedLinks],
          assets: [...assets, ...uploadedAssets],
          sessions: [pastSession],
          dependencies: [dependency],
          executionRecord,
          contextPacks,
          memories,
          repoBindingsError: 'failed with 403'
        })),
      answerQuestion: (_taskId, questionEntryId, content) =>
        Effect.sync(() => {
          submittedAnswers.push(`${questionEntryId}:${content}`)
        }),
      uploadAssetFromPath: (taskId, path) =>
        Effect.gen(function* () {
          assetUploads.push(`${taskId}:${path}`)
          const baseAsset = assets[0]

          if (!baseAsset) return yield* new TestFailure({ message: 'Missing base asset fixture' })
          uploadedAssets.push({
            ...baseAsset,
            id: 'asset-uploaded',
            filename: 'pasted-asset.txt',
            byteSize: 22,
            checksumSha256: 'f'.repeat(64),
            createdAt: '2026-01-01T00:05:00.000Z',
            updatedAt: '2026-01-01T00:05:00.000Z'
          })
        }),
      createTaskLink: (taskId, input) =>
        Effect.sync(() => {
          linkPastes.push(`${taskId}:${input.url}`)

          const created: TaskLink = {
            id: 'link-pasted',
            workspaceId: 'ws_1',
            taskId,
            kind: input.kind,
            url: input.url,
            ...(input.title === undefined ? undefined : { title: input.title }),
            ...(input.provider === undefined ? undefined : { provider: input.provider }),
            ...(input.externalId === undefined ? undefined : { externalId: input.externalId }),
            metadata: input.metadata ?? {},
            createdByActorType: 'human',
            createdByActorId: 'user-1',
            createdAt: '2026-01-01T00:06:00.000Z'
          }

          pastedLinks.push(created)

          return created
        }),
      createTaskThreadEntry: (taskId, input) =>
        Effect.sync(() => {
          threadPastes.push(`${taskId}:${input.kind}:${input.content}`)

          const created: TaskThreadEntry = {
            id: 'thread-pasted',
            workspaceId: 'ws_1',
            taskId,
            kind: input.kind,
            content: input.content,
            metadata: input.metadata ?? {},
            actorType: 'human',
            actorId: 'user-1',
            createdAt: '2026-01-01T00:06:00.000Z'
          }

          pastedThreadEntries.push(created)

          return created
        }),
      loadAgents: () =>
        Effect.sync(() => ({
          defaultProfileId: configuredProfileId,
          localProfiles: [
            {
              id: 'custom',
              name: 'Custom command',
              command: 'sh',
              configured: configuredProfileId === 'custom',
              installed: false
            },
            {
              id: 'opencode',
              name: 'OpenCode',
              command: 'opencode',
              configured: configuredProfileId === 'opencode',
              installed: true
            },
            {
              id: 'claude-code',
              name: 'Claude Code',
              command: 'claude',
              configured: configuredProfileId === 'claude-code',
              installed: true
            },
            {
              id: 'codex',
              name: 'Codex',
              command: 'codex',
              configured: configuredProfileId === 'codex',
              installed: false
            },
            { id: 'pi', name: 'Pi', command: 'pi', configured: configuredProfileId === 'pi', installed: false }
          ],
          remoteAgents: []
        })),
      configureLocalAgent: profileId =>
        Effect.sync(() => {
          configuredProfiles.push(profileId)
          configuredProfileId = profileId
        })
    }

    const renderResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={runtime} />, { width: 160, height: 80 })
    )

    yield* Effect.gen(function* () {
      const frame = yield* waitForFrame(renderResult, 'Draft MR')

      if (!frame.includes('Fix real TUI wiring'))
        return yield* new TestFailure({ message: 'TUI did not render selected Task' })

      if (!frame.includes('Tasks')) return yield* new TestFailure({ message: 'TUI did not render Tasks list' })

      if (!frame.includes('Thread')) return yield* new TestFailure({ message: 'TUI did not render thread timeline' })

      if (!frame.includes('report.txt')) return yield* new TestFailure({ message: 'TUI did not render assets' })
      assertFrameIncludes(frame, 'Previous sessions: 1', 'TUI did not render previous Task sessions')
      assertFrameIncludes(frame, 'Description: Expose enough Task detail', 'TUI did not render Task description')
      assertFrameIncludes(frame, 'State: In Progress | Priority: none', 'TUI did not render Task state')
      assertFrameIncludes(frame, 'Tab focus panel', 'TUI did not explain panel focus')
      assertFrameIncludes(
        frame,
        'Acceptance criteria: 2 | Collab: 5 | open 1 | blockers 1 | decisions 1 | findings 1 | handoffs 1',
        'TUI did not summarize collaboration state'
      )
      assertFrameIncludes(
        frame,
        'Execution record: 1 | Memory:2 | Delivery:1L/1A | ContextPacks:implementation:context-pack-latest',
        'TUI did not render agent/context/memory/delivery state'
      )
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['RETURN']))
      const fullDetailFrame = yield* waitForFrame(renderResult, 'Full Task Detail')
      assertFrameIncludes(fullDetailFrame, 'Overview', 'Full detail did not show Overview section')
      assertFrameIncludes(fullDetailFrame, 'Dependencies', 'Full detail did not show Dependencies section')
      assertFrameIncludes(fullDetailFrame, 'Sessions/Execution', 'Full detail did not show Sessions/Execution section')
      assertFrameIncludes(fullDetailFrame, 'Context/Memory', 'Full detail did not show Context/Memory section')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['ESCAPE']))
      yield* waitForFrame(renderResult, 'Returned to Tasks')
      yield* waitForFrame(renderResult, 'Fix real TUI wiring')

      const repoBindingErrorResult = yield* Effect.promise(() =>
        testRender(
          () => (
            <TasksScreen
              tasks={[task]}
              selectedTask={task}
              threadEntries={entries}
              links={links}
              assets={assets}
              dependencies={[dependency]}
              sessions={[pastSession]}
              sessionUpdates={[]}
              executionRecord={executionRecord}
              contextPacks={contextPacks}
              memories={memories}
              repoBindings={[]}
              repoBindingsError="failed with 403"
              focusedPanel="detail"
              scrollOffsets={{ detail: 6 }}
            />
          ),
          { width: 160, height: 32 }
        )
      )

      yield* Effect.gen(function* () {
        const scrolledDetailFrame = yield* waitForFrame(repoBindingErrorResult, 'Runtime readiness')
        assertFrameIncludes(
          scrolledDetailFrame,
          'Runtime readiness: RepoBinding list unavailable | failed with 403',
          'TUI did not distinguish RepoBinding list failures from empty bindings'
        )
        assertFrameIncludes(
          scrolledDetailFrame,
          'merge_request | gitlab | Draft MR | agent:agent-1 | 2026-01-01 00:03',
          'A 32-row terminal left the Links panel empty'
        )
        assertFrameIncludes(scrolledDetailFrame, 'report.txt', 'A 32-row terminal left the Assets panel empty')
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            repoBindingErrorResult.renderer.destroy()
          })
        )
      )

      if (!frame.includes('A: answer question'))
        return yield* new TestFailure({ message: 'TUI did not render answer affordance' })
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['g']))
      const agentsFrame = yield* waitForFrame(renderResult, 'Local Agent Setup')
      assertFrameIncludes(agentsFrame, 'Custom command', 'Agents tab did not list the custom profile')
      assertFrameIncludes(agentsFrame, 'OpenCode', 'Agents tab did not list OpenCode')
      assertFrameIncludes(agentsFrame, 'Claude Code', 'Agents tab did not list Claude Code')
      assertFrameIncludes(agentsFrame, 'Codex', 'Agents tab did not list Codex')
      assertFrameIncludes(agentsFrame, 'Pi', 'Agents tab did not list Pi')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['2']))
      yield* waitForFrame(renderResult, 'Local Agent profile set to opencode.')

      if (configuredProfiles.join('|') !== 'opencode')
        return yield* new TestFailure({ message: `Unexpected configured profiles: ${configuredProfiles.join('|')}` })
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['w']))
      yield* waitForFrame(renderResult, 'Fix real TUI wiring')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['?']))
      const helpFrame = yield* waitForFrame(renderResult, 'Shortcut overview')
      assertFrameIncludes(helpFrame, 'j/k or arrows', 'Help did not explain Task browsing')
      assertFrameIncludes(helpFrame, 'a answer open question', 'Help did not explain answering')
      assertFrameIncludes(helpFrame, 'x Task actions', 'Help did not explain the action surface')
      assertFrameIncludes(helpFrame, 'g Agents view', 'Help did not explain Agents navigation')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['ESCAPE']))
      yield* waitForFrame(renderResult, 'A: answer question')
      yield* waitForFrame(renderResult, 'A: answer question')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['x']))
      const actionsFrame = yield* waitForFrame(renderResult, 'Task actions')
      assertFrameIncludes(actionsFrame, 'u upload asset from pasted path', 'Actions did not explain asset upload')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['u']))
      yield* waitForFrame(renderResult, 'Paste local asset path')
      yield* Effect.promise(() => renderResult.mockInput.typeText(uploadPath))
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(renderResult, 'pasted-asset.txt')

      if (assetUploads.join('|') !== `task-1:${uploadPath}`)
        return yield* new TestFailure({ message: `Unexpected asset uploads: ${assetUploads.join('|')}` })
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['x']))
      const pasteActionsFrame = yield* waitForFrame(renderResult, 'Task actions')
      assertFrameIncludes(pasteActionsFrame, 'l add link from pasted URL', 'Actions did not explain link paste')
      assertFrameIncludes(pasteActionsFrame, 't add thread note from paste', 'Actions did not explain thread paste')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['l']))
      yield* waitForFrame(renderResult, 'Add Task link')
      yield* Effect.promise(() => renderResult.mockInput.typeText('https://example.com/pasted-link'))
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(renderResult, 'Task link added.')
      yield* waitForFrame(renderResult, 'https://example.com/pasted-link')

      if (linkPastes.join('|') !== 'task-1:https://example.com/pasted-link')
        return yield* new TestFailure({ message: `Unexpected link pastes: ${linkPastes.join('|')}` })
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['x']))
      yield* waitForFrame(renderResult, 'Task actions')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['t']))
      yield* waitForFrame(renderResult, 'Add thread note')
      yield* Effect.promise(() => renderResult.mockInput.typeText('Pasted thread note from clipboard'))
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(renderResult, 'Task thread note added.')
      yield* waitForFrame(renderResult, 'Collab: 6')

      if (threadPastes.join('|') !== 'task-1:note:Pasted thread note from clipboard')
        return yield* new TestFailure({ message: `Unexpected thread pastes: ${threadPastes.join('|')}` })
      renderResult.renderer.keyInput.processPaste(new TextEncoder().encode('https://example.com/cancelled-paste'))
      yield* waitForFrame(renderResult, 'Paste preview')
      yield* waitForFrame(renderResult, 'Link URL: https://example.com/cancelled-paste')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['ESCAPE']))
      yield* waitForFrame(renderResult, 'Paste cancelled')

      if (linkPastes.join('|') !== 'task-1:https://example.com/pasted-link')
        return yield* new TestFailure({ message: `Paste preview silently created link: ${linkPastes.join('|')}` })
      renderResult.renderer.keyInput.processPaste(new TextEncoder().encode('Preview text from paste event'))
      yield* waitForFrame(renderResult, 'Pasted text detected')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(renderResult, 'Pasted text added to thread.')

      if (
        threadPastes.join('|') !==
        'task-1:note:Pasted thread note from clipboard|task-1:note:Preview text from paste event'
      )
        return yield* new TestFailure({ message: `Unexpected paste-preview thread posts: ${threadPastes.join('|')}` })
      yield* waitForFrame(renderResult, 'A: answer question')
      const teamLoadCountBeforeAnswer = teamLoadCount
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['a']))
      yield* waitForFrame(renderResult, 'Type answer')
      yield* Effect.promise(() => renderResult.mockInput.pressKeys(['h', '/', 'r', '/', 'j', '/', 'k', ' ', 'o', 'k']))
      yield* Effect.sync(() => renderResult.mockInput.pressKey('\r', { meta: true }))
      yield* waitFor(
        () => submittedAnswers.includes('question-1:h/r/j/k ok'),
        `Typed answer was not submitted: ${submittedAnswers.join(',')}`
      )

      if (teamLoadCount !== teamLoadCountBeforeAnswer)
        return yield* new TestFailure({
          message: `Typing answer text triggered unexpected Team reloads: ${teamLoadCount}`
        })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          renderResult.renderer.destroy()
        })
      )
    )

    const compactLayoutRuntime: KitmanTuiRuntime = {
      loadTeam: () => Effect.sync(() => ({ apiUrl: 'https://api.kitman.test', teamId: 'team-1', tasks: [task] })),
      loadDetails: () => Effect.sync(() => ({ task, threadEntries: [], links: [], assets: [], sessions: [] })),
      answerQuestion: () => Effect.void,
      loadAgents: () => Effect.sync(() => ({ defaultProfileId: 'custom', localProfiles: [], remoteAgents: [] }))
    }

    const compactLayoutResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={compactLayoutRuntime} />, {
        width: 120,
        height: 42
      })
    )

    yield* Effect.gen(function* () {
      const compactFrame = yield* waitForFrame(compactLayoutResult, 'Fix real TUI wiring')
      assertFrameIncludes(compactFrame, 'Agent Orchestration TUI', 'Compact layout corrupted the TUI header')
      assertFrameIncludes(
        compactFrame,
        'API https://api.kitman.test | Team team-1',
        'Compact layout corrupted the API/team row'
      )
      assertFrameIncludes(
        compactFrame,
        'Live disconnected',
        'TUI did not show disconnected live state without a live adapter'
      )
      assertFrameIncludes(compactFrame, 'Last sync: never', 'TUI did not show missing sync state while disconnected')
      assertFrameIncludes(compactFrame, 'No delivery artifacts linked.', 'A 42-row terminal left the Links panel empty')
      assertFrameIncludes(
        compactFrame,
        'State: In Progress | Priority: none',
        'Compact layout overpainted Task detail text'
      )

      if (compactFrame.includes('APIn') || compactFrame.includes('State:l'))
        return yield* new TestFailure({
          message: `Compact layout left stale text cells in the frame:\n${compactFrame}`
        })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          compactLayoutResult.renderer.destroy()
        })
      )
    )

    const initialDetails = Deferred.makeUnsafe<Effect.Success<ReturnType<KitmanTuiRuntime['loadDetails']>>>()

    const navigationRuntime: KitmanTuiRuntime = {
      loadTeam: () =>
        Effect.sync(() => ({ apiUrl: 'https://api.kitman.test', teamId: 'team-1', tasks: [task, secondTask] })),
      loadDetails: taskId =>
        Effect.gen(function* () {
          if (taskId === task.id) return yield* Deferred.await(initialDetails)

          return { task: { ...secondTask, title: 'Second detail loaded' }, threadEntries: [], links: [], assets: [] }
        }),
      answerQuestion: () => Effect.void
    }

    const navigationResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={navigationRuntime} />, {
        width: 160,
        height: 80
      })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(navigationResult, 'Second selectable')
      yield* Effect.promise(() => navigationResult.mockInput.pressKeys(['j']))
      yield* waitForFrame(navigationResult, 'Second detail loaded')
      yield* Deferred.succeed(initialDetails, {
        task: { ...task, title: 'Stale first detail loaded' },
        threadEntries: [],
        links: [],
        assets: []
      })
      yield* Effect.sleep('25 millis')
      yield* Effect.promise(() => navigationResult.renderOnce())
      const frame = navigationResult.captureCharFrame()

      assertFrameIncludes(
        frame,
        'Second detail loaded',
        'Current selection detail was not preserved after stale load completed'
      )

      if (frame.includes('Stale first detail loaded'))
        return yield* new TestFailure({ message: 'Stale Task detail overwrote the selected Task detail' })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          navigationResult.renderer.destroy()
        })
      )
    )

    const browseNavigationRuntime: KitmanTuiRuntime = {
      loadTeam: () =>
        Effect.sync(() => ({ apiUrl: 'https://api.kitman.test', teamId: 'team-1', tasks: [task, secondTask] })),
      loadDetails: taskId =>
        Effect.sync(() => {
          if (taskId === secondTask.id)
            return { task: { ...secondTask, title: 'Second detail loaded' }, threadEntries: [], links: [], assets: [] }

          return { task, threadEntries: entries, links, assets }
        }),
      answerQuestion: () => Effect.void
    }

    const browseNavigationResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={browseNavigationRuntime} />, {
        width: 160,
        height: 80
      })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(browseNavigationResult, 'A: answer question')
      yield* Effect.promise(() => browseNavigationResult.mockInput.pressKeys(['j']))
      yield* waitForFrame(browseNavigationResult, 'Second detail loaded')
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          browseNavigationResult.renderer.destroy()
        })
      )
    )

    const filterTasks: readonly Task[] = [
      {
        ...task,
        id: 'task-filter-plain',
        taskKey: 'KIT-2',
        title: 'Plain Task',
        state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
      },
      { ...task, id: 'task-filter-labelled', taskKey: 'KIT-3', title: 'Labelled Task', labels: ['milestone:1.0'] }
    ]

    const filterRuntime: KitmanTuiRuntime = {
      loadTeam: () => Effect.sync(() => ({ apiUrl: 'https://api.kitman.test', teamId: 'team-1', tasks: filterTasks })),
      loadDetails: taskId =>
        Effect.sync(() => ({
          task: filterTasks.find(candidate => candidate.id === taskId) ?? task,
          threadEntries: [],
          links: [],
          assets: []
        })),
      answerQuestion: () => Effect.void
    }

    const filterResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={filterRuntime} />, { width: 160, height: 80 })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(filterResult, 'KIT-2 Plain Task [Todo]')
      yield* Effect.promise(() => filterResult.mockInput.pressKeys(['/']))
      yield* waitForFrame(filterResult, 'Filter Tasks')
      yield* Effect.promise(() => filterResult.mockInput.typeText('milestone:1.0'))
      yield* Effect.promise(() => filterResult.mockInput.pressKeys(['RETURN']))
      const filteredFrame = yield* waitForFrame(filterResult, 'Filter applied: milestone:1.0')
      assertFrameIncludes(filteredFrame, 'Labelled Task', 'Task filter did not keep the labelled Task')

      if (filteredFrame.includes('Plain Task'))
        return yield* new TestFailure({ message: 'Task filter kept a non-matching Task' })
      yield* Effect.promise(() => filterResult.mockInput.pressKeys(['ESCAPE']))
      yield* waitForFrame(filterResult, 'Filter cleared')
      yield* waitForFrame(filterResult, 'Plain Task')
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          filterResult.renderer.destroy()
        })
      )
    )

    let activeSwitchWorkspaceId = 'ws_1'

    let activeSwitchTeamId: string | undefined = 'team-1'

    const switchSelections: string[] = []

    const switchRuntime: KitmanTuiRuntime = {
      loadStartup: () =>
        Effect.sync(() => ({
          apiUrl: 'https://api.kitman.test',
          apiUrlSource: 'test',
          account: 'signed_in',
          workspace: 'selected',
          team: activeSwitchTeamId === undefined ? 'missing' : 'selected',
          mcp: 'configured',
          workspaceId: activeSwitchWorkspaceId,
          ...(activeSwitchTeamId === undefined ? undefined : { teamId: activeSwitchTeamId }),
          workspaces: [
            { id: 'ws_1', name: 'Workspace One' },
            { id: 'ws_2', name: 'Workspace Two' }
          ],
          teams:
            activeSwitchWorkspaceId === 'ws_2'
              ? [{ id: 'team-2', name: 'Team Two' }]
              : [{ id: 'team-1', name: 'Team One' }],
          mcpProfiles: []
        })),
      loadTeam: () =>
        Effect.sync(() => ({
          apiUrl: 'https://api.kitman.test',
          workspaceId: activeSwitchWorkspaceId,
          teamId: activeSwitchTeamId ?? 'team-1',
          tasks: [
            {
              ...task,
              workspaceId: activeSwitchWorkspaceId,
              teamId: activeSwitchTeamId ?? 'team-1',
              title: `Task for ${activeSwitchTeamId ?? 'team-1'}`
            }
          ]
        })),
      loadDetails: taskId =>
        Effect.sync(() => ({
          task: {
            ...task,
            workspaceId: activeSwitchWorkspaceId,
            teamId: activeSwitchTeamId ?? 'team-1',
            id: taskId,
            title: `Task for ${activeSwitchTeamId ?? 'team-1'}`
          },
          threadEntries: [],
          links: [],
          assets: []
        })),
      answerQuestion: () => Effect.void,
      selectWorkspace: workspace =>
        Effect.sync(() => {
          switchSelections.push(`workspace:${workspace.id}`)
          activeSwitchWorkspaceId = workspace.id
          activeSwitchTeamId = undefined
        }),
      selectTeam: team =>
        Effect.sync(() => {
          switchSelections.push(`team:${team.id}`)
          activeSwitchTeamId = team.id
        })
    }

    const switchResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={switchRuntime} />, { width: 160, height: 80 })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(switchResult, 'Task for team-1')
      yield* Effect.promise(() => switchResult.mockInput.pressKeys(['o']))
      const switchFrame = yield* waitForFrame(switchResult, 'Workspace One (current)')
      assertFrameIncludes(switchFrame, 'Workspace One (current)', 'Switcher did not show the current Workspace')
      assertFrameIncludes(switchFrame, 'Workspace Two', 'Switcher did not list another Workspace')
      yield* Effect.promise(() => switchResult.mockInput.pressKeys(['j', 'RETURN']))
      const teamChoiceFrame = yield* waitForFrame(switchResult, 'Team Two')
      assertFrameIncludes(teamChoiceFrame, 'Team Two', 'Switcher did not list Teams for the selected Workspace')
      yield* Effect.promise(() => switchResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(switchResult, 'Team selected: Team Two')
      yield* waitForFrame(switchResult, 'Task for team-2')

      if (switchSelections.join('|') !== 'workspace:ws_2|team:team-2')
        return yield* new TestFailure({ message: `Unexpected switch selections: ${switchSelections.join('|')}` })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          switchResult.renderer.destroy()
        })
      )
    )

    const liveTask: Task = {
      ...task,
      title: 'Live updated Task',
      state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
    }

    const liveDependency: TaskDependencyView = {
      ...dependency,
      dependentTask: {
        redacted: false,
        taskId: 'task-1',
        teamId: 'team-1',
        taskKey: 'KIT-1',
        title: 'Live updated Task',
        state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
      },
      blockingTask: {
        redacted: false,
        taskId: 'task-2',
        teamId: 'team-1',
        taskKey: 'KIT-2',
        title: 'Second selectable Task',
        state: { id: 'team-1:In Review', name: 'In Review', category: 'started' }
      }
    }

    let liveThreadEntries: readonly TaskThreadEntry[] = []

    let liveTeamTasks: readonly Task[] = [liveTask, secondTask]

    const liveSyncInputs: unknown[] = []

    let liveEventHandler: ((events: readonly LiveEvent[]) => void) | undefined

    const liveRuntime: KitmanTuiRuntime = {
      loadTeam: () =>
        Effect.sync(() => ({
          apiUrl: 'https://api.kitman.test',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          tasks: liveTeamTasks
        })),
      loadDetails: taskId =>
        Effect.sync(() => ({
          task: liveTeamTasks.find(candidate => candidate.id === taskId) ?? liveTask,
          threadEntries: liveThreadEntries,
          links: [],
          assets: [],
          sessions: [],
          dependencies: [liveDependency]
        })),
      answerQuestion: () => Effect.void,
      connectLive: input =>
        Effect.sync(() => {
          let state: 'disconnected' | 'connecting' | 'replaying' | 'caught_up' | 'degraded' = 'connecting'
          input.onStateChange(state)
          liveEventHandler = events => {
            input.onEvents(events, {
              state,
              projections: applyLiveEvents(createLiveProjectionState(), events),
              subscriptionScopes: []
            })
          }

          return {
            state: () => state,
            snapshot: () => ({ state, projections: createLiveProjectionState(), subscriptionScopes: [] }),
            sync: syncInput =>
              Effect.sync(() => {
                liveSyncInputs.push(syncInput)
                state = 'replaying'
                input.onStateChange(state)
                state = 'caught_up'
                input.onStateChange(state)
              }),
            dispose: Effect.sync(() => {
              state = 'disconnected'
              input.onStateChange(state)
            })
          }
        })
    }

    const liveResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={liveRuntime} />, { width: 160, height: 80 })
    )

    yield* Effect.gen(function* () {
      const liveSyncedFrame = yield* waitForFrame(liveResult, 'Live caught up')
      yield* waitFor(() => liveSyncInputs.length > 0, 'TUI did not sync live subscriptions')
      const syncInput = encodeUnknownJsonStringSync(liveSyncInputs.at(-1))
      assertFrameIncludes(syncInput, '"workspaceId":"ws_1"', 'Live sync did not include active Workspace')
      assertFrameIncludes(syncInput, '"teamId":"team-1"', 'Live sync did not include active Team')
      assertFrameIncludes(syncInput, '"taskId":"task-2"', 'Live sync did not include visible dependency refs')
      assertFrameIncludes(liveSyncedFrame, 'Last sync:', 'TUI did not show live sync status')
      const liveSyncLine = liveSyncedFrame.split('\n').find(line => line.includes('Last sync:'))

      if (liveSyncLine === undefined) {
        return yield* new TestFailure({ message: `TUI did not include a live sync line:\n${liveSyncedFrame}` })
      }

      if (!/Last sync: (just now|\d+[smhd] ago)/.test(liveSyncLine)) {
        return yield* new TestFailure({ message: `Live sync line is not in relative format:\n${liveSyncLine}` })
      }

      const doneLiveFrame = yield* waitForFrame(liveResult, 'State: Todo')
      assertFrameIncludes(
        doneLiveFrame,
        'Live updated Task',
        'Selected Task detail was not preserved after live update'
      )

      liveThreadEntries = [
        {
          id: 'mcp-entry-1',
          workspaceId: 'ws_1',
          taskId: 'task-1',
          kind: 'finding',
          content: 'MCP-originated smoke update reached the TUI.',
          metadata: { source: 'hosted-mcp-smoke' },
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          delegatedByUserId: 'user-1',
          createdAt: '2026-05-31T12:01:00.000Z'
        }
      ]
      liveEventHandler?.([
        {
          id: 'evt-mcp-thread-update',
          specversion: '1.0',
          type: LiveEventTypes.TaskThreadEntryCreated,
          source: '/v1/mcp',
          subject: 'mcp-entry-1',
          time: '2026-05-31T12:01:00.000Z',
          datacontenttype: 'application/json',
          workspaceid: 'ws_1',
          teamid: 'team-1',
          taskid: 'task-1',
          sessionid: 'session-mcp-1',
          agentidentityid: 'agent-1',
          actortype: 'delegated_agent',
          actorid: 'agent-1',
          data: { threadEntryId: 'mcp-entry-1', kind: 'finding' }
        }
      ])
      yield* waitForFrame(liveResult, 'MCP-originated smoke update reached the TUI.')
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          liveResult.renderer.destroy()
        })
      )
    )

    let singleItemDetailLoads = 0

    const singleItemRuntime: KitmanTuiRuntime = {
      loadTeam: () => Effect.sync(() => ({ apiUrl: 'https://api.kitman.test', teamId: 'team-1', tasks: [task] })),
      loadDetails: () =>
        Effect.sync(() => {
          singleItemDetailLoads += 1

          return { task, threadEntries: [], links: [], assets: [] }
        }),
      answerQuestion: () => Effect.void
    }

    const singleItemResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={singleItemRuntime} />, {
        width: 160,
        height: 80
      })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(singleItemResult, 'Fix real TUI wiring')

      if (singleItemDetailLoads !== 1)
        return yield* new TestFailure({
          message: `Expected initial detail load once, received ${singleItemDetailLoads}`
        })
      yield* Effect.promise(() => singleItemResult.mockInput.pressKeys(['j', 'k', 'DOWN', 'UP']))
      yield* Effect.sleep('25 millis')
      yield* Effect.promise(() => singleItemResult.renderOnce())

      if (singleItemDetailLoads !== 1)
        return yield* new TestFailure({
          message: `Single Task navigation reloaded details ${String(singleItemDetailLoads)} times`
        })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          singleItemResult.renderer.destroy()
        })
      )
    )

    const onboardingRuntime: KitmanTuiRuntime = {
      loadStartup: () =>
        Effect.sync(() => ({
          apiUrl: 'http://localhost:3002',
          apiUrlSource: 'KITMAN_API_URL',
          api: 'unreachable',
          diagnostic: 'Startup check failed: OAuth token refresh failed with 400',
          account: 'missing',
          workspace: 'missing',
          team: 'missing'
        })),
      loadTeam: () => new TestFailure({ message: 'loadTeam should not run before onboarding is complete' }),
      loadDetails: () => Effect.sync(() => ({ task, threadEntries: entries, links, assets })),
      answerQuestion: () => Effect.void
    }

    const onboardingResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={onboardingRuntime} />, {
        width: 120,
        height: 40
      })
    )

    yield* Effect.gen(function* () {
      const frame = yield* waitForFrame(onboardingResult, 'Welcome to Kitman')

      assertFrameIncludes(frame, 'Guided setup', 'Onboarding did not show guided setup framing')
      assertFrameIncludes(frame, '[>] Account', 'Onboarding did not highlight the current setup step')
      assertFrameIncludes(frame, 'Primary action', 'Onboarding did not separate the primary action panel')

      if (
        frame
          .split('\n')
          .find(line => line.includes('Primary action'))
          ?.trimEnd()
          .endsWith('┐ │') !== true
      )
        return yield* new TestFailure({ message: `Primary action overflowed the setup panel:\n${frame}` })

      assertFrameIncludes(
        frame,
        'Target        http://localhost:3002  from KITMAN_API_URL',
        'Onboarding did not show resolved API target'
      )
      assertFrameIncludes(frame, 'Account       not signed in', 'Onboarding did not show account status')
      assertFrameIncludes(
        frame,
        'Diagnostic    Startup check failed: OAuth token refresh failed with 400',
        'Onboarding did not show startup diagnostics'
      )
      assertFrameIncludes(frame, 'Workspace     not selected', 'Onboarding did not show Workspace status')
      assertFrameIncludes(frame, 'Team          not selected', 'Onboarding did not show Team status')
      assertFrameIncludes(frame, 'Agent MCP     optional', 'Onboarding did not show MCP status')

      if (frame.includes('Run kitman'))
        return yield* new TestFailure({ message: 'Onboarding should not send users back to separate CLI commands' })

      if (frame.toLocaleLowerCase().includes(['not', 'ready'].join(' ')))
        return yield* new TestFailure({ message: 'Onboarding should use actionable setup language for missing setup' })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          onboardingResult.renderer.destroy()
        })
      )
    )

    const onboardingActions: string[] = []

    const onboardingSnapshots: readonly TuiStartupSnapshot[] = [
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'missing',
        workspace: 'missing',
        team: 'missing',
        mcp: 'missing',
        workspaces: [],
        teams: [],
        mcpProfiles: []
      },
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'signed_in',
        workspace: 'missing',
        team: 'missing',
        mcp: 'missing',
        defaultWorkspaceName: "mk's Workspace",
        workspaces: [],
        teams: [],
        mcpProfiles: []
      },
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'signed_in',
        workspace: 'selected',
        team: 'missing',
        mcp: 'missing',
        workspaceId: 'ws_1',
        defaultTeamName: 'platform',
        workspaces: [{ id: 'ws_1', name: "mk's Workspace" }],
        teams: [],
        mcpProfiles: []
      },
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'signed_in',
        workspace: 'selected',
        team: 'selected',
        mcp: 'missing',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        workspaces: [{ id: 'ws_1', name: "mk's Workspace" }],
        teams: [{ id: 'team-1', name: 'platform' }],
        mcpProfiles: [
          { id: 'opencode', name: 'OpenCode', verified: true },
          { id: 'claude-code', name: 'Claude Code', verified: true },
          { id: 'codex', name: 'Codex', verified: true },
          { id: 'custom', name: 'Custom command', verified: true },
          { id: 'pi', name: 'Pi', verified: false }
        ]
      },
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'signed_in',
        workspace: 'selected',
        team: 'selected',
        mcp: 'configured',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        workspaces: [{ id: 'ws_1', name: "mk's Workspace" }],
        teams: [{ id: 'team-1', name: 'platform' }],
        mcpProfiles: []
      }
    ]

    let onboardingSnapshotIndex = 0

    function currentOnboardingSnapshot() {
      const snapshot = onboardingSnapshots[Math.min(onboardingSnapshotIndex, onboardingSnapshots.length - 1)]

      if (!snapshot) throw new Error('Missing onboarding snapshot')

      return snapshot
    }

    const guidedOnboardingRuntime: KitmanTuiRuntime = {
      loadStartup: () => Effect.sync(() => currentOnboardingSnapshot()),
      startBrowserLogin: () =>
        Effect.sync(() => {
          onboardingActions.push('auth')
          onboardingSnapshotIndex += 1
        }),
      createWorkspace: name =>
        Effect.sync(() => {
          onboardingActions.push(`workspace:${name}`)
          onboardingSnapshotIndex += 1
        }),
      createTeam: name =>
        Effect.sync(() => {
          onboardingActions.push(`team:${name}`)
          onboardingSnapshotIndex += 1
        }),
      setupMcp: profile =>
        Effect.sync(() => {
          onboardingActions.push(`mcp:${profile.name}`)
          onboardingSnapshotIndex += 1
        }),
      loadTeam: () => Effect.sync(() => ({ apiUrl: 'http://localhost:3002', teamId: 'team-1', tasks: [task] })),
      loadDetails: () => Effect.sync(() => ({ task, threadEntries: entries, links, assets })),
      answerQuestion: () => Effect.void
    }

    const guidedResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={guidedOnboardingRuntime} />, {
        width: 140,
        height: 60
      })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(guidedResult, 'Opening browser')
      yield* Effect.promise(() => guidedResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(guidedResult, "Create Workspace: mk's Workspace")
      yield* Effect.promise(() => guidedResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(guidedResult, 'Create Team: platform')
      yield* Effect.promise(() => guidedResult.mockInput.pressKeys(['RETURN']))
      yield* waitForFrame(guidedResult, 'OpenCode')
      yield* Effect.promise(() => guidedResult.mockInput.pressKeys(['RETURN']))
      const completeFrame = yield* waitForFrame(guidedResult, "You're ready")

      assertFrameIncludes(
        completeFrame,
        'Agent-ready Team is prepared.',
        'Completion did not show polished ready summary'
      )
      assertFrameIncludes(completeFrame, 'MCP: configured', 'Completion did not summarize MCP setup')

      if (onboardingActions.join('|') !== "auth|workspace:mk's Workspace|team:platform|mcp:OpenCode") {
        return yield* new TestFailure({ message: `Unexpected onboarding actions: ${onboardingActions.join('|')}` })
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          guidedResult.renderer.destroy()
        })
      )
    )

    const skipOnboardingActions: string[] = []

    const skipOnboardingSnapshots: readonly TuiStartupSnapshot[] = [
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'signed_in',
        workspace: 'selected',
        team: 'selected',
        mcp: 'missing',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        workspaces: [{ id: 'ws_1', name: "mk's Workspace" }],
        teams: [{ id: 'team-1', name: 'platform' }],
        mcpProfiles: [{ id: 'opencode', name: 'OpenCode', verified: true }]
      },
      {
        apiUrl: 'http://localhost:3002',
        apiUrlSource: 'KITMAN_API_URL',
        account: 'signed_in',
        workspace: 'selected',
        team: 'selected',
        mcp: 'skipped',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        workspaces: [{ id: 'ws_1', name: "mk's Workspace" }],
        teams: [{ id: 'team-1', name: 'platform' }],
        mcpProfiles: []
      }
    ]

    let skipOnboardingSnapshotIndex = 0

    function currentSkipOnboardingSnapshot() {
      const snapshot =
        skipOnboardingSnapshots[Math.min(skipOnboardingSnapshotIndex, skipOnboardingSnapshots.length - 1)]

      if (!snapshot) throw new Error('Missing skip onboarding snapshot')

      return snapshot
    }

    const skipOnboardingRuntime: KitmanTuiRuntime = {
      loadStartup: () => Effect.sync(() => currentSkipOnboardingSnapshot()),
      skipMcp: () =>
        Effect.sync(() => {
          skipOnboardingActions.push('skip-mcp')
          skipOnboardingSnapshotIndex += 1
        }),
      loadTeam: () => Effect.sync(() => ({ apiUrl: 'http://localhost:3002', teamId: 'team-1', tasks: [] })),
      loadDetails: () => Effect.sync(() => ({ task, threadEntries: [], links: [], assets: [] })),
      answerQuestion: () => Effect.void
    }

    const skipOnboardingResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={skipOnboardingRuntime} />, {
        width: 140,
        height: 60
      })
    )

    yield* Effect.gen(function* () {
      yield* waitForFrame(skipOnboardingResult, 'Skip MCP setup')
      yield* Effect.promise(() => skipOnboardingResult.mockInput.pressKeys(['j', 'RETURN']))
      const completeFrame = yield* waitForFrame(skipOnboardingResult, "You're ready")

      assertFrameIncludes(completeFrame, 'MCP: skipped', 'Skipped onboarding did not summarize skipped MCP state')

      if (skipOnboardingActions.join('|') !== 'skip-mcp') {
        return yield* new TestFailure({
          message: `Unexpected skip onboarding actions: ${skipOnboardingActions.join('|')}`
        })
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          skipOnboardingResult.renderer.destroy()
        })
      )
    )

    const emptyTeamRuntime: KitmanTuiRuntime = {
      loadStartup: () =>
        Effect.sync(() => ({
          apiUrl: 'http://localhost:3002',
          apiUrlSource: 'KITMAN_API_URL',
          account: 'signed_in',
          workspace: 'selected',
          team: 'selected',
          mcp: 'skipped',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          workspaces: [{ id: 'ws_1', name: "mk's Workspace" }],
          teams: [{ id: 'team-1', name: 'platform' }],
          mcpProfiles: []
        })),
      loadTeam: () =>
        Effect.sync(() => ({
          apiUrl: 'http://localhost:3002',
          teamId: 'team-1',
          tasks: []
        })),
      loadDetails: () => Effect.sync(() => ({ task, threadEntries: entries, links, assets })),
      answerQuestion: () => Effect.void
    }

    const emptyTeamResult = yield* Effect.promise(() =>
      testRender(() => <KitmanTuiApp runtime={emptyTeamRuntime} />, {
        width: 140,
        height: 60
      })
    )

    yield* Effect.gen(function* () {
      const emptyFrame = yield* waitForFrame(emptyTeamResult, 'No Tasks yet')

      if (emptyFrame.includes('create starter Task'))
        return yield* new TestFailure({ message: 'Empty Team offered to create a starter Task' })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          emptyTeamResult.renderer.destroy()
        })
      )
    )

    let quitCount = 0

    const quitResult = yield* Effect.promise(() =>
      testRender(
        () => (
          <KitmanTuiApp
            runtime={runtime}
            onQuit={() => {
              quitCount += 1
            }}
          />
        ),
        { width: 80, height: 24 }
      )
    )

    yield* Effect.gen(function* () {
      yield* Effect.promise(() => quitResult.renderOnce())
      yield* Effect.promise(() => quitResult.mockInput.pressKeys(['q']))

      if (quitCount !== 1) {
        return yield* new TestFailure({ message: `Expected one quit callback, received ${quitCount}` })
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          quitResult.renderer.destroy()
        })
      )
    )

    yield* Console.log('KitmanTuiApp smoke ok')

    function assertFrameIncludes(frame: string, text: string, errorMessage: string) {
      if (!frame.includes(text)) throw new Error(`${errorMessage}\nExpected frame text: ${text}\nFrame:\n${frame}`)
    }

    function waitFor(condition: () => boolean, errorMessage: string) {
      return Effect.gen(function* () {
        for (let attempt = 0; attempt < 500; attempt += 1) {
          if (condition()) return

          yield* Effect.sleep('10 millis')
        }

        return yield* new TestFailure({ message: errorMessage })
      })
    }
  })
}

await Effect.runPromise(main().pipe(Effect.scoped, Effect.provide(BunServices.layer)))
