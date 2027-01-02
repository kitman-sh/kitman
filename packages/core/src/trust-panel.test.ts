import { describe, expect, test } from 'vitest'
import type { Run, RunArtifact, RunEvidence, RunShow } from './loop'
import { trustPanel, type TrustPanelInput } from './trust-panel'

const run = (output?: Run['output']): Run => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  loopId: 'build',
  resourceVersion: 1,
  status: 'completed',
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-25T10:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  ...(output === undefined ? undefined : { output }),
  createdAt: '2026-10-25T10:00:00.000Z',
  updatedAt: '2026-10-25T11:00:00.000Z'
})

const check = (
  step: string,
  name: string,
  status: RunEvidence['status'],
  recordedAt: string,
  preExisting = false
): RunEvidence => ({
  id: `${step}-${name}`,
  step,
  name,
  command: `bun run ${name}`,
  status,
  preExisting,
  revision: step === 'verify:1' ? 'a91c3e2aa' : 'c04d7b9cc',
  tree: step,
  durationMs: 1_000,
  outputTail: '',
  recordedAt
})

const passing = [
  check('verify:1', 'test', 'failed', '2026-10-25T10:10:00.000Z'),
  check('verify:2', 'typecheck', 'passed', '2026-10-25T10:40:00.000Z'),
  check('verify:2', 'lint', 'passed', '2026-10-25T10:40:00.000Z'),
  check('verify:2', 'test', 'passed', '2026-10-25T10:40:00.000Z')
]

const review = (id: string, seats: readonly string[]): RunArtifact => ({
  id,
  runId: 'run-1',
  step: 'findings',
  kind: 'review-findings',
  title: 'Review findings',
  text: '1 finding',
  data: { findings: [{ severity: 'minor', file: 'webhook-intake.ts', line: 88, detail: 'Seed the jitter.', seats }] },
  createdAt: '2026-10-25T10:20:00.000Z'
})

const step = (name: string, output: RunShow['steps'][number]['output']): RunShow['steps'][number] => ({
  name,
  status: 'completed',
  startedAt: '2026-10-25T10:00:00.000Z',
  output,
  attempts: [{ id: `${name}-1`, attempt: 1, status: 'completed', output }]
})

const claimed = [
  step('implement', { title: 'Retry webhooks', summary: 'Retries.', claims: ['Retries up to 5 times'] }),
  step('fix:1', { summary: 'Fixed.', claims: ['The budget survives a restart'], rebuttals: [] })
]

const built = (unsettled: readonly string[]) => run({ settled: unsettled.length === 0, unsettled, rounds: 2 })

const input = (fields: Partial<TrustPanelInput['shown']>, rest: Partial<TrustPanelInput> = {}): TrustPanelInput => ({
  shown: { run: built([]), steps: claimed, evidence: passing, findings: [], ...fields },
  acceptanceCriteria: ['Retry with backoff', 'A delivery that gives up is visible on the Task', 'Keep the API'],
  changeRequest: { provider: 'gitlab', providerMetadata: { checkState: 'success' } },
  ...rest
})

const reviewed = [review('review-1', ['correctness']), review('review-2', ['correctness', 'standards'])]

describe('trustPanel', () => {
  test('verifies a Run whose every check passed and whose review met every criterion, with claims kept apart', () => {
    const panel = trustPanel(input({ findings: reviewed }))

    expect(panel.state).toBe('verified')
    expect(panel.gaps).toEqual([])
    expect(panel.rows.map(row => [row.kind, row.status])).toEqual([
      ['checks', 'verified'],
      ['criteria', 'verified'],
      ['review', 'verified'],
      ['forge', 'verified'],
      ['claims', 'claims']
    ])
    expect(panel.rows[0]).toMatchObject({ detail: '3 passed at c04d7b9', source: 'verify:2' })
    expect(panel.rows[1]).toMatchObject({ detail: '3 of 3 met' })
    expect(panel.rows[2]).toMatchObject({
      detail: '2 rounds · 2 findings · none open',
      source: 'correctness, standards'
    })
    expect(panel.rows[4]).toMatchObject({ detail: '2 claims, not evidence', source: 'implement, fix:1' })
  })

  test('counts what a review found in the Task’s out-of-scope cases apart, with the seats that raised it', () => {
    const outOfScopeFindings = [
      { severity: 'major', file: 'saml.ts', line: 3, detail: 'Skips it.', seats: ['quality'] }
    ]

    const panel = trustPanel(
      input({
        findings: ['review-1', 'review-2'].map(id => ({
          ...review(id, []),
          data: { findings: [], outOfScopeFindings }
        }))
      })
    )

    expect(panel.rows.find(row => row.kind === 'review')).toMatchObject({
      status: 'verified',
      detail: '2 rounds · 0 findings · 1 out of scope · none open',
      source: 'quality'
    })
  })

  test('counts a marked finding in code approved before as out of scope, at its own severity', () => {
    const approvedFindings = [
      { severity: 'major', file: 'saml.ts', line: 3, detail: 'Skips it.', seats: ['quality'], item: 'SAML' },
      { severity: 'minor', file: 'old.ts', line: 1, detail: 'Names it badly.', seats: ['quality'] }
    ]

    const panel = trustPanel(
      input({ findings: [{ ...review('review-1', []), data: { findings: [], approvedFindings } }] })
    )

    expect(panel.rows.find(row => row.kind === 'review')).toMatchObject({
      detail: '1 round · 0 findings · 1 out of scope · none open'
    })

    const inTwoCases = [approvedFindings[0], { ...approvedFindings[0], seats: ['correctness'], item: 'Offline' }]

    const twice = trustPanel(
      input({ findings: [{ ...review('review-1', []), data: { findings: [], approvedFindings: inTwoCases } }] })
    )

    expect(twice.rows.find(row => row.kind === 'review')).toMatchObject({
      detail: '1 round · 0 findings · 2 out of scope · none open',
      source: 'quality, correctness'
    })
  })

  test('counts a scope gap only against the criterion it names in full', () => {
    const panel = trustPanel(
      input(
        { run: built(['Unresolved blocker at scope: Export CSV offline: not done.']), findings: reviewed },
        { acceptanceCriteria: ['Export CSV', 'Export CSV offline'] }
      )
    )

    expect(panel.rows.find(row => row.kind === 'criteria')).toMatchObject({ detail: '1 of 2 met, 1 open' })
  })

  test('counts a criterion Build lists as not met once, and a gap Review words its own way as another part', () => {
    const panel = trustPanel(
      input(
        {
          run: built([
            'Unresolved blocker at scope: Export CSV (no exporter): not done.',
            'Criterion not met: Export CSV (no exporter)'
          ]),
          findings: reviewed
        },
        { acceptanceCriteria: ['Export CSV', 'Print totals'] }
      )
    )

    expect(panel.rows.find(row => row.kind === 'criteria')).toMatchObject({
      detail: '1 of 2 met, 1 open, 1 other part open'
    })
  })

  test('counts a Promise gap as another part, not against a criterion', () => {
    const panel = trustPanel(
      input(
        {
          run: run({
            settled: false,
            unsettled: ['Unresolved blocker at scope: The Promise: not done.'],
            scope: { met: false, unmet: ['The Promise'] }
          }),
          findings: reviewed
        },
        { acceptanceCriteria: ['Export CSV', 'Print totals'] }
      )
    )

    expect(panel.rows.find(row => row.kind === 'criteria')).toMatchObject({
      status: 'partial',
      detail: '2 of 2 met, 1 other part open'
    })
    expect(panel.gaps).toEqual(['Unresolved blocker at scope: The Promise: not done.'])
  })

  test('names a criterion by the id of the gap, not by the prose of a rebuttal', () => {
    const panel = trustPanel(
      input(
        {
          run: built([
            'Dispute stands on scope: Export CSV: not done (rebutted: scope: Export CSV offline: is a different one)',
            'Unresolved blocker at scope: Export CSV offline: not done.'
          ]),
          findings: reviewed
        },
        { acceptanceCriteria: ['Export CSV', 'Export CSV offline'] }
      )
    )

    expect(panel.rows.find(row => row.kind === 'criteria')).toMatchObject({ detail: '0 of 2 met, 2 open' })
  })

  test('counts a criterion the implementer called met as Review judged it by name', () => {
    const criteriaRowOf = (output: Run['output']) =>
      trustPanel(
        input({ run: run(output), findings: reviewed }, { acceptanceCriteria: ['Export CSV offline'] })
      ).rows.find(row => row.kind === 'criteria')

    expect(
      criteriaRowOf({
        settled: true,
        unsettled: [],
        scope: {
          met: true,
          unmet: [],
          outOfScope: [{ part: 'Export CSV offline', item: 'SAML' }],
          criteria: [{ criterion: 'Export CSV offline', status: 'out_of_scope', item: 'SAML' }]
        }
      })
    ).toMatchObject({ status: 'partial', detail: '0 of 1 met, 1 out of scope' })

    expect(
      criteriaRowOf({
        settled: false,
        unsettled: [],
        scope: {
          met: false,
          unmet: ['Export CSV offline'],
          criteria: [{ criterion: 'Export CSV offline', status: 'open' }]
        }
      })
    ).toMatchObject({ status: 'partial', detail: '0 of 1 met, 1 open' })
  })

  test('counts one excluded finding once, whichever of a review’s lists repeats it', () => {
    const excluded = {
      severity: 'major',
      file: 'saml.ts',
      line: 3,
      detail: 'Skips it.',
      seats: ['quality'],
      item: 'SAML'
    }

    const panel = trustPanel(
      input({
        findings: [
          { ...review('review-1', []), data: { findings: [], outOfScopeFindings: [excluded] } },
          { ...review('review-2', []), data: { findings: [], approvedFindings: [excluded] } }
        ]
      })
    )

    expect(panel.rows.find(row => row.kind === 'review')).toMatchObject({
      detail: '2 rounds · 0 findings · 1 out of scope · none open'
    })
  })

  test('counts each excluded finding on a Surface once, apart from another in the same words', () => {
    const excluded = (id: string) => ({
      id,
      severity: 'major',
      subject: { kind: 'surface', surface: 'web' },
      detail: 'Is clipped.',
      seats: ['look'],
      item: 'SAML'
    })

    const outOfScopeFindings = [excluded('surface:web/a/*/not_found'), excluded('surface:web/b/*/not_found')]

    const panel = trustPanel(
      input({
        findings: ['review-1', 'review-2'].map(id => ({
          ...review(id, []),
          data: { findings: [], outOfScopeFindings }
        }))
      })
    )

    expect(panel.rows.find(row => row.kind === 'review')).toMatchObject({
      detail: '2 rounds · 0 findings · 2 out of scope · none open'
    })
  })

  test('counts the criteria Review judged out of scope as reported, never as met', () => {
    const criteriaOf = (output: Run['output']) =>
      trustPanel(input({ run: run(output), findings: reviewed })).rows.find(row => row.kind === 'criteria')

    const waived = { met: true, unmet: [], outOfScope: [{ part: 'The Promise', item: 'SAML' }] }
    const apart = (criterion: string) => ({ criterion, status: 'out_of_scope', item: 'SAML' })

    const judged = (criteria: readonly { readonly [field: string]: string }[]) => ({
      ...waived,
      criteria: [...criteria]
    })

    expect(
      criteriaOf({
        settled: true,
        unsettled: [],
        scope: judged([
          apart('Retry with backoff'),
          apart('Retry with backoff'),
          { criterion: 'Log it', status: 'met' }
        ])
      })
    ).toMatchObject({ status: 'partial', detail: '2 of 3 met, 1 out of scope, 1 other part out of scope' })

    expect(
      criteriaOf({
        settled: false,
        unsettled: ['Unresolved blocker at scope: Keep the API: not done.'],
        scope: judged([
          apart('Retry with backoff'),
          apart('A delivery that gives up is visible on the Task'),
          { criterion: 'Keep the API', status: 'open' }
        ])
      })
    ).toMatchObject({ status: 'partial', detail: '0 of 3 met, 1 open, 2 out of scope, 1 other part out of scope' })

    // A criterion the implementer called met but Review reported apart, or one an answer put out of scope, is not met.
    expect(
      criteriaOf({
        settled: true,
        unsettled: [],
        scope: {
          met: true,
          unmet: [],
          reported: ['Keep the API'],
          outOfScope: [{ part: 'Retry with backoff', item: 'SAML' }]
        }
      })
    ).toMatchObject({ status: 'partial', detail: '1 of 3 met, 2 out of scope' })

    // One left unjudged, which Build lists as not met, is open.
    expect(
      criteriaOf({ settled: false, unsettled: ['Criterion not met: Keep the API (no client yet)'], scope: waived })
    ).toMatchObject({ status: 'partial', detail: '2 of 3 met, 1 open, 1 other part out of scope' })

    // A waived Promise or description part is another part, and an implementer's own mark is no judgement.
    expect(
      criteriaOf({
        settled: true,
        unsettled: [],
        scope: waived,
        criteria: [{ criterion: 'Retry with backoff', status: 'not_met', detail: 'SAML', outOfScope: 1 }]
      })
    ).toMatchObject({ status: 'partial', detail: '3 of 3 met, 1 other part out of scope' })
  })

  test('counts the criteria from what the Output records, never from the words of a gap', () => {
    const criteriaRowOf = (output: Run['output'], acceptanceCriteria: readonly string[]) =>
      trustPanel(input({ run: run(output), findings: reviewed }, { acceptanceCriteria })).rows.find(
        row => row.kind === 'criteria'
      )

    expect(
      criteriaRowOf(
        {
          settled: false,
          unsettled: [
            'Dispute stands on scope: Export CSV: offline: not done (rebutted: scope: Export CSV offline: is another)',
            'Unresolved blocker at scope: Export CSV offline: not done.'
          ],
          scope: { met: false, unmet: ['Export CSV', 'Export CSV offline'] }
        },
        ['Export CSV', 'Export CSV offline']
      )
    ).toMatchObject({ detail: '0 of 2 met, 2 open' })

    // A gap Review words its own way and a criterion Build lists are two parts unless they are one identity.
    expect(
      criteriaRowOf(
        {
          settled: false,
          unsettled: [
            'Unresolved blocker at scope: Exports are fast: not done.',
            'Criterion not met: Print totals (no sum)'
          ],
          scope: { met: false, unmet: ['Exports are fast'] },
          criteria: [{ criterion: 'Print totals', status: 'not_met', detail: 'no sum' }]
        },
        ['Export CSV', 'Print totals']
      )
    ).toMatchObject({ detail: '1 of 2 met, 1 open, 1 other part open' })

    // A part Review excluded in its own words is never verified.
    expect(
      criteriaRowOf(
        {
          settled: true,
          unsettled: [],
          scope: { met: true, unmet: [], outOfScope: [{ part: 'Offline export is unavailable', item: 'SAML' }] }
        },
        ['Export CSV offline']
      )
    ).toMatchObject({ status: 'partial', detail: '1 of 1 met, 1 other part out of scope' })
  })

  test('reads a gap as about scope by its finding id, not by its detail', () => {
    const gap = 'Unresolved major at src/a.ts:5: Wrong scope: project'

    const panel = trustPanel(input({ run: built([gap]), findings: reviewed }))

    expect(panel.rows.find(row => row.kind === 'criteria')).toMatchObject({ status: 'verified', detail: '3 of 3 met' })
    expect(panel.rows.find(row => row.kind === 'review')).toMatchObject({
      status: 'partial',
      detail: '2 rounds · 2 findings · 1 open'
    })
  })

  test('counts one excluded problem once, however each round words its rule and checked cases', () => {
    const excluded = {
      severity: 'major',
      file: 'saml.ts',
      line: 3,
      seats: ['quality'],
      item: 'SAML',
      problem: 'Skips it.'
    }

    const panel = trustPanel(
      input({
        findings: [
          {
            ...review('review-1', []),
            data: { findings: [], outOfScopeFindings: [{ ...excluded, detail: '[Verify assertions] Skips it.' }] }
          },
          {
            ...review('review-2', []),
            data: {
              findings: [],
              approvedFindings: [{ ...excluded, detail: 'Skips it. Checked and fine: the issuer.' }]
            }
          }
        ]
      })
    )

    expect(panel.rows.find(row => row.kind === 'review')).toMatchObject({
      detail: '2 rounds · 0 findings · 1 out of scope · none open'
    })
  })

  test('an open acceptance criterion makes the panel partial and lists it first, as a gap', () => {
    const gap = 'Unresolved blocker at scope: A delivery that gives up is visible on the Task: not done.'

    const panel = trustPanel(input({ run: built([gap]), findings: reviewed }))

    expect(panel.state).toBe('partial')
    expect(panel.gaps).toEqual([gap])
    expect(panel.rows[0]).toMatchObject({
      kind: 'criteria',
      status: 'partial',
      word: 'Partly met',
      detail: '2 of 3 met, 1 open'
    })
  })

  test('a failing check fails the panel and comes first, naming the verify Step it came from', () => {
    const failing = [
      ...passing.slice(0, 3),
      check('verify:2', 'test', 'failed', '2026-10-25T10:40:00.000Z'),
      check('verify:2', 'audit', 'failed', '2026-10-25T10:40:00.000Z', true)
    ]

    const panel = trustPanel(input({ evidence: failing, findings: reviewed }))

    expect(panel.state).toBe('failed')
    expect(panel.rows[0]).toMatchObject({
      kind: 'checks',
      status: 'failed',
      word: 'Failing',
      detail: 'test failed at c04d7b9',
      source: 'verify:2'
    })
  })

  test('checks that passed with tests verify never ran are partial, counting those tests', () => {
    const skipping = [
      ...passing.slice(0, 3),
      {
        ...check('verify:2', 'test', 'passed', '2026-10-25T10:40:00.000Z'),
        newNotRun: ['docker.test.ts > starts a container'],
        skippedSinceBaseline: ['socket.test.ts > decodes the path']
      }
    ]

    const panel = trustPanel(input({ evidence: skipping, findings: reviewed }))

    expect(panel.state).toBe('partial')
    expect(panel.rows[0]).toMatchObject({
      kind: 'checks',
      status: 'partial',
      detail: '3 passed at c04d7b9, 2 tests never ran'
    })
  })

  test('claims without a verify Step stay claims, and nothing is marked verified', () => {
    const panel = trustPanel(
      input(
        { run: run(), evidence: [], findings: [] },
        { acceptanceCriteria: ['Retry with backoff'], changeRequest: undefined }
      )
    )

    expect(panel.state).toBe('partial')
    expect(panel.rows.some(row => row.status === 'verified')).toBe(false)
    expect(panel.rows.at(-1)).toMatchObject({ kind: 'claims', word: 'Claims', detail: '2 claims, not evidence' })
    expect(panel.rows.find(row => row.kind === 'checks')).toMatchObject({
      status: 'unproved',
      detail: 'No verify Step ran'
    })
  })
})
