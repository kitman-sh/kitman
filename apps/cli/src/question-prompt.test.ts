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
  it('says only a person may answer a human-only Question, naming what Kitman refused the agent', () => {
    expect(questionLines({ ...deploy, humanOnly: true }).slice(0, 3)).toEqual([
      'Question decide:',
      '  The checks pass.\n\n  Ship it?',
      '  Only a person may answer this.'
    ])
    expect(
      questionLines({ ...deploy, humanOnly: true, refusedOperation: 'POST /workspaces/:workspaceId/visions' })[2]
    ).toBe('  Only a person may answer this: Kitman refused the agent POST /workspaces/:workspaceId/visions.')
    expect(questionLines(deploy)[2]).toBe('  1) Ship  (recommended)')
  })

  it('prints a split after the prompt and before the options, every line of a value under its label', () => {
    const split = {
      taskId: 'task-1',
      entries: [
        {
          title: '# Heading title',
          promise: '- A listed *Promise* with a [link](https://example.com).',
          criteria: ['First line.\nSecond line.', 'Run ```sh\necho hi\n``` in **bold**.']
        },
        { title: 'Plain', promise: 'Plain promise.', criteria: ['One more.'] }
      ]
    }

    expect(
      questionLines({
        stepKey: 'next:1',
        prompt: '# Split this Task?\n\n- It serves two promises',
        options: ['Split', 'Build it whole'],
        split
      })
    ).toEqual([
      'Question next:1:',
      '  # Split this Task?\n\n  - It serves two promises',
      '  Split would move these acceptance criteria to new Tasks',
      '  New Task 1 of 2',
      '    Title:',
      '        # Heading title',
      '    Promise:',
      '        - A listed *Promise* with a [link](https://example.com).',
      '    Criterion 1 of 2:',
      '        First line.',
      '        Second line.',
      '    Criterion 2 of 2:',
      '        Run ```sh',
      '        echo hi',
      '        ``` in **bold**.',
      '  New Task 2 of 2',
      '    Title:',
      '        Plain',
      '    Promise:',
      '        Plain promise.',
      '    Criterion 1 of 1:',
      '        One more.',
      '  1) Split',
      '  2) Build it whole'
    ])
  })

  it("breaks a split's value at every line ending and shows its other terminal controls as escapes", () => {
    const lines = questionLines({
      stepKey: 'next:1',
      prompt: 'Split?',
      options: ['Split', 'Build it whole'],
      split: {
        taskId: 'task-1',
        entries: [
          {
            title: 'Title\u001b[2K',
            promise: 'Promise\u202Ereversed.',
            criteria: ['One\rTwo\r\nThree\u0008']
          }
        ]
      }
    })

    expect(lines.slice(4, 12)).toEqual([
      '    Title:',
      '        Title\\u{1b}[2K',
      '    Promise:',
      '        Promise\\u{202e}reversed.',
      '    Criterion 1 of 1:',
      '        One',
      '        Two',
      '        Three\\u{8}'
    ])
  })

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
