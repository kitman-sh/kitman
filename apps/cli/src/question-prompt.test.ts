import { describe, expect, it } from 'vitest'
import { Answer } from '@kitman/core/question-answer'
import { answerPrompt, questionLines, readReply } from './question-prompt'

const deploy = {
  stepKey: 'decide',
  prompt: 'The checks pass.\n\nShip it?',
  options: ['Ship', 'Hold', 'Abandon'],
  optionDescriptions: { Hold: 'Wait for the release window.' },
  recommended: 'Ship',
  recommendationReason: 'Every check passed.'
}

describe('questionLines', () => {
  it('numbers the options, marks the recommendation with its reason, and keeps the prompt’s paragraphs', () => {
    expect(questionLines(deploy)).toEqual([
      'Question decide:',
      '  The checks pass.\n\n  Ship it?',
      '  1) Ship  (recommended)',
      '     Why: Every check passed.',
      '  2) Hold',
      '     Wait for the release window.',
      '  3) Abandon'
    ])
  })

  it('says what a structured Question accepts, and Enter takes its recommended answer', () => {
    const review = {
      stepKey: 'planReviewed[1]/review',
      prompt: 'Review revision 1.',
      answerSchema: Answer.describe(
        Answer.struct({ approve: Answer.literal(true) }),
        '{"approve":true} to approve the plan'
      ),
      recommended: '{"approve":true}',
      recommendationReason: 'It reads right.'
    }

    expect(questionLines(review)).toEqual([
      'Question planReviewed[1]/review:',
      '  Review revision 1.',
      '  Recommended: {"approve":true}',
      '     Why: It reads right.',
      '  Answer in JSON: {"approve":true} to approve the plan'
    ])
    expect(readReply(review, '')).toEqual({ answer: '{"approve":true}' })
    expect(questionLines({ ...review, answerSchema: Answer.struct({ approve: Answer.literal(true) }) }).at(-1)).toBe(
      '  Answer in JSON: JSON like {"approve":true}'
    )
  })

  it('shows a free-text recommendation and an information-only reason', () => {
    expect(
      questionLines({
        stepKey: 'name',
        prompt: 'Branch name?',
        recommended: 'main',
        recommendationReason: 'The default.'
      })
    ).toEqual(['Question name:', '  Branch name?', '  Recommended: main', '     Why: The default.'])
    expect(
      questionLines({
        stepKey: 'secret',
        prompt: 'Which secret?',
        informationOnly: true,
        recommendationReason: 'Only you know.'
      })
    ).toEqual(['Question secret:', '  Which secret?', '  No recommendation: Only you know.'])
  })
})

describe('answerPrompt', () => {
  it('names the numbers and what Enter takes', () => {
    expect(answerPrompt(deploy)).toBe('Answer 1-3, Enter for Ship: ')
    const { recommended: _, ...unrecommended } = deploy

    expect(answerPrompt(unrecommended)).toBe('Answer 1-3: ')
    expect(answerPrompt({ stepKey: 'x', prompt: 'Why?' })).toBe('Your answer: ')
  })
})

describe('readReply', () => {
  it('takes the recommendation on Enter, an option by number or by name', () => {
    expect(readReply(deploy, '')).toEqual({ answer: 'Ship' })
    expect(readReply(deploy, ' 2 ')).toEqual({ answer: 'Hold' })
    expect(readReply(deploy, 'abandon')).toEqual({ answer: 'Abandon' })
  })

  it('asks again for a reply outside the options, unless the Question takes words', () => {
    expect(readReply(deploy, '7')).toEqual({ retry: 'Pick 1-3, or press Enter.' })
    expect(readReply(deploy, 'later')).toEqual({ retry: 'Pick 1-3, or press Enter.' })
    expect(readReply({ ...deploy, freeText: true }, 'after lunch')).toEqual({ answer: 'after lunch' })
  })

  it('asks again on Enter when nothing is recommended', () => {
    expect(readReply({ stepKey: 'x', prompt: 'Why?' }, '')).toEqual({ retry: 'Type an answer.' })
    expect(readReply({ ...deploy, recommended: 'Not an option' }, '')).toEqual({ retry: 'Pick 1-3.' })
  })
})
