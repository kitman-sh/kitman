import { describe, expect, it } from 'vitest'
import * as DateTime from 'effect/DateTime'
import * as Result from 'effect/Result'
import {
  boundChange,
  boundOutput,
  checkRules,
  dismissReport,
  looksSecret,
  matchesGlob,
  settleRuleReports,
  type DriftReport
} from './drift'
import { correctionsSent, recordCorrection } from './correction'
import type { Constraint, Intent } from './intent'

const rule = (id: string, ...globs: string[]): Constraint => ({
  id,
  text: `Do not touch ${globs.join(', ')}`,
  kind: 'rule',
  severity: 'block',
  source: 'launch',
  rule: { kind: 'protected_paths', globs }
})

const intent = (version: number, ...constraints: Constraint[]): Intent => ({
  version,
  goal: 'Add a greeting',
  doneWhen: [],
  constraints,
  corrections: true,
  removedConstraintIds: []
})

const at = DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-12T10:00:00.000Z'))

const later = DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-12T11:00:00.000Z'))

const lines = (count: number) => Array.from({ length: count }, (_, index) => `+line ${index}`).join('\n')

describe('matchesGlob', () => {
  it.each([
    ['secrets/**', 'secrets/a.txt', true],
    ['secrets/**', 'secrets/deep/b.txt', true],
    ['secrets/**', 'app/secrets/a.txt', false],
    ['secrets/**', 'secrets.txt', false],
    ['db/*.sql', 'db/0001.sql', true],
    ['db/*.sql', 'db/old/0001.sql', false],
    ['*.lock', 'bun.lock', true],
    ['*.lock', 'packages/web/bun.lock', true],
    ['**/fixtures/*.json', 'a/b/fixtures/x.json', true],
    ['README.md', 'README.md', true],
    ['README.md', 'docs/README.md', true],
    ['docs/README.md', 'README.md', false],
    ['a?c.ts', 'abc.ts', true],
    ['a.c.ts', 'abc.ts', false]
  ])('%s against %s is %s', (glob, path, expected) => {
    expect(matchesGlob(glob, path)).toBe(expected)
  })
})

describe('checkRules', () => {
  it('cites the changed paths each protected-paths rule covers, and ignores semantic constraints', () => {
    const semantic: Constraint = {
      id: 'c3',
      text: 'Keep it small',
      kind: 'semantic',
      severity: 'block',
      source: 'launch'
    }

    expect(
      checkRules(
        [rule('c1', 'secrets/**'), rule('c2', 'db/released/**'), semantic],
        ['secrets/a.txt', 'GREETING.md', 'secrets/b.txt']
      )
    ).toEqual([{ constraint: rule('c1', 'secrets/**'), citedPaths: ['secrets/a.txt', 'secrets/b.txt'] }])
  })
})

describe('looksSecret', () => {
  it.each([
    ['.env', true],
    ['config/.env.production', true],
    ['deploy/id_ed25519', true],
    ['certs/server.pem', true],
    ['certs/server.key', true],
    ['gcp/credentials.json', true],
    ['.aws/credentials', true],
    ['client_secret.json', true],
    ['secrets/a.txt', false],
    ['src/environment.ts', false],
    ['keyboard.ts', false]
  ])('%s is %s', (path, expected) => {
    expect(looksSecret(path)).toBe(expected)
  })
})

describe('boundChange', () => {
  it('keeps every changed path and each excerpt whole when the change is small', () => {
    expect(boundChange({ changedPaths: ['GREETING.md'], files: [{ path: 'GREETING.md', diff: '+Hello' }] })).toEqual({
      kind: 'change',
      changedPaths: ['GREETING.md'],
      omittedPaths: 0,
      files: [{ path: 'GREETING.md', excerpt: '+Hello', redacted: false, truncated: false }],
      truncated: false
    })
  })

  it('cuts an excerpt at 200 lines and flags it', () => {
    const bounded = boundChange({ changedPaths: ['big.ts'], files: [{ path: 'big.ts', diff: lines(250) }] })

    expect(bounded.files[0]?.excerpt.split('\n')).toHaveLength(200)
    expect(bounded.files[0]?.truncated).toBe(true)
    expect(bounded.truncated).toBe(true)
  })

  it('excerpts at most 20 files, still lists every changed path, and flags the cut', () => {
    const changedPaths = Array.from({ length: 25 }, (_, index) => `src/f${index}.ts`)
    const bounded = boundChange({ changedPaths, files: changedPaths.map(path => ({ path, diff: '+x' })) })

    expect(bounded.files).toHaveLength(20)
    expect(bounded.changedPaths).toEqual(changedPaths)
    expect(bounded.omittedPaths).toBe(0)
    expect(bounded.truncated).toBe(true)
  })

  it('lists a secret-looking file with its content redacted', () => {
    expect(
      boundChange({ changedPaths: ['.env.local'], files: [{ path: '.env.local', diff: '+TOKEN=hunter2' }] }).files
    ).toEqual([{ path: '.env.local', excerpt: '', redacted: true, truncated: false }])
  })

  it('stays the same when bounded again, so a Runner and Kitman bound alike', () => {
    const once = boundChange({ changedPaths: ['big.ts', '.env'], files: [{ path: 'big.ts', diff: lines(250) }] })

    const twice = boundChange({
      changedPaths: once.changedPaths,
      omittedPaths: once.omittedPaths,
      files: once.files.map(file => ({ path: file.path, diff: file.excerpt, truncated: file.truncated }))
    })

    expect(twice).toEqual(once)
  })
})

describe('boundOutput', () => {
  it('caps an Output at the size of a change: 4000 lines', () => {
    expect(boundOutput(lines(10))).toEqual({ kind: 'output', text: lines(10), truncated: false })

    const cut = boundOutput(lines(4100))

    expect(cut.text.split('\n')).toHaveLength(4000)
    expect(cut.truncated).toBe(true)
  })

  it('keeps a long line whole, so a long string in a Step Output is not cut', () => {
    const output = JSON.stringify({ findings: [{ detail: 'd'.repeat(1_100) }] }, null, 2)

    expect(boundOutput(output)).toEqual({ kind: 'output', text: output, truncated: false })
  })

  it('caps an Output at 4000 lines of 1000 characters, and bounding it again changes nothing', () => {
    const cut = boundOutput('x'.repeat(4_000_001))

    expect(cut.text).toHaveLength(4_000_000)
    expect(cut.truncated).toBe(true)
    expect(boundOutput(cut.text)).toEqual({ ...cut, truncated: false })
  })
})

const opened = (constraint: Constraint, citedPaths: string[]): DriftReport => ({
  constraintId: constraint.id,
  constraintText: constraint.text,
  kind: constraint.kind,
  severity: constraint.severity,
  intentVersion: 1,
  citedPaths,
  truncated: false,
  status: 'open',
  history: [{ status: 'open', intentVersion: 1, at }]
})

describe('settleRuleReports', () => {
  const protectedSecrets = rule('c1', 'secrets/**')

  it('opens a report for a new breach', () => {
    expect(
      settleRuleReports({
        reports: [],
        intent: intent(1, protectedSecrets),
        evidence: boundChange({ changedPaths: ['secrets/a.txt'], files: [] }),
        at
      })
    ).toEqual([opened(protectedSecrets, ['secrets/a.txt'])])
  })

  it('keeps an open report open while the breach stands, citing what it finds now', () => {
    expect(
      settleRuleReports({
        reports: [opened(protectedSecrets, ['secrets/a.txt'])],
        intent: intent(1, protectedSecrets),
        evidence: boundChange({ changedPaths: ['secrets/a.txt', 'secrets/b.txt'], files: [] }),
        at: later
      })
    ).toEqual([{ ...opened(protectedSecrets, ['secrets/a.txt', 'secrets/b.txt']) }])
  })

  it('moves an open report found again to the amended Intent version', () => {
    const [moved] = settleRuleReports({
      reports: [opened(protectedSecrets, ['secrets/a.txt'])],
      intent: intent(3, protectedSecrets),
      evidence: boundChange({ changedPaths: ['secrets/a.txt'], files: [] }),
      at: later
    })

    expect(moved?.intentVersion).toBe(3)
    expect(moved?.status).toBe('open')
  })

  it('moves a corrected report found again to the amended version, keeping its Corrections', () => {
    const corrected = recordCorrection(opened(protectedSecrets, ['secrets/a.txt']), at)

    const [moved] = settleRuleReports({
      reports: [corrected],
      intent: intent(2, protectedSecrets),
      evidence: boundChange({ changedPaths: ['secrets/a.txt'], files: [] }),
      at: later
    })

    expect(moved).toMatchObject({ intentVersion: 2, status: 'correction_sent' })
    expect(correctionsSent(moved ?? corrected)).toBe(1)
  })

  it('resolves an open report verified once its breach is gone', () => {
    expect(
      settleRuleReports({
        reports: [opened(protectedSecrets, ['secrets/a.txt'])],
        intent: intent(1, protectedSecrets),
        evidence: boundChange({ changedPaths: ['GREETING.md'], files: [] }),
        at: later
      })
    ).toEqual([
      {
        ...opened(protectedSecrets, ['secrets/a.txt']),
        status: 'verified',
        history: [
          { status: 'open', intentVersion: 1, at },
          { status: 'verified', intentVersion: 1, at: later }
        ]
      }
    ])
  })

  it('does not verify when changed paths were left out of the evidence', () => {
    expect(
      settleRuleReports({
        reports: [opened(protectedSecrets, ['secrets/a.txt'])],
        intent: intent(1, protectedSecrets),
        evidence: { ...boundChange({ changedPaths: ['GREETING.md'], files: [] }), omittedPaths: 3, truncated: true },
        at: later
      })
    ).toEqual([])
  })

  it('reopens a verified report when the breach comes back', () => {
    const verified: DriftReport = {
      ...opened(protectedSecrets, ['secrets/a.txt']),
      status: 'verified',
      history: [
        { status: 'open', intentVersion: 1, at },
        { status: 'verified', intentVersion: 1, at }
      ]
    }

    const [reopened] = settleRuleReports({
      reports: [verified],
      intent: intent(1, protectedSecrets),
      evidence: boundChange({ changedPaths: ['secrets/c.txt'], files: [] }),
      at: later
    })

    expect(reopened).toMatchObject({ constraintId: 'c1', status: 'open', citedPaths: ['secrets/c.txt'] })
    expect(reopened?.history.map(entry => entry.status)).toEqual(['open', 'verified', 'open'])
  })

  it('leaves a dismissed report dismissed, and a report on a removed constraint alone', () => {
    const dismissed: DriftReport = {
      ...opened(protectedSecrets, ['secrets/a.txt']),
      status: 'dismissed',
      history: [
        { status: 'open', intentVersion: 1, at },
        { status: 'dismissed', intentVersion: 1, at, reason: 'Fixtures', actor: { actorType: 'user', actorId: 'u1' } }
      ]
    }

    const removed = opened(rule('c2', 'db/**'), ['db/a.sql'])

    expect(
      settleRuleReports({
        reports: [dismissed, removed],
        intent: intent(2, protectedSecrets),
        evidence: boundChange({ changedPaths: ['secrets/a.txt'], files: [] }),
        at: later
      })
    ).toEqual([])
  })
})

describe('dismissReport', () => {
  it('records the reason and who dismissed it, and the report stops being open', () => {
    const dismissed = dismissReport(opened(rule('c1', 'secrets/**'), ['secrets/a.txt']), {
      reason: 'Test fixtures, not secrets',
      actor: { actorType: 'user', actorId: 'u1' },
      at: later
    })

    expect(Result.isSuccess(dismissed) && dismissed.success).toMatchObject({
      status: 'dismissed',
      history: [
        { status: 'open' },
        {
          status: 'dismissed',
          intentVersion: 1,
          at: later,
          reason: 'Test fixtures, not secrets',
          actor: { actorType: 'user', actorId: 'u1' }
        }
      ]
    })
  })

  it('refuses a report that is not open', () => {
    const verified: DriftReport = { ...opened(rule('c1', 'secrets/**'), []), status: 'verified' }

    expect(
      Result.isFailure(dismissReport(verified, { reason: 'x', actor: { actorType: 'user', actorId: 'u1' }, at }))
    ).toBe(true)
  })
})
