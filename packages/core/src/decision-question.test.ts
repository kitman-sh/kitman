import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import {
  answerWords,
  DecisionBody,
  DecisionDeclaration,
  decisionAnswerProblem,
  defaultDecisionLimits,
  readDecision,
  type DecisionContext,
  type DecisionLimits
} from './decision-question'

const now = new Date('2026-12-20T10:00:00.000Z')

const context: DecisionContext = { limits: defaultDecisionLimits, now, humanOnly: false }

const merge = {
  options: [
    {
      id: 'merge',
      label: 'Merge it',
      consequence: 'The change lands on the integration branch.',
      action: 'Merge',
      preview: { kind: 'diff', changeRequestId: 'cr-1', paths: ['apps/web/app.vue'] }
    },
    { id: 'hold', label: 'Hold it', consequence: 'Nothing lands until you say so.' }
  ],
  recommendation: { option: 'merge', why: 'Review approved it and the checks pass.' },
  blocks: [
    { kind: 'image', runFileId: 'file-image', caption: 'The new Inbox.' },
    { kind: 'table', columns: ['Check', 'Result'], rows: [['lint', 'passed']] },
    {
      kind: 'chart',
      type: 'line',
      unit: 'ms',
      series: [
        {
          name: 'p95',
          points: [
            { x: 'Mon', y: 120 },
            { x: 'Tue', y: 90 }
          ]
        }
      ]
    },
    {
      kind: 'before-after',
      pairs: [{ target: 'inbox', variant: 'phone', before: 'file-before', after: 'file-after', note: 'Wraps now.' }]
    },
    { kind: 'diff', changeRequestId: 'cr-1' },
    { kind: 'artifact', runFileId: 'file-report', title: 'Coverage report' }
  ],
  kind: 'irreversible',
  auto: 'merge',
  unattendedAuto: 'hold',
  unanswered: { waits: true },
  holds: ['task-1'],
  drafts: { schema: { type: 'string' } },
  replyAgent: 'replier'
} satisfies DecisionDeclaration

const decode = Schema.decodeUnknownSync(DecisionDeclaration)

const refusal = (declared: DecisionDeclaration, at = context) => {
  const read = readDecision(declared, at)

  return 'rule' in read ? read.rule : undefined
}

describe('DecisionDeclaration', () => {
  it('decodes a decision with every block kind, auto and unattendedAuto option ids, and a waiting unanswered rule', () => {
    const decision = decode(merge)

    expect(decision.blocks?.map(block => block.kind)).toEqual([
      'image',
      'table',
      'chart',
      'before-after',
      'diff',
      'artifact'
    ])
    expect(decision.options?.[0]?.preview).toEqual({
      kind: 'diff',
      changeRequestId: 'cr-1',
      paths: ['apps/web/app.vue']
    })
    expect([decision.auto, decision.unattendedAuto, decision.unanswered]).toEqual(['merge', 'hold', { waits: true }])
  })

  it('decodes an unanswered rule that applies an option on a time', () => {
    expect(
      decode({ ...merge, kind: 'deadline', unanswered: { applies: 'hold', on: '2026-12-21T10:00:00.000Z' } }).unanswered
    ).toEqual({
      applies: 'hold',
      on: '2026-12-21T10:00:00.000Z'
    })
  })

  it('decodes a decision of kind taste and one of kind direction', () => {
    expect(decode({ ...merge, kind: 'taste' }).kind).toBe('taste')
    expect(decode({ ...merge, kind: 'direction' }).kind).toBe('direction')
  })

  it('refuses an unknown block kind', () => {
    expect(() => decode({ ...merge, blocks: [{ kind: 'video', runFileId: 'file-video' }] })).toThrow(
      /"kind": "artifact"[\s\S]*at \["blocks"\]\[0\]/
    )
  })

  it('refuses an option id that is not a slug', () => {
    const options = [{ id: 'Merge it', label: 'Merge it', consequence: 'It lands.' }]

    expect(refusal({ ...merge, options, recommendation: { option: 'Merge it', why: 'Yes.' } })).toBe('decision_shape')
  })

  it('takes an option id whose words are joined by hyphens or underscores', () => {
    const options = ['request_changes', 'hold-it'].map(id => ({ id, label: id, consequence: 'It waits.' }))
    const declared = { options, recommendation: { option: 'request_changes', why: 'A check fails.' } }

    expect(refusal(declared)).toBeUndefined()
  })

  it('refuses a recommendation naming no option', () => {
    const declared = { ...merge, recommendation: { option: 'ship', why: 'It is ready.' } }

    expect(() => decode(declared)).toThrow(/recommended option "ship" is not one of/)
    expect(refusal(declared)).toBe('decision_recommendation_not_offered')
  })

  it('refuses applies naming no option', () => {
    const declared: DecisionDeclaration = {
      ...merge,
      kind: 'deadline',
      unanswered: { applies: 'ship', on: '2026-12-21T10:00:00.000Z' }
    }

    expect(() => decode(declared)).toThrow(/unanswered applies "ship"/)
    expect(refusal(declared)).toBe('decision_unanswered_not_offered')
  })

  it('refuses auto or unattendedAuto naming no option', () => {
    expect(() => decode({ ...merge, auto: 'ship' })).toThrow(/auto "ship" is not one of/)
    expect(refusal({ ...merge, auto: 'ship' })).toBe('decision_auto_not_offered')
    expect(refusal({ ...merge, unattendedAuto: 'ship' })).toBe('decision_auto_not_offered')
  })

  it('refuses option ids that repeat', () => {
    const hold = { id: 'hold', label: 'Hold it', consequence: 'Nothing lands.' }
    const options = [hold, hold]

    expect(refusal({ ...merge, options, recommendation: { option: 'hold', why: 'Wait.' }, auto: 'hold' })).toBe(
      'decision_option_ids_not_unique'
    )
  })
})

describe('readDecision', () => {
  it('refuses option ids that are also valid encoded structured answers', () => {
    const decision = {
      options: [{ id: 'true', label: 'Yes', consequence: 'Proceed.' }],
      recommendation: { option: 'true', why: 'Ready.' }
    }

    expect(refusal({ ...decision, answerSchema: { type: 'boolean' } })).toBe('decision_answer_schema_invalid')
    expect(refusal({ ...decision, answerSchema: { type: 'string' } })).toBeUndefined()
  })

  const structured = {
    answerSchema: { type: 'integer', minimum: 1, maximum: 5 },
    recommendation: { value: 3, why: 'Three reviewers is the norm.' }
  }

  it('reads a structured decision whose recommended value its schema decodes', () => {
    expect(readDecision(structured, context)).toEqual({ decision: structured })
  })

  it('refuses a recommended value its schema does not decode', () => {
    expect(refusal({ ...structured, recommendation: { value: 9, why: 'Many.' } })).toBe(
      'decision_recommendation_not_offered'
    )
  })

  it('refuses a decision with neither options nor an answer schema', () => {
    expect(refusal({ recommendation: { informationOnly: true, why: 'Only you know the secret.' } })).toBe(
      'decision_no_answer'
    )
  })

  it('refuses auto, unattendedAuto and an applied unanswered rule on a human-only decision', () => {
    const humanOnly = { ...context, humanOnly: true }
    const { auto: _auto, unattendedAuto: _unattended, ...waiting } = merge

    expect(refusal({ ...waiting, auto: 'merge' }, humanOnly)).toBe('decision_auto_on_human_only')
    expect(refusal({ ...waiting, unattendedAuto: 'hold' }, humanOnly)).toBe('decision_auto_on_human_only')
    expect(
      refusal(
        { ...waiting, kind: 'deadline', unanswered: { applies: 'hold', on: '2026-12-21T10:00:00.000Z' } },
        humanOnly
      )
    ).toBe('decision_unanswered_on_human_only')
    expect(refusal(waiting, humanOnly)).toBeUndefined()
  })

  it('refuses an applied unanswered rule on an irreversible or person_approval kind, or at a time not in the future', () => {
    const applies = { applies: 'hold', on: '2026-12-21T10:00:00.000Z' }

    expect(refusal({ ...merge, kind: 'irreversible', unanswered: applies })).toBe('decision_unanswered_on_kind')
    expect(refusal({ ...merge, kind: 'person_approval', unanswered: applies })).toBe('decision_unanswered_on_kind')
    expect(refusal({ ...merge, kind: 'taste', unanswered: { applies: 'hold', on: now.toISOString() } })).toBe(
      'decision_unanswered_not_future'
    )
    // A leap second is a Timestamp, but no Date holds it.
    expect(refusal({ ...merge, kind: 'taste', unanswered: { applies: 'hold', on: '2027-06-30T23:59:60Z' } })).toBe(
      'decision_unanswered_not_future'
    )
    expect(refusal({ ...merge, kind: 'taste', unanswered: applies })).toBeUndefined()
  })

  it('refuses an applied unanswered rule on a decision its PM classed irreversible or person_approval', () => {
    const applies = { applies: 'hold', on: '2026-12-21T10:00:00.000Z' }

    expect(refusal({ ...merge, kind: 'taste', unanswered: applies }, { ...context, pmKind: 'irreversible' })).toBe(
      'decision_unanswered_on_kind'
    )
    expect(refusal({ ...merge, kind: 'taste', unanswered: applies }, { ...context, pmKind: 'person_approval' })).toBe(
      'decision_unanswered_on_kind'
    )
    expect(
      refusal({ ...merge, kind: 'taste', unanswered: applies }, { ...context, pmKind: 'deadline' })
    ).toBeUndefined()
  })

  it('refuses a decision past the Workspace limits it is given', () => {
    const tight: DecisionLimits = {
      optionsPerQuestion: 1,
      blocksPerBody: 5,
      tableRows: 1,
      chartSeries: 1,
      pointsPerSeries: 1,
      artifactHeight: 480
    }

    expect(refusal(merge, { ...context, limits: tight })).toBe('decision_too_many_options')
    expect(refusal(merge, { ...context, limits: { ...tight, optionsPerQuestion: 2 } })).toBe('decision_too_many_blocks')
    expect(refusal(merge, { ...context, limits: { ...tight, optionsPerQuestion: 2, blocksPerBody: 6 } })).toBe(
      'decision_too_many_chart_points'
    )
  })
})

describe('drafted options', () => {
  const drafted = {
    id: 'draft-1',
    label: 'Ship behind a flag',
    consequence: 'Nobody sees it yet.',
    drafted: { fromMessageId: 'message-1' }
  }

  it('are marked in what a Question carries, and never in what an asker declares', () => {
    const { answerSchema: _, ...body } = { ...merge, answerSchema: undefined, options: [...merge.options, drafted] }

    expect(Schema.decodeSync(DecisionBody)(body).options?.at(-1)).toEqual(drafted)
    expect(decode(body).options?.at(-1)).not.toHaveProperty('drafted')
  })

  it('read as an answer by their words, and any other answer as it was given', () => {
    const { id: optionId, label, consequence } = drafted

    expect(answerWords({ value: optionId, drafted: { optionId, label, consequence } })).toBe(
      'Ship behind a flag: Nobody sees it yet.'
    )
    expect(answerWords({ value: 'merge' })).toBe('merge')
  })
})

describe('decisionAnswerProblem', () => {
  const optionIds = ['merge', 'hold']

  it('takes an option id and refuses its label or free words, naming the ids', () => {
    expect(decisionAnswerProblem({ optionIds }, 'merge')).toBeUndefined()
    expect(decisionAnswerProblem({ optionIds }, 'Merge it')).toBe(
      'This decision is answered with one of the option ids merge, hold'
    )
  })

  it('takes a structured answer its schema decodes beside the option ids', () => {
    const decision = { optionIds, answerSchema: { type: 'integer' } as const }

    expect(decisionAnswerProblem(decision, '3')).toBeUndefined()
    expect(decisionAnswerProblem(decision, 'three')).toMatch(
      /^This decision is answered with one of the option ids merge, hold, or a structured answer its answer schema decodes: /
    )
  })
})
