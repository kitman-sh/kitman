import {
  type DescribedSurfaces,
  type MergedFinding,
  type Rebuttal,
  type RebuttalVerdict,
  type ScriptedBaseline,
  type ScriptedCaptureHook,
  testLoop,
  type TestLoopScript,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import { it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import build from './build'
import { type BuildOutput, isNothingToDo } from './build-schemas'
import reviewLoop from './review'

export const base = 'a'.repeat(40)

export const head = 'b'.repeat(40)

export const secondHead = 'c'.repeat(40)

export const web = {
  name: 'web',
  paths: ['apps/web/**'],
  guide: { path: 'docs/web.md', text: 'Every page has one title.' },
  variants: ['desktop', 'phone-dark'],
  hasCapture: true,
  skills: [],
  definitionDigest: 'd'.repeat(64)
}

export const describing = (declared: Partial<typeof web> = {}): DescribedSurfaces => ({
  binding: { repoBindingId: 'repo-1', baseCommit: base },
  surfaces: [{ ...web, ...declared }],
  problems: []
})

export const passing = (revision: string): VerifyResult => ({
  revision,
  tree: `tree-${revision}`,
  passed: true,
  checks: [
    {
      name: 'test',
      command: 'bun run test',
      status: 'passed',
      preExisting: false,
      durationMs: 1200,
      evidenceId: 'evidence-test'
    }
  ]
})

export const reviewed = (findings: readonly MergedFinding[] = [], verdicts: readonly RebuttalVerdict[] = []) => ({
  summary: 'Reviewed.',
  findings,
  dropped: [],
  followUps: [],
  verdicts,
  blocking: findings.some(({ severity }) => severity !== 'minor'),
  artifactId: 'findings',
  scope: { met: true, unmet: [] }
})

export const encodeReview = Schema.encodeEffect(Schema.toCodecJson(reviewLoop.output))

export const synced = { status: 'up_to_date', base } as const

export const fixed = (rebuttals: readonly Rebuttal[] = []) => ({ summary: 'Fixed it', claims: [], rebuttals })

export const present = (id: string) => ({ id, locator: { path: `/${id}` }, expect: 'present' })

export const absent = (id: string, removedFile: string) => ({ ...present(id), expect: 'absent', removedFile })

export const named = (...targets: ReturnType<typeof present>[]) => ({ targets, reason: 'These show the change.' })

export const first = 'rallied/reviewed/surfaceLooked[web]'

export const second = 'rallied/reviewed#2/surfaceLooked[web]'

type Shot = 'captured' | 'tool_failed' | 'upload_refused' | 'unsupported' | 'not_found'

/** A capture hook that ends each target in each variant as `shots` says, and captures the rest. */
export const shooting =
  (shots: { readonly [target: string]: Shot | { readonly [variant: string]: Shot } }): ScriptedCaptureHook =>
  ({ targets, variant }) => ({
    captures: targets.map(({ id }) => {
      const given = shots[id] ?? 'captured'
      const shot = Predicate.isString(given) ? given : (given[variant] ?? 'captured')

      return shot === 'captured' ? { target: id, status: shot } : { target: id, status: 'missing', cause: shot }
    }),
    problems: []
  })

type Given = {
  readonly named?: Schema.Json
  readonly judged?: Schema.Json
  readonly declared?: Partial<typeof web>
  readonly head?: ScriptedCaptureHook
  readonly atBase?: ScriptedBaseline
  readonly changed?: readonly string[]
  readonly more?: Partial<TestLoopScript>
}

/** A Build of one change, to the end of its rally, with the ChangeRequest it opened. */
export const built = (given: Given = {}) =>
  Effect.gen(function* () {
    const bodies: string[] = []
    const { more = {} } = given

    const run = yield* testLoop(build, {
      context: { continuing: undefined },
      input: { words: 'Change the settings page', outcome: 'feature', land: false },
      surfaces: { surfaces: describing(given.declared) },
      changedFiles: () => given.changed ?? ['apps/web/settings.vue'],
      captured: { web: given.head ?? shooting({}) },
      ...(given.atBase === undefined ? undefined : { baselines: { web: given.atBase } }),
      ...more,
      outputs: {
        'implemented/implement': { title: 'Change settings', summary: 'Changed it', claims: [] },
        'rallied/reviewed/sync': synced,
        'rallied/reviewed#2/sync': synced,
        [`${first}/targets`]: given.named ?? named(present('settings')),
        [`${first}/judge`]: { findings: given.judged ?? [] },
        [`${second}/targets`]: given.named ?? named(present('settings')),
        [`${second}/judge`]: { findings: [] },
        'rallied/fixed/fix': fixed(),
        ...more.outputs
      },
      verifications: {
        'rallied/reviewed/verify': passing(head),
        'rallied/reviewed#2/verify': passing(secondHead),
        ...more.verifications
      },
      children: {
        'rallied/reviewed/review': reviewed(),
        'rallied/reviewed#2/review': reviewed(),
        ...more.children
      },
      activities: {
        changeRequest: {
          run: (request: { readonly body: string }) =>
            Effect.sync(() => {
              bodies.push(request.body)

              return { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' }
            })
        }
      }
    })

    return { run, body: bodies[0] ?? '' }
  })

export const outputOf = ({ result }: { readonly result: Exit.Exit<BuildOutput, unknown> }) => {
  if (Exit.isFailure(result)) throw new Error(JSON.stringify(result.cause))

  if (isNothingToDo(result.value)) throw new Error('The Build had nothing to do')

  return result.value
}

/** The first round alone, which is what a Build that settles there or runs out of rounds reports. */
export const oneRound = (given: Given) =>
  Effect.gen(function* () {
    const input = { words: 'Change the settings page', outcome: 'feature', land: false, maxRounds: 1 }
    const { run, body } = yield* built({ ...given, more: { input, ...given.more } })
    const output = outputOf(run)
    const [look] = output.look ?? []

    if (look === undefined) throw new Error('The Build looked at no Surface')

    return { run, body, output, look, raised: look.findings.map(({ id, severity }) => [id, severity]) }
  })

export const looks = (names: readonly string[]) => names.filter(name => name.includes('surfaceLooked'))

export const overflowing = (severity: string) => ({
  target: 'settings',
  variant: 'desktop',
  severity,
  kind: 'overflow',
  element: { role: 'heading', name: 'Settings' },
  detail: 'The heading runs out of its card'
})

export const test = <A, E>(name: string, run: () => Effect.Effect<A, E>) => it(name, () => Effect.runPromise(run()))
