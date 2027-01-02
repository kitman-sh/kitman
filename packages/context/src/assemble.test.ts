import { describe, expect, test } from 'vitest'
import {
  assembleContextPack,
  ContextPackRelatedHeader,
  ContextPackTooLargeError,
  projectContextPackRelated,
  renderStandingOrders,
  renderTasteMemories,
  resolveContextRelevance
} from './assemble'

const baseInput = () => ({
  mode: 'implementation' as const,
  task: {
    id: 'task-1',
    key: 'ENG-7',
    title: 'Implement context packs',
    state: { name: 'In Progress', category: 'started' },
    description: 'Build deterministic context documents.',
    acceptanceCriteria: ['Renders sections deterministically'],
    labels: ['context']
  },
  team: { id: 'team-1', name: 'Platform', description: 'Kitman platform.' },
  kits: [],
  memories: [],
  decisions: [],
  sessions: [],
  sessionUpdates: []
})

describe('assembleContextPack', () => {
  test('lists evidence by id and caption within a budget, and counts the files it leaves out', () => {
    const files = Array.from({ length: 200 }, (_, index) => ({ id: `file-${index}`, caption: 'x'.repeat(1_000) }))
    const { contentMarkdown } = assembleContextPack({ ...baseInput(), evidence: { files } })
    const listed = contentMarkdown.match(/^- file-\d+: x+$/gmu) ?? []

    expect(contentMarkdown).toContain(`- file-0: ${'x'.repeat(1_000)}`)
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.length).toBeLessThan(files.length)
    expect(contentMarkdown).toContain(`- ${files.length - listed.length} more evidence files are not listed.`)
  })

  test('lists only the evidence a nearly full pack has room for, down to its count', () => {
    const files = Array.from({ length: 20 }, (_, index) => ({ id: `file-${index}`, caption: 'x'.repeat(1_000) }))
    const base = assembleContextPack(baseInput()).contentMarkdown.length

    const packWith = (room: number) =>
      assembleContextPack({ ...baseInput(), evidence: { files }, maxMarkdownChars: base + room }).contentMarkdown

    const tight = packWith(2_500)

    expect(tight.length).toBeLessThanOrEqual(base + 2_500)
    expect(tight.match(/^- file-\d+: x+$/gmu)).toHaveLength(2)
    expect(tight).toContain('- 18 more evidence files are not listed.')

    const full = packWith(500)

    expect(full).toContain('## Evidence\nThis Task keeps 20 evidence files from the Run that filed it.')
    expect(full).not.toContain('file-0')
    expect(full).not.toContain('Transcript')
  })

  test('renders base template sections, mode output, and empty placeholders', () => {
    const result = assembleContextPack({ ...baseInput(), mode: 'planning' })

    expect(result.contentMarkdown).toContain('# Kitman Context Pack')
    expect(result.contentMarkdown).toContain('## Mode\nplanning')
    expect(result.launchBrief).toMatchObject({
      mode: 'planning',
      taskTitle: 'Implement context packs',
      teamName: 'Platform'
    })
    expect(result.contextIndex.map(entry => entry.kind)).toEqual(expect.arrayContaining(['task', 'team']))
    expect(result.retrievalRefs).toEqual([])
    expect(result.relevanceSummary).toMatchObject({ included: expect.arrayContaining(['task', 'team']) })
    expect(result.budget).toMatchObject({ maxMarkdownChars: 100000 })
    expect(result.contentMarkdown).toContain('## Kits\nNone.')
    expect(result.contentMarkdown).toContain('## Team Memory\nNone.')
    expect(result.contentMarkdown).toContain('- Implementation plan.')
    expect(result.includedKitIds).toEqual([])
    expect(result.includedMemoryIds).toEqual([])
    expect(result.includedSessionIds).toEqual([])
  })

  test("renders each subject's accepted standing orders, Mission before Vision, before Workspace Memory", () => {
    const memory = (id: string, scopeType: 'mission' | 'vision', content: string, status = 'accepted') => ({
      id,
      scopeType,
      scopeId: `${scopeType}-1`,
      status,
      content
    })

    const standingOrders = [
      { name: 'Stable API', memories: [memory('m1', 'mission', 'Keep the API stable.')] },
      {
        name: 'Calm delivery',
        memories: [memory('v1', 'vision', 'Ship small.'), memory('v2', 'vision', 'Not agreed.', 'proposed')]
      }
    ]

    const result = assembleContextPack({ ...baseInput(), standingOrders })

    expect(result.contentMarkdown).toContain(
      '## Standing orders for Stable API\n- Keep the API stable.\n\n## Standing orders for Calm delivery\n- Ship small.\n\n## Workspace Memory'
    )
    expect(result.contentMarkdown).not.toContain('Not agreed.')
    // Standing orders are the Run's alone: the pack's index, which a stored pack keeps, leaves them out.
    expect(result.includedMemoryIds).toEqual([])
    expect(result.retrievalRefs.filter(ref => ref.kind === 'memory')).toEqual([])
    expect(renderStandingOrders(standingOrders)).toBe(
      '## Standing orders for Stable API\n- Keep the API stable.\n\n## Standing orders for Calm delivery\n- Ship small.'
    )
    expect(renderStandingOrders([{ name: 'Empty', memories: [] }])).toBeUndefined()
    expect(assembleContextPack(baseInput()).contentMarkdown).not.toContain('Standing orders')
  })

  test('fits valid standing orders in a budget of their own, newest first, and counts those left out', () => {
    const order = (index: number) => ({
      id: `m${index.toString().padStart(2, '0')}`,
      scopeType: 'mission' as const,
      scopeId: 'mission-1',
      status: 'accepted',
      content: `${index}`.padEnd(10_000, '.'),
      createdAt: `2026-01-${(index + 1).toString().padStart(2, '0')}T00:00:00.000Z`
    })

    const standingOrders = [{ name: 'Stable API', memories: Array.from({ length: 11 }, (_, index) => order(index)) }]
    const { contentMarkdown } = assembleContextPack({ ...baseInput(), standingOrders })

    expect(contentMarkdown).toContain(`## Standing orders for Stable API\n- ${order(10).content}\n- 10 older`)
    expect(contentMarkdown).not.toContain(order(9).content)
    expect(renderStandingOrders(standingOrders)?.length).toBeLessThanOrEqual(20_000)

    // A pack with little room left takes only the orders that fit, never failing for them.
    const base = assembleContextPack(baseInput()).contentMarkdown.length
    const tight = assembleContextPack({ ...baseInput(), standingOrders, maxMarkdownChars: base + 5_000 })

    expect(tight.contentMarkdown.length).toBeLessThanOrEqual(base + 5_000)
    expect(tight.contentMarkdown).toContain(
      '## Standing orders for Stable API\n- 11 older standing orders are not shown here'
    )
    expect(
      assembleContextPack({ ...baseInput(), standingOrders, maxMarkdownChars: base + 10 }).contentMarkdown
    ).not.toContain('Standing orders')
  })

  test('renders what the Task promises and leaves out of scope, when it says', () => {
    const { contentMarkdown } = assembleContextPack({
      ...baseInput(),
      task: { ...baseInput().task, promise: 'A Run reads its Task once.', outOfScope: ['Child Runs', 'Comments'] }
    })

    expect(contentMarkdown).toContain('## Promise\nA Run reads its Task once.')
    expect(contentMarkdown).toContain('## Out of scope\n- Child Runs\n- Comments')

    const without = assembleContextPack(baseInput()).contentMarkdown

    expect(without).not.toContain('## Promise')
    expect(without).not.toContain('## Out of scope')
  })

  test('assembles for a Task in no Team from Workspace Kits and Memory', () => {
    const { team: _team, ...input } = baseInput()
    const result = assembleContextPack(input)

    expect(result.launchBrief).not.toHaveProperty('teamName')
    expect(result.contextIndex.map(entry => entry.kind)).not.toContain('team')
    expect(result.contentMarkdown).toContain(
      '## Team\nNone. The Task is in no Team, so Workspace Kits and Memory apply.'
    )
  })

  test("renders the Workspace's accepted Memory in its own section and counts it as included", () => {
    const result = assembleContextPack({
      ...baseInput(),
      memories: [
        { id: 'memory-1', scopeType: 'workspace', scopeId: 'ws-1', status: 'accepted', content: 'Ship on Tuesdays.' },
        { id: 'memory-2', scopeType: 'workspace', scopeId: 'ws-1', status: 'proposed', content: 'Maybe Fridays.' }
      ]
    })

    expect(result.contentMarkdown).toContain('## Workspace Memory\n- Ship on Tuesdays.')
    expect(result.contentMarkdown).not.toContain('Maybe Fridays.')
    expect(result.includedMemoryIds).toEqual(['memory-1'])
  })

  test("renders the Task's key, state, category and Acceptance Criteria", () => {
    const result = assembleContextPack(baseInput())

    expect(result.contentMarkdown).toContain(
      '## Task\n- ID: task-1\n- Key: ENG-7\n- Title: Implement context packs\n- State: In Progress (started)'
    )
    expect(result.contentMarkdown).toContain('## Acceptance Criteria\n- Renders sections deterministically')
  })

  test("renders the Task's parent, sub-tasks and Relations either way round", () => {
    const state = { name: 'Todo', category: 'unstarted' }

    const result = assembleContextPack({
      ...baseInput(),
      task: {
        ...baseInput().task,
        parent: { key: 'ENG-1', title: 'Context epic', state },
        subTasks: [{ key: 'OPS-2', title: 'Deploy packs', state: { name: 'Done', category: 'completed' } }],
        relations: [
          { kind: 'blocks', inverse: false, task: { key: 'ENG-9', title: 'Pack viewer', state } },
          { kind: 'blocks', inverse: true, task: { key: 'ENG-3', title: 'Schema', state } },
          { kind: 'related', inverse: true, task: { key: 'OPS-4', title: 'Budgets', state } },
          { kind: 'duplicate', inverse: true, task: { key: 'ENG-8', title: 'Packs again', state } }
        ]
      }
    })

    expect(result.contentMarkdown).toContain(
      [
        '## Related Tasks',
        '- Parent: ENG-1 Context epic (Todo)',
        '- Sub-task: OPS-2 Deploy packs (Done)',
        '- Blocks: ENG-9 Pack viewer (Todo)',
        '- Blocked by: ENG-3 Schema (Todo)',
        '- Related to: OPS-4 Budgets (Todo)',
        '- Duplicated by: ENG-8 Packs again (Todo)'
      ].join('\n')
    )
    expect(assembleContextPack(baseInput()).contentMarkdown).toContain('## Related Tasks\nNone.')
  })

  test("renders the Task's comments oldest first, and None. when it has none", () => {
    const result = assembleContextPack({
      ...baseInput(),
      task: {
        ...baseInput().task,
        comments: [
          { author: 'human', content: 'Does it cover Workspaces?', createdAt: '2026-10-14T09:00:00.000Z' },
          {
            author: 'agent',
            content: 'Only Teams so far.\nWorkspaces next.',
            createdAt: '2026-10-14T10:00:00.000Z'
          }
        ]
      }
    })

    expect(result.contentMarkdown).toContain(
      '## Comments\n- 2026-10-14T09:00:00.000Z, human: Does it cover Workspaces?\n- 2026-10-14T10:00:00.000Z, agent: Only Teams so far.\n  Workspaces next.'
    )
    expect(assembleContextPack(baseInput()).contentMarkdown).toContain('## Comments\nNone.')
  })

  test('renders a bounded readiness evidence summary for autonomous pickup', () => {
    const result = assembleContextPack({
      ...baseInput(),
      readiness: {
        scopeAvailable: true,
        acceptanceCriteriaAvailable: true,
        dependenciesSatisfied: false,
        executionPlanAvailable: false,
        repoBindingAvailable: true,
        verificationCommands: ['  ', 'bun test packages/context'],
        deliveryTargetAvailable: true
      },
      taskDependencies: [{ id: 'dependency-1', blockingTaskId: 'task-2' }]
    })

    expect(result.contentMarkdown).toContain(
      '## Readiness Evidence\n- Scope: ready\n- Acceptance criteria: ready\n- Dependencies: blocked\n- Execution plan: missing\n- Repo/env binding: ready\n- Verification commands: ready\n- Delivery target: ready'
    )
    expect(result.contentMarkdown).not.toContain('allowReadinessRepair: true')
    expect(result.relevanceSummary.readiness).toMatchObject({
      scopeAvailable: true,
      verificationCommands: ['bun test packages/context']
    })
  })

  test("lists the Owner chain's Kits in its order with their version and renders accepted Memory by scope only", () => {
    const result = assembleContextPack({
      ...baseInput(),
      kits: [
        { name: '@acme/zeta', version: '1.0.0' },
        { name: '@acme/alpha', version: '2.1.0' }
      ],
      memories: [
        {
          id: 'memory-4',
          scopeType: 'task',
          scopeId: 'task-1',
          status: 'accepted',
          content: 'Task memory.',
          createdAt: '2026-01-04T00:00:00.000Z'
        },
        {
          id: 'memory-2',
          scopeType: 'kit',
          scopeId: '@acme/zeta',
          status: 'accepted',
          content: 'Kit memory B.',
          createdAt: '2026-01-02T00:00:00.000Z'
        },
        {
          id: 'memory-3',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'accepted',
          content: 'Team memory.',
          createdAt: '2026-01-03T00:00:00.000Z'
        },
        {
          id: 'memory-1',
          scopeType: 'kit',
          scopeId: '@acme/alpha',
          status: 'proposed',
          content: 'Do not render.',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown).toContain('## Kits\n- @acme/zeta 1.0.0\n- @acme/alpha 2.1.0')
    expect(result.contentMarkdown).toContain('## Kit Memory\n### @acme/zeta\n- Kit memory B.')
    expect(result.contentMarkdown).toContain('## Team Memory\n- Team memory.')
    expect(result.contentMarkdown).toContain('## Task Memory\n- Task memory.')
    expect(result.contentMarkdown).not.toContain('Do not render.')
    expect(result.includedKitIds).toEqual(['@acme/zeta', '@acme/alpha'])
    expect(result.includedMemoryIds).toEqual(['memory-2', 'memory-3', 'memory-4'])
  })

  test('renders recent Sessions, decisions, and blockers deterministically', () => {
    const result = assembleContextPack({
      ...baseInput(),
      sessions: [
        { id: 'session-old', summary: 'Older summary.', startedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'session-new', summary: 'Newer summary.', startedAt: '2026-01-02T00:00:00.000Z' }
      ],
      sessionUpdates: [
        {
          id: 'update-2',
          sessionId: 'session-new',
          kind: 'blocker',
          content: 'Waiting on schema.',
          createdAt: '2026-01-02T00:02:00.000Z'
        },
        {
          id: 'update-1',
          sessionId: 'session-new',
          kind: 'decision',
          content: 'Use work_sessions.',
          createdAt: '2026-01-02T00:01:00.000Z'
        },
        {
          id: 'update-3',
          sessionId: 'session-old',
          kind: 'note',
          content: 'Not extracted.',
          createdAt: '2026-01-01T00:01:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown.indexOf('Newer summary.')).toBeLessThan(
      result.contentMarkdown.indexOf('Older summary.')
    )
    expect(result.contentMarkdown).toContain('## Decisions\n- Use work_sessions.')
    expect(result.contentMarkdown).toContain('## Blockers\n- Waiting on schema.')
    expect(result.contentMarkdown).not.toContain('Not extracted.')
    expect(result.includedSessionIds).toEqual(['session-new', 'session-old'])
  })

  test('renders active Decisions as first-class context separate from Memory', () => {
    const result = assembleContextPack({
      ...baseInput(),
      decisions: [
        {
          id: 'decision-2',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'superseded',
          title: 'Old choice',
          decision: 'Do not render.',
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          id: 'decision-1',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'active',
          title: 'Use ContextPack layers',
          decision: 'ContextPacks use layered launch context.',
          createdAt: '2026-01-02T00:00:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown).toContain(
      '## Active Decisions\n- Use ContextPack layers: ContextPacks use layered launch context.'
    )
    expect(result.contextIndex).toContainEqual(
      expect.objectContaining({ kind: 'decision', id: 'decision-1', title: 'Use ContextPack layers' })
    )
    expect(result.retrievalRefs).toContainEqual(expect.objectContaining({ kind: 'decision', id: 'decision-1' }))
    expect(result.contentMarkdown).not.toContain('Do not render.')
    expect(result.includedDecisionIds).toEqual(['decision-1'])
  })

  test('indexes proposal summaries without rendering unsafe payloads', () => {
    const result = assembleContextPack({
      ...baseInput(),
      proposals: [
        {
          id: 'proposal-1',
          title: 'Capture missing context',
          status: 'proposed',
          summary: 'Add team guidance.',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown).toContain('## Relevant Proposals\n- Capture missing context: Add team guidance.')
    expect(result.contextIndex).toContainEqual(expect.objectContaining({ kind: 'proposal', id: 'proposal-1' }))
    expect(result.retrievalRefs).toContainEqual(expect.objectContaining({ kind: 'proposal', id: 'proposal-1' }))
    expect(result.includedProposalIds).toEqual(['proposal-1'])
  })

  test('resolves explicit graph relevance before omitted or unavailable candidates', () => {
    const relevance = resolveContextRelevance({
      ...baseInput(),
      memories: [
        {
          id: 'memory-accepted',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'accepted',
          content: 'Accepted memory.'
        },
        {
          id: 'memory-rejected',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'rejected',
          content: 'Rejected memory.'
        }
      ],
      decisions: [
        {
          id: 'decision-active',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'active',
          title: 'Active decision',
          decision: 'Keep it.'
        },
        {
          id: 'decision-deprecated',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'deprecated',
          title: 'Old decision',
          decision: 'Omit it.'
        }
      ],
      taskDependencies: [{ id: 'dependency-1', blockingTaskId: 'task-blocker' }],
      repoBindings: [
        {
          id: 'repo-1',
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme',
          name: 'kitman',
          pathPrefix: 'platform',
          status: 'active',
          defaultTargetBranch: 'master'
        }
      ],
      loopSteps: [{ id: 'loop-step-1', title: 'Implementation launch', requirement: 'Include repo context.' }],
      proposals: [{ id: 'proposal-1', title: 'Proposal', status: 'proposed', summary: 'Pending context.' }],
      sessions: [{ id: 'session-1', summary: 'Previous work.', startedAt: '2026-01-01T00:00:00.000Z' }],
      sessionUpdates: [
        {
          id: 'handoff-1',
          sessionId: 'session-1',
          kind: 'handoff',
          content: 'Continue here.',
          createdAt: '2026-01-01T00:01:00.000Z'
        }
      ]
    })

    expect(relevance.memories.map(memory => memory.id)).toEqual(['memory-accepted'])
    expect(relevance.decisions.map(decision => decision.id)).toEqual(['decision-active'])
    expect(relevance.contextIndex).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'task_dependency',
          id: 'dependency-1',
          reason: 'Explicit TaskDependency edge'
        }),
        expect.objectContaining({
          kind: 'repo_binding',
          id: 'repo-1',
          reason: 'Team RepoBinding available to agents'
        }),
        expect.objectContaining({ kind: 'loop_step', id: 'loop-step-1', reason: 'LoopStep required context' }),
        expect.objectContaining({ kind: 'session_update', id: 'handoff-1', reason: 'Recent handoff update' })
      ])
    )
    expect(relevance.relevanceSummary.omitted).toEqual(
      expect.arrayContaining([
        'memory:memory-rejected omitted because status is rejected',
        'decision:decision-deprecated omitted because status is deprecated'
      ])
    )
    expect(relevance.relevanceSummary.notes).toEqual(
      expect.arrayContaining([
        'Authorization must be applied by callers before passing candidates to the resolver.',
        'Explicit graph relationships were resolved before semantic candidate discovery.'
      ])
    )
  })

  test('renders dependency, repo binding, and handoff relevance', () => {
    const result = assembleContextPack({
      ...baseInput(),
      taskDependencies: [{ id: 'dependency-1', blockingTaskId: 'task-blocker' }],
      repoBindings: [
        {
          id: 'repo-1',
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme',
          name: 'kitman',
          pathPrefix: 'platform',
          status: 'active',
          defaultTargetBranch: 'master'
        }
      ],
      loopSteps: [{ id: 'loop-step-1', title: 'Implementation launch', requirement: 'Include repo context.' }],
      sessions: [{ id: 'session-1', summary: 'Previous work.', startedAt: '2026-01-01T00:00:00.000Z' }],
      sessionUpdates: [
        {
          id: 'handoff-1',
          sessionId: 'session-1',
          kind: 'handoff',
          content: 'Continue here.',
          createdAt: '2026-01-01T00:01:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown).toContain('## Task Dependencies\n- dependency-1: built after task-blocker')
    expect(result.contentMarkdown).toContain(
      '## Repo Bindings\n- repo-1: gitlab gitlab.com/acme/kitman/platform targeting master'
    )
    expect(result.contentMarkdown).toContain('## LoopStep Requirements\n- Implementation launch: Include repo context.')
    expect(result.contentMarkdown).toContain('## Handoffs\n- Continue here.')
    expect(result.contextIndex).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'task_dependency', id: 'dependency-1' }),
        expect.objectContaining({ kind: 'repo_binding', id: 'repo-1' }),
        expect.objectContaining({ kind: 'loop_step', id: 'loop-step-1' })
      ])
    )
    expect(result.retrievalRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'task_dependency', id: 'dependency-1' }),
        expect.objectContaining({ kind: 'repo_binding', id: 'repo-1' }),
        expect.objectContaining({ kind: 'loop_step', id: 'loop-step-1' })
      ])
    )
  })

  test('enforces memory, session, update, and markdown limits', () => {
    const result = assembleContextPack({
      ...baseInput(),
      memories: Array.from({ length: 101 }, (_, index) => ({
        id: `memory-${index}`,
        scopeType: 'team' as const,
        scopeId: 'team-1',
        status: 'accepted' as const,
        content: `Memory ${index}`,
        createdAt: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`
      })),
      sessions: Array.from({ length: 6 }, (_, index) => ({
        id: `session-${index}`,
        summary: `Session ${index}`,
        startedAt: `2026-01-0${index + 1}T00:00:00.000Z`
      })),
      sessionUpdates: Array.from({ length: 51 }, (_, index) => ({
        id: `update-${index}`,
        sessionId: 'session-5',
        kind: 'decision' as const,
        content: `Decision ${index}`,
        createdAt: `2026-01-06T00:${String(index).padStart(2, '0')}:00.000Z`
      }))
    })

    expect(result.includedMemoryIds).toHaveLength(100)
    expect(result.includedSessionIds).toHaveLength(5)
    expect(result.contentMarkdown).not.toContain('Session 0')
    expect(result.contentMarkdown).not.toContain('Decision 0')

    expect(() => assembleContextPack({ ...baseInput(), maxMarkdownChars: 10 })).toThrow(ContextPackTooLargeError)
  })

  test('applies memory limits per rendered scope so one scope cannot starve another', () => {
    const result = assembleContextPack({
      ...baseInput(),
      kits: [{ name: 'kit-1', version: '1.0.0' }],
      memoryLimit: 2,
      memories: [
        {
          id: 'kit-memory-1',
          scopeType: 'kit',
          scopeId: 'kit-1',
          status: 'accepted',
          content: 'Kit memory 1.',
          createdAt: '2026-01-03T00:00:00.000Z'
        },
        {
          id: 'kit-memory-2',
          scopeType: 'kit',
          scopeId: 'kit-1',
          status: 'accepted',
          content: 'Kit memory 2.',
          createdAt: '2026-01-04T00:00:00.000Z'
        },
        {
          id: 'team-memory',
          scopeType: 'team',
          scopeId: 'team-1',
          status: 'accepted',
          content: 'Team memory survives.',
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          id: 'work-memory',
          scopeType: 'task',
          scopeId: 'task-1',
          status: 'accepted',
          content: 'Task memory survives.',
          createdAt: '2026-01-02T00:00:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown).toContain('Team memory survives.')
    expect(result.contentMarkdown).toContain('Task memory survives.')
    expect(result.includedMemoryIds).toEqual(['team-memory', 'work-memory', 'kit-memory-1', 'kit-memory-2'])
  })

  test('applies Kit memory limits per Kit', () => {
    const result = assembleContextPack({
      ...baseInput(),
      kits: [
        { name: 'kit-1', version: '1.0.0' },
        { name: 'kit-2', version: '1.0.0' }
      ],
      memoryLimit: 1,
      memories: [
        {
          id: 'kit-1-old',
          scopeType: 'kit',
          scopeId: 'kit-1',
          status: 'accepted',
          content: 'Old Kit One memory.',
          createdAt: '2026-01-01T00:00:00.000Z'
        },
        {
          id: 'kit-1-new',
          scopeType: 'kit',
          scopeId: 'kit-1',
          status: 'accepted',
          content: 'New Kit One memory.',
          createdAt: '2026-01-03T00:00:00.000Z'
        },
        {
          id: 'kit-2-memory',
          scopeType: 'kit',
          scopeId: 'kit-2',
          status: 'accepted',
          content: 'Kit Two memory survives.',
          createdAt: '2026-01-02T00:00:00.000Z'
        }
      ]
    })

    expect(result.contentMarkdown).toContain('New Kit One memory.')
    expect(result.contentMarkdown).toContain('Kit Two memory survives.')
    expect(result.contentMarkdown).not.toContain('Old Kit One memory.')
    expect(result.includedMemoryIds).toEqual(['kit-2-memory', 'kit-1-new'])
  })

  test('stores relatedRefs as ids-only and relatedMode without rendering titles or links into stored markdown', () => {
    const leakyRef = {
      kind: 'memory' as const,
      id: 'mem-rel-1',
      matchedBy: 'both' as const,
      rank: 2,
      title: 'Secret related title',
      link: '/knowledge?tab=memory#memory-mem-rel-1'
    }

    const result = assembleContextPack({
      ...baseInput(),
      relatedRefs: [leakyRef, { kind: 'task', id: 'task-rel-1', matchedBy: 'lexical', rank: 1 }],
      relatedMode: 'hybrid'
    })

    expect(result.contentMarkdown).not.toContain('## Related\n')
    expect(result.contentMarkdown).not.toContain('Secret related title')
    expect(result.contentMarkdown).not.toContain('/knowledge?tab=memory#memory-mem-rel-1')
    expect(result.relevanceSummary.relatedMode).toBe('hybrid')
    expect(result.relevanceSummary.relatedRefs).toEqual([
      { kind: 'task', id: 'task-rel-1', matchedBy: 'lexical', rank: 1 },
      { kind: 'memory', id: 'mem-rel-1', matchedBy: 'both', rank: 2 }
    ])
    expect(result.budget.retrievalRefCount).toBe(0)
  })
})

describe('projectContextPackRelated', () => {
  test('renders Related after authoritative context under fixed header in strict rank order', () => {
    const base = assembleContextPack(baseInput())

    const projected = projectContextPackRelated({
      contentMarkdown: base.contentMarkdown,
      budget: base.budget,
      relatedItems: [
        {
          kind: 'memory',
          id: 'mem-2',
          title: 'Second [item]\nwith newline',
          link: '/knowledge?tab=memory#memory-mem-2',
          matchedBy: 'lexical',
          rank: 2
        },
        {
          kind: 'task',
          id: 'task-2',
          title: 'First item',
          link: '/work/tasks/ENG-2',
          matchedBy: 'both',
          rank: 1
        }
      ]
    })

    const relatedIndex = projected.contentMarkdown.indexOf('## Related\n')
    const expectedOutputIndex = projected.contentMarkdown.indexOf('## Expected Output')

    expect(relatedIndex).toBeGreaterThan(expectedOutputIndex)
    expect(projected.contentMarkdown).toContain(ContextPackRelatedHeader)
    expect(projected.contentMarkdown).toContain(
      [
        '## Related',
        ContextPackRelatedHeader,
        '- [task] [First item](/work/tasks/ENG-2) (matched by both)',
        '- [memory] [Second \\[item\\] with newline](/knowledge?tab=memory#memory-mem-2) (matched by lexical)'
      ].join('\n')
    )
    expect(projected.renderedCount).toBe(2)
    expect(projected.budget.markdownChars).toBe(projected.contentMarkdown.length)
    expect(projected.budget.retrievalRefCount).toBe(base.budget.retrievalRefCount + 2)
  })

  test('skips entries already included through scope or graph relationships and deduplicates', () => {
    const base = assembleContextPack(baseInput())

    const projected = projectContextPackRelated({
      contentMarkdown: base.contentMarkdown,
      budget: base.budget,
      includedTaskIds: ['task-self', 'task-parent'],
      includedMemoryIds: ['mem-in-scope'],
      includedDecisionIds: ['dec-in-scope'],
      includedRunOutputIds: ['out-in-scope'],
      relatedItems: [
        { kind: 'task', id: 'task-self', title: 'Self', link: '/work/tasks/1', matchedBy: 'both', rank: 1 },
        { kind: 'task', id: 'task-parent', title: 'Parent', link: '/work/tasks/2', matchedBy: 'both', rank: 2 },
        { kind: 'memory', id: 'mem-in-scope', title: 'Scoped mem', link: '/m/1', matchedBy: 'lexical', rank: 3 },
        { kind: 'decision', id: 'dec-in-scope', title: 'Scoped dec', link: '/d/1', matchedBy: 'vector', rank: 4 },
        { kind: 'run_output', id: 'out-in-scope', title: 'Scoped out', link: '/r/1', matchedBy: 'vector', rank: 5 },
        { kind: 'task', id: 'task-new', title: 'New task', link: '/work/tasks/9', matchedBy: 'both', rank: 6 },
        { kind: 'task', id: 'task-new', title: 'Duplicate task', link: '/work/tasks/9', matchedBy: 'lexical', rank: 7 }
      ]
    })

    expect(projected.renderedCount).toBe(1)
    expect(projected.contentMarkdown).toContain('New task')
    expect(projected.contentMarkdown).not.toContain('Duplicate task')
    expect(projected.contentMarkdown).not.toContain('Scoped mem')
    expect(projected.contentMarkdown).not.toContain('Parent')
    expect(projected.budget.retrievalRefCount).toBe(base.budget.retrievalRefCount + 1)
  })

  test('charges Related section to maxMarkdownChars in rank order and stops when budget is used', () => {
    const base = assembleContextPack(baseInput())

    const firstLine = '\n- [task] [First](/t/1) (matched by both)'
    const secondLine = '\n- [task] [Second](/t/2) (matched by both)'
    const prefix = `\n\n## Related\n${ContextPackRelatedHeader}`

    // Room for header + first entry only (not second even if a shorter rank-3 entry exists).
    const maxMarkdownChars = base.contentMarkdown.length + prefix.length + firstLine.length + secondLine.length - 1

    const projected = projectContextPackRelated({
      contentMarkdown: base.contentMarkdown,
      budget: { ...base.budget, maxMarkdownChars },
      relatedItems: [
        { kind: 'task', id: 't1', title: 'First', link: '/t/1', matchedBy: 'both', rank: 1 },
        { kind: 'task', id: 't2', title: 'Second', link: '/t/2', matchedBy: 'both', rank: 2 },
        { kind: 'task', id: 't3', title: 'S', link: '/t/3', matchedBy: 'lexical', rank: 3 }
      ]
    })

    expect(projected.renderedCount).toBe(1)
    expect(projected.contentMarkdown).toContain('[First](/t/1)')
    expect(projected.contentMarkdown).not.toContain('[Second](/t/2)')
    expect(projected.contentMarkdown).not.toContain('[S](/t/3)')
    expect(projected.contentMarkdown.length).toBeLessThanOrEqual(maxMarkdownChars)
    expect(projected.budget.retrievalRefCount).toBe(base.budget.retrievalRefCount + 1)

    // No room even for first entry => omit the whole Related section.
    const noRoom = projectContextPackRelated({
      contentMarkdown: base.contentMarkdown,
      budget: { ...base.budget, maxMarkdownChars: base.contentMarkdown.length + prefix.length + 5 },
      relatedItems: [{ kind: 'task', id: 't1', title: 'First', link: '/t/1', matchedBy: 'both', rank: 1 }]
    })

    expect(noRoom.renderedCount).toBe(0)
    expect(noRoom.contentMarkdown).toBe(base.contentMarkdown)
    expect(noRoom.budget.retrievalRefCount).toBe(base.budget.retrievalRefCount)
  })
})

describe('Taste Memories in a brief', () => {
  const tastes = (about: string, contents: readonly string[], total = contents.length) => ({
    about,
    memories: contents.map((content, index) => ({ id: `${about.toLowerCase()}-${index}`, content })),
    total
  })

  const long = (count: number) => Array.from({ length: count }, () => 'x'.repeat(1_000))

  test('are none when no Taste Memory has words', () => {
    expect(renderTasteMemories([])).toBeUndefined()
    expect(renderTasteMemories([tastes('Workspace', ['  '])])).toBeUndefined()
  })

  test('show those that fit in 20,000 characters and count the rest', () => {
    const rendered = renderTasteMemories([tastes('Workspace', long(30))]) ?? ''
    const shown = rendered.match(/^- workspace-/gm)?.length ?? 0

    expect(rendered.length).toBeLessThanOrEqual(20_000)
    expect(rendered).toContain('- workspace-0 (Workspace): x')
    expect(shown).toBeGreaterThan(0)
    expect(rendered).toContain(
      `- ${30 - shown} more Taste Memories are not shown here; read them with Kitman's Memory tools.`
    )
  })

  test('leave each subject its share, though another alone would fill the brief', () => {
    const rendered =
      renderTasteMemories([
        tastes('Workspace', long(100)),
        tastes('Mission', ['Tables over charts.', 'Short labels.']),
        tastes('Vision', long(100))
      ]) ?? ''

    expect(rendered.length).toBeLessThanOrEqual(20_000)
    expect(rendered).toContain('- mission-0 (Mission): Tables over charts.\n- mission-1 (Mission): Short labels.')
    expect(rendered).toContain('- workspace-0 (Workspace): x')
    expect(rendered).toContain('- vision-0 (Vision): x')
  })

  test('leave out only the subject whose next Memory does not fit', () => {
    const rendered = renderTasteMemories([
      tastes('Workspace', ['x'.repeat(20_000)]),
      tastes('Mission', ['Tables over charts.'])
    ])

    expect(rendered).toContain('- mission-0 (Mission): Tables over charts.')
    expect(rendered).toContain('- 1 more Taste Memory is not shown here')
  })

  test('count those that were never read', () => {
    expect(renderTasteMemories([tastes('Workspace', ['Calm colours.', ' '], 150)])).toContain(
      '- 148 more Taste Memories are not shown here'
    )
  })
})
