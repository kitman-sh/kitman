import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { RunDisplayStates } from './loop'
import { TaskStateCategories } from './task'
import { ProjectedStatus, ProjectedStatusAction, ProjectedStatusKinds, projectedStatusRoles } from './projected-status'

const roles = {
  runner: { online: 'success', slowed: 'warning', 'needs-attention': 'attention', offline: 'stopped' },
  run: {
    queued: 'stopped',
    running: 'live',
    paused: 'stopped',
    needs_you: 'attention',
    blocked: 'warning',
    failed: 'error',
    stopped: 'stopped',
    succeeded: 'success',
    partial: 'warning'
  },
  task: {
    triage: 'stopped',
    backlog: 'stopped',
    unstarted: 'stopped',
    started: 'live',
    completed: 'success',
    canceled: 'stopped',
    duplicate: 'stopped',
    'needs-you': 'attention'
  },
  mission: {
    planned: 'stopped',
    'on-track': 'success',
    'at-risk': 'warning',
    'off-track': 'error',
    'no-update': 'stopped',
    'ready-to-complete': 'attention',
    empty: 'stopped',
    paused: 'stopped',
    canceled: 'stopped',
    completed: 'success'
  },
  release: { latest: 'success', superseded: 'stopped', 'deploy-failed': 'error' },
  repository: { 'never-released': 'stopped', 'up-to-date': 'success', 'changes-waiting': 'warning' }
}

const facts = {
  runner: { openProblems: 0 },
  run: { retries: 1, queuePlace: 3 },
  task: { openQuestions: 0 },
  mission: { tasksDone: 2, tasksTotal: 5 },
  release: { failedDeploys: 0 },
  repository: { changesWaiting: 4 }
}

const accepts = Schema.is(ProjectedStatus)

const status = { role: 'stopped', word: 'Shown', since: null }

describe('The projected status contract', () => {
  test('gives every kind of every entity exactly one role', () => {
    expect(projectedStatusRoles).toEqual(roles)

    for (const [entity, kinds] of Object.entries(ProjectedStatusKinds)) {
      const table = Object.entries(projectedStatusRoles).find(([name]) => name === entity)?.[1] ?? {}

      expect([...kinds].toSorted()).toEqual(Object.keys(table).toSorted())
      expect(new Set(kinds).size).toBe(kinds.length)
    }
  })

  test('covers every Run display state and Workflow State category', () => {
    expect(ProjectedStatusKinds.run).toEqual(RunDisplayStates)
    expect(ProjectedStatusKinds.task).toEqual([...TaskStateCategories, 'needs-you'])
  })

  test('holds each entity to its own kinds and facts, and takes a null since', () => {
    for (const [entity, kinds] of Object.entries(ProjectedStatusKinds)) {
      const own = Object.entries(facts).find(([name]) => name === entity)?.[1]

      for (const kind of kinds) expect(accepts({ ...status, entity, kind, facts: own })).toBe(true)

      expect(accepts({ ...status, entity, kind: 'unheard-of', facts: own })).toBe(false)
      expect(accepts({ ...status, entity, kind: kinds[0], facts: {} })).toBe(false)
    }

    expect(accepts({ ...status, entity: 'runner', kind: 'running', facts: facts.runner })).toBe(false)
  })

  test('defines every action, with what completing and releasing act on', () => {
    const accepted = Schema.is(ProjectedStatusAction)

    for (const kind of ['see-load', 'open-runner', 'resume', 'answer', 'retry']) expect(accepted({ kind })).toBe(true)

    expect(accepted({ kind: 'complete', missionId: 'mission-1' })).toBe(true)
    expect(accepted({ kind: 'release-now', repoBindingId: 'repo-1', missions: [{ id: 'm', name: 'Launch' }] })).toBe(
      true
    )
    expect(accepted({ kind: 'complete' })).toBe(false)
    expect(accepted({ kind: 'release-now' })).toBe(false)
    expect(accepted({ kind: 'stop' })).toBe(false)
  })
})
