import { describe, expect, it } from '@effect/vitest'
import {
  extractRuleFromDetail,
  extractSideFindingsFromOutput,
  findingsPairMatch,
  lineWindowsOverlap,
  normalizeFindingFile,
  pairFindings,
  parseFindingIdLocation,
  summarizeExperimentFindingPairings
} from './review-finding-pairing'

describe('review finding pairing (KIT-838)', () => {
  it('AC1: pairs findings with same file, overlapping lines and rule as found, different rule as missed, and extra side finding as unmatched', () => {
    const result = pairFindings(
      [
        {
          findingId: 'src/auth.ts:10',
          reviewLineage: 'cr-1',
          file: 'src/auth.ts',
          line: 10,
          endLine: 14,
          rule: 'no-plaintext-token',
          severity: 'blocker',
          blocking: true,
          fate: 'fixed'
        },
        {
          findingId: 'src/auth.ts:20',
          reviewLineage: 'cr-1',
          file: 'src/auth.ts',
          line: 20,
          endLine: 24,
          rule: 'require-expiry',
          severity: 'major',
          blocking: true,
          fate: 'merged_unfixed'
        }
      ],
      [
        {
          arm: 'challenger',
          sideAttemptId: 'side-1',
          seat: 'code-review',
          round: 1,
          findings: [
            {
              file: './src//auth.ts',
              line: 12,
              endLine: 18,
              rule: 'no-plaintext-token',
              detail: 'Token logged in plaintext.',
              severity: 'blocker'
            },
            {
              file: 'src/auth.ts',
              line: 21,
              endLine: 25,
              rule: 'different-rule',
              detail: 'Unrelated rule on overlapping lines.',
              severity: 'minor'
            }
          ]
        }
      ]
    )

    expect(result.arms).toHaveLength(1)
    const [arm] = result.arms

    if (arm === undefined) throw new Error('Expected paired arm')

    expect(arm.arm).toBe('challenger')
    expect(arm.referenceCount).toBe(2)
    expect(arm.foundCount).toBe(1)
    expect(arm.unmatchedCount).toBe(1)
    expect(arm.foundShare).toBe(0.5)

    expect(arm.reference[0]).toMatchObject({
      findingId: 'src/auth.ts:10',
      status: 'found',
      fate: 'fixed',
      matchedFinding: {
        file: 'src/auth.ts',
        line: 12,
        endLine: 18,
        rule: 'no-plaintext-token'
      }
    })
    expect(arm.reference[1]).toMatchObject({
      findingId: 'src/auth.ts:20',
      status: 'missed',
      fate: 'merged_unfixed'
    })
    expect(arm.reference[1]?.matchedFinding).toBeUndefined()

    expect(arm.unmatched).toEqual([
      {
        status: 'unmatched',
        file: 'src/auth.ts',
        line: 21,
        endLine: 25,
        rule: 'different-rule',
        detail: 'Unrelated rule on overlapping lines.',
        severity: 'minor'
      }
    ])
  })

  it('extracts [rule] prefix written by Review detailOf and normalizes paths and rules', () => {
    expect(normalizeFindingFile('./src\\nested//file.ts/')).toBe('src/nested/file.ts')
    expect(extractRuleFromDetail('[no-any] Avoid any here. Checked and fine: foo.ts.')).toBe('no-any')
    expect(extractRuleFromDetail('Plain finding without prefix')).toBeUndefined()
    expect(parseFindingIdLocation('src/a.ts:42')).toEqual({ file: 'src/a.ts', line: 42 })
    expect(parseFindingIdLocation('src/a.ts:42 (2)')).toEqual({ file: 'src/a.ts', line: 42 })
    expect(parseFindingIdLocation('src/a.ts:10-15')).toEqual({ file: 'src/a.ts', line: 10, endLine: 15 })
    expect(parseFindingIdLocation('gap: missing test')).toEqual({ file: '', line: 0 })

    const matched = findingsPairMatch(
      { file: 'src/a.ts', line: 10, detail: '[No-Any] Disallow explicit any.' },
      { file: './src/a.ts', line: 10, rule: '  no-any  ' }
    )

    expect(matched).toBe(true)

    // Rule present on one side and missing on the other must not pair.
    expect(
      findingsPairMatch(
        { file: 'src/a.ts', line: 10, rule: 'no-any' },
        { file: 'src/a.ts', line: 10, detail: 'Missing rule tag' }
      )
    ).toBe(false)

    // Neither side specifying a rule matches on file + overlapping lines.
    expect(findingsPairMatch({ file: 'src/a.ts', line: 10 }, { file: 'src/a.ts', line: 10 })).toBe(true)
  })

  it('does not match non-overlapping lines unless lineWindow tolerance covers them', () => {
    expect(lineWindowsOverlap({ line: 10 }, { line: 12 })).toBe(false)
    expect(lineWindowsOverlap({ line: 10 }, { line: 12 }, 2)).toBe(true)
    expect(lineWindowsOverlap({ line: 10, endLine: 15 }, { line: 15, endLine: 20 })).toBe(true)
    expect(lineWindowsOverlap({ line: 10, endLine: 14 }, { line: 15, endLine: 20 })).toBe(false)
  })

  it('enforces one-to-one deterministic matching so duplicate side findings become unmatched', () => {
    const result = pairFindings(
      [{ findingId: 'src/a.ts:10', file: 'src/a.ts', line: 10, endLine: 14, rule: 'r1' }],
      [
        {
          arm: 'a',
          findings: [
            { file: 'src/a.ts', line: 11, endLine: 15, rule: 'r1', detail: 'overlapping' },
            { file: 'src/a.ts', line: 10, endLine: 14, rule: 'r1', detail: 'exact' }
          ]
        }
      ]
    )

    const [arm] = result.arms

    if (arm === undefined) throw new Error('Expected paired arm')
    expect(arm.foundCount).toBe(1)
    expect(arm.reference[0]?.matchedFinding?.detail).toBe('exact')
    expect(arm.unmatched).toHaveLength(1)
    expect(arm.unmatched[0]?.detail).toBe('overlapping')
  })

  it('handles empty reference findings without dividing by zero', () => {
    const result = pairFindings([], [{ arm: 'a', findings: [{ file: 'src/x.ts', line: 1, rule: 'r' }] }])
    const [arm] = result.arms

    if (arm === undefined) throw new Error('Expected paired arm')

    expect(arm.referenceCount).toBe(0)
    expect(arm.foundCount).toBe(0)
    expect(arm.foundShare).toBeNull()
    expect(arm.unmatchedCount).toBe(1)
  })

  it('extracts side findings from Output JSON and returns undefined for non-finding Outputs', () => {
    expect(extractSideFindingsFromOutput({ verdict: 'ok' })).toBeUndefined()
    expect(extractSideFindingsFromOutput(null)).toBeUndefined()
    expect(
      extractSideFindingsFromOutput({
        summary: 'Found one issue.',
        findings: [{ file: 'src/a.ts', line: 5, detail: '[rule-x] Problem', severity: 'major' }]
      })
    ).toEqual([
      {
        file: 'src/a.ts',
        line: 5,
        rule: 'rule-x',
        detail: '[rule-x] Problem',
        severity: 'major'
      }
    ])
  })

  it('summarizes pairings per cluster (root Run) and arm, keeping fates beside reference findings', () => {
    const clusters = summarizeExperimentFindingPairings([
      {
        rootRunId: 'root-1',
        arm: 'control',
        pairElementId: 'seat-code-review-r1',
        reference: [
          {
            findingId: 'a.ts:1',
            reviewLineage: 'cr-1',
            file: 'a.ts',
            line: 1,
            fate: 'fixed',
            status: 'found'
          },
          {
            findingId: 'b.ts:2',
            reviewLineage: 'cr-1',
            file: 'b.ts',
            line: 2,
            fate: 'dismissed',
            status: 'missed'
          }
        ],
        unmatched: []
      },
      {
        rootRunId: 'root-1',
        arm: 'control',
        pairElementId: 'seat-quality-r1',
        reference: [
          {
            findingId: 'b.ts:2',
            reviewLineage: 'cr-1',
            file: 'b.ts',
            line: 2,
            fate: 'dismissed',
            status: 'found'
          }
        ],
        unmatched: [{ status: 'unmatched', file: 'c.ts', line: 9 }]
      },
      {
        rootRunId: 'root-1',
        arm: 'challenger',
        pairElementId: 'seat-code-review-r1',
        reference: [
          {
            findingId: 'a.ts:1',
            reviewLineage: 'cr-1',
            file: 'a.ts',
            line: 1,
            fate: 'fixed',
            status: 'missed'
          },
          {
            findingId: 'b.ts:2',
            reviewLineage: 'cr-1',
            file: 'b.ts',
            line: 2,
            fate: 'dismissed',
            status: 'found'
          }
        ],
        unmatched: []
      }
    ])

    expect(clusters).toHaveLength(2)
    expect(clusters[0]).toMatchObject({
      rootRunId: 'root-1',
      arm: 'challenger',
      referenceCount: 2,
      foundCount: 1,
      unmatchedCount: 0,
      foundShare: 0.5
    })
    expect(clusters[1]).toMatchObject({
      rootRunId: 'root-1',
      arm: 'control',
      referenceCount: 2,
      foundCount: 2,
      unmatchedCount: 1,
      foundShare: 1,
      pairElementIds: ['seat-code-review-r1', 'seat-quality-r1']
    })
    expect(clusters[1]?.references.map(ref => ({ id: ref.findingId, fate: ref.fate, status: ref.status }))).toEqual([
      { id: 'a.ts:1', fate: 'fixed', status: 'found' },
      { id: 'b.ts:2', fate: 'dismissed', status: 'found' }
    ])
  })
})
