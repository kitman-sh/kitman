import type { ChangeRequest, Run, RunShow } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import { reviewView } from './review-page'

const run = (status: Run['status'], output?: Run['output']): Run => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  loopId: 'build',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-25T10:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  ...(output === undefined ? undefined : { output }),
  createdAt: '2026-10-25T10:00:00.000Z',
  updatedAt: '2026-10-25T11:00:00.000Z'
})

const gap = 'Unresolved blocker at scope: A delivery that gives up is visible on the Task: not done.'

const shown = (status: Run['status'], unsettled: readonly string[] = []): RunShow => ({
  run: run(status, { unsettled, settled: unsettled.length === 0 }),
  header: {
    loopTitle: 'Build',
    changeRequest: {
      id: 'cr-1',
      title: 'Retry webhook deliveries',
      url: 'https://gitlab.com/acme/platform/-/merge_requests/482'
    }
  },
  display: { state: status === 'running' ? 'running' : unsettled.length > 0 ? 'partial' : 'succeeded', retried: false },
  projectedStatus: shownRunStatus(status === 'running' ? 'running' : unsettled.length > 0 ? 'partial' : 'succeeded'),
  graph: { columns: [], needs: [] },
  steps: [
    {
      name: 'implement',
      status: 'completed',
      startedAt: '2026-10-25T10:00:00.000Z',
      output: {
        title: 'Retry webhooks',
        summary: 'Failed deliveries retry with backoff.',
        claims: ['Retries up to 5 times']
      },
      attempts: []
    }
  ],
  questions: [],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: []
})

const changeRequest = (status: ChangeRequest['status'] = 'open'): ChangeRequest => ({
  id: 'cr-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskIds: ['task-1'],
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  repositoryName: 'platform',
  providerRepositoryId: 'acme/platform',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/482',
  externalId: '482',
  title: 'Retry webhook deliveries',
  sourceBranch: 'kitman/KIT-142',
  targetBranch: 'main',
  status,
  draft: false,
  lastObservedAt: '2026-10-25T11:00:00.000Z',
  createdByActorType: 'agent',
  createdByActorId: 'agent-1',
  createdAt: '2026-10-25T11:00:00.000Z',
  updatedAt: '2026-10-25T11:00:00.000Z'
})

const task = {
  taskKey: 'KIT-142',
  title: 'Retry webhook deliveries with backoff',
  acceptanceCriteria: ['Retry', 'Visible']
}

describe('reviewView', () => {
  test('lists open gaps before the files changed, then findings and how the change got here', () => {
    const view = reviewView({ shown: shown('completed', [gap]), task, changeRequest: changeRequest() })

    expect(view.sections).toEqual(['said', 'gaps', 'files', 'findings', 'history'])
    expect(view.gaps).toEqual([gap])
    expect(view.said).toEqual({
      summaries: ['Failed deliveries retry with backoff.'],
      claims: ['Retries up to 5 times']
    })
    expect(reviewView({ shown: shown('completed'), task, changeRequest: changeRequest() }).sections).toEqual([
      'said',
      'files',
      'findings',
      'history'
    ])
  })

  test('offers Ask the agent only while the Run runs, and Request changes only once it settles', () => {
    expect(reviewView({ shown: shown('running'), task, changeRequest: changeRequest() }).actions).toMatchObject({
      ask: true,
      requestChanges: false
    })
    expect(reviewView({ shown: shown('completed'), task, changeRequest: changeRequest() }).actions).toMatchObject({
      ask: false,
      requestChanges: true
    })
    expect(reviewView({ shown: shown('completed'), task, changeRequest: changeRequest('merged') })).toMatchObject({
      merged: true,
      actions: { ask: false, requestChanges: false }
    })
  })

  test("merges on the forge: the link opens the ChangeRequest's own page and says so", () => {
    expect(reviewView({ shown: shown('completed'), task, changeRequest: changeRequest() }).actions.merge).toEqual({
      label: 'Approve and merge on GitLab',
      href: 'https://gitlab.com/acme/platform/-/merge_requests/482',
      description: 'Opens the ChangeRequest on GitLab'
    })
  })

  test('shows the files from the forge, or sends the person to it when it cannot list them', () => {
    const view = (files: Parameters<typeof reviewView>[0]['files']) =>
      reviewView({ shown: shown('completed'), task, changeRequest: changeRequest(), files }).files

    expect(view(undefined)).toEqual({ kind: 'loading' })
    expect(view({ forge: 'GitLab', url: 'https://gitlab.com/mr/482' })).toEqual({
      kind: 'on_forge',
      label: 'Open on GitLab',
      url: 'https://gitlab.com/mr/482'
    })
    expect(
      view({
        forge: 'GitLab',
        url: 'https://gitlab.com/mr/482',
        files: [{ path: 'a.ts', status: 'added', patchState: 'omitted' }]
      })
    ).toEqual({ kind: 'listed', files: [{ path: 'a.ts', status: 'added', patchState: 'omitted' }], more: false })
  })
})
