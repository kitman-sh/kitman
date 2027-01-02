import type { ReadQuestion, ReviewQueueItem } from '@kitman/core'
import { planReviewNotes } from '@kitman/core/plan-review'
import { Answer } from '@kitman/core/question-answer'
import { LiveEventTypes } from '@kitman/core/browser'
import { describe, expect, test } from 'vitest'
import { isReviewQueueChange, queueOrder, reviewActions, reviewCommandFor, reviewQueueShortcuts } from './review-queue'

const asked = '2026-11-20T10:00:00.000Z'

const question = (fields: Partial<ReadQuestion> = {}): ReadQuestion => ({
  id: 'q-1',
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: 'next:1',
  waitId: 'wait-1',
  prompt: 'What next for the plan?',
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['ada'], allowWorkspaceAdmins: true },
  status: 'open',
  heldTasks: [],
  heldCount: 0,
  createdAt: asked,
  updatedAt: asked,
  ...fields
})

const item = (fields: Partial<ReviewQueueItem> & Pick<ReviewQueueItem, 'kind' | 'key'>): ReviewQueueItem => ({
  title: 'Something',
  subject: {},
  askedBy: { kind: 'run', name: 'Build', onBehalfOf: 'Ada' },
  askedAt: asked,
  run: { id: 'run-1', loopId: 'build', loopTitle: 'Build' },
  ...fields
})

describe('review queue keys', () => {
  test('j and k move, a approves, r requests changes, o and Enter open, s skips', () => {
    expect(['j', 'k', 'a', 'r', 'o', 'enter', 's', 'escape', '?', 'x'].map(reviewCommandFor)).toEqual([
      'next',
      'previous',
      'approve',
      'changes',
      'open',
      'open',
      'skip',
      'close',
      'help',
      undefined
    ])
  })

  test('every shortcut says what it does and the control that does the same', () => {
    for (const shortcut of reviewQueueShortcuts) {
      expect(shortcut.does.length).toBeGreaterThan(0)
      expect(shortcut.control.length).toBeGreaterThan(0)
    }
  })
})

describe('reviewActions', () => {
  test('a ChangeRequest is approved and sent back in its pane, and opens on its Run’s review', () => {
    expect(
      reviewActions(
        item({
          kind: 'change_request',
          key: 'change_request:cr-1',
          changeRequest: { id: 'cr-1', title: 'Fix', url: 'https://forge.test/mr/1', status: 'open' }
        })
      )
    ).toEqual({
      approve: { label: 'Approve', enabled: true },
      changes: { label: 'Request changes', enabled: true },
      open: { to: '/runs/run-1/review', external: false }
    })
  })

  test('a ChangeRequest whose Run is out of sight opens on the forge', () => {
    expect(
      reviewActions(
        item({
          kind: 'change_request',
          key: 'change_request:cr-1',
          run: undefined,
          changeRequest: { id: 'cr-1', title: 'Fix', url: 'https://forge.test/mr/1', status: 'open' }
        })
      ).open
    ).toEqual({ to: 'https://forge.test/mr/1', external: true })
  })

  test('a plan is approved with its recommendation and sent back with Refine', () => {
    const plan = item({
      kind: 'plan',
      key: 'question:q-1',
      question: question({ options: ['File as Tasks', 'Refine', 'Finish'], recommended: 'File as Tasks' })
    })

    expect(reviewActions(plan)).toEqual({
      approve: { label: 'File as Tasks', enabled: true, answer: 'File as Tasks' },
      changes: { label: 'Refine', enabled: true, answer: 'Refine' },
      open: { to: '/runs/run-1', external: false }
    })
  })

  test.each(['review:2', 'planReviewed[2]/review'])(
    'a plan revision waiting on its review, asked as %s, is approved with Approve plan and opens on the Run’s plan',
    stepKey => {
      const revision = item({
        kind: 'plan',
        key: 'question:q-1',
        question: question({
          stepKey,
          freeText: false,
          answerSchema: planReviewNotes(2),
          decision: {
            options: [
              { id: 'approve', label: 'Approve', action: 'Approve plan', consequence: 'Approves this revision.' },
              { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes.' }
            ],
            recommendation: { option: 'approve', why: 'Looks good.' }
          }
        })
      })

      expect(reviewActions(revision)).toEqual({
        approve: { label: 'Approve plan', enabled: true, answer: 'approve' },
        changes: { label: 'Request changes', enabled: false, reason: 'Comment on the plan on its Run page' },
        open: { to: '/runs/run-1?tab=plan', external: false }
      })
    }
  )

  test('a plan revision a Loop before 5.0.0 asks about takes its old words and changes in your own words', () => {
    const revision = item({
      kind: 'plan',
      key: 'question:q-1',
      question: question({ stepKey: 'planReviewed[2]/review', freeText: true, recommended: 'Approve plan' })
    })

    expect(reviewActions(revision)).toEqual({
      approve: { label: 'Approve plan', enabled: true, answer: 'Approve plan' },
      changes: { label: 'Answer in your own words', enabled: true },
      open: { to: '/runs/run-1?tab=plan', external: false }
    })
  })

  test('a Question takes its recommendation, and asks for changes in the person’s own words', () => {
    const free = item({
      kind: 'question',
      key: 'question:q-1',
      question: question({ freeText: true, options: ['Yes', 'No'], recommended: 'Yes' })
    })

    expect(reviewActions(free)).toMatchObject({
      approve: { label: 'Yes', enabled: true, answer: 'Yes' },
      changes: { label: 'Answer in your own words', enabled: true }
    })
    expect(reviewActions(free).changes).not.toHaveProperty('answer')
  })

  test('a decision takes its recommended option, named by its label and answered by its id', () => {
    const approval = item({
      kind: 'question',
      key: 'question:q-1',
      question: question({
        answerSchema: Answer.struct({ summary: Answer.string({}) }),
        decision: {
          options: [
            { id: 'approve', label: 'Approve', consequence: 'Approves its head.', action: 'Approve !42' },
            { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes on it.' }
          ],
          recommendation: { option: 'approve', why: 'Every check passed.' }
        }
      })
    })

    expect(reviewActions(approval)).toMatchObject({
      approve: { label: 'Approve', enabled: true, answer: 'approve' },
      changes: { label: 'Answer in JSON', enabled: true }
    })
  })

  test('a Question with no recommendation or no words to type says why the key does nothing', () => {
    const closed = item({ kind: 'question', key: 'question:q-1', question: question({ options: ['Yes', 'No'] }) })

    expect(reviewActions(closed)).toMatchObject({
      approve: { enabled: false, reason: 'This Question recommends no answer; pick one' },
      changes: { enabled: false, reason: 'This Question takes only its options' }
    })
  })

  test('a free-text Question with no recommendation asks for an answer in words, not a pick', () => {
    const refine = item({ kind: 'plan', key: 'question:q-1', question: question({ freeText: true }) })

    expect(reviewActions(refine).approve).toEqual({
      label: 'Approve',
      enabled: false,
      reason: 'This Question recommends no answer; answer it in your own words'
    })
  })

  test('a free-text recommendation is the answer approve gives', () => {
    const suggested = item({
      kind: 'question',
      key: 'question:q-1',
      question: question({ recommended: 'Use the main branch' })
    })

    expect(reviewActions(suggested).approve).toEqual({
      label: 'Use the main branch',
      enabled: true,
      answer: 'Use the main branch'
    })
  })

  test("approve gives a decision's recommended option by id, named by its label", () => {
    const decision = {
      options: [
        { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
        { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
      ],
      recommendation: { option: 'new', why: 'It fits a phone.' }
    }

    expect(
      reviewActions(item({ kind: 'question', key: 'question:q-1', question: question({ decision }) }))
    ).toMatchObject({
      approve: { label: 'New layout', enabled: true, answer: 'new' },
      changes: { enabled: false, reason: 'This Question takes only its options' }
    })
  })

  test('a proposed Memory is accepted or rejected, and opens in Knowledge', () => {
    expect(reviewActions(item({ kind: 'memory', key: 'memory:m-1', run: undefined }))).toEqual({
      approve: { label: 'Accept', enabled: true },
      changes: { label: 'Reject', enabled: true },
      open: { to: '/knowledge', external: false }
    })
  })
})

describe('queueOrder', () => {
  const keys = ['a', 'b', 'c', 'd']

  test('keeps the oldest-first order and moves skipped items to the end, in the order they were skipped', () => {
    expect(queueOrder(keys, ['c', 'a'])).toEqual(['b', 'd', 'c', 'a'])
  })

  test('forgets a skipped item once it has left the queue', () => {
    expect(queueOrder(['a', 'b'], ['gone', 'a'])).toEqual(['b', 'a'])
  })
})

describe('isReviewQueueChange', () => {
  test('re-reads the queue when a Run, Question, ChangeRequest or Memory changes anywhere', () => {
    expect(
      [
        LiveEventTypes.RunStatusChanged,
        LiveEventTypes.RunStepChanged,
        LiveEventTypes.ChangeRequestUpdated,
        LiveEventTypes.ChangeRequestMerged,
        LiveEventTypes.ChangeRequestReviewRecorded,
        LiveEventTypes.MemoryProposed,
        LiveEventTypes.MemoryAccepted,
        LiveEventTypes.MemoryRejected
      ].filter(type => !isReviewQueueChange({ type }))
    ).toEqual([])
  })

  test('ignores what cannot change it, such as transcripts and Runner heartbeats', () => {
    expect(isReviewQueueChange({ type: LiveEventTypes.RunTranscriptAppended })).toBe(false)
    expect(isReviewQueueChange({ type: LiveEventTypes.RunnerHeartbeatRecorded })).toBe(false)
  })
})
