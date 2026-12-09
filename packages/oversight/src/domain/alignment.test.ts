import { describe, expect, it } from 'vitest'
import * as DateTime from 'effect/DateTime'
import { deriveAlignment, type FinalJudgement } from './alignment'
import type { DriftReport } from './drift'
import type { Constraint, Intent } from './intent'
import type { JudgementReading } from './judgement'

const rule: Constraint = {
  id: 'c1',
  text: 'Do not touch secrets/**',
  kind: 'rule',
  severity: 'block',
  source: 'launch',
  rule: { kind: 'protected_paths', globs: ['secrets/**'] }
}

const scope: Constraint = {
  id: 'plan:1',
  text: 'Out of scope: SAML',
  kind: 'semantic',
  severity: 'block',
  source: 'plan'
}

const intent: Intent = {
  version: 3,
  goal: 'Add SSO',
  doneWhen: ['Admins log in'],
  constraints: [rule, scope],
  corrections: true,
  removedConstraintIds: []
}

const at = DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-13T10:00:00.000Z'))

const report = (
  constraint: Constraint,
  status: DriftReport['status'],
  severity = constraint.severity
): DriftReport => ({
  constraintId: constraint.id,
  constraintText: constraint.text,
  kind: constraint.kind,
  severity,
  intentVersion: 3,
  citedPaths: ['src/saml.ts'],
  truncated: false,
  status,
  history: [{ status: 'open', intentVersion: 3, at }]
})

const judged = (
  holds: JudgementReading['constraints'][number]['verdict'],
  goal: NonNullable<JudgementReading['goal']>,
  done: NonNullable<JudgementReading['doneWhen']>[number]
): FinalJudgement => ({
  kind: 'judged',
  reading: { constraints: [{ constraintId: 'plan:1', verdict: holds, citations: [] }], goal, doneWhen: [done] }
})

const all = judged('holds', 'met', 'met')

describe('deriveAlignment', () => {
  it.each<[string, readonly DriftReport[], boolean, FinalJudgement, string]>([
    ['everything met and holding', [], true, all, 'aligned'],
    ['a verified report', [report(scope, 'verified')], true, all, 'aligned'],
    ['a dismissed report', [report(scope, 'dismissed')], true, all, 'aligned'],
    ['an open block report', [report(rule, 'open')], true, all, 'not_aligned'],
    ['an open warn report', [report(scope, 'open', 'warn')], true, all, 'unverified'],
    ['a corrected block report', [report(rule, 'correction_sent')], true, all, 'not_aligned'],
    ['an escalated warn report', [report(scope, 'escalated', 'warn')], true, all, 'unverified'],
    ['the goal not met', [], true, judged('holds', 'not_met', 'met'), 'not_aligned'],
    ['a doneWhen item not met', [], true, judged('holds', 'met', 'not_met'), 'not_aligned'],
    ['a not-met item beside a skipped rule check', [], false, judged('holds', 'met', 'not_met'), 'not_aligned'],
    ['the goal unverified', [], true, judged('holds', 'unverified', 'met'), 'unverified'],
    ['a doneWhen item unverified', [], true, judged('holds', 'met', 'unverified'), 'unverified'],
    ['a constraint unverified', [], true, judged('unverified', 'met', 'met'), 'unverified'],
    ['a breach with no report yet', [], true, judged('breached', 'met', 'met'), 'unverified'],
    ['rules unchecked on the last change', [], false, all, 'unverified'],
    ['a skipped final Judgement', [], true, { kind: 'skipped', reason: 'No Runner' }, 'unverified']
  ])('%s', (_, reports, rulesChecked, judgement, verdict) => {
    expect(deriveAlignment({ intent, reports, rulesChecked, judgement }).verdict).toBe(verdict)
  })

  it('judges a Run with nothing to judge by its rules alone', () => {
    const rulesOnly: Intent = { ...intent, goal: '', doneWhen: [], constraints: [rule] }

    expect(
      deriveAlignment({ intent: rulesOnly, reports: [], rulesChecked: true, judgement: { kind: 'rules_only' } })
    ).toEqual({ verdict: 'aligned', reasons: ['Every rule passed'] })
    expect(
      deriveAlignment({
        intent: rulesOnly,
        reports: [report(rule, 'open')],
        rulesChecked: true,
        judgement: { kind: 'rules_only' }
      }).verdict
    ).toBe('not_aligned')
  })

  it('gives its reasons', () => {
    expect(
      deriveAlignment({
        intent,
        reports: [report(rule, 'open')],
        rulesChecked: true,
        judgement: judged('holds', 'met', 'not_met')
      }).reasons
    ).toEqual(['Open Drift Report: Do not touch secrets/**', 'Not done: Admins log in'])
    expect(
      deriveAlignment({ intent, reports: [], rulesChecked: true, judgement: { kind: 'skipped', reason: 'No Runner' } })
        .reasons
    ).toEqual(['The final Judgement was skipped: No Runner'])
  })
})

describe('deriveAlignment of a scope-reviewed Run', () => {
  const reviewed = (goal: NonNullable<JudgementReading['goal']>): FinalJudgement => ({
    kind: 'judged',
    reading: {
      constraints: [{ constraintId: 'plan:1', verdict: 'holds', citations: [] }],
      goal,
      doneWhen: ['not_met'],
      scopeReviewed: true
    }
  })

  it('ignores the done-when list, whatever the judge returned', () => {
    expect(deriveAlignment({ intent, reports: [], rulesChecked: true, judgement: reviewed('met') })).toEqual({
      verdict: 'aligned',
      reasons: ["The goal was met and every constraint holds; the Run's own review settles its acceptance criteria"]
    })
  })

  it('is not aligned on a goal read as not met or an open blocking Drift Report', () => {
    expect(deriveAlignment({ intent, reports: [], rulesChecked: true, judgement: reviewed('not_met') })).toEqual({
      verdict: 'not_aligned',
      reasons: ['Goal not met: Add SSO']
    })
    expect(
      deriveAlignment({ intent, reports: [report(scope, 'open')], rulesChecked: true, judgement: reviewed('met') })
        .verdict
    ).toBe('not_aligned')
  })
})
