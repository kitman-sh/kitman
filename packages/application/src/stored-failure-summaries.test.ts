import { JournalChildFailed, JournalStepFailed, journalFailure, journalSuccess } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { redactActivityExit, redactDeferredExit } from './stored-failure-summaries'

const secretOf =
  (name: string, value: string) =>
  (text: string): string =>
    text.replaceAll(value, `[Secret ${name}]`)

const redactors = {
  run: (text: string) => secretOf('CHILD', 'child-value')(secretOf('PARENT', 'parent-value')(text)),
  holder: (runId: string | undefined) => (runId === 'holder-run' ? secretOf('HOLDER', 'holder-value') : String)
}

describe('redactDeferredExit', () => {
  test("a failed Child Run's reason loses the Secret values of its Run and the Runs below it", () => {
    const exit = journalFailure(
      JournalChildFailed.make({ step: 'review', loop: 'review', reason: 'child-value then parent-value' })
    )

    expect(redactDeferredExit('call/review', exit, redactors)).toEqual(
      journalFailure(
        JournalChildFailed.make({ step: 'review', loop: 'review', reason: '[Secret CHILD] then [Secret PARENT]' })
      )
    )
  })

  test("a claim taken over from a kept holder loses the holder's Secret values", () => {
    const exit = journalSuccess({
      status: 'granted',
      resource: 'deploy',
      takenOverFrom: { runId: 'holder-run', reason: 'failed with holder-value', sameLoop: true }
    })

    expect(redactDeferredExit('claim/deploy', exit, redactors)).toEqual(
      journalSuccess({
        status: 'granted',
        resource: 'deploy',
        takenOverFrom: { runId: 'holder-run', reason: 'failed with [Secret HOLDER]', sameLoop: true }
      })
    )
  })

  test('an entry with nothing to redact is returned as it is, and a Step output is never touched', () => {
    const clean = journalFailure(JournalStepFailed.make({ step: 'build', reason: 'tests failed' }))
    const output = journalSuccess({ reason: 'parent-value' })

    expect(redactDeferredExit('step/build', clean, redactors)).toBe(clean)
    expect(redactDeferredExit('step/build', output, redactors)).toBe(output)
  })

  test('a Step output shaped like a claim is never touched', () => {
    const output = journalSuccess({
      status: 'kept',
      resource: 'deploy',
      holder: { runId: 'holder-run', reason: `holder-value ${'x'.repeat(5000)}`, sameLoop: true }
    })

    expect(redactDeferredExit('step/build', output, redactors)).toBe(output)
    expect(redactDeferredExit('call/review', output, redactors)).toBe(output)
  })
})

describe('redactActivityExit', () => {
  test("a failed Step's reason an Activity failed with loses the Run's Secret values", () => {
    const exit = journalFailure(JournalStepFailed.make({ step: 'deploy', reason: 'refused parent-value' }))

    expect(redactActivityExit(exit, redactors)).toEqual(
      journalFailure(JournalStepFailed.make({ step: 'deploy', reason: 'refused [Secret PARENT]' }))
    )
  })

  test('an Activity result is never touched, even shaped like a claim', () => {
    const output = journalSuccess({
      status: 'kept',
      resource: 'deploy',
      holder: { runId: 'holder-run', reason: 'holder-value', sameLoop: true }
    })

    expect(redactActivityExit(output, redactors)).toBe(output)
  })
})
