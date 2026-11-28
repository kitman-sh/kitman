import { describe, expect, it } from 'vitest'
import { mergeFindings, rallyStop, settleRound, splitDisputed, type Finding } from './review'

const finding = (severity: Finding['severity'], file: string, line: number, detail = `${file} breaks`): Finding => ({
  severity,
  file,
  line,
  detail
})

const round1 = mergeFindings({
  correctness: [finding('blocker', 'src/cache.ts', 40), finding('minor', 'README.md', 3)],
  standards: [finding('major', 'src/api.ts', 12)]
})

describe('mergeFindings', () => {
  it('merges the same file and line from two seats into one, at the worst severity', () => {
    expect(
      mergeFindings({
        correctness: [finding('minor', 'src/cache.ts', 40, 'the key ignores the locale')],
        standards: [finding('major', 'src/cache.ts', 40, 'the key is built by hand')]
      })
    ).toEqual([
      {
        id: 'src/cache.ts:40',
        severity: 'major',
        file: 'src/cache.ts',
        line: 40,
        detail: 'the key is built by hand',
        seats: ['correctness', 'standards'],
        blockingSeats: ['standards']
      }
    ])
  })

  it('names no blocking seats when every seat that raised it found it blocking, or none did', () => {
    const merged = mergeFindings({
      correctness: [finding('blocker', 'src/cache.ts', 40), finding('minor', 'README.md', 3)],
      standards: [finding('major', 'src/cache.ts', 40), finding('minor', 'README.md', 3)]
    })

    expect(merged.map(entry => entry.severity)).toEqual(['blocker', 'minor'])

    for (const entry of merged) expect(entry).not.toHaveProperty('blockingSeats')
  })

  it('counts a seat that raised a line twice as blocking when either was', () => {
    const [merged] = mergeFindings({
      correctness: [finding('minor', 'src/cache.ts', 40), finding('major', 'src/cache.ts', 40)],
      standards: [finding('minor', 'src/cache.ts', 40)]
    })

    expect(merged).toMatchObject({ seats: ['correctness', 'standards'], blockingSeats: ['correctness'] })
  })
})

describe('splitDisputed', () => {
  it('separates the findings the implementer rebutted from the rest', () => {
    const split = splitDisputed(round1, [{ findingId: 'src/api.ts:12', reason: 'The handler is generated' }])

    expect(split.disputed.map(entry => [entry.finding.id, entry.rebuttal.reason])).toEqual([
      ['src/api.ts:12', 'The handler is generated']
    ])
    expect(split.undisputed.map(entry => entry.id)).toEqual(['src/cache.ts:40', 'README.md:3'])
  })
})

describe('rally', () => {
  it('settles once nothing blocking is left, minor findings aside', () => {
    const settled = settleRound({
      findings: [finding('minor', 'README.md', 3)].map(withId),
      rebuttals: [],
      verdicts: []
    })

    expect(rallyStop({ round: 1, maxRounds: 3, settled })).toEqual({ stop: true, reason: 'settled', unsettled: [] })
  })

  it('withdraws a finding whose rebuttal the reviewers accepted', () => {
    const settled = settleRound({
      findings: [finding('blocker', 'src/api.ts', 12)].map(withId),
      rebuttals: [{ findingId: 'src/api.ts:12', reason: 'The handler is generated' }],
      verdicts: [{ findingId: 'src/api.ts:12', accepted: true }]
    })

    expect(settled.withdrawn.map(entry => entry.finding.id)).toEqual(['src/api.ts:12'])
    expect(rallyStop({ round: 1, maxRounds: 3, settled })).toEqual({ stop: true, reason: 'settled', unsettled: [] })
  })

  it('stops when a rejected rebuttal leaves a dispute standing', () => {
    const settled = settleRound({
      findings: round1,
      rebuttals: [{ findingId: 'src/api.ts:12', reason: 'The handler is generated' }],
      verdicts: [{ findingId: 'src/api.ts:12', accepted: false }]
    })

    expect(rallyStop({ round: 1, maxRounds: 3, settled })).toEqual({
      stop: true,
      reason: 'dispute_stands',
      unsettled: ['src/cache.ts:40', 'src/api.ts:12']
    })
  })

  it('keeps going while blocking findings change, and stops when the same ones return', () => {
    const settled = settleRound({ findings: round1, rebuttals: [], verdicts: [] })

    expect(rallyStop({ round: 1, maxRounds: 3, settled })).toEqual({ stop: false })
    expect(rallyStop({ round: 2, maxRounds: 3, settled, previous: ['src/cache.ts:40'] })).toEqual({ stop: false })
    expect(rallyStop({ round: 2, maxRounds: 3, settled, previous: ['src/api.ts:12', 'src/cache.ts:40'] })).toEqual({
      stop: true,
      reason: 'findings_returned',
      unsettled: ['src/cache.ts:40', 'src/api.ts:12']
    })
  })

  it('stops at the round cap', () => {
    const settled = settleRound({ findings: round1, rebuttals: [], verdicts: [] })

    expect(rallyStop({ round: 3, maxRounds: 3, settled, previous: ['src/cache.ts:40'] })).toEqual({
      stop: true,
      reason: 'round_cap',
      unsettled: ['src/cache.ts:40', 'src/api.ts:12']
    })
  })
})

function withId(entry: Finding) {
  return { ...entry, id: `${entry.file}:${entry.line}`, seats: ['correctness'] }
}
