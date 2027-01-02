import { describe, expect, it } from 'vitest'
import { answerLabel, questionChoices } from './question-choices'

const layout = {
  decision: {
    options: [
      { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
      { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
    ],
    recommendation: { option: 'new', why: 'It fits a phone.' }
  }
}

describe('questionChoices', () => {
  it("offers a decision's options by label with their consequences, answered by id", () => {
    const fresh = { answer: 'new', label: 'New layout', description: 'Every page changes.' }

    expect(questionChoices(layout)).toEqual({
      options: [fresh, { answer: 'old', label: 'Old layout', description: 'Nothing changes.' }],
      takesOther: false,
      recommended: fresh,
      reason: 'It fits a phone.',
      informationOnly: false
    })
  })

  it('takes JSON besides the options when a decision declares an answer schema, and suggests its value', () => {
    expect(
      questionChoices({
        answerSchema: { type: 'string' },
        decision: { recommendation: { value: 'staging', why: 'It has a backup.' } }
      })
    ).toEqual({
      options: [],
      takesOther: true,
      suggestion: '"staging"',
      reason: 'It has a backup.',
      informationOnly: false
    })
    expect(questionChoices({ ...layout, answerSchema: { type: 'string' } }).takesOther).toBe(true)
  })

  it('recommends nothing for a decision that only asks for information, and says why', () => {
    expect(
      questionChoices({
        answerSchema: { type: 'string' },
        decision: { recommendation: { informationOnly: true, why: 'Only you know it.' } }
      })
    ).toEqual({ options: [], takesOther: true, reason: 'Only you know it.', informationOnly: true })
  })

  it('offers an old-shape Question as it was asked', () => {
    expect(
      questionChoices({
        options: ['Ship', 'Hold'],
        optionDescriptions: { Hold: 'Wait.' },
        recommended: 'Ship',
        recommendationReason: 'It passes.'
      })
    ).toEqual({
      options: [
        { answer: 'Ship', label: 'Ship' },
        { answer: 'Hold', label: 'Hold', description: 'Wait.' }
      ],
      takesOther: false,
      recommended: { answer: 'Ship', label: 'Ship' },
      reason: 'It passes.',
      informationOnly: false
    })
    expect(questionChoices({ recommended: 'main' })).toEqual({
      options: [],
      takesOther: true,
      suggestion: 'main',
      informationOnly: false
    })
    expect(questionChoices({ options: ['Ship'], recommended: 'Hold' })).not.toHaveProperty('suggestion')
  })
})

describe('answerLabel', () => {
  it('reads an option id as its label, and any other answer as it is', () => {
    expect(answerLabel(layout, 'old')).toBe('Old layout')
    expect(answerLabel(layout, '"staging"')).toBe('"staging"')
    expect(answerLabel({}, 'old')).toBe('old')
  })
})
