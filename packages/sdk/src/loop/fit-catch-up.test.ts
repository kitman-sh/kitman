import { journalEntryBytes, journalEntryMaxBytes, journalSuccess } from '@kitman/core/run-journal'
import { describe, expect, it } from '@effect/vitest'
import * as DateTime from 'effect/DateTime'
import type { CaughtUpFailure, CaughtUpQuestion, MissionCatchUp } from './activities'
import { fitCatchUp } from './fit-catch-up'

/** The later the index, the newer. */
const at = (index: number) => DateTime.formatIso(DateTime.makeUnsafe(index * 1000))

const failure = (index: number): CaughtUpFailure => ({
  runId: `run-${index}`,
  loop: 'build',
  attempt: 1,
  stepKind: 'call',
  errorClass: 'ChildFailed',
  failureSummary: 'The review found it again. '.repeat(100),
  occurredAt: at(index)
})

const question = (index: number): CaughtUpQuestion => ({
  runId: `run-${index}`,
  questionId: `question-${index}`,
  humanOnly: false,
  occurredAt: at(index)
})

const many = <Item>(length: number, make: (index: number) => Item) => Array.from({ length }, (_, index) => make(index))

const bytes = (caughtUp: MissionCatchUp) => journalEntryBytes(journalSuccess(caughtUp))

describe('fitCatchUp', () => {
  it('leaves what fits as it is', () => {
    const short = { failedRuns: many(3, failure), openQuestions: many(2, question) }

    expect(fitCatchUp(short)).toEqual(short)
  })

  it('cuts failure summaries before it leaves out a failed Run', () => {
    const fitted = fitCatchUp({ failedRuns: many(500, failure), openQuestions: many(100, question) })

    expect(bytes(fitted)).toBeLessThanOrEqual(journalEntryMaxBytes)
    expect(fitted.failedRuns).toHaveLength(500)
    expect(fitted.openQuestions).toHaveLength(100)
    expect(fitted.omitted).toBeUndefined()
  })

  it('keeps the newest failed Runs and Questions in their order when not all fit, and counts the rest', () => {
    const fitted = fitCatchUp({ failedRuns: many(5000, failure), openQuestions: many(5000, question) })
    const { failedRuns, openQuestions } = fitted

    expect(bytes(fitted)).toBeLessThanOrEqual(journalEntryMaxBytes)
    expect(failedRuns.length).toBeGreaterThan(100)
    expect(openQuestions.length).toBeGreaterThan(100)
    expect(failedRuns.map(({ runId }) => runId)).toEqual(
      many(failedRuns.length, index => `run-${5000 - failedRuns.length + index}`)
    )
    expect(openQuestions.at(-1)?.questionId).toBe('question-4999')
    expect(fitted.omitted).toEqual({
      failedRuns: 5000 - failedRuns.length,
      openQuestions: 5000 - openQuestions.length
    })
  })

  it.each([
    ['Questions', { failedRuns: many(3, failure), openQuestions: many(5000, question) }],
    ['failed Runs', { failedRuns: many(5000, failure), openQuestions: many(3, question) }]
  ])('gives %s the room the others leave', (_kind, caughtUp) => {
    const fitted = fitCatchUp(caughtUp)

    expect(bytes(fitted)).toBeLessThanOrEqual(journalEntryMaxBytes)
    expect(bytes(fitted)).toBeGreaterThan(journalEntryMaxBytes * 0.9)
    expect(Math.min(fitted.failedRuns.length, fitted.openQuestions.length)).toBe(3)
  })
})
