import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  BudgetSetInput,
  budgetFactsForStatus,
  budgetUtcPeriodBounds,
  computeBudgetSpend,
  effectiveBudgets,
  parseBudgetFactName,
  resolveAgentRules,
  validateAgentRuleFactPredicate,
  validateAgentRuleFactsAgainstClassifiers,
  validateClassifierPredicate,
  validateGivenFacts,
  type AgentRule,
  type ModelProfile
} from './index'

describe('budget core', () => {
  it('computes calendar UTC period bounds for day, week (ISO Monday), and month', () => {
    // Wednesday 2027-01-06T15:30:45Z
    const wed = new Date('2027-01-06T15:30:45.123Z')

    expect(budgetUtcPeriodBounds('day', wed)).toEqual({
      start: new Date('2027-01-06T00:00:00.000Z'),
      end: new Date('2027-01-07T00:00:00.000Z')
    })

    expect(budgetUtcPeriodBounds('week', wed)).toEqual({
      start: new Date('2027-01-04T00:00:00.000Z'),
      end: new Date('2027-01-11T00:00:00.000Z')
    })

    expect(budgetUtcPeriodBounds('month', wed)).toEqual({
      start: new Date('2027-01-01T00:00:00.000Z'),
      end: new Date('2027-02-01T00:00:00.000Z')
    })

    // Sunday belongs to the ISO week that started the previous Monday
    const sun = new Date('2027-01-03T23:59:59.999Z')

    expect(budgetUtcPeriodBounds('week', sun)).toEqual({
      start: new Date('2026-12-28T00:00:00.000Z'),
      end: new Date('2027-01-04T00:00:00.000Z')
    })

    // Leap year February
    const leap = new Date('2028-02-15T12:00:00.000Z')

    expect(budgetUtcPeriodBounds('month', leap)).toEqual({
      start: new Date('2028-02-01T00:00:00.000Z'),
      end: new Date('2028-03-01T00:00:00.000Z')
    })

    // December -> January rollover
    const dec = new Date('2026-12-31T23:59:59.000Z')

    expect(budgetUtcPeriodBounds('month', dec)).toEqual({
      start: new Date('2026-12-01T00:00:00.000Z'),
      end: new Date('2027-01-01T00:00:00.000Z')
    })
  })

  it('requires strictly positive finite amountUsd with no default', () => {
    const decode = Schema.decodeUnknownOption(BudgetSetInput)

    expect(decode({ period: 'day' })._tag).toBe('None')
    expect(decode({ amountUsd: 0, period: 'day' })._tag).toBe('None')
    expect(decode({ amountUsd: -5, period: 'day' })._tag).toBe('None')
    expect(decode({ amountUsd: Number.NaN, period: 'day' })._tag).toBe('None')
    expect(decode({ amountUsd: Number.POSITIVE_INFINITY, period: 'day' })._tag).toBe('None')
    expect(decode({ amountUsd: 0.01, period: 'day' })._tag).toBe('Some')
  })

  it('computes spend, overspend, and partial completeness and hides partial spend as unknown Facts', () => {
    const bounds = budgetUtcPeriodBounds('day', new Date('2027-01-02T12:00:00.000Z'))

    // Empty period: 0 complete
    const empty = computeBudgetSpend(10, bounds, [])

    expect(empty).toMatchObject({
      spentUsd: 0,
      remainingUsd: 10,
      spentShare: 0,
      complete: true,
      unpriced: 0,
      priced: 0
    })
    expect(budgetFactsForStatus('daily', empty)).toEqual({
      'budget.daily.spent': { status: 'known', value: 0 },
      'budget.daily.remaining': { status: 'known', value: 10 },
      'budget.daily.spent_share': { status: 'known', value: 0 },
      'budget.daily.complete': { status: 'known', value: true },
      'budget.daily.unpriced': { status: 'known', value: 0 }
    })

    // Overspend: negative remaining and spent_share > 1
    const over = computeBudgetSpend(10, bounds, [6, 7.5])

    expect(over).toMatchObject({
      spentUsd: 13.5,
      remainingUsd: -3.5,
      spentShare: 1.35,
      complete: true,
      unpriced: 0,
      priced: 2
    })

    // Partial spend: spent/remaining/spent_share are unknown to predicates, complete=false & unpriced known
    const partial = computeBudgetSpend(10, bounds, [4, null, undefined])

    expect(partial).toMatchObject({
      spentUsd: 4,
      remainingUsd: 6,
      spentShare: 0.4,
      complete: false,
      unpriced: 2,
      priced: 1
    })
    expect(budgetFactsForStatus('daily', partial)).toEqual({
      'budget.daily.spent': { status: 'unknown' },
      'budget.daily.remaining': { status: 'unknown' },
      'budget.daily.spent_share': { status: 'unknown' },
      'budget.daily.complete': { status: 'known', value: false },
      'budget.daily.unpriced': { status: 'known', value: 2 }
    })
  })

  it('shadows Workspace budgets with Team budgets of the same name', () => {
    const resolved = effectiveBudgets({
      workspace: [
        { name: 'daily', scope: 'ws' },
        { name: 'monthly', scope: 'ws' }
      ],
      team: [
        { name: 'daily', scope: 'team' },
        { name: 'sprint', scope: 'team' }
      ]
    })

    expect(resolved).toEqual([
      { name: 'daily', scope: 'team' },
      { name: 'monthly', scope: 'ws' },
      { name: 'sprint', scope: 'team' }
    ])
  })

  it('validates budget.* predicates in Agent Rules and forbids them in static Classifiers', () => {
    const fallbackRule = {
      any: [
        { fact: 'budget.x.remaining', lt: 5 },
        { fact: 'budget.x.remaining', unknown: true }
      ]
    } as const

    expect(parseBudgetFactName('budget.x.remaining')).toEqual({ name: 'x', field: 'remaining' })
    expect(parseBudgetFactName('budget.x.spent_share')).toEqual({ name: 'x', field: 'spent_share' })
    expect(parseBudgetFactName('budget.x.bogus')).toBeUndefined()
    expect(parseBudgetFactName('budget.BadName.spent')).toBeUndefined()

    expect(validateAgentRuleFactPredicate(fallbackRule)).toBeUndefined()
    expect(validateAgentRuleFactsAgainstClassifiers(fallbackRule, [])).toBeUndefined()
    expect(validateAgentRuleFactPredicate({ fact: 'budget.x.complete', is: false })).toBeUndefined()
    expect(validateAgentRuleFactPredicate({ fact: 'budget.x.unpriced', gt: 0 })).toBeUndefined()

    expect(validateAgentRuleFactPredicate({ fact: 'budget.x.bogus', lt: 1 })).toContain('Invalid budget Fact')
    expect(validateAgentRuleFactPredicate({ fact: 'budget.x.remaining', matchesAny: ['a*'] })).toContain(
      'not supported'
    )
    expect(validateAgentRuleFactPredicate({ fact: 'budget.x.complete', lt: 1 })).toContain('not supported')
    expect(validateAgentRuleFactPredicate({ fact: 'budget.x.complete', is: 'false' })).toContain('boolean')
    expect(validateClassifierPredicate({ fact: 'budget.x.remaining', lt: 5 })).toContain('Unknown Fact')

    expect(
      validateGivenFacts({ 'budget.x.remaining': 3.5, 'budget.x.complete': true, 'budget.x.unpriced': 0 }, [])
    ).toEqual({
      ok: true,
      facts: {
        'budget.x.remaining': { status: 'known', value: 3.5 },
        'budget.x.complete': { status: 'known', value: true },
        'budget.x.unpriced': { status: 'known', value: 0 }
      },
      givenTagValues: new Map()
    })
  })

  it('routes to cheaper Profile on low remaining AND on unknown remaining, recording complete and unpriced', () => {
    const cheap: ModelProfile = {
      id: 'prof-cheap',
      owner: { workspaceId: 'ws-1' },
      name: 'cheap',
      harness: 'claude',
      model: 'haiku',
      revision: 1,
      createdBy: 'u-1',
      createdAt: '2027-01-01T00:00:00.000Z'
    }

    const rule: AgentRule = {
      id: 'rule-budget',
      owner: { workspaceId: 'ws-1' },
      match: {
        facts: {
          any: [
            { fact: 'budget.x.remaining', lt: 5 },
            { fact: 'budget.x.remaining', unknown: true }
          ]
        }
      },
      set: { candidates: ['cheap'] },
      position: 0,
      revision: 1,
      flags: [],
      createdBy: 'u-1',
      createdAt: '2027-01-01T00:00:00.000Z'
    }

    const target = { agent: { id: 'coder', extendsChain: ['coder'] } }
    const bounds = budgetUtcPeriodBounds('day', new Date('2027-01-02T12:00:00.000Z'))

    // Plenty of budget remaining
    const high = resolveAgentRules({
      target,
      workspaceRules: [rule],
      teamRules: [],
      profiles: [cheap],
      facts: budgetFactsForStatus('x', computeBudgetSpend(20, bounds, [5]))
    })

    expect(high.candidates).toBeUndefined()
    expect(high.readFacts).toEqual({
      'budget.x.complete': { status: 'known', value: true },
      'budget.x.remaining': { status: 'known', value: 15 },
      'budget.x.unpriced': { status: 'known', value: 0 }
    })

    // Remaining below 5
    const low = resolveAgentRules({
      target,
      workspaceRules: [rule],
      teamRules: [],
      profiles: [cheap],
      facts: budgetFactsForStatus('x', computeBudgetSpend(20, bounds, [16]))
    })

    expect(low.candidates?.map(candidate => candidate.choice.model)).toEqual(['haiku'])
    expect(low.readFacts).toEqual({
      'budget.x.complete': { status: 'known', value: true },
      'budget.x.remaining': { status: 'known', value: 4 },
      'budget.x.unpriced': { status: 'known', value: 0 }
    })

    // Incomplete spend makes remaining unknown -> routes to cheaper Profile
    const incomplete = resolveAgentRules({
      target,
      workspaceRules: [rule],
      teamRules: [],
      profiles: [cheap],
      facts: budgetFactsForStatus('x', computeBudgetSpend(20, bounds, [2, null]))
    })

    expect(incomplete.candidates?.map(candidate => candidate.choice.model)).toEqual(['haiku'])
    expect(incomplete.readFacts).toEqual({
      'budget.x.complete': { status: 'known', value: false },
      'budget.x.remaining': { status: 'unknown' },
      'budget.x.unpriced': { status: 'known', value: 1 }
    })
  })
})
