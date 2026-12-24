import { describe, expect, it } from '@effect/vitest'
import { TableBlock } from './decision-question'
import { storableText } from './json'
import { splitBlock, splitDecisionProblem } from './question-split'
import { readStepDecisionAsk, stepDecision } from './step-question'
import type { JsonObject } from './runtime-type'
import * as Schema from 'effect/Schema'

const options = [
  { id: 'okta', label: 'Okta', consequence: 'The team signs in as today.' },
  { id: 'entra', label: 'Entra', consequence: 'Everyone signs in again.' }
]

const ask = { question: 'Which identity provider?', options, recommendation: { option: 'okta', why: 'It is in use.' } }

const askOf = (args: JsonObject) => {
  const read = readStepDecisionAsk(args)

  if ('rule' in read) throw new Error(read.problem)

  return read.ask
}

const refusal = (args: JsonObject) => {
  const read = readStepDecisionAsk(args)

  return 'rule' in read ? read : undefined
}

describe('an agent ask in the decision schema', () => {
  it('names the rule an ask breaks', () => {
    expect(refusal(ask)).toBeUndefined()
    expect(refusal({ question: 'Which?' })?.rule).toBe('decision_no_answer')
    expect(refusal({ question: 'Which?', options })?.rule).toBe('decision_shape')
    expect(refusal({ ...ask, recommendation: { option: 'other', why: 'It is.' } })?.rule).toBe(
      'decision_recommendation_not_offered'
    )
    expect(refusal({ ...ask, body: [{ kind: 'video', runFileId: 'file-1' }] })?.rule).toBe('decision_shape')
  })

  it('refuses an ask that also sets an old field, naming it', () => {
    expect(refusal({ ...ask, recommended: 'Okta' })).toMatchObject({
      rule: 'decision_shape',
      problem: expect.stringContaining('recommended')
    })
  })

  it('leaves its recommended option to full auto only when it says nothing else of going unanswered', () => {
    expect(stepDecision(askOf(ask), false).unattendedAuto).toBe('okta')
    expect(stepDecision(askOf(ask), true).unattendedAuto).toBeUndefined()
    expect(stepDecision(askOf({ ...ask, kind: 'irreversible' }), false).unattendedAuto).toBeUndefined()
    expect(stepDecision(askOf({ ...ask, unanswered: { waits: true } }), false).unattendedAuto).toBeUndefined()
  })
})

describe('a split asked in the decision schema', () => {
  const entry = {
    title: 'Show it',
    promise: 'A person sees it.',
    criteria: ['The form shows it.', 'The CLI shows it.']
  }

  const splitOptions = [
    { id: 'split', label: 'Split', consequence: 'The rest becomes a new Task.' },
    { id: 'whole', label: 'Build it whole', consequence: 'This Task keeps every criterion.' }
  ]

  it('takes exactly the two options, by id and label', () => {
    expect(splitDecisionProblem([entry], { options: splitOptions })).toBeUndefined()
    expect(splitDecisionProblem([entry], { options })).toContain('`split`')
    expect(
      splitDecisionProblem([entry], {
        options: [
          { id: 'split', label: 'Build it whole', consequence: 'Swapped.' },
          { id: 'whole', label: 'Split', consequence: 'Swapped.' }
        ]
      })
    ).toContain('labelled')
    expect(splitDecisionProblem([entry], { options: splitOptions, answerSchema: { type: 'string' } })).toContain(
      'no `answerSchema`'
    )
    expect(splitDecisionProblem([{ ...entry, promise: '' }], { options: splitOptions })).toContain('has no Promise')
  })

  it('shows each new Task with its title, Promise and one criterion a row', () => {
    expect(splitBlock([entry])).toEqual({
      kind: 'table',
      columns: ['New Task', 'Promise', 'Criterion that moves'],
      rows: [
        ['Show it', 'A person sees it.', 'The form shows it.'],
        ['', '', 'The CLI shows it.']
      ]
    })
  })

  it('carries a criterion longer than a cell over further rows, losing nothing', () => {
    const long = `${'c'.repeat(999)}\u{1F600}${'d'.repeat(1_500)}`
    const block = splitBlock([{ ...entry, criteria: [long] }])

    expect(Schema.is(TableBlock)(block)).toBe(true)
    expect(block.rows.every(row => row.every(cell => storableText(cell) === cell))).toBe(true)
    expect(block.rows.map(row => row[2]).join('')).toBe(long)
  })
})
