import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  capture,
  captureBaseline,
  CaptureResult,
  defineLoop,
  type DescribedSurfaces,
  runFileRoom,
  scriptedFailure,
  type ScriptedCaptureHook,
  surface,
  surfaceAddress,
  surfaces,
  testLoop,
  type TestLoopScript
} from './index'

const base = 'a'.repeat(40)

const head = 'c'.repeat(40)

const web = {
  name: 'web',
  paths: ['apps/web/**'],
  guide: null,
  variants: ['desktop', 'phone'],
  hasCapture: true,
  skills: [],
  definitionDigest: 'd'.repeat(64)
}

const describing = (declared: Partial<typeof web> = {}): DescribedSurfaces => ({
  binding: { repoBindingId: 'repo-1', baseCommit: base },
  surfaces: [{ ...web, ...declared }],
  problems: []
})

const targets = [
  { id: 'header', locator: { path: '/', selector: 'header' } },
  { id: 'runners', locator: { path: '/runners' } }
]

const ref = {
  name: 'web',
  repoBindingId: 'repo-1',
  baseCommit: base,
  definitionDigest: 'd'.repeat(64),
  commit: head
}

const shooting = (variants?: readonly string[]) =>
  defineLoop({
    id: 'shooting',
    title: 'Shooting',
    input: Schema.Struct({}),
    output: Schema.Struct({ shots: CaptureResult, room: Schema.Int }),
    agents: {},
    checkout: 'read',
    capabilities: ['verify', 'surfaces'],
    run: () =>
      Effect.gen(function* () {
        const described = yield* surfaces('surfaces')

        const shots = yield* capture('shots', surface(described, 'web', { at: head }), {
          targets,
          ...(variants === undefined ? undefined : { variants })
        })

        return { shots, room: (yield* runFileRoom('room')).files }
      })
  })

const seesAll: ScriptedCaptureHook = ({ targets }) => ({
  captures: targets.map(({ id }) => ({ target: id, status: 'captured' })),
  problems: []
})

const script = (more: Partial<TestLoopScript> = {}): TestLoopScript => ({
  input: {},
  surfaces: { surfaces: describing() },
  captured: { web: seesAll },
  ...more
})

const shotsOf = (run: { readonly result: Exit.Exit<{ readonly shots: CaptureResult }, unknown> }) =>
  Exit.match(run.result, { onSuccess: ({ shots }) => Effect.succeed(shots), onFailure: Effect.die })

describe('capture', () => {
  it.effect('keeps two targets in two variants as four Run Files, and returns the whole request', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(shooting(['desktop', 'phone']), script())
      const shots = yield* shotsOf(run)

      expect(shots.surface).toEqual({ status: 'up' })
      expect(shots.request).toEqual({ surface: ref, targets, variants: ['desktop', 'phone'] })
      expect(shots.problems).toEqual([])

      const captionOf = new Map(run.capturedFiles.map(({ id, caption }) => [id, caption]))

      expect(
        shots.captures.map(shot => [
          shot.target,
          shot.variant,
          shot.status === 'captured' ? captionOf.get(shot.runFile.id) : shot.cause
        ])
      ).toEqual([
        ['header', 'desktop', 'Surface web, target header, variant desktop'],
        ['runners', 'desktop', 'Surface web, target runners, variant desktop'],
        ['header', 'phone', 'Surface web, target header, variant phone'],
        ['runners', 'phone', 'Surface web, target runners, variant phone']
      ])
      expect(captionOf.size).toBe(4)
      expect(run.captureLaunches).toEqual([{ step: 'shots', surface: ref, targets, variants: ['desktop', 'phone'] }])
      expect(run.steps.map(step => `${step.kind} ${step.name}`)).toContain('capture shots')
      expect(run.result).toMatchObject(Exit.succeed({ room: 196 }))
    })
  )

  it.effect('captures every declared variant when none is named, and default when none is declared', () =>
    Effect.gen(function* () {
      const every = yield* shotsOf(yield* testLoop(shooting(), script()))

      const plain = yield* shotsOf(
        yield* testLoop(shooting(), script({ surfaces: { surfaces: describing({ variants: [] }) } }))
      )

      expect(every.request.variants).toEqual(['desktop', 'phone'])
      expect(plain.request.variants).toEqual(['default'])
      expect(plain.captures.map(({ variant }) => variant)).toEqual(['default', 'default'])
    })
  )

  it.effect('replays a captured Step with its whole request, a missing target too, and captures nothing again', () =>
    Effect.gen(function* () {
      const given = script({
        captured: {
          web: () => ({
            captures: [
              { target: 'header', status: 'captured' },
              { target: 'runners', status: 'missing', cause: 'not_found' }
            ],
            problems: [{ target: 'runners', kind: 'not_found', message: 'no such page' }]
          })
        }
      })

      const first = yield* testLoop(shooting(), given)

      const replayed = yield* testLoop(shooting(), {
        ...given,
        captured: {
          web: () => {
            throw new Error('captured again')
          }
        },
        journal: first.journal
      })

      const shots = yield* shotsOf(replayed)

      expect(replayed.captureLaunches).toEqual([])
      expect(replayed.capturedFiles).toEqual([])
      expect(shots).toEqual(yield* shotsOf(first))
      expect(shots.request).toEqual({ surface: ref, targets, variants: ['desktop', 'phone'] })
      expect(shots.captures[1]).toEqual({
        target: 'runners',
        variant: 'desktop',
        status: 'missing',
        cause: 'not_found'
      })
    })
  )

  it.effect("keeps the hook's cause and its problems, each with its variant", () =>
    Effect.gen(function* () {
      const run = yield* testLoop(
        shooting(),
        script({
          captured: {
            web: ({ variant }) => ({
              captures: [
                { target: 'header', status: 'captured' },
                variant === 'phone'
                  ? { target: 'runners', status: 'missing', cause: 'unsupported' }
                  : { target: 'runners', status: 'captured' }
              ],
              problems:
                variant === 'phone'
                  ? [{ target: 'runners', kind: 'unsupported', message: 'no touch' }]
                  : [{ kind: 'page_error', message: 'x is not a function' }]
            })
          }
        })
      )

      const shots = yield* shotsOf(run)

      expect(shots.captures.filter(({ status }) => status === 'missing')).toEqual([
        { target: 'runners', variant: 'phone', status: 'missing', cause: 'unsupported' }
      ])
      expect(shots.problems).toEqual([
        { variant: 'desktop', kind: 'page_error', message: 'x is not a function' },
        { target: 'runners', variant: 'phone', kind: 'unsupported', message: 'no touch' }
      ])
    })
  )

  it.effect('gives every target of a variant whose hook crashes missing with one problem', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(
        shooting(),
        script({
          captured: {
            web: call => {
              if (call.variant === 'phone') throw new Error('the browser is gone')

              return seesAll(call)
            }
          }
        })
      )

      const shots = yield* shotsOf(run)

      expect(shots.captures.map(shot => (shot.status === 'missing' ? shot.cause : shot.status))).toEqual([
        'captured',
        'captured',
        'tool_failed',
        'tool_failed'
      ])
      expect(shots.problems).toEqual([{ variant: 'phone', kind: 'tool_failed', message: 'the browser is gone' }])
    })
  )

  it.effect('says a file was refused by the Run File limits, and keeps the others', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(
        shooting(['phone']),
        script({
          captured: {
            web: () => ({
              captures: [
                { target: 'header', status: 'captured' },
                { target: 'runners', status: 'missing', cause: 'upload_refused' }
              ],
              problems: [{ target: 'runners', kind: 'upload_refused', message: 'the Run holds its 200 files' }]
            })
          }
        })
      )

      const shots = yield* shotsOf(run)

      expect(shots.captures).toMatchObject([{ status: 'captured' }, { status: 'missing', cause: 'upload_refused' }])
      expect(shots.problems).toMatchObject([{ target: 'runners', variant: 'phone', kind: 'upload_refused' }])
    })
  )

  it.effect('succeeds with every target missing when the Surface does not come up, running no hook', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(
        shooting(),
        script({
          broughtUp: { web: { stage: 'ready', problem: 'it never answered' } },
          captured: {
            web: () => {
              throw new Error('captured what is not up')
            }
          }
        })
      )

      const shots = yield* shotsOf(run)

      expect(shots.surface).toEqual({ status: 'not_up', stage: 'ready', problem: 'it never answered' })
      expect(shots.captures).toHaveLength(4)
      expect(shots.captures.every(shot => shot.status === 'missing' && shot.cause === 'not_up')).toBe(true)
      expect(shots.problems).toEqual([])
    })
  )

  it.effect('fails the Step, naming the variant the Surface does not declare', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(shooting(['phone', 'watch']), script())

      expect(run.steps.at(-1)).toMatchObject({
        name: 'shots',
        status: 'failed',
        error: {
          code: 'SurfaceCaptureRefused',
          reason: 'Surface web cannot be captured: it declares no variant watch. Name one of desktop, phone.'
        }
      })
    })
  )

  it.effect('fails the Step for a Surface with no capture hook, and for one Kitman refuses to bring up', () =>
    Effect.gen(function* () {
      const hookless = yield* testLoop(
        shooting(),
        script({ surfaces: { surfaces: describing({ hasCapture: false }) } })
      )

      const refused = yield* testLoop(
        shooting(),
        script({ broughtUp: { web: scriptedFailure('The definition changed', 'SurfaceDefinitionMismatch') } })
      )

      expect(String(hookless.result)).toContain('Surface web cannot be captured: it declares no capture hook')
      expect(refused.steps.at(-1)).toMatchObject({ status: 'failed', error: { code: 'SurfaceDefinitionMismatch' } })
    })
  )

  it.effect('refuses a request with two targets of one id before anything is captured', () =>
    Effect.gen(function* () {
      const twice = defineLoop({
        ...shooting(),
        output: CaptureResult,
        run: () => capture('shots', ref, { targets: [...targets, ...targets] })
      })

      const run = yield* testLoop(twice, script())

      expect(run.captureLaunches).toEqual([])
      expect(String(run.result)).toContain('each target needs an id of its own')
    })
  )

  it.effect('is refused to a Run that was not granted surfaces', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(shooting(), script({ grant: ['verify'] }))

      expect(run.captureLaunches).toEqual([])
      expect(String(run.result)).toContain('needs the "surfaces" capability')
    })
  )
})

describe('capture of a deployed address', () => {
  const url = 'https://kitman.example/app'

  const patrolling = defineLoop({
    ...shooting(),
    output: CaptureResult,
    run: () =>
      Effect.flatMap(surfaces('surfaces'), described =>
        capture('shots', surfaceAddress(described, 'web', { url }), { targets, variants: ['phone'] })
      )
  })

  it.effect(
    'asks for the approved Surface at its url, pinned to the commit surfaces() read, in a Run with no Task',
    () =>
      Effect.gen(function* () {
        const run = yield* testLoop(patrolling, script())
        const { commit: _commit, ...approved } = ref
        const address = { kind: 'address', ...approved, url }

        expect(run.captureLaunches).toEqual([{ step: 'shots', surface: address, targets, variants: ['phone'] }])
        expect(run.result).toMatchObject(
          Exit.succeed({
            request: { surface: address, targets, variants: ['phone'] },
            surface: { status: 'up' },
            captures: [{ status: 'captured' }, { status: 'captured' }]
          })
        )
      })
  )

  it.effect('is refused by captureBaseline, naming the address', () =>
    Effect.gen(function* () {
      const comparing = defineLoop({
        ...patrolling,
        run: () =>
          Effect.gen(function* () {
            const described = yield* surfaces('surfaces')
            const shots = yield* capture('shots', surfaceAddress(described, 'web', { url }), { targets })

            return yield* captureBaseline('before', shots, { at: 'base', commit: base })
          })
      })

      const run = yield* testLoop(comparing, script())

      expect(run.captureLaunches.map(({ step }) => step)).toEqual(['shots'])
      expect(run.steps.at(-1)).toMatchObject({
        name: 'before',
        status: 'failed',
        error: {
          code: 'SurfaceAddressRefused',
          reason: expect.stringContaining(`Surface web at ${url} has no baseline`)
        }
      })
    })
  )
})

describe('captureBaseline', () => {
  const pinned = 'e'.repeat(40)

  const comparing = (options: { readonly remove?: readonly string[]; readonly commit?: string } = {}) =>
    defineLoop({
      ...shooting(['phone']),
      output: Schema.Struct({ shots: CaptureResult, before: CaptureResult }),
      run: () =>
        Effect.gen(function* () {
          const described = yield* surfaces('surfaces')

          const shots = yield* capture('shots', surface(described, 'web', { at: head }), {
            targets,
            variants: ['phone']
          })

          const before = yield* captureBaseline('before', shots, { at: 'base', commit: pinned, ...options })

          return { shots, before }
        })
    })

  const missingRunners: ScriptedCaptureHook = () => ({
    captures: [
      { target: 'header', status: 'captured' },
      { target: 'runners', status: 'missing', cause: 'not_found' }
    ],
    problems: []
  })

  const beforeOf = (run: { readonly result: Exit.Exit<{ readonly before: CaptureResult }, unknown> }) =>
    Exit.match(run.result, { onSuccess: ({ before }) => Effect.succeed(before), onFailure: Effect.die })

  it.effect('receives every locator of a capture replayed from the journal, of a target missing at head too', () =>
    Effect.gen(function* () {
      const given = script({ captured: { web: missingRunners } })
      const first = yield* testLoop(shooting(['phone']), given)
      const received: unknown[] = []

      const replayed = yield* testLoop(comparing(), {
        ...given,
        captured: {
          web: () => {
            throw new Error('captured again')
          }
        },
        baselines: {
          web: call => {
            received.push(call)

            return seesAll(call)
          }
        },
        journal: first.journal
      })

      expect(replayed.captureLaunches).toEqual([
        {
          step: 'before',
          surface: { ...ref, baseCommit: pinned, commit: pinned },
          targets,
          variants: ['phone'],
          baseline: { remove: [] }
        }
      ])
      expect(received).toEqual([{ variant: 'phone', targets, baseline: { commit: pinned, remove: [] } }])
      expect((yield* beforeOf(replayed)).captures).toMatchObject([
        { target: 'header', status: 'captured' },
        { target: 'runners', status: 'captured' }
      ])
    })
  )

  it.effect('asks for the files to remove, each once', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(comparing({ remove: ['pages/a.vue', 'pages/b.vue', 'pages/a.vue'] }), script())

      expect(run.captureLaunches[1]?.baseline).toEqual({ remove: ['pages/a.vue', 'pages/b.vue'] })
    })
  )

  it.effect('succeeds for a base that is not up or does not declare the Surface', () =>
    Effect.gen(function* () {
      const notUp = yield* beforeOf(
        yield* testLoop(comparing(), script({ baselines: { web: { stage: 'ready', problem: 'it never answered' } } }))
      )

      const undeclared = yield* beforeOf(yield* testLoop(comparing(), script({ baselines: { web: 'not_declared' } })))

      expect(notUp.surface).toEqual({ status: 'not_up', stage: 'ready', problem: 'it never answered' })
      expect(notUp.captures.map(shot => shot.status === 'missing' && shot.cause)).toEqual(['not_up', 'not_up'])
      expect(undeclared.captures.map(shot => shot.status === 'missing' && shot.cause)).toEqual([
        'not_found',
        'not_found'
      ])
      expect(undeclared.problems).toHaveLength(1)
    })
  )

  it.effect('fails for a base Kitman refuses, and for a commit that is not a full SHA', () =>
    Effect.gen(function* () {
      const refused = yield* testLoop(
        comparing(),
        script({ baselines: { web: scriptedFailure('Not on main', 'SurfaceCommitRefused') } })
      )

      const unpinned = yield* testLoop(comparing({ commit: 'main' }), script())

      expect(refused.steps.at(-1)).toMatchObject({ name: 'before', error: { code: 'SurfaceCommitRefused' } })
      expect(unpinned.captureLaunches).toHaveLength(1)
      expect(unpinned.steps.at(-1)).toMatchObject({ name: 'before', status: 'failed' })
    })
  )
})
