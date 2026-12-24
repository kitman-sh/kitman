import type { ProgramLoopListing, Run, RunDisplay, RunStartPreview, TaskRuns } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import {
  currentRun,
  latestRunStatus,
  launchNext,
  otherLoops,
  startRunMain,
  startedNotice,
  taskLaunch,
  taskRunStatus
} from './task-runs'

const preview = (missing: readonly string[]): RunStartPreview => ({
  loop: { id: 'build', title: 'Build' },
  inputSchema: {},
  input: {},
  missing: [...missing],
  inferred: { trackerKeys: [] }
})

const entry = (
  id: string,
  status: Run['status'],
  display: RunDisplay = { state: 'running', retried: false },
  title = 'Build'
): TaskRuns['items'][number] => ({
  run: {
    id,
    workspaceId: 'ws-1',
    loopId: 'build',
    resourceVersion: 1,
    status,
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-14T00:00:00.000Z', metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:00.000Z'
  },
  display,
  projectedStatus: shownRunStatus(display.state),
  miniGraph: [],
  loop: { id: 'build', title },
  questions: [],
  artifacts: [],
  evidence: 0
})

describe('starting a Run from a Task', () => {
  test('starts straight away when Kitman can infer every input', () => {
    expect(launchNext(preview([]))).toEqual({ kind: 'start' })
  })

  test('starts the Task Type’s default Loop, or asks which Loop when the Type has none', () => {
    expect(startRunMain({ defaultLoop: 'research' })).toEqual({ kind: 'start', loop: 'research' })
    expect(startRunMain({})).toEqual({ kind: 'choose' })
  })

  test('asks which Loop when the Type’s default Loop no longer resolves', () => {
    expect(launchNext(preview(['loop']))).toEqual({ kind: 'choose' })
  })

  test('leaves the Loop to the Task Type when the main action names none', () => {
    expect(taskLaunch('ws-1', 'task-1')).toEqual({ workspaceId: 'ws-1', task: 'task-1' })
  })

  test('opens the launch dialog for the inputs Kitman cannot infer', () => {
    expect(launchNext(preview(['repository', 'goal']))).toEqual({ kind: 'ask', missing: ['repository', 'goal'] })
  })

  test('names the Task, and adds what the dialog filled in', () => {
    expect(taskLaunch('ws-1', 'task-1', 'build')).toEqual({ workspaceId: 'ws-1', loop: 'build', task: 'task-1' })
    expect(
      taskLaunch('ws-1', 'task-1', 'build', {
        context: { teamId: 'team-1', repoBindingId: 'repo-1' },
        input: { goal: 'Ship it' }
      })
    ).toEqual({
      workspaceId: 'ws-1',
      loop: 'build',
      task: 'task-1',
      context: { teamId: 'team-1', repoBindingId: 'repo-1' },
      input: { goal: 'Ship it' }
    })
  })

  test('lists the other Loops by title, leaving out the main action’s', () => {
    const loop = (id: string, title: string): ProgramLoopListing => ({
      id,
      title,
      layer: 'workspace',
      digest: 'd',
      offers: [],
      schedules: [],
      publishedAt: '2026-10-14T00:00:00.000Z',
      kit: '@kitman-sh/software-engineering'
    })

    const research = loop('research', 'Research')
    const triage = loop('triage', 'Triage')

    expect(otherLoops([loop('build', 'Build'), triage, research], 'build')).toEqual([research, triage])
  })
})

describe('the Task’s Runs', () => {
  test('follow the newest unfinished Run, or else the newest Run', () => {
    expect(currentRun([])).toBeUndefined()
    expect(currentRun([entry('new', 'completed'), entry('old', 'running')])?.run.id).toBe('old')
    expect(currentRun([entry('new', 'failed'), entry('old', 'completed')])?.run.id).toBe('new')
  })

  test('show each Run by its served display, not its engine status, named for the Task', () => {
    const items = [
      entry('new', 'blocked', { state: 'running', retried: false }),
      entry('old', 'completed', { state: 'partial', retried: false, summary: 'docs failed' }, 'Research')
    ]

    expect(items.map(item => taskRunStatus('KIT-12', items, item))).toEqual([
      { label: 'Running', glyph: 'spinner', role: 'live', action: 'stop', name: 'Latest Run of KIT-12: Running' },
      { label: 'Partial', glyph: 'check-dot', role: 'blocked-partial', name: 'Run Research of KIT-12: Partial' }
    ])
    expect(latestRunStatus('KIT-12', { state: 'needs_you', retried: false })).toMatchObject({
      label: 'Needs you',
      name: 'Latest Run of KIT-12: Needs you'
    })
  })
})

describe('startedNotice', () => {
  test('says a Run started', () => {
    expect(startedNotice('Build', 'KIT-1', { run: { id: 'run-1' } })).toEqual({
      title: 'Build started for KIT-1'
    })
  })

  test('names the Run already going when the start reused it', () => {
    expect(startedNotice('Build', 'KIT-1', { run: { id: 'run-1' }, reused: true })).toEqual({
      title: 'Build is already running on KIT-1',
      description: 'Run run-1 was already working on it, so no second Run started.'
    })
  })
})
