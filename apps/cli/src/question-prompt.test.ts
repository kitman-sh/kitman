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

const layout = {
  stepKey: 'decide',
  prompt: 'Which layout ships?',
  decision: {
    options: [
      { id: 'new', label: 'New layout', consequence: 'Every page changes.' },
      { id: 'old', label: 'Old layout', consequence: 'Nothing changes.' }
    ],
    recommendation: { option: 'new', why: 'It fits a phone.' }
  }
}

describe('a Question in the decision schema', () => {
  it('prints each option with its id, what it does, and the recommendation', () => {
    expect(questionLines(layout)).toEqual([
      'Question decide:',
      '  Which layout ships?',
      '  1) New layout  [new]  (recommended)',
      '     Every page changes.',
      '     Why: It fits a phone.',
      '  2) Old layout  [old]',
      '     Nothing changes.'
    ])
    expect(answerPrompt(layout)).toBe('Answer 1-2, Enter for New layout: ')
  })

  it('answers with the option id, picked by number, id, label or Enter, and takes no other words', () => {
    expect(readReply(layout, '2')).toEqual({ answer: 'old' })
    expect(readReply(layout, 'old')).toEqual({ answer: 'old' })
    expect(readReply(layout, 'old LAYOUT')).toEqual({ answer: 'old' })
    expect(readReply(layout, '')).toEqual({ answer: 'new' })
    expect(readReply(layout, 'neither')).toEqual({ retry: 'Pick 1-2, or press Enter.' })
  })

  it('asks again for a label two options share', () => {
    const [first, second] = layout.decision.options

    if (first === undefined || second === undefined) throw new Error('the layout decision has two options')

    const shared = {
      ...layout,
      decision: { ...layout.decision, options: [first, { ...second, label: first.label }] }
    }

    expect(readReply(shared, 'New layout')).toEqual({ retry: 'Pick 1-2, or press Enter.' })
  })

  it('takes JSON besides its options when it declares an answer schema', () => {
    const named = { ...layout, answerSchema: { type: 'string', description: 'a layout name, quoted' } }

    expect(questionLines(named).at(-1)).toBe('  Or answer in JSON: a layout name, quoted')
    expect(readReply(named, '"other"')).toEqual({ answer: '"other"' })
    expect(readReply(named, '1')).toEqual({ answer: 'new' })
  })
})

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

describe('a decision', () => {
  const approval = {
    stepKey: 'approval',
    prompt: 'Approve it?',
    answerSchema: Answer.describe(Answer.struct({ summary: Answer.string({}) }), 'what to change, as JSON'),
    decision: {
      options: [
        { id: 'approve', label: 'Approve', consequence: 'Approves its head.', action: 'Approve !42' },
        { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes on it.' }
      ],
      recommendation: { option: 'approve', why: 'Every check passed.' }
    }
  }

  it('lists its options by label with the id that answers it, and takes a structured answer too', () => {
    expect(questionLines(approval)).toEqual([
      'Question approval:',
      '  Approve it?',
      '  1) Approve  [approve]  (recommended)',
      '     Approves its head.',
      '     Why: Every check passed.',
      '  2) Request changes  [request_changes]',
      '     Requests changes on it.',
      '  Or answer in JSON: what to change, as JSON'
    ])
    expect(answerPrompt(approval)).toBe('Answer 1-2, Enter for Approve: ')
  })

  it('answers with the option id for Enter, a number, the label or the id', () => {
    expect(readReply(approval, '')).toEqual({ answer: 'approve' })
    expect(readReply(approval, '2')).toEqual({ answer: 'request_changes' })
    expect(readReply(approval, 'request changes')).toEqual({ answer: 'request_changes' })
    expect(readReply(approval, 'APPROVE')).toEqual({ answer: 'approve' })
    expect(readReply(approval, '{"summary":"Fix it"}')).toEqual({ answer: '{"summary":"Fix it"}' })
  })
})

const drafted = {
  ...deploy,
  draftedOptions: [
    {
      id: 'draft-1',
      label: 'Behind a flag',
      consequence: 'Nobody sees it yet.\nA later Task removes the flag.',
      drafted: { fromMessageId: 'message-1' }
    }
  ]
}

describe('a Question with an option its asker drafted', () => {
  it('lists it after the declared options, by the id that answers it', () => {
    expect(questionLines(drafted).slice(-4)).toEqual([
      '  3) Abandon',
      '  draft-1) Behind a flag  (drafted in reply)',
      '     Nobody sees it yet.',
      '     A later Task removes the flag.'
    ])
    expect(answerPrompt(drafted)).toBe('Answer 1-3 or draft-1, Enter for Ship: ')
  })

  it('takes its id, and names it when it asks again', () => {
    expect(readReply(drafted, ' Draft-1 ')).toEqual({ answer: 'draft-1' })
    expect(readReply(drafted, 'draft-2')).toEqual({ retry: 'Pick 1-3 or draft-1, or press Enter.' })
    expect(readReply({ ...drafted, recommended: 'Not an option' }, '')).toEqual({ retry: 'Pick 1-3 or draft-1.' })
  })

  it('takes a declared option typed exactly over a drafted id that differs only in case', () => {
    expect(readReply({ ...drafted, options: ['Draft-1', 'Hold'] }, 'draft-1')).toEqual({ answer: 'draft-1' })
    expect(readReply({ ...drafted, options: ['Draft-1', 'Hold'] }, 'Draft-1')).toEqual({ answer: 'Draft-1' })
  })

  it('offers it beside an answer in words', () => {
    const { draftedOptions } = drafted
    const why = { stepKey: 'x', prompt: 'Why?', draftedOptions }

    expect(answerPrompt(why)).toBe('Your answer or draft-1: ')
    expect(readReply(why, 'DRAFT-1')).toEqual({ answer: 'draft-1' })
    expect(readReply(why, '1')).toEqual({ answer: '1' })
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
