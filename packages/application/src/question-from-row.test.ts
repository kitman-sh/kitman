import { toDate } from '@kitman/core/time'
import type { questions } from '@kitman/db'
import { expect, test } from 'vitest'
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
  askedByRunId: null,
  pmTurn: null,
  pmTurnRunId: null,
  pmTurnReadAt: null,
  pmTurnLapsedAt: null,
  pmTurnEndedAt: null,
  answeredByRunId: null,
  handedOnByRunId: null,
  pmRatedMine: null,
  approvesChangeRequestId: null,
  approvesHeadCommitSha: null,
  confirmsFeedbackDraftId: null,
  confirmsFeedbackPayload: null,
  pmMissionId: null,
  status: 'open',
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

  expect(questionFromRow({ ...row, pmTurn: 'ended', status: 'cancelled' }).pmPassed).toBeUndefined()
  expect(questionFromRow({ ...row, pmTurn: 'open' }).pmPassed).toBeUndefined()
})
