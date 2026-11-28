import { describe, expect, test } from 'vitest'
import type { TriageRuleDraft } from '@kitman-sh/sdk/effect'
import { blankAction, blankCondition, describeRule, ruleProblem, type RuleNames } from './triage-rules'

const names: RuleNames = {
  people: new Map([
    ['ada', 'Ada'],
    ['bob', 'Bob']
  ]),
  labels: new Map([
    ['ux', 'UX'],
    ['bug', 'Bug']
  ]),
  teams: new Map([['sec', 'SEC']]),
  types: new Map([['type-bug', 'Bug report']]),
  repositories: new Map([['web', 'Web']]),
  states: new Map([['ready', 'Ready for agents']])
}

const rule = (fields: Partial<TriageRuleDraft>): TriageRuleDraft => ({
  name: 'Route',
  enabled: true,
  match: 'all',
  conditions: [{ field: 'creatorIsMember', negate: true }],
  actions: [{ kind: 'setTeam', teamId: 'sec' }],
  ...fields
})

describe('a Triage Rule in plain language', () => {
  test('reads the example from the spec', () => {
    expect(
      describeRule(
        rule({
          conditions: [
            { field: 'creatorIsMember', negate: true },
            { field: 'text', text: 'security', negate: false }
          ]
        }),
        names
      )
    ).toBe('When the creator is not a member and the title or description contains “security”, move it to SEC.')
  })

  test('reads every condition, negated, joined by or for any', () => {
    expect(
      describeRule(
        rule({
          match: 'any',
          conditions: [
            { field: 'creator', userIds: ['ada', 'bob'], negate: true },
            { field: 'creatorIsMember', negate: false },
            { field: 'origin', kinds: ['manual', 'event'], negate: false },
            { field: 'labels', match: 'all', labelIds: ['ux', 'bug'], negate: false },
            { field: 'labels', match: 'any', labelIds: ['ux'], negate: true },
            { field: 'priority', priorities: ['urgent', 'high'], negate: false },
            { field: 'repository', repoBindingIds: ['web'], none: true, negate: false },
            { field: 'text', text: 'sso', negate: true }
          ]
        }),
        names
      )
    ).toBe(
      'When the creator is not Ada or Bob or the creator is a member or it was made by hand or by an Event or it has all of UX and Bug or it has none of UX or the priority is Urgent or High or the repository is Web or none or the title or description does not contain “sso”, move it to SEC.'
    )
  })

  test('reads every action', () => {
    expect(
      describeRule(
        rule({
          actions: [
            { kind: 'setType', typeId: 'type-bug' },
            { kind: 'assign', assigneeId: 'ada' },
            { kind: 'addLabels', labelIds: ['ux', 'bug'] },
            { kind: 'setPriority', priority: 'high' },
            { kind: 'setRepository', repoBindingId: 'web' },
            { kind: 'setRepository' },
            { kind: 'accept', stateId: 'ready' }
          ]
        }),
        names
      )
    ).toBe(
      'When the creator is not a member, make it a Bug report, assign it to Ada, label it UX and Bug, set its priority to High, put it in Web, take it out of its repository and accept it into Ready for agents.'
    )
  })

  test('names what it cannot find by its id', () => {
    expect(describeRule(rule({ actions: [{ kind: 'assign', assigneeId: 'gone' }] }), names)).toBe(
      'When the creator is not a member, assign it to someone no longer here.'
    )
  })
})

describe('a Triage Rule being written', () => {
  test('is ready when it has a name, complete conditions and complete actions', () => {
    expect(ruleProblem(rule({}))).toBe(undefined)
  })

  test.each<[string, Partial<TriageRuleDraft>, string]>([
    ['no name', { name: '  ' }, 'Name the rule'],
    ['no condition', { conditions: [] }, 'Add a condition'],
    ['an empty set', { conditions: [blankCondition('priority')] }, 'Finish every condition'],
    ['no text', { conditions: [blankCondition('text')] }, 'Finish every condition'],
    ['no action', { actions: [] }, 'Add an action'],
    ['an unfinished action', { actions: [blankAction('assign')] }, 'Finish every action'],
    [
      'two actions of a kind',
      {
        actions: [
          { kind: 'setPriority', priority: 'low' },
          { kind: 'setPriority', priority: 'high' }
        ]
      },
      'Use each kind of action once'
    ],
    [
      'a move and an accept',
      {
        actions: [
          { kind: 'setTeam', teamId: 'sec' },
          { kind: 'accept', stateId: 'ready' }
        ]
      },
      'A rule either moves the Task or accepts it'
    ]
  ])('is not ready with %s', (_, fields, problem) => {
    expect(ruleProblem(rule(fields))).toBe(problem)
  })

  test('starts each condition and action blank', () => {
    expect(blankCondition('labels')).toEqual({ field: 'labels', match: 'any', labelIds: [], negate: false })
    expect(blankCondition('creatorIsMember')).toEqual({ field: 'creatorIsMember', negate: true })
    expect(blankAction('setRepository')).toEqual({ kind: 'setRepository' })
    expect(blankAction('setPriority')).toEqual({ kind: 'setPriority', priority: 'high' })
  })
})
