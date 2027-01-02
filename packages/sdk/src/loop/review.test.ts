import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  AgentFinding,
  Finding,
  findingId,
  grounded,
  mergeFindings,
  MergedFinding,
  rallyStop,
  settleRound,
  splitDisputed
} from './review'

const finding = (severity: Finding['severity'], file: string, line: number, detail = `${file} breaks`) => ({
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

describe('grounded', () => {
  const criteria = ['Exports CSV']
  const isCriterion = (text: string) => criteria.includes(text.trim())

  it('takes a blocker or major with no basis, or a blank citation, as a minor with its detail', () => {
    expect(grounded(finding('blocker', 'src/a.ts', 1, 'Unsafe'), isCriterion)).toEqual(
      finding('minor', 'src/a.ts', 1, 'Unsafe')
    )
    expect(grounded({ ...finding('major', 'src/a.ts', 1), basis: 'rule', cites: ' ' }, isCriterion)).toEqual(
      finding('minor', 'src/a.ts', 1)
    )
  })

  it("keeps a major on a rule, and one citing a criterion only when it is one of the Task's", () => {
    const rule = { ...finding('major', 'src/a.ts', 1), basis: 'rule' as const, cites: 'AGENTS.md: no any' }

    expect(grounded(rule, isCriterion)).toEqual(rule)

    const onPromise = { ...finding('major', 'src/a.ts', 1), basis: 'criterion' as const, cites: 'The Promise' }

    expect(grounded(onPromise, isCriterion).severity).toBe('minor')
    expect(grounded({ ...onPromise, cites: 'Exports CSV' }, isCriterion).severity).toBe('major')
  })
})

describe('mergeFindings with a basis', () => {
  it('keeps the basis and citation of the finding that gave the worst severity', () => {
    const [merged] = mergeFindings({
      correctness: [finding('minor', 'src/a.ts', 1, 'Nit')],
      security: [{ ...finding('major', 'src/a.ts', 1, 'Leaks'), basis: 'security', cites: 'Any user reads it' }]
    })

    expect(merged).toMatchObject({ severity: 'major', detail: 'Leaks', basis: 'security', cites: 'Any user reads it' })
  })
})

type Severity = Finding['severity']

const observed = (
  severity: Severity,
  check: 'not_up' | 'tool_failed' | 'not_found',
  place: { readonly target?: string; readonly variant?: string } = {}
): Finding => ({
  severity,
  subject: { kind: 'surface', surface: 'web', ...place, check },
  detail: `${check} was seen`,
  basis: { kind: 'observed', surface: 'web', ...place, cause: check, runFiles: [] }
})

const judgedDefect = (severity: Severity, name: string, basis: 'rule' | 'regression' | 'none' = 'rule'): Finding => ({
  severity,
  subject: {
    kind: 'surface',
    surface: 'web',
    target: 'settings',
    variant: 'phone-dark',
    check: 'judged',
    defect: { kind: 'clipping', element: { role: 'button', name } }
  },
  detail: `${name} is clipped`,
  ...(basis === 'none' ? undefined : { basis, cites: 'docs/ui.md: no clipped labels' })
})

describe('a finding on a Surface', () => {
  it('is merged by its surface, target, variant and check, each at its own severity', () => {
    const merged = mergeFindings({
      look: [
        observed('blocker', 'not_up'),
        observed('minor', 'tool_failed', { target: 'settings', variant: 'phone-dark' }),
        observed('major', 'not_found', { target: 'settings', variant: 'desktop' })
      ]
    })

    expect(merged.map(({ id, severity }) => [id, severity])).toEqual([
      ['surface:web/*/*/not_up', 'blocker'],
      ['surface:web/settings/desktop/not_found', 'major'],
      ['surface:web/settings/phone-dark/tool_failed', 'minor']
    ])
  })

  it('stays apart from another defect on its page, and merges with the same one at the worst severity', () => {
    const merged = mergeFindings({
      look: [judgedDefect('minor', 'Save'), judgedDefect('major', 'Cancel')],
      again: [judgedDefect('major', ' Save\n')]
    })

    expect(merged.map(({ id, severity, seats }) => [id, severity, seats])).toEqual([
      ['surface:web/settings/phone-dark/judged/clipping/button/Save', 'major', ['look', 'again']],
      ['surface:web/settings/phone-dark/judged/clipping/button/Cancel', 'major', ['look']]
    ])
  })

  it('gives each place its own id, whatever its names hold, and takes a blank target or variant as none', () => {
    const ids = (...places: Parameters<typeof observed>[2][]) =>
      places.map(place => findingId(observed('major', 'not_found', place)))

    expect(ids({ target: '', variant: ' ' }, {})).toEqual(Array(2).fill('surface:web/*/*/not_found'))
    expect(
      ids({ target: 'a/b', variant: 'c' }, { target: 'a', variant: 'b/c' }, { target: 'a%2Fb', variant: 'c' })
    ).toEqual(['surface:web/a%2Fb/c/not_found', 'surface:web/a/b%2Fc/not_found', 'surface:web/a%252Fb/c/not_found'])
  })

  it('has a subject or a file and line, never both and never neither', () => {
    const onSurface = judgedDefect('major', 'Save')
    const onLine = finding('major', 'src/a.ts', 1)

    for (const schema of [Finding, AgentFinding]) {
      expect(Schema.is(schema)(onSurface)).toBe(true)
      expect(Schema.is(schema)(onLine)).toBe(true)
      expect(Schema.is(schema)({ ...onLine, ...onSurface })).toBe(false)
      expect(Schema.is(schema)({ ...onSurface, line: 1 })).toBe(false)
      expect(Schema.is(schema)({ severity: 'major', detail: 'Nowhere' })).toBe(false)
    }

    const merged = { id: 'a', seats: ['look'] }

    expect(Schema.is(MergedFinding)({ ...onSurface, ...merged })).toBe(true)
    expect(Schema.is(MergedFinding)({ ...onLine, ...onSurface, ...merged })).toBe(false)
  })

  it('has a defect when it is judged, and only then', () => {
    const { subject, ...rest } = judgedDefect('minor', 'Save')
    const { defect, ...page } = { defect: undefined, ...subject }

    expect(Schema.is(Finding)({ ...rest, subject: page })).toBe(false)
    expect(
      Schema.is(Finding)({ ...observed('major', 'not_found'), subject: { ...page, check: 'not_found', defect } })
    ).toBe(false)
  })

  it('takes an observed basis from the program alone, and never on a judged defect or a line', () => {
    const seen = observed('major', 'tool_failed', { target: 'settings' })

    expect(Schema.is(Finding)(seen)).toBe(true)
    expect(Schema.is(AgentFinding)(seen)).toBe(false)

    for (const forged of [judgedDefect('major', 'Save', 'none'), finding('major', 'src/a.ts', 1)])
      for (const schema of [Finding, AgentFinding])
        expect(Schema.is(schema)({ ...forged, basis: seen.basis })).toBe(false)
  })

  it('is grounded when the program observed it, and when judged only on a rule', () => {
    const none = () => true
    const seen = observed('major', 'not_found')

    expect(grounded(seen, none)).toEqual(seen)
    expect(grounded(judgedDefect('major', 'Save'), none).severity).toBe('major')
    expect(grounded(judgedDefect('major', 'Save', 'regression'), none).severity).toBe('minor')
    expect(grounded(judgedDefect('major', 'Save', 'none'), none).severity).toBe('minor')
  })

  describe('settling', () => {
    const raised = mergeFindings({ look: [judgedDefect('major', 'Save'), judgedDefect('major', 'Cancel')] })
    const [save, cancel] = raised.map(({ id }) => id)

    const upheld = {
      rebuttals: [{ findingId: save ?? '', reason: 'It scrolls' }],
      verdicts: [{ findingId: save ?? '', accepted: true }]
    }

    const quiet = { rebuttals: [], verdicts: [] }
    const standing = (settled: ReturnType<typeof settleRound>) => settled.open.map(({ id, severity }) => [id, severity])

    it('withdraws only the one of two on a page whose rebuttal is upheld', () => {
      const settled = settleRound({ findings: raised, ...upheld })

      expect(settled.withdrawn.map(entry => entry.finding.id)).toEqual([save])
      expect(standing(settled)).toEqual([[cancel, 'major']])
    })

    it('ends when a Look at its Surface no longer raises it, and at no other', () => {
      const looked = (surfaces: readonly string[]) =>
        settleRound({
          findings: raised,
          ...quiet,
          looked: { surfaces, findings: mergeFindings({ look: [judgedDefect('minor', 'Cancel')] }) }
        })

      expect(standing(looked(['web']))).toEqual([[cancel, 'major']])
      expect(
        standing(settleRound({ findings: raised, ...quiet, looked: { surfaces: ['admin'], findings: [] } }))
      ).toEqual([
        [save, 'major'],
        [cancel, 'major']
      ])
    })

    it('stays one finding at its worst severity when a Look raises it without covering its Surface', () => {
      const settled = settleRound({
        findings: raised,
        ...quiet,
        looked: { surfaces: [], findings: mergeFindings({ look: [judgedDefect('minor', 'Cancel')] }) }
      })

      expect(standing(settled)).toEqual([
        [save, 'major'],
        [cancel, 'major']
      ])
    })

    it('stays settled in later rounds after its rebuttal is upheld, unless it is raised as worse', () => {
      const { withdrawn } = settleRound({ findings: raised, ...upheld })
      const settledBefore = withdrawn.map(entry => entry.finding)
      const worse = mergeFindings({ look: [judgedDefect('blocker', 'Save')] })

      expect(standing(settleRound({ findings: raised, ...quiet, settledBefore }))).toEqual([[cancel, 'major']])
      expect(standing(settleRound({ findings: worse, ...quiet, settledBefore }))).toEqual([[save, 'blocker']])
    })
  })
})
