import { describe, expect, test } from 'vitest'
import { agentMarks, sharedAgentSource } from './agent-catalog'

describe('agentMarks', () => {
  test('marks a hyphenated id with its words’ initials and a one-word id with its first two letters', () => {
    expect(Object.fromEntries(agentMarks(['planned-implementer', 'implementer', 'planner']))).toEqual({
      'planned-implementer': 'PI',
      implementer: 'IM',
      planner: 'PL'
    })
  })

  test('gives each of the software Kit’s Agents its own mark', () => {
    const marks = agentMarks([
      'implementer',
      'planned-implementer',
      'investigator',
      'planner',
      'plan-reviewer',
      'releaser',
      'researcher',
      'reviewer',
      'writer'
    ])

    expect(Object.fromEntries(marks)).toEqual({
      implementer: 'IM',
      'planned-implementer': 'PI',
      investigator: 'IN',
      planner: 'PL',
      'plan-reviewer': 'PR',
      releaser: 'REL',
      researcher: 'RES',
      reviewer: 'REV',
      writer: 'WR'
    })
  })

  test('numbers ids that share every letter it could show', () => {
    expect(Object.fromEntries(agentMarks(['code-review', 'code_review']))).toEqual({
      'code-review': 'CR1',
      code_review: 'CR2'
    })
  })
})

describe('sharedAgentSource', () => {
  test('names the layer and Kit every Agent shares', () => {
    expect(
      sharedAgentSource([
        { layer: 'workspace', kit: '@acme/kit' },
        { layer: 'workspace', kit: '@acme/kit' }
      ])
    ).toEqual({ layer: 'workspace', kit: '@acme/kit' })
  })

  test('names none when the Agents come from different places', () => {
    expect(
      sharedAgentSource([
        { layer: 'workspace', kit: '@acme/kit' },
        { layer: 'team', kit: '@acme/kit' }
      ])
    ).toBeUndefined()
    expect(sharedAgentSource([])).toBeUndefined()
  })
})
