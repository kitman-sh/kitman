import { expect, test } from 'vitest'
import { failureWords } from './run-failure-words'

test('leads a failure with words a person can read', () => {
  const raw =
    'StepFailed: Step "merge-change-request:2" failed: GitLab refused to merge ChangeRequest "01a1ccde-4f1a-7c2e-9b3d-5a6e7f809102": the pipeline must succeed'

  expect(failureWords(raw)).toBe('GitLab refused to merge ChangeRequest: the pipeline must succeed')
  expect(failureWords('Lost its lease')).toBe('Lost its lease')
  expect(failureWords('StepFailed: ')).toBeUndefined()
  expect(failureWords('GitLab: the pipeline must succeed')).toBe('GitLab: the pipeline must succeed')
  expect(failureWords('ApplicationError: lost its lease')).toBe('lost its lease')
  expect(failureWords('MergeRefused: the pipeline must succeed')).toBe('the pipeline must succeed')
  expect(failureWords('WaitTimedOut: no answer in 1h')).toBe('no answer in 1h')
})
