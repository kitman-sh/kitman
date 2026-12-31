import { toDate } from '@kitman/core/time'
import type { questions } from '@kitman/db'
import { expect, test } from 'vitest'
import { pushedQuestion } from './push'
import { questionFromRow } from './run.service'

const at = toDate(0)

const row: typeof questions.$inferSelect = {
  id: 'question-1',
  workspaceId: 'workspace-1',
  teamId: null,
  taskId: null,
  runId: 'run-1',
  stepKey: 'implement',
  waitId: 'wait-1',
  closedBecause: null,
  taskThreadEntryId: null,
  evidenceJson: null,
  approvesDeployId: null,
  refusedPush: null,
  networkHost: null,
  networkHostReason: null,
  networkHostStepAttemptIdsJson: null,
  networkHostProposalJson: null,
  heldVerificationId: null,
  approvesDeployFilesJson: null,
  deployFilesQuestionJson: null,
  overturnsJson: null,
  prompt: 'Is token=abc123 still valid?\nSay which.',
  deferredName: null,
  stepAttemptId: null,
  options: ['Keep glpat-abcdefghijklmnop', 'Replace it'],
  splitJson: null,
  freeText: false,
  answerSchemaJson: null,
  optionDescriptionsJson: { 'Replace it': 'Rotate glpat-abcdefghijklmnop today.' },
  recommended: 'Replace it',
  recommendationReason: 'A token=abc123 in a prompt is already leaked.',
  informationOnly: false,
  humanOnly: false,
  refusedOperation: null,
  defaultValue: null,
  defaultAt: null,
  responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
  settlesAsEvent: false,
  pmKind: null,
  pmRecommendation: null,
  pmReason: null,
  pmAnswerJson: null,
  askedByRunId: null,
  pmTurn: null,
  pmTurnLevel: null,
  pmTurnRunId: null,
  pmTurnReadAt: null,
  pmTurnLapsedAt: null,
  pmTurnEndedAt: null,
  answeredByRunId: null,
  handedOnByRunId: null,
  handedOnJson: null,
  pmRatedMine: null,
  approvesChangeRequestId: null,
  approvesHeadCommitSha: null,
  contract: 'legacy',
  decisionOptionsJson: null,
  decisionRecommendationJson: null,
  decisionBlocksJson: null,
  decisionKind: null,
  autoOption: null,
  unattendedAutoOption: null,
  unansweredJson: null,
  unansweredAt: null,
  holdsTaskIds: null,
  askerWriting: false,
  replyHandledSequence: 0,
  replyTurnLeaseId: null,
  replyTurnSequence: null,
  replyTurnReplied: false,
  draftedOptionsJson: null,
  draftsJson: null,
  replyAgent: null,
  confirmsFeedbackDraftId: null,
  confirmsFeedbackPayload: null,
  pmMissionId: null,
  status: 'open',
  pendingAnswerJson: null,
  pendingAnswerSettlesAt: null,
  answerJson: null,
  pmTargetDate: null,
  resolutionOutcome: null,
  resolvedAt: null,
  reopenedAt: null,
  createdAt: at,
  updatedAt: at
}

test('masks a credential in a Question where it stands, and leaves the rest of its text', () => {
  const question = questionFromRow(row)

  expect(question.prompt).toContain('Say which.')
  expect(question.prompt).not.toContain('abc123')
  expect(question.options?.[0]).not.toContain('glpat-abcdefghijklmnop')
  expect(question.options?.[1]).toBe('Replace it')
})

test('shows a pending answer only to the person who submitted it while the Question is open', () => {
  const pending = {
    value: 'Replace it',
    answeredByUserId: 'user-ada',
    answeredAt: at.toISOString(),
    settlesAt: toDate(5_000).toISOString(),
    idempotencyKey: 'pending-1'
  }

  const withPending: typeof questions.$inferSelect = {
    ...row,
    pendingAnswerJson: pending,
    pendingAnswerSettlesAt: toDate(5_000)
  }

  expect(questionFromRow(withPending, 'user-ada').pendingAnswer).toEqual(pending)
  expect(questionFromRow(withPending, 'user-ada').status).toBe('open')
  expect(questionFromRow(withPending, 'user-bea').pendingAnswer).toBeUndefined()
  expect(questionFromRow(withPending, 'user-bea').status).toBe('open')
  expect(questionFromRow(withPending).pendingAnswer).toBeUndefined()
  expect(
    questionFromRow({ ...withPending, status: 'no_longer_needed', closedBecause: 'withdrawn' }, 'user-ada')
      .pendingAnswer
  ).toBeUndefined()
})

test('gives the recommendation and option descriptions, masking credentials in them too', () => {
  const question = questionFromRow(row)

  expect(question.recommended).toBe('Replace it')
  expect(question.recommendationReason).toContain('is already leaked.')
  expect(question.recommendationReason).not.toContain('abc123')
  expect(question.optionDescriptions?.['Replace it']).toContain('Rotate')
  expect(question.optionDescriptions?.['Replace it']).not.toContain('glpat-abcdefghijklmnop')
  expect(question.informationOnly).toBeUndefined()
})

test('gives the host an agent asked for with its reason, masking credentials in it, and without one it never stored', () => {
  const asked = { ...row, networkHost: 'docs.example.com' }

  expect(questionFromRow({ ...asked, networkHostReason: 'Its docs need token=abc123 to read.' }).networkHost).toEqual({
    host: 'docs.example.com',
    reason: expect.not.stringContaining('abc123')
  })
  expect(questionFromRow(asked).networkHost).toEqual({ host: 'docs.example.com' })
  expect(questionFromRow(row).networkHost).toBeUndefined()
})

test('leaves a Question that names a secret reference readable', () => {
  const prompt =
    'Secrets stay out of the sandbox: give a Step Bearer secret://<owner>/<name> references instead of values. Keep token: `secret://team/${GITLAB_TOKEN}` as the example?'

  const question = questionFromRow({
    ...row,
    prompt,
    options: ['Use secret://team/GITLAB_TOKEN', 'Use secret://team/<name>'],
    optionDescriptionsJson: null,
    recommended: 'Use secret://team/<name>',
    recommendationReason: 'A reference such as secret://team/{{NAME}} or secret://team/ghp_Example123 is not a secret.'
  })

  expect(question.prompt).toBe(prompt)
  expect(question.options).toEqual(['Use secret://team/GITLAB_TOKEN', 'Use secret://team/<name>'])
  expect(question.recommended).toBe('Use secret://team/<name>')
  expect(question.recommendationReason).toBe(
    'A reference such as secret://team/{{NAME}} or secret://team/ghp_Example123 is not a secret.'
  )
})

test('exposes pmPassed when the PM turn ended unanswered, with lapsedAt when lapsed, and omits it otherwise', () => {
  const lapsedAt = toDate(15 * 60_000)

  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      pmReason: 'Passed: Kitman refused its answer with token=abc123'
    }).pmPassed
  ).toEqual({
    reason: 'Passed: Kitman refused its answer with [REDACTED:credential]'
  })

  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      pmTurnLapsedAt: lapsedAt,
      pmReason: 'The PM did not decide it within 15 minutes of reading it'
    }).pmPassed
  ).toEqual({
    reason: 'The PM did not decide it within 15 minutes of reading it',
    lapsedAt: lapsedAt.toISOString()
  })

  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      pmTurnLapsedAt: lapsedAt,
      pmReason: null
    }).pmPassed
  ).toEqual({
    reason: 'The PM did not decide it within 15 minutes of reading it',
    lapsedAt: lapsedAt.toISOString()
  })

  // PM-answered, PM-handed-on, person-answered and canceled rows do not set pmPassed.
  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      answeredByRunId: 'pm-child-1',
      pmReason: 'Two weeks saved.'
    }).pmPassed
  ).toBeUndefined()

  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      pmKind: 'mission_scope',
      pmRecommendation: 'Narrow',
      pmReason: 'Scope change.',
      handedOnByRunId: 'pm-child-1'
    }).pmPassed
  ).toBeUndefined()

  expect(
    questionFromRow({ ...row, pmTurn: 'ended', status: 'no_longer_needed', closedBecause: 'run_ended' }).pmPassed
  ).toBeUndefined()
  expect(questionFromRow({ ...row, pmTurn: 'open' }).pmPassed).toBeUndefined()
  expect(questionFromRow({ ...row, pmTurn: 'open' }).pmTurn).toEqual({ level: 'mission', state: 'open' })
  expect(questionFromRow({ ...row, pmTurn: 'open', pmTurnLevel: 'vision' }).pmTurn).toEqual({
    level: 'vision',
    state: 'open'
  })
  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      handedOnByRunId: 'vision-pm-1',
      handedOnJson: [
        {
          level: 'mission',
          kind: 'direction',
          recommendation: 'Option A',
          reason: 'Changes direction token=abc123.',
          runId: 'pm-child-1'
        },
        {
          level: 'vision',
          kind: 'direction',
          recommendation: 'Option A',
          reason: 'Direction is always a person decision.',
          runId: 'vision-pm-1'
        }
      ]
    }).handedOn
  ).toEqual([
    { level: 'mission', kind: 'direction', reason: 'Changes direction [REDACTED:credential]' },
    { level: 'vision', kind: 'direction', reason: 'Direction is always a person decision.' }
  ])
  expect(
    questionFromRow({
      ...row,
      pmTurn: 'ended',
      pmTurnLapsedAt: lapsedAt,
      handedOnByRunId: 'pm-child-1',
      pmReason: null
    }).pmPassed
  ).toEqual({
    reason: 'The PM did not decide it within 15 minutes of reading it',
    lapsedAt: lapsedAt.toISOString()
  })
})

test('reads a decision-schema Question as its decision, masking credentials in its text, with none of the old contract', () => {
  const question = questionFromRow({
    ...row,
    deferredName: 'ask/merge',
    options: null,
    optionDescriptionsJson: null,
    recommended: null,
    recommendationReason: null,
    contract: 'decision',
    decisionOptionsJson: [
      { id: 'merge', label: 'Merge it', consequence: 'It lands; token=abc123 rotates after.' },
      { id: 'hold', label: 'Hold it', consequence: 'Nothing lands.' }
    ],
    decisionRecommendationJson: { option: 'merge', why: 'Review approved it.' },
    decisionBlocksJson: [{ kind: 'table', columns: ['Check'], rows: [['lint passed']] }],
    decisionKind: 'taste',
    autoOption: 'merge',
    unansweredJson: { waits: true },
    holdsTaskIds: ['task-1']
  })

  expect(question.options).toBeUndefined()
  expect(question.recommended).toBeUndefined()
  expect(question.freeText).toBeUndefined()
  expect(question.decision?.options?.map(option => option.id)).toEqual(['merge', 'hold'])
  expect(question.decision?.options?.[0]?.consequence).toContain('rotates after.')
  expect(question.decision?.options?.[0]?.consequence).not.toContain('abc123')
  expect(question.decision).toMatchObject({
    recommendation: { option: 'merge', why: 'Review approved it.' },
    kind: 'taste',
    auto: 'merge',
    unanswered: { waits: true },
    holds: ['task-1']
  })
})

test('pushes the recommendation of a Question in either shape, and none only a person may take', () => {
  const asked = { id: row.id, prompt: row.prompt }

  const decision = {
    ...row,
    contract: 'decision' as const,
    options: null,
    decisionOptionsJson: [{ id: 'new', label: 'New layout', consequence: 'Every page changes.' }],
    decisionRecommendationJson: { option: 'new', why: 'It fits a phone.' }
  }

  expect(pushedQuestion(row)).toEqual(asked)
  expect(pushedQuestion({ ...row, defaultValue: 'Replace it' })).toEqual({
    ...asked,
    recommended: { answer: 'Replace it', label: 'Replace it' }
  })
  expect(pushedQuestion(decision)).toMatchObject({ ...asked, recommended: { answer: 'new', label: 'New layout' } })
  expect(pushedQuestion({ ...decision, humanOnly: true })).toEqual(asked)
  expect(
    pushedQuestion({
      ...decision,
      decisionOptionsJson: null,
      answerSchemaJson: { type: 'string' },
      decisionRecommendationJson: { value: 'staging', why: 'It has a backup.' }
    })
  ).toEqual({ ...asked, recommended: { answer: '"staging"', label: '"staging"' } })
})
