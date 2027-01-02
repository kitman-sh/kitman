import { checkedOutSurface } from '@kitman/core'
import { testLoop, type TestLoopScript } from '@kitman-sh/sdk/loop'
import { describe, expect } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import {
  absent,
  base,
  built,
  encodeReview,
  first,
  fixed,
  head,
  looks,
  named,
  oneRound,
  outputOf,
  overflowing,
  passing,
  present,
  reviewed,
  secondHead,
  shooting,
  synced,
  test
} from './look.test-support'
import reviewLoop from './review'

describe("Look in Build's rally", () => {
  test('looks at nothing for a change outside every Surface, and at the pinned base and head for one inside', () =>
    Effect.gen(function* () {
      const outside = yield* built({ changed: ['packages/db/schema.ts'] })

      expect(looks(outside.run.steps.map(({ name }) => name))).toEqual([])
      expect(outside.run.captureLaunches).toEqual([])
      expect(outputOf(outside.run).look).toBeUndefined()
      expect(outside.body).not.toContain('## Look')

      const { run } = yield* built()

      expect(
        run.captureLaunches.map(({ step, surface, baseline }) => [
          step,
          checkedOutSurface(surface).commit,
          baseline !== undefined
        ])
      ).toEqual([
        [`${first}/head`, head, false],
        [`${first}/base`, base, true]
      ])
      expect(run.agentLaunches.filter(({ step }) => step.includes('surfaceLooked')).map(({ step }) => step)).toEqual([
        `${first}/targets`,
        `${first}/judge`
      ])
      expect(run.agentLaunches.find(({ step }) => step === `${first}/judge`)?.surfaces).toMatchObject([
        { name: 'web', commit: head }
      ])
      expect(run.surfacesLaunches.filter(({ kind }) => kind === 'describe')).toHaveLength(1)
    }))

  test('keeps to the commits a round pinned when the branch and the target move before it selects', () =>
    Effect.gen(function* () {
      let branch = head
      let target = base

      const { run } = yield* built({
        changed: [],
        more: {
          changedFiles: (from, to) => {
            branch = secondHead
            target = 'e'.repeat(40)

            return from === base && to === head ? ['apps/web/settings.vue'] : ['apps/web/pushed-later.vue']
          }
        }
      })

      expect([branch, target]).toEqual([secondHead, 'e'.repeat(40)])
      expect(run.surfacesLaunches.filter(({ kind }) => kind === 'changed')).toMatchObject([{ from: base, to: head }])
      expect(run.captureLaunches.map(({ surface }) => checkedOutSurface(surface).commit)).toEqual([head, base])

      for (const { prompt } of run.agentLaunches.filter(({ step }) => step.includes('surfaceLooked'))) {
        expect(prompt).toContain(`git diff ${base} ${head}`)
        expect(prompt).not.toContain(secondHead)
      }
    }))

  test('captures nothing when the looker names no target, and says why in the ChangeRequest', () =>
    Effect.gen(function* () {
      const { run, look, body } = yield* oneRound({ named: { targets: [], reason: 'It only edits a lint rule.' } })

      expect(look).toEqual({
        surface: 'web',
        commit: head,
        outcome: 'no-targets',
        reason: 'It only edits a lint rule.',
        pairs: [],
        findings: []
      })
      expect(run.captureLaunches).toEqual([])
      expect(body).toContain('It only edits a lint rule.')
    }))

  test('says a Surface with no capture hook was not looked at', () =>
    Effect.gen(function* () {
      const { run, look, body } = yield* oneRound({ declared: { hasCapture: false } })

      expect(look).toMatchObject({ outcome: 'no-capture', pairs: [], findings: [] })
      expect(run.captureLaunches).toEqual([])
      expect(body).toContain('It declares no capture hook')
    }))

  test('finds nothing where the capture tool supports no variant, and names them', () =>
    Effect.gen(function* () {
      const { look, body, output } = yield* oneRound({ head: shooting({ settings: 'unsupported' }) })

      expect(look).toMatchObject({ outcome: 'unsupported', findings: [] })
      expect(look.pairs.map(({ cause }) => cause)).toEqual(['unsupported', 'unsupported'])
      expect(body).toContain('supports none of the requested variants: desktop, phone-dark')
      expect(output.settled).toBe(true)
    }))

  test('raises one major when every capture failed or was refused, even where a target expected absence', () =>
    Effect.gen(function* () {
      const { look, raised } = yield* oneRound({
        named: named(present('settings'), absent('old', 'apps/web/old.vue')),
        head: shooting({
          settings: { desktop: 'tool_failed', 'phone-dark': 'upload_refused' },
          old: { desktop: 'unsupported', 'phone-dark': 'tool_failed' }
        }),
        atBase: shooting({ old: 'not_found' }),
        more: { deletedFiles: () => ['apps/web/old.vue'] }
      })

      expect(look.outcome).toBe('capture-failed')
      expect(raised).toEqual([['surface:web/*/*/capture_failed', 'major']])
      expect(look.findings[0]?.basis).toMatchObject({ kind: 'observed', cause: 'tool_failed, upload_refused' })
    }))

  test('records an unsupported variant with no finding, and judges the others', () =>
    Effect.gen(function* () {
      const { run, look } = yield* oneRound({ head: shooting({ settings: { 'phone-dark': 'unsupported' } }) })

      expect(look).toMatchObject({ outcome: 'looked', findings: [] })
      expect(look.pairs).toMatchObject([
        { variant: 'desktop', after: expect.any(String) },
        { variant: 'phone-dark', cause: 'unsupported' }
      ])

      const prompt = run.agentLaunches.find(({ step }) => step === `${first}/judge`)?.prompt

      expect(prompt).toContain('variant desktop')
      expect(prompt).not.toContain('variant phone-dark')
    }))

  test('expects a page to be gone once deleting its file is shown to remove it', () =>
    Effect.gen(function* () {
      const { run, look, output } = yield* oneRound({
        named: named(absent('old', 'apps/web/old.vue')),
        head: shooting({ old: 'not_found' }),
        atBase: ({ baseline, ...call }) =>
          shooting({ old: baseline?.remove.includes('apps/web/old.vue') === true ? 'not_found' : 'captured' })(call),
        more: { deletedFiles: () => ['apps/web/old.vue'] }
      })

      expect(look).toMatchObject({ outcome: 'looked', findings: [] })
      expect(look.absenceUnproven).toBeUndefined()
      expect(look.pairs).toMatchObject([
        { variant: 'desktop', before: expect.any(String), cause: 'expected_absent' },
        { variant: 'phone-dark', before: expect.any(String), cause: 'expected_absent' }
      ])
      expect(run.captureLaunches[0]).toMatchObject({
        step: `${first}/probe:1`,
        surface: { commit: base },
        baseline: { remove: ['apps/web/old.vue'] }
      })
      expect(output.settled).toBe(true)
    }))

  test('takes a page as present when deleting the file named does not remove it', () =>
    Effect.gen(function* () {
      const { look, raised, body } = yield* oneRound({
        named: named(absent('settings', 'apps/web/unrelated.ts')),
        head: shooting({ settings: 'not_found' }),
        more: { deletedFiles: () => ['apps/web/unrelated.ts'] }
      })

      expect(raised).toEqual([
        ['surface:web/settings/desktop/not_found', 'major'],
        ['surface:web/settings/phone-dark/not_found', 'major']
      ])
      expect(look.absenceUnproven).toEqual([
        { target: 'settings', removedFile: 'apps/web/unrelated.ts', causes: ['captured'] }
      ])
      expect(body).toContain('absence_unproven')
    }))

  test('probes no file the change does not delete, and takes no base that is not up as proof', () =>
    Effect.gen(function* () {
      const kept = yield* oneRound({ named: named(absent('settings', 'apps/web/kept.vue')) })

      expect(kept.look.absenceUnproven?.[0]?.causes).toEqual(['not_deleted'])
      expect(kept.run.captureLaunches.map(({ step }) => step)).toEqual([`${first}/head`, `${first}/base`])

      const undeclared = yield* oneRound({
        named: named(absent('settings', 'apps/web/old.vue')),
        head: shooting({ settings: 'not_found' }),
        atBase: 'not_declared',
        more: { deletedFiles: () => ['apps/web/old.vue'] }
      })

      expect(undeclared.look.absenceUnproven?.[0]?.causes).toEqual(['not_up'])
      expect(undeclared.raised).toHaveLength(2)
    }))

  test('raises a major for a page that still shows though the file that shows it is gone', () =>
    Effect.gen(function* () {
      const { raised } = yield* oneRound({
        named: named(absent('old', 'apps/web/old.vue')),
        declared: { variants: [] },
        atBase: shooting({ old: 'not_found' }),
        more: { deletedFiles: () => ['apps/web/old.vue'] }
      })

      expect(raised).toEqual([['surface:web/old/default/should_be_absent', 'major']])
    }))

  test('raises a tool failure on its target alone, and a refused upload as a minor, and judges the rest', () =>
    Effect.gen(function* () {
      const { run, raised } = yield* oneRound({
        named: named(present('settings'), present('inbox'), present('runs')),
        declared: { variants: ['desktop'] },
        head: shooting({ inbox: 'tool_failed', runs: 'upload_refused' })
      })

      expect(raised).toEqual([
        ['surface:web/inbox/desktop/tool_failed', 'major'],
        ['surface:web/runs/desktop/upload_refused', 'minor']
      ])

      const prompt = run.agentLaunches.find(({ step }) => step === `${first}/judge`)?.prompt

      expect(prompt).toContain('target settings')
      expect(prompt).not.toContain('target inbox')
      expect(prompt).not.toContain('target runs')
    }))

  test('decides by the cause of a missing capture, whatever its message says', () =>
    Effect.gen(function* () {
      const ending = (cause: 'tool_failed' | 'not_found') =>
        oneRound({
          named: named(present('settings'), present('inbox')),
          declared: { variants: ['desktop'] },
          head: call => ({
            ...shooting({ inbox: cause })(call),
            problems: [{ target: 'inbox', kind: cause, message: 'timed out waiting for the page' }]
          })
        })

      expect((yield* ending('tool_failed')).raised).toEqual([['surface:web/inbox/desktop/tool_failed', 'major']])
      expect((yield* ending('not_found')).raised).toEqual([['surface:web/inbox/desktop/not_found', 'major']])
    }))

  test('settles only the finding whose rebuttal Review accepts, and keeps the other at its severity', () =>
    Effect.gen(function* () {
      const failed = 'surface:web/settings/phone-dark/tool_failed'
      const missing = 'surface:web/settings/desktop/not_found'
      const rebuttals = [{ findingId: failed, reason: 'The tool has no dark phone' }]

      const given = (children: NonNullable<TestLoopScript['children']>) => ({
        head: shooting({ settings: { desktop: 'not_found', 'phone-dark': 'tool_failed' } }),
        more: {
          input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 2 },
          outputs: { 'rallied/fixed/fix': fixed(rebuttals) },
          children
        }
      })

      const asked = (yield* built(given({}))).run.childLaunches.find(
        ({ step }) => step === 'rallied/reviewed#2/review'
      )?.input

      const review = yield* testLoop(reviewLoop, {
        input: asked ?? null,
        outputs: {
          'seated[code-review]/review': {
            summary: 'Checked the fix.',
            findings: [],
            scope: { met: true, unmet: [] },
            verdicts: [{ findingId: failed, accepted: true }]
          }
        }
      })

      if (Exit.isFailure(review.result)) throw new Error(JSON.stringify(review.result.cause))

      expect(asked).toMatchObject({
        earlier: [
          { id: missing, severity: 'major' },
          { id: failed, severity: 'major' }
        ]
      })

      const { run } = yield* built(given({ 'rallied/reviewed#2/review': yield* encodeReview(review.result.value) }))

      expect(outputOf(run)).toMatchObject({ settled: false, rounds: 2 })
      expect(outputOf(run).findings?.map(({ id, severity }) => [id, severity])).toEqual([[missing, 'major']])
    }))

  test('has a blocker fixed in the next round, and judges a target the base lacks against the guide', () =>
    Effect.gen(function* () {
      const { run } = yield* built({
        judged: [overflowing('blocker')],
        atBase: shooting({ settings: 'not_found' })
      })

      const output = outputOf(run)
      const fix = run.agentLaunches.find(({ step }) => step === 'rallied/fixed/fix')?.prompt
      const judge = run.agentLaunches.find(({ step }) => step === `${first}/judge`)?.prompt

      expect(judge).toContain('no `before`')
      expect(judge).toContain('Every page has one title.')
      expect(fix).toContain('surface:web/settings/desktop/judged/overflow/heading/Settings')
      expect(fix).toContain('run_file')
      expect(output).toMatchObject({ settled: true, rounds: 2 })
      expect(output.look?.[0]).toMatchObject({ outcome: 'looked', findings: [] })
      expect(output.look?.[0]?.pairs[0]).toMatchObject({ after: expect.any(String), cause: 'not_found' })
      expect(run.captureLaunches.map(({ surface }) => checkedOutSurface(surface).commit)).toEqual([
        head,
        base,
        secondHead,
        base
      ])
    }))

  test('keeps a blocker open while a later Look cannot see it', () =>
    Effect.gen(function* () {
      let captures = 0

      const { run } = yield* built({
        judged: [overflowing('blocker')],
        declared: { variants: ['desktop'] },
        named: named(present('settings'), present('inbox')),
        head: call => shooting({ settings: ++captures === 1 ? 'captured' : 'upload_refused' })(call),
        more: { input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 2 } }
      })

      expect(outputOf(run).settled).toBe(false)
      expect(outputOf(run).findings?.map(({ severity }) => severity)).toEqual(['blocker', 'minor'])
    }))

  test('keeps a tool_failed major open when a later Look returns upload_refused or unsupported', () =>
    Effect.gen(function* () {
      let refusedCalls = 0

      const refused = yield* built({
        declared: { variants: ['desktop'] },
        named: named(present('settings'), present('inbox')),
        head: call => shooting({ settings: ++refusedCalls === 1 ? 'tool_failed' : 'upload_refused' })(call),
        more: { input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 2 } }
      })

      expect(outputOf(refused.run).settled).toBe(false)
      expect(outputOf(refused.run).findings?.map(({ id, severity }) => [id, severity])).toEqual([
        ['surface:web/settings/desktop/tool_failed', 'major'],
        ['surface:web/settings/desktop/upload_refused', 'minor']
      ])

      let unsupportedCalls = 0

      const unsupported = yield* built({
        declared: { variants: ['desktop'] },
        named: named(present('settings'), present('inbox')),
        head: call =>
          ++unsupportedCalls === 1
            ? shooting({ settings: 'tool_failed' })(call)
            : shooting({ settings: 'unsupported', inbox: 'unsupported' })(call),
        more: { input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 2 } }
      })

      expect(outputOf(unsupported.run).settled).toBe(false)
      expect(outputOf(unsupported.run).findings?.map(({ id, severity }) => [id, severity])).toEqual([
        ['surface:web/settings/desktop/tool_failed', 'major']
      ])
    }))

  test('keeps not_up and capture_failed majors open when a later Look is unsupported, and collapses newlines in not_up detail', () =>
    Effect.gen(function* () {
      const multiline = yield* oneRound({
        more: { broughtUp: { web: { stage: 'ready', problem: 'line one\nline two\r\n  line three' } } }
      })

      expect(multiline.raised).toEqual([['surface:web/*/*/not_up', 'major']])
      expect(multiline.look.findings[0]?.detail).toContain('line one line two line three')
      expect(multiline.look.findings[0]?.detail).not.toContain('\n')

      const notUp = yield* built({
        declared: { variants: ['desktop'] },
        head: shooting({ settings: 'unsupported' }),
        more: {
          input: {
            words: 'Change the settings page',
            outcome: 'feature',
            land: false,
            maxRounds: 1,
            earlier: multiline.look.findings
          }
        }
      })

      expect(outputOf(notUp.run).settled).toBe(false)
      expect(outputOf(notUp.run).findings?.map(({ id, severity }) => [id, severity])).toEqual([
        ['surface:web/*/*/not_up', 'major']
      ])

      let failedCalls = 0

      const failed = yield* built({
        declared: { variants: ['desktop'] },
        head: call => shooting({ settings: ++failedCalls === 1 ? 'tool_failed' : 'unsupported' })(call),
        more: { input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 2 } }
      })

      expect(outputOf(failed.run).settled).toBe(false)
      expect(outputOf(failed.run).findings?.map(({ id, severity }) => [id, severity])).toEqual([
        ['surface:web/*/*/capture_failed', 'major']
      ])
    }))

  test('takes taste as a minor, however severe the looker calls it', () =>
    Effect.gen(function* () {
      const { look, output } = yield* oneRound({ judged: [{ ...overflowing('major'), kind: 'guide_rule' }] })

      expect(look.findings.map(({ severity }) => severity)).toEqual(['minor'])
      expect(output.settled).toBe(true)
    }))

  test('gives the looker the page errors the capture tool saw', () =>
    Effect.gen(function* () {
      const { run } = yield* oneRound({
        head: call => ({
          ...shooting({})(call),
          problems: [{ target: 'settings', kind: 'page_error', message: 'x is undefined' }]
        })
      })

      expect(run.agentLaunches.find(({ step }) => step === `${first}/judge`)?.prompt).toContain('x is undefined')
    }))

  test('lists each pair by its Run Files and cause in the Output, and links them from the ChangeRequest', () =>
    Effect.gen(function* () {
      const { run, look, body } = yield* oneRound({ head: shooting({ settings: { 'phone-dark': 'unsupported' } }) })
      const kept = new Set(run.capturedFiles.map(({ id }) => id))
      const [desktop, phone] = look.pairs

      expect(look.pairs).toHaveLength(2)
      expect(phone).toMatchObject({ target: 'settings', variant: 'phone-dark', cause: 'unsupported' })

      const ids = [desktop?.before, desktop?.after, phone?.before]

      for (const id of ids) {
        expect(kept.has(id ?? '')).toBe(true)
        expect(body).toContain(`](run-file:${encodeURIComponent(id ?? '')})`)
      }

      expect(new Set(ids).size).toBe(3)
    }))

  test('reuses the previous round pairs without bringing up or capturing when a fix touches no Surface path', () =>
    Effect.gen(function* () {
      const thirdHead = 'f'.repeat(40)

      const codeBlocker = (line: number) => ({
        id: `packages/db/schema.ts:${line}`,
        severity: 'blocker' as const,
        file: 'packages/db/schema.ts',
        line,
        detail: `Check line ${line}`,
        seats: ['correctness']
      })

      const changedFiles = (from: string, to: string) => {
        if (from === base) return ['apps/web/settings.vue']

        if (from === head && to === secondHead) return ['packages/db/schema.ts']

        return ['packages/db/index.ts']
      }

      const { run } = yield* built({
        more: {
          input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 3 },
          changedFiles,
          outputs: {
            'rallied/reviewed#3/sync': synced,
            'rallied/fixed#2/fix': fixed()
          },
          verifications: {
            'rallied/reviewed/verify': passing(head),
            'rallied/reviewed#2/verify': passing(secondHead),
            'rallied/reviewed#3/verify': passing(thirdHead)
          },
          children: {
            'rallied/reviewed/review': {
              summary: 'Reviewed.',
              findings: [codeBlocker(1)],
              dropped: [],
              followUps: [],
              verdicts: [],
              blocking: true,
              artifactId: 'findings',
              scope: { met: true, unmet: [] }
            },
            'rallied/reviewed#2/review': {
              summary: 'Reviewed.',
              findings: [codeBlocker(2)],
              dropped: [],
              followUps: [],
              verdicts: [],
              blocking: true,
              artifactId: 'findings',
              scope: { met: true, unmet: [] }
            },
            'rallied/reviewed#3/review': {
              summary: 'Reviewed.',
              findings: [],
              dropped: [],
              followUps: [],
              verdicts: [],
              blocking: false,
              artifactId: 'findings',
              scope: { met: true, unmet: [] }
            }
          }
        }
      })

      const output = outputOf(run)

      expect(run.surfacesLaunches.filter(({ kind }) => kind === 'changed')).toMatchObject([
        { step: 'rallied/reviewed/changed-surfaces', from: base, to: head, surfaces: [{ name: 'web' }] },
        {
          step: `rallied/reviewed#2/surfacesChanged[${head}]/changed-surfaces`,
          from: head,
          to: secondHead,
          surfaces: [{ name: 'web' }]
        },
        {
          step: `rallied/reviewed#3/surfacesChanged[${head}]/changed-surfaces`,
          from: head,
          to: thirdHead,
          surfaces: [{ name: 'web' }]
        }
      ])
      expect(run.captureLaunches.map(({ step, surface }) => [step, checkedOutSurface(surface).commit])).toEqual([
        [`${first}/head`, head],
        [`${first}/base`, base]
      ])
      expect(run.agentLaunches.filter(({ step }) => step.includes('surfaceLooked')).map(({ step }) => step)).toEqual([
        `${first}/targets`,
        `${first}/judge`
      ])
      expect(run.agentLaunches.filter(({ step }) => step.includes('surfaceRebuttalsJudged'))).toEqual([])
      expect(looks(run.steps.map(({ name }) => name))).toEqual([
        `${first}/targets`,
        `${first}/head`,
        `${first}/base`,
        `${first}/judge`
      ])
      expect(output).toMatchObject({ settled: true, rounds: 3 })
      expect(output.look?.[0]).toMatchObject({
        surface: 'web',
        commit: head,
        outcome: 'looked',
        pairs: [
          { target: 'settings', variant: 'desktop', before: expect.any(String), after: expect.any(String) },
          { target: 'settings', variant: 'phone-dark', before: expect.any(String), after: expect.any(String) }
        ]
      })
      expect(output.look?.[0]?.pairs.map(({ before, after }) => [before, after])).toEqual(
        run.capturedFiles.reduce<Array<[string | undefined, string | undefined]>>((acc, file, index, all) => {
          if (index < 2) acc.push([all[index + 2]?.id, file.id])

          return acc
        }, [])
      )
    }))

  test('has the looker judge a rebuttal over reused pairs on a non-web fix, settling or keeping the finding', () =>
    Effect.gen(function* () {
      const findingId = 'surface:web/settings/desktop/judged/overflow/heading/Settings'
      const rebuttalStep = 'rallied/reviewed#2/surfaceRebuttalsJudged[web]/rebuttals'

      const runWith = (accepted: boolean, reviewVerdicts: readonly { findingId: string; accepted: boolean }[] = []) =>
        built({
          judged: [overflowing('major')],
          more: {
            input: { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 2 },
            changedFiles: (from, to) =>
              from === head && to === secondHead ? ['packages/db/schema.ts'] : ['apps/web/settings.vue'],
            outputs: {
              'rallied/fixed/fix': fixed([{ findingId, reason: 'Fixed by normalizing the DB label' }]),
              [rebuttalStep]: { verdicts: [{ findingId, accepted }] }
            },
            children: {
              'rallied/reviewed#2/review': reviewed([], reviewVerdicts)
            }
          }
        })

      const accepted = yield* runWith(true, [{ findingId, accepted: false }])
      const acceptedOutput = outputOf(accepted.run)
      const launch = accepted.run.agentLaunches.find(({ step }) => step === rebuttalStep)
      const reusedPairs = acceptedOutput.look?.[0]?.pairs ?? []

      expect(accepted.run.captureLaunches.map(({ surface }) => checkedOutSurface(surface).commit)).toEqual([head, base])
      expect(launch).toBeDefined()
      expect(launch?.surfaces).toBeUndefined()
      expect(launch?.prompt).toContain(`git diff ${head} ${secondHead}`)
      expect(launch?.prompt).toContain(findingId)
      expect(launch?.prompt).toContain('Fixed by normalizing the DB label')

      for (const pair of reusedPairs) {
        if (pair.before !== undefined) expect(launch?.prompt).toContain(pair.before)

        if (pair.after !== undefined) expect(launch?.prompt).toContain(pair.after)
      }

      expect(acceptedOutput).toMatchObject({ settled: true, rounds: 2 })
      expect(acceptedOutput.findings ?? []).toEqual([])
      expect(acceptedOutput.look?.[0]).toMatchObject({ surface: 'web', commit: head, outcome: 'looked' })

      const rejected = yield* runWith(false, [{ findingId, accepted: true }])
      const rejectedOutput = outputOf(rejected.run)

      expect(rejected.run.captureLaunches.map(({ surface }) => checkedOutSurface(surface).commit)).toEqual([head, base])
      expect(rejectedOutput).toMatchObject({ settled: false, rounds: 2 })
      expect(rejectedOutput.findings?.map(({ id, severity }) => [id, severity])).toEqual([[findingId, 'major']])
    }))

  test('looks again with fresh captures when a fix round touches a Surface path', () =>
    Effect.gen(function* () {
      const { run } = yield* built({
        judged: [overflowing('blocker')],
        more: {
          changedFiles: (from, to) =>
            from === head && to === secondHead ? ['apps/web/settings.vue'] : ['apps/web/settings.vue']
        }
      })

      const output = outputOf(run)

      expect(run.surfacesLaunches.filter(({ kind }) => kind === 'changed')).toMatchObject([
        { step: 'rallied/reviewed/changed-surfaces', from: base, to: head, surfaces: [{ name: 'web' }] },
        {
          step: `rallied/reviewed#2/surfacesChanged[${head}]/changed-surfaces`,
          from: head,
          to: secondHead,
          surfaces: [{ name: 'web' }]
        }
      ])
      expect(run.captureLaunches.map(({ step, surface }) => [step, checkedOutSurface(surface).commit])).toEqual([
        [`${first}/head`, head],
        [`${first}/base`, base],
        ['rallied/reviewed#2/surfaceLooked[web]/head', secondHead],
        ['rallied/reviewed#2/surfaceLooked[web]/base', base]
      ])
      expect(output).toMatchObject({ settled: true, rounds: 2 })
      expect(output.look?.[0]).toMatchObject({ surface: 'web', commit: secondHead, outcome: 'looked', findings: [] })
    }))

  test('looks at a Surface that first changes in a fix round while reusing one that did not', () =>
    Effect.gen(function* () {
      const admin = {
        name: 'admin',
        paths: ['apps/admin/**'],
        guide: null,
        variants: ['desktop'],
        hasCapture: true,
        skills: [],
        definitionDigest: 'e'.repeat(64)
      }

      const { run } = yield* built({
        judged: [overflowing('blocker')],
        more: {
          surfaces: {
            surfaces: {
              binding: { repoBindingId: 'repo-1', baseCommit: base },
              surfaces: [
                {
                  name: 'web',
                  paths: ['apps/web/**'],
                  guide: { path: 'docs/web.md', text: 'Every page has one title.' },
                  variants: ['desktop', 'phone-dark'],
                  hasCapture: true,
                  skills: [],
                  definitionDigest: 'd'.repeat(64)
                },
                admin
              ],
              problems: []
            }
          },
          changedFiles: (from, to) => {
            if (from === base && to === head) return ['apps/web/settings.vue']

            if (from === base && to === secondHead) return ['apps/web/settings.vue', 'apps/admin/users.vue']

            return ['apps/admin/users.vue']
          },
          captured: { web: shooting({}), admin: shooting({}) },
          outputs: {
            'rallied/reviewed#2/surfaceLooked[admin]/targets': named(present('users')),
            'rallied/reviewed#2/surfaceLooked[admin]/judge': { findings: [] }
          }
        }
      })

      const output = outputOf(run)

      expect(
        run.captureLaunches.map(({ step, surface }) => [step, surface.name, checkedOutSurface(surface).commit])
      ).toEqual([
        [`${first}/head`, 'web', head],
        [`${first}/base`, 'web', base],
        ['rallied/reviewed#2/surfaceLooked[admin]/head', 'admin', secondHead],
        ['rallied/reviewed#2/surfaceLooked[admin]/base', 'admin', base]
      ])
      expect(output.look?.map(({ surface, commit }) => [surface, commit])).toEqual([
        ['web', head],
        ['admin', secondHead]
      ])
    }))
})
