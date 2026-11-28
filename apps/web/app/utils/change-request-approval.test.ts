import type { ChangeRequest, ChangeRequestReadiness, ChangeRequestReview } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { approvalView, awaitedApproval } from './change-request-approval'

const head = '562e173be03b8ff2efb05345d12df18815438a4b'

const changeRequest = (overrides: Partial<ChangeRequest> = {}): ChangeRequest => ({
  id: 'cr-1',
  workspaceId: 'ws-1',
  teamId: 'team-1',
  taskIds: ['task-1'],
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme/kitman',
  repositoryName: 'platform',
  providerRepositoryId: '1',
  url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/591',
  externalId: '591',
  title: 'Add Approve',
  sourceBranch: 'kitman/KIT-1',
  targetBranch: 'master',
  status: 'open',
  draft: false,
  providerMetadata: { headCommitSha: head },
  lastObservedAt: '2026-11-11T12:00:00.000Z',
  createdByActorType: 'agent',
  createdByActorId: 'run:build-1',
  createdAt: '2026-11-11T12:00:00.000Z',
  updatedAt: '2026-11-11T12:00:00.000Z',
  ...overrides
})

const gate = { ready: true }

const readiness = (overrides: Partial<ChangeRequestReadiness> = {}): ChangeRequestReadiness => ({
  state: 'blocked',
  headCommitSha: head,
  observedAt: '2026-11-11T12:00:00.000Z',
  refreshDueAt: '2026-11-11T12:15:00.000Z',
  freshness: 'current',
  permissionState: 'ready',
  providerUrl: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/591',
  gates: {
    providerProtection: gate,
    providerChecks: gate,
    providerReview: { ready: false, reason: 'Provider approval is not pinned to the current head SHA.' },
    taskAcceptance: gate,
    verification: gate,
    independence: { ready: false, reason: 'An independent Kitman approval of the current head is required.' },
    authority: gate,
    capability: gate
  },
  reasons: [],
  delivery: 'gated',
  approval: { allowed: true },
  ...overrides
})

const review = (overrides: Partial<ChangeRequestReview> = {}): ChangeRequestReview => ({
  id: 'review-1',
  workspaceId: 'ws-1',
  changeRequestId: 'cr-1',
  reviewerActorType: 'agent',
  reviewerActorId: 'run:review-1',
  outcome: 'approved',
  headCommitSha: head,
  summary: 'Nothing blocks.',
  providerActionRefs: [],
  createdAt: '2026-11-11T12:00:00.000Z',
  updatedAt: '2026-11-11T12:00:00.000Z',
  ...overrides
})

describe('awaitedApproval', () => {
  test('names the ChangeRequest and head a Run waits on a person to approve', () => {
    expect(
      awaitedApproval({
        waiting: [
          {
            kind: 'event',
            name: 'pipeline:1',
            event: 'change_request.pipeline',
            timesOutAt: 'x',
            changeRequestId: 'cr-0'
          },
          {
            kind: 'event',
            name: 'approval:1',
            event: 'change_request.approval',
            timesOutAt: 'x',
            changeRequestId: 'cr-1',
            head
          }
        ]
      })
    ).toEqual({ changeRequestId: 'cr-1', head })
    expect(awaitedApproval({ waiting: [{ kind: 'question', name: 'merge:1', questionId: 'q-1' }] })).toBeUndefined()
  })
})

describe('approvalView', () => {
  test('shows the head to approve, the AI Review verdict at that head and every readiness gate', () => {
    const view = approvalView({
      changeRequest: changeRequest(),
      readiness: readiness(),
      reviews: [
        review({ id: 'person', reviewerActorType: 'human', reviewerActorId: 'user-9', outcome: 'commented' }),
        review()
      ],
      personId: 'user-1'
    })

    expect(view.head).toEqual({ sha: head, short: '562e173be03b' })
    expect(view.aiReview).toEqual({
      verdict: 'Approved',
      tone: 'success',
      atHead: true,
      summary: 'Nothing blocks.',
      runId: 'review-1'
    })
    expect(view.gates.map(row => [row.label, row.ready])).toEqual([
      ['Independent Kitman approval', false],
      ['Mergeable on the forge', true],
      ['Checks pass at the head', true],
      ['Verification', true],
      ['Acceptance criteria', true],
      ['Forge approval of the head', false],
      ['Forge access', true],
      ['ChangeRequest read access', true]
    ])
    expect(view.approve).toEqual({ enabled: true })
    expect(view.requestChanges).toEqual({ enabled: true })
  })

  test("says whether a person merges it once ready, or Kitman does in the Team's full auto", () => {
    const shown = (delivery: ChangeRequestReadiness['delivery']) =>
      approvalView({ changeRequest: changeRequest(), readiness: readiness({ delivery }), reviews: [] }).delivery

    expect(shown('gated')).toEqual({ mode: 'gated', label: 'Gated: a person decides the merge once it is ready' })
    expect(shown('auto')).toEqual({ mode: 'auto', label: 'Full auto: Kitman merges it once it is ready' })
    expect(approvalView({ changeRequest: changeRequest(), reviews: [] }).delivery).toBeUndefined()
  })

  test('says when the AI Review read an earlier head, or none ran', () => {
    expect(
      approvalView({
        changeRequest: changeRequest(),
        readiness: readiness(),
        reviews: [review({ outcome: 'changes_requested', headCommitSha: 'e'.repeat(40) })],
        personId: 'user-1'
      }).aiReview
    ).toMatchObject({ verdict: 'Changes requested', tone: 'error', atHead: false })
    expect(
      approvalView({ changeRequest: changeRequest(), readiness: readiness(), reviews: [], personId: 'user-1' }).aiReview
    ).toBeUndefined()
  })

  test("disables both for the ChangeRequest's own author, and Approve for whatever the API refuses", () => {
    const opened = approvalView({
      changeRequest: changeRequest({ createdByActorType: 'human', createdByActorId: 'user-1' }),
      readiness: readiness({ approval: { allowed: false, reason: 'You cannot approve a ChangeRequest you opened' } }),
      reviews: [],
      personId: 'user-1'
    })

    expect(opened.approve).toEqual({ enabled: false, reason: 'You cannot approve a ChangeRequest you opened' })
    expect(opened.requestChanges).toEqual({ enabled: false, reason: 'You opened this ChangeRequest' })

    // A ChangeRequest a tool of the person's opened is theirs too, which only the API knows.
    const byTool = approvalView({
      changeRequest: changeRequest({ createdByActorType: 'delegated_agent', createdByActorId: 'tool-1' }),
      readiness: readiness({
        approval: { allowed: false, reason: 'You cannot approve a ChangeRequest you opened', opened: true }
      }),
      reviews: [],
      personId: 'user-1'
    })

    expect(byTool.approve.enabled).toBe(false)
    expect(byTool.requestChanges).toEqual({ enabled: false, reason: 'You opened this ChangeRequest' })
  })

  test('approves nothing while readiness is unread, or once the ChangeRequest is merged', () => {
    expect(approvalView({ changeRequest: changeRequest(), reviews: [], personId: 'user-1' }).approve).toEqual({
      enabled: false,
      reason: 'Reading the head Kitman last saw'
    })
    expect(
      approvalView({
        changeRequest: changeRequest({ status: 'merged' }),
        readiness: readiness(),
        reviews: [],
        personId: 'user-1'
      })
    ).toMatchObject({ open: false, approve: { enabled: false, reason: 'The ChangeRequest is merged' } })
  })

  test("refuses Approve while Kitman's head lags the one the Run waits on, until it reads the forge", () => {
    const pushed = 'a'.repeat(40)
    const shown = { changeRequest: changeRequest(), readiness: readiness(), reviews: [], awaitedHead: pushed }

    expect(approvalView(shown)).toMatchObject({
      awaited: { sha: pushed, short: 'aaaaaaaaaaaa', atHead: false },
      lagging: true,
      approve: {
        enabled: false,
        reason: 'The Run waits on approval of aaaaaaaaaaaa, not 562e173be03b; refresh to read the head from the forge'
      }
    })
    // Read from the forge and still different, the forge has moved past the head the Run waits on.
    expect(approvalView({ ...shown, refreshed: true })).toMatchObject({ lagging: false, approve: { enabled: true } })
    expect(approvalView({ ...shown, awaitedHead: head.toUpperCase() })).toMatchObject({
      awaited: { atHead: true },
      lagging: false,
      approve: { enabled: true }
    })
  })
})
