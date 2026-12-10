// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads a fixture and the authoring guide at collection
import { readFileSync } from 'node:fs'
import { describe, expect, expectTypeOf, it } from '@effect/vitest'
import { LoopCapabilities as DeclaredCapabilities } from '@kitman/core/kit-declarations'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  branch,
  defineLoop,
  deliveryBase,
  integrationBranch,
  LoopCapabilities,
  LoopJournal,
  scriptedFailure,
  StepFailed,
  type CapabilityDenied,
  type DuplicateStep,
  testLoop,
  type LoopCapability,
  type LoopServices,
  type StepKind
} from './index'
import { authorsHostSteps, type hostSteps } from './internal'
import { defineStep } from './host-step'
import { testLoopTaking } from './test-loop'
import { hostStepsLoop } from './host-steps-loop.fixture'

const Echo = defineStep({
  id: 'echo',
  kind: 'echo',
  capability: 'propose',
  request: Schema.Struct({ text: Schema.String }),
  result: Schema.Struct({ echoed: Schema.String }),
  double: request => Effect.succeed({ echoed: request.text })
})

const testLoopWithEcho = testLoopTaking([Echo])

const echoLoop = defineLoop({
  id: 'echo',
  title: 'Echo',
  input: Schema.Struct({}),
  output: Schema.Struct({ echoed: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: ['propose'],
  run: () =>
    // SAFETY: testLoopWithEcho provides the echo Step's service.
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- LoopServices lists only the SDK's host Steps
    Echo.step('say', { text: 'hi' }) as Effect.Effect<
      { readonly echoed: string },
      StepFailed | DuplicateStep | CapabilityDenied,
      LoopServices
    >
})

describe('defineStep', () => {
  it.effect('takes a Step defined outside the SDK in testLoop, running its double under its kind', () =>
    Effect.gen(function* () {
      const run = yield* testLoopWithEcho(echoLoop, { input: {} })

      expect(run.result).toEqual(Exit.succeed({ echoed: 'hi' }))
      expect(run.steps).toEqual([{ name: 'say', kind: 'echo', status: 'succeeded', result: { echoed: 'hi' } }])
      expect(Object.keys(run.journal.activities)).toEqual(['echo/say/1'])
      expect(Echo.journalName('say')).toBe('echo/say')
    })
  )

  it.effect('scripts a host Step by its name, as a result or a failure', () =>
    Effect.gen(function* () {
      const scripted = yield* testLoopWithEcho(echoLoop, {
        input: {},
        hostSteps: { say: { echoed: 'there' } }
      })

      const failed = yield* testLoopWithEcho(echoLoop, {
        input: {},
        hostSteps: { say: scriptedFailure('no') }
      })

      expect(scripted.result).toEqual(Exit.succeed({ echoed: 'there' }))
      expect(failed.steps).toEqual([
        { name: 'say', kind: 'echo', status: 'failed', error: new StepFailed({ step: 'say', reason: 'no' }) }
      ])
    })
  )

  it.effect('denies a host Step whose capability the Run was not granted', () =>
    Effect.gen(function* () {
      const run = yield* testLoopWithEcho(echoLoop, { input: {}, grant: [] })

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(run.steps).toEqual([])
      expect(run.journal.activities).toEqual({})
    })
  )
})

describe('host Steps', () => {
  it.effect('replay a Run journaled before they were defined with defineStep, running nothing again', () =>
    Effect.gen(function* () {
      const recorded = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            journal: LoopJournal,
            output: Schema.Json,
            steps: Schema.Array(Schema.Struct({ name: Schema.String, kind: Schema.String }))
          })
        )
      )(readFileSync(new URL('./host-steps-journal.fixture.json', import.meta.url), 'utf8'))

      const replayed = yield* testLoop(hostStepsLoop, { input: {}, journal: recorded.journal })

      expect(replayed.activities).toEqual([])
      expect(replayed.result).toEqual(Exit.succeed(recorded.output))
      expect(replayed.steps.map(step => [step.name, step.kind])).toEqual(
        recorded.steps.map(step => [step.name, step.kind])
      )
    })
  )

  it.effect('journal each Step under its kind, as they did before', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(hostStepsLoop, { input: {} })

      expect(run.result._tag).toBe('Success')
      expect(new Set(run.steps.map(step => step.kind))).toEqual(new Set(authorsHostSteps.map(step => step.kind)))
      expect(Object.keys(run.journal.activities)).toEqual(run.steps.map(step => `${step.kind}/${step.name}/1`))
    })
  )

  it.effect('make each branch once in a test Run, whichever branch Step asks for it', () =>
    Effect.gen(function* () {
      const branches = defineLoop({
        id: 'branches',
        title: 'Branches',
        input: Schema.Struct({ targetBranch: Schema.String }),
        output: Schema.Array(Schema.UndefinedOr(Schema.Boolean)),
        agents: {},
        checkout: 'none',
        capabilities: ['create_branch', 'change_request'],
        run: () =>
          Effect.gen(function* () {
            const base = yield* integrationBranch('a', { base: true })
            const named = yield* branch('b', { branch: 'kitman/run/integration' })
            const integration = yield* integrationBranch('c', {})
            const delivery = yield* deliveryBase('d')

            return [base.created, named.created, integration.created, delivery.created]
          })
      })

      const run = yield* testLoop(branches, { input: { targetBranch: 'main' } })

      expect(run.result).toEqual(Exit.succeed([false, true, false, false]))
    })
  )

  it('give Kitman the capabilities it declares for Loops', () => {
    expect([...LoopCapabilities].toSorted()).toEqual([...DeclaredCapabilities].toSorted())
    expectTypeOf<(typeof LoopCapabilities)[number]>().toEqualTypeOf<(typeof DeclaredCapabilities)[number]>()
    expectTypeOf<LoopCapability>().toEqualTypeOf<(typeof DeclaredCapabilities)[number]>()
  })

  it('name each kind a Step can be', () => {
    expectTypeOf<(typeof hostSteps)[number]['kind']>().toExtend<StepKind>()
  })

  it('are each in the Steps table of the authoring guide, with their capability', () => {
    const guide = readFileSync(new URL('../../../../docs/loops/authoring.md', import.meta.url), 'utf8')
    const section = guide.slice(guide.indexOf('## Steps and Activities'))
    const table = section.slice(0, section.indexOf('\n## '))

    const rows = new Map(
      table.split('\n').flatMap(line => {
        const call = /^\| `(\w+)\((.*?)\)`/u.exec(line)
        const capability = line.split('|').at(-2)?.trim().replaceAll('`', '')

        if (call?.[1] === undefined || capability === undefined) return []

        // `changeRequest` given a `source` is the changeRequestBetween Step.
        const step = call[1] === 'changeRequest' && call[2]?.includes('source') ? 'changeRequestBetween' : call[1]

        return [[step, capability] as const]
      })
    )

    expect(Object.fromEntries(authorsHostSteps.map(step => [step.id, rows.get(step.id)]))).toEqual(
      Object.fromEntries(authorsHostSteps.map(step => [step.id, step.capability ?? 'none']))
    )
  })
})
