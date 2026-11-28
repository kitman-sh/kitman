import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { StepAttemptDeliverySummary, findForbiddenStepAttemptDeliverySummaryPath } from './index'

describe('Change delivery core contracts', () => {
  test('rejects raw logs, patch bodies, diffs, and secret-like fields from delivery summaries', () => {
    expect(
      findForbiddenStepAttemptDeliverySummaryPath({ status: 'branch_pushed', sourceBranch: 'kitman/task/run-1' })
    ).toBeUndefined()
    expect(
      findForbiddenStepAttemptDeliverySummaryPath({
        verificationResults: [{ label: 'test', exitCode: 1, durationMs: 20, status: 'failed', rawStdout: 'secret' }]
      })
    ).toBe('verificationResults.0.rawStdout')
    expect(findForbiddenStepAttemptDeliverySummaryPath({ patchBody: 'diff --git a/file b/file' })).toBe('patchBody')
    expect(findForbiddenStepAttemptDeliverySummaryPath({ token: 'ghp_secret' })).toBe('token')
  })

  test('requires delivery commit SHAs to be hex before they can become provider metadata', () => {
    const validator = guard(StepAttemptDeliverySummary)

    expect(validator({ status: 'branch_pushed', commitSha: 'abcdef1' })).toBe(true)
    expect(validator({ status: 'branch_pushed', commitSha: 'not-a-sha' })).toBe(false)
  })
})
