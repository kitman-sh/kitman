import { describe, expect, it } from '@effect/vitest'
import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Redacted from 'effect/Redacted'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import {
  agent,
  Answer,
  artifact,
  ask,
  branch,
  call,
  callableLoops,
  changeRequest,
  defineLoop,
  file,
  loopManifest,
  ManifestInvalid,
  note,
  pageSections,
  RunFile,
  scriptedFailure,
  StepFailed,
  testLoop,
  waitFor,
  LoopJournal,
  type CallableLoop,
  type CalledLoop,
  type LoopCapability,
  type LoopServices,
  type WhenClause
} from './index'
import { reviewLoop, sampleLoop, sampleScript } from './sample-loop.fixture'

const sampleSteps = [
  { name: 'start', kind: 'note', status: 'succeeded', result: undefined },
  { name: 'scope', kind: 'ask', status: 'succeeded', result: 'small' },
  {
    name: 'build:KIT-1',
    kind: 'agent_work',
    status: 'succeeded',
    result: { branch: 'kit-1', revision: 'abc123', summary: 'Built it' }
  },
  { name: 'summary', kind: 'artifact', status: 'succeeded', result: { artifactId: 'Summary' } },
  {
    name: 'verify',
    kind: 'verify',
    status: 'succeeded',
    result: { revision: 'abc123', tree: 'abc123', passed: true, checks: [] }
  },
  { name: 'review', kind: 'call', status: 'succeeded', result: { approved: true } },
  {
    name: 'pipeline',
    kind: 'wait_for',
    status: 'succeeded',
    result: { type: 'forge.pipeline.finished', payload: { branch: 'kit-1', status: 'success' } }
  },
  {
    name: 'open',
    kind: 'change_request',
    status: 'succeeded',
    result: { id: 'change-request-1', number: '1', url: 'test://change-requests/1' }
  },
  { name: 'status', kind: 'write_back', status: 'succeeded', result: undefined }
]

/** A one-Step Loop whose `run` reports which tagged error it caught. */
const catching = (
  capabilities: Parameters<typeof defineLoop>[0]['capabilities'],
  step: Effect.Effect<string, { readonly _tag: string }, LoopServices>
) =>
  defineLoop({
    id: 'catching',
    title: 'Catching',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: { implementer: 'implementer' },
    checkout: 'none',
    capabilities,
    run: () => step.pipe(Effect.catch(error => Effect.succeed(error._tag)))
  })

describe('testLoop', () => {
  it.effect("makes the Project's target branch before the Loop's first Step when Kitman names it in the Input", () =>
    Effect.gen(function* () {
      const loop = catching([], Effect.as(note('first', { text: 'started' }), 'done'))

      const onTarget = yield* testLoop(loop, { input: { targetBranch: 'release/next' } })

      expect(Exit.isSuccess(onTarget.result)).toBe(true)
      expect(onTarget.steps.map(step => step.name)).toEqual(['kitman:target-branch', 'first'])

      const elsewhere = yield* testLoop(loop, { input: {} })

      expect(elsewhere.steps.map(step => step.name)).toEqual(['first'])

      // A forge that refuses the branch fails the Run with that Step's reason, before the Loop's first Step.
      const refused = yield* testLoop(loop, {
        input: { targetBranch: 'release/next' },
        activities: {
          integrationBranch: {
            run: (_request, step) => Effect.fail(new StepFailed({ step, reason: 'The forge refused the branch' }))
          }
        }
      })

      // A typed failure, never a defect.
      expect(Exit.isFailure(refused.result) && refused.result.cause.reasons.every(Cause.isFailReason)).toBe(true)
      expect(Exit.isFailure(refused.result) && Cause.squash(refused.result.cause)).toEqual(
        new StepFailed({ step: 'kitman:target-branch', reason: 'The forge refused the branch' })
      )
      expect(refused.steps.map(step => step.name)).toEqual(['kitman:target-branch'])
    })
  )

  it.effect('runs the sample Loop with scripted Outputs, answers, child results and Events', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(sampleLoop, sampleScript)

      expect(Exit.isSuccess(run.result)).toBe(true)
      expect(Exit.isSuccess(run.result) && run.result.value.changeRequestUrl).toBe('test://change-requests/1')
      expect(run.steps).toEqual(sampleSteps)
      expect(run.activities).toContain('started-at')
    })
  )

  it.effect('replays the sample Loop from its journal without running its Activities again', () =>
    Effect.gen(function* () {
      const recorded = yield* testLoop(sampleLoop, sampleScript)

      const journal = yield* Schema.decodeEffect(Schema.fromJsonString(LoopJournal))(
        encodeJsonStringSync(recorded.journal)
      )

      const replayed = yield* testLoop(sampleLoop, { input: sampleScript.input, journal })

      expect(replayed.steps).toEqual(recorded.steps)
      expect(replayed.result).toEqual(recorded.result)
      expect(replayed.activities).toEqual([])
    })
  )

  it.effect('names a kept file in the artifact that shows it, and replays both with no upload', () =>
    Effect.gen(function* () {
      const shown: string[][] = []

      const screenshot = defineLoop({
        id: 'screenshot',
        title: 'Screenshot',
        input: Schema.Struct({}),
        output: Schema.String,
        agents: {},
        checkout: 'none',
        capabilities: [],
        run: () =>
          Effect.gen(function* () {
            const after = yield* file('after-screenshot', { path: 'out/after.png', caption: 'After the fix' })
            yield* artifact('review', { kind: 'review', title: 'Review', text: 'Fixed', files: [after] })

            return after.id
          })
      })

      const recorded = yield* testLoop(screenshot, {
        input: {},
        activities: {
          artifact: {
            run: request =>
              Effect.sync(() => {
                shown.push((request.files ?? []).map(shownFile => shownFile.id))

                return { artifactId: 'review' }
              })
          }
        }
      })

      expect(recorded.result).toEqual(Exit.succeed('file-after-screenshot'))
      expect(shown).toEqual([['file-after-screenshot']])
      expect(recorded.journal.activities['file/after-screenshot/1']).toMatchObject({
        value: { runFile: 'file-after-screenshot' }
      })

      const journal = yield* Schema.decodeEffect(Schema.fromJsonString(LoopJournal))(
        encodeJsonStringSync(recorded.journal)
      )

      const replayed = yield* testLoop(screenshot, {
        input: {},
        journal,
        activities: { file: { run: () => Effect.die('uploaded again on replay') } }
      })

      expect(replayed.result).toEqual(recorded.result)
      expect(replayed.activities).toEqual([])
    })
  )

  it.effect("reads the scripted sections of an agent's page, and no page in a file left out", () =>
    Effect.gen(function* () {
      const design = defineLoop({
        id: 'design',
        title: 'Design',
        input: Schema.Struct({}),
        output: Schema.Struct({ missing: Schema.Array(Schema.String), changed: Schema.Array(Schema.String) }),
        agents: { designer: 'designer' },
        checkout: 'none',
        capabilities: ['agent_work'],
        run: () =>
          Effect.gen(function* () {
            const drawn = yield* agent('designer')('design', {
              prompt: 'Draw it',
              output: Schema.Struct({ page: RunFile, screens: Schema.Array(Schema.String) })
            })

            const sections = yield* pageSections('sections', { file: drawn.page })

            if (!sections.page) return yield* new StepFailed({ step: 'sections', reason: 'The design is not a page' })

            return {
              missing: drawn.screens.filter(screen => !sections.ids.includes(screen)),
              changed: sections.changed
            }
          })
      })

      const script = {
        input: {},
        outputs: { design: { page: { runFile: 'file-1' }, screens: ['list', 'detail', 'settings'] } }
      }

      const read = yield* testLoop(design, {
        ...script,
        pages: { 'file-1': { ids: ['list', 'detail', 'list'], changed: ['detail'] } }
      })

      expect(read.result).toEqual(Exit.succeed({ missing: ['settings'], changed: ['detail'] }))

      const unscripted = yield* testLoop(design, { ...script, pages: {} })

      expect(Exit.isFailure(unscripted.result) && Cause.squash(unscripted.result.cause)).toMatchObject({
        reason: 'The design is not a page'
      })

      const refused = yield* testLoop(design, {
        ...script,
        hostSteps: { sections: scriptedFailure('Run File "design.html" is not available', 'run_file_unavailable') }
      })

      expect(Exit.isFailure(refused.result) && Cause.squash(refused.result.cause)).toMatchObject({
        step: 'sections',
        reason: 'Run File "design.html" is not available',
        code: 'run_file_unavailable'
      })
    })
  )

  it.effect('runs a fork that spreads the shipped definition and replaces its agents', () =>
    Effect.gen(function* () {
      const fork = defineLoop({ ...sampleLoop, agents: { implementer: 'my-implementer' } })
      const run = yield* testLoop(fork, sampleScript)
      const manifest = yield* loopManifest(fork)

      expect(Exit.isSuccess(run.result)).toBe(true)
      expect(run.agentLaunches).toContainEqual(
        expect.objectContaining({ step: 'build:KIT-1', agent: 'my-implementer' })
      )
      expect(manifest.agents).toEqual({ implementer: 'my-implementer' })
    })
  )

  it.effect('declares the capabilities of the Loops it calls, however deep, even when they call it back', () =>
    Effect.gen(function* () {
      const loop = (id: string, capabilities: readonly LoopCapability[], calls?: () => readonly CalledLoop[]) =>
        defineLoop({
          id,
          title: id,
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          agents: {},
          checkout: 'none',
          capabilities,
          ...(calls === undefined ? undefined : { calls }),
          run: () => Effect.succeed({})
        })

      const lander: CalledLoop = loop('lander', ['merge_change_request'])
      const reviewer: CalledLoop = loop('reviewer', ['post_comment'], () => [builder])
      const builder: CalledLoop = loop('builder', ['agent_work'], () => [reviewer, lander])

      const manifest = yield* loopManifest(loop('errand', ['ask'], () => [builder]))

      expect([...manifest.capabilities].toSorted()).toEqual([
        'agent_work',
        'ask',
        'call',
        'merge_change_request',
        'post_comment'
      ])
    })
  )

  it.effect(
    'grants what a Loop, or a Loop it calls, lends the Loops called by id, without counting it as its own',
    () =>
      Effect.gen(function* () {
        const router = defineLoop({
          id: 'router',
          title: 'Router',
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          agents: {},
          checkout: 'none',
          capabilities: ['agent_work'],
          lends: ['verify', 'change_request'],
          run: () => Effect.succeed({})
        })

        const manifest = yield* loopManifest(router)

        expect([...manifest.capabilities].toSorted()).toEqual(['agent_work', 'call', 'change_request', 'verify'])
        expect(manifest.ownCapabilities).toEqual(['agent_work'])

        const caller = yield* loopManifest(
          defineLoop({ ...router, id: 'caller', capabilities: ['ask'], lends: [], calls: () => [router] })
        )

        expect([...caller.capabilities].toSorted()).toEqual(['agent_work', 'ask', 'call', 'change_request', 'verify'])
        expect(caller.ownCapabilities).toEqual(['ask'])
      })
  )

  it.effect('fails a Run that names two Steps the same', () =>
    Effect.gen(function* () {
      const twice = defineLoop({
        id: 'twice',
        title: 'Twice',
        input: Schema.Struct({}),
        output: Schema.String,
        agents: {},
        checkout: 'none',
        capabilities: [],
        run: () =>
          Effect.gen(function* () {
            yield* note('hello', { text: 'one' })
            yield* note('hello', { text: 'two' })

            return 'never'
          }).pipe(Effect.catchTag('DuplicateStep', error => Effect.succeed(`${error._tag}:${error.step}`)))
      })

      const run = yield* testLoop(twice, { input: {} })

      expect(run.result).toEqual(Exit.succeed('DuplicateStep:hello'))
    })
  )

  describe('an agent', () => {
    const implementer = agent('implementer')

    const Tickets = Schema.Struct({ tickets: Schema.Array(Schema.String) }).check(
      Schema.makeFilter(({ tickets }) => (new Set(tickets).size === tickets.length ? undefined : 'two tickets are one'))
    )

    const twice = { tickets: ['api', 'api'] }
    const once = { tickets: ['api'] }
    const plan = implementer('plan', { prompt: 'Plan it', output: Tickets })

    it.effect('does a Step as the Agent the Loop says it is', () =>
      Effect.gen(function* () {
        const run = yield* testLoop(catching(['agent_work'], plan.pipe(Effect.as('planned'))), {
          input: {},
          outputs: { plan: once }
        })

        expect(run.result).toEqual(Exit.succeed('planned'))
        expect(run.agentLaunches).toEqual([
          { step: 'plan', agent: 'implementer', prompt: 'Plan it', output: expect.any(Object) }
        ])
        expect(run.steps).toEqual([{ name: 'plan', kind: 'agent_work', status: 'succeeded', result: once }])
      })
    )

    it.effect('fails the Step when the Loop declares no agent of that name', () =>
      Effect.gen(function* () {
        for (const name of ['stranger', 'toString', 'constructor']) {
          const loop = catching(
            ['agent_work'],
            agent(name)('plan', { prompt: 'Plan it', output: Schema.String }).pipe(
              Effect.catchTag('StepFailed', error => Effect.succeed(error.message))
            )
          )

          const run = yield* testLoop(loop, { input: {}, outputs: { plan: 'planned' } })

          expect(run.result).toEqual(
            Exit.succeed(`Step "plan" failed: The Loop declares no agent "${name}" in its agents`)
          )
          expect(run.agentLaunches).toEqual([])
        }
      })
    )

    it.effect('gets a refused Output back once, with what was refused, inside the same Step', () =>
      Effect.gen(function* () {
        const script = { input: {}, outputs: { plan: twice }, sentBack: { plan: [once] } }
        const loop = catching(['agent_work'], plan.pipe(Effect.as('planned')))
        const run = yield* testLoop(loop, script)

        expect(run.result).toEqual(Exit.succeed('planned'))
        expect(run.agentLaunches.map(({ step, agent: launched }) => ({ step, agent: launched }))).toEqual([
          { step: 'plan', agent: 'implementer' },
          { step: 'plan', agent: 'implementer' }
        ])
        expect(run.agentLaunches[0]?.prompt).toBe('Plan it')
        expect(run.agentLaunches[1]?.prompt).toContain('Plan it')
        expect(run.agentLaunches[1]?.prompt).toContain('two tickets are one')
        expect(run.agentLaunches[1]?.prompt).toContain('{"tickets":["api","api"]}')
        expect(run.steps).toEqual([{ name: 'plan', kind: 'agent_work', status: 'succeeded', result: once }])
        expect(Object.keys(run.journal.deferreds)).toEqual(['agent_work/plan', 'agent_work#2/plan'])

        const replayed = yield* testLoop(loop, { ...script, journal: run.journal })

        expect(replayed.result).toEqual(run.result)
        expect(replayed.activities).toEqual([])
      })
    )

    it.effect('fails the Step with OutputInvalid when it is refused twice', () =>
      Effect.gen(function* () {
        const run = yield* testLoop(catching(['agent_work'], plan.pipe(Effect.as('planned'))), {
          input: {},
          outputs: { plan: twice },
          sentBack: { plan: [twice, once] }
        })

        expect(run.result).toEqual(Exit.succeed('OutputInvalid'))
        expect(run.agentLaunches).toHaveLength(2)
        expect(run.activities).toContain('output_invalid/agent_work#2/plan')
        expect(run.steps).toMatchObject([{ name: 'plan', status: 'failed' }])
      })
    )

    it.effect('answers again as it did when nothing is scripted for the second time', () =>
      Effect.gen(function* () {
        const run = yield* testLoop(catching(['agent_work'], plan.pipe(Effect.as('planned'))), {
          input: {},
          outputs: { plan: twice }
        })

        expect(run.result).toEqual(Exit.succeed('OutputInvalid'))
      })
    )

    it.effect('gets further rounds from Effect.retry, each with the last refusal', () =>
      Effect.gen(function* () {
        const loop = catching(
          ['agent_work'],
          plan.pipe(Effect.retry({ times: 1, while: Predicate.isTagged('OutputInvalid') }), Effect.as('planned'))
        )

        const script = {
          input: {},
          outputs: { plan: twice },
          sentBack: { plan: [twice, { tickets: ['web', 'web'] }, once] }
        }

        const run = yield* testLoop(loop, script)

        expect(run.result).toEqual(Exit.succeed('planned'))
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['plan', 'plan', 'plan', 'plan'])
        expect(run.agentLaunches[2]?.prompt).toContain('["api","api"]')
        expect(run.agentLaunches[3]?.prompt).toContain('["web","web"]')
        expect(Object.keys(run.journal.deferreds)).toEqual([
          'agent_work/plan',
          'agent_work#2/plan',
          'agent_work#3/plan',
          'agent_work#4/plan'
        ])

        const replayed = yield* testLoop(loop, { ...script, journal: run.journal })

        expect(replayed.result).toEqual(run.result)
        expect(replayed.activities).toEqual([])
      })
    )

    it.effect('refuses its Step asked for twice, also by another call once its Output was refused', () =>
      Effect.gen(function* () {
        const again = yield* testLoop(catching(['agent_work'], Effect.andThen(plan, plan).pipe(Effect.as('planned'))), {
          input: {},
          outputs: { plan: once }
        })

        expect(again.result).toEqual(Exit.succeed('DuplicateStep'))

        const other = yield* testLoop(
          catching(
            ['agent_work'],
            plan.pipe(
              Effect.catchTag('OutputInvalid', () => implementer('plan', { prompt: 'Review it', output: Tickets })),
              Effect.as('planned')
            )
          ),
          { input: {}, outputs: { plan: twice } }
        )

        expect(other.result).toEqual(Exit.succeed('DuplicateStep'))
        expect(other.agentLaunches).toHaveLength(2)
      })
    )

    it.effect('keeps its rounds apart from a Step named like one', () =>
      Effect.gen(function* () {
        const named = implementer('plan#2', { prompt: 'Plan two', output: Tickets })

        for (const both of [Effect.andThen(named, plan), Effect.andThen(plan, named)]) {
          const run = yield* testLoop(catching(['agent_work'], Effect.as(both, 'planned')), {
            input: {},
            outputs: { plan: twice, 'plan#2': once },
            sentBack: { plan: [once] }
          })

          expect(run.result).toEqual(Exit.succeed('planned'))
          expect(run.steps.map(step => step.name).toSorted()).toEqual(['plan', 'plan#2'])
        }
      })
    )

    it.effect('submits a scripted null when it is sent back', () =>
      Effect.gen(function* () {
        const loop = catching(
          ['agent_work'],
          implementer('plan', { prompt: 'Plan it', output: Schema.NullOr(Tickets) }).pipe(Effect.as('planned'))
        )

        const run = yield* testLoop(loop, { input: {}, outputs: { plan: twice }, sentBack: { plan: [null] } })

        expect(run.result).toEqual(Exit.succeed('planned'))
        expect(run.steps).toMatchObject([{ name: 'plan', result: null }])
      })
    )
  })

  it.effect('refuses an answer outside the Question options', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('pick', { prompt: 'Pick', options: ['a', 'b'], recommended: 'a', recommendationReason: 'It is the first.' })
      )

      const run = yield* testLoop(loop, { input: {}, answers: { pick: 'c' } })

      expect(run.result).toEqual(Exit.succeed('QuestionRefused'))
    })
  )

  it.effect('records each Question put, with its prompt', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('pick', { prompt: 'Pick one', options: ['a', 'b'], recommended: 'a', recommendationReason: 'It is first.' })
      )

      const run = yield* testLoop(loop, { input: {}, answers: { pick: 'b' } })

      expect(run.questions).toEqual([{ step: 'pick', prompt: 'Pick one', default: 'a' }])
    })
  )

  it.effect('takes the default of a Question nobody answers, and puts the default and timeout to the host', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('pick', {
          prompt: 'Pick',
          options: ['a', 'b'],
          recommended: 'a',
          recommendationReason: 'It is the first.',
          default: 'b',
          timeout: '1 hour'
        })
      )

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('b'))
    })
  )

  it.effect('leaves a human-only Question to a person: neither its default nor full auto answers it', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('approve', {
          prompt: 'Approve?',
          options: ['Approve', 'Reject'],
          recommended: 'Approve',
          recommendationReason: 'It is proved.',
          default: 'Approve',
          auto: 'Approve',
          humanOnly: true
        })
      )

      const unanswered = yield* testLoop(loop, { input: {}, fullAuto: true })
      const answered = yield* testLoop(loop, { input: {}, fullAuto: true, answers: { approve: 'Reject' } })

      expect(unanswered.questions[0]?.humanOnly).toBe(true)
      expect(unanswered.answers).toEqual([])
      expect(unanswered.result).toEqual(Exit.succeed('StepFailed'))
      expect(answered.result).toEqual(Exit.succeed('Reject'))
    })
  )

  it.effect('takes the recommended answer of a Question with no default that nobody answers', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('pick', { prompt: 'Pick', options: ['a', 'b'], recommended: 'b', recommendationReason: 'It is safer.' })
      )

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('b'))
    })
  )

  it.effect('waits for a person when a free-text recommendation could not be stored as a default', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        Effect.map(
          ask('link', {
            prompt: 'Where is the design?',
            freeText: true,
            recommended: 'See https://example.com/design?page=2',
            recommendationReason: 'It is linked from the Task.'
          }),
          words => words.text
        )
      )

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('StepFailed'))
    })
  )

  it.effect('waits for a person when a Question with a recommendation sets its default to null', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('pick', {
          prompt: 'Pick',
          options: ['a', 'b'],
          recommended: 'b',
          recommendationReason: 'It is safer.',
          default: null
        })
      )

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('StepFailed'))
    })
  )

  it.effect('refuses a Question with no recommendation before asking, saying what to add', () =>
    Effect.gen(function* () {
      // SAFETY: stands in for a Loop built without types, which can leave the recommendation out.
      const question = { prompt: 'Pick', options: ['a', 'b'] } as never

      const run = yield* testLoop(
        defineLoop({
          id: 'unrecommended',
          title: 'Unrecommended',
          input: Schema.Struct({}),
          output: Schema.String,
          agents: {},
          checkout: 'none',
          capabilities: ['ask'],
          run: () => ask('pick', question).pipe(Effect.catchTag('StepFailed', failed => Effect.succeed(failed.reason)))
        }),
        { input: {}, answers: { pick: 'a' } }
      )

      expect(run.result).toEqual(Exit.succeed(expect.stringContaining('Add `recommended`')))
    })
  )

  it.effect('lets a free-text Question that only asks for information recommend nothing, saying why', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        Effect.map(
          ask('secret', {
            prompt: 'Which Secret holds the token?',
            freeText: true,
            informationOnly: true,
            recommendationReason: 'Only you know the name of the Secret.'
          }),
          words => words.text
        )
      )

      const run = yield* testLoop(loop, { input: {}, answers: { secret: 'GRAFANA_TOKEN' } })

      expect(run.result).toEqual(Exit.succeed('GRAFANA_TOKEN'))
    })
  )

  describe('a Question that declares the schema of its answer', () => {
    const Decision = Answer.describe(
      Answer.union(Answer.struct({ approve: Answer.literal(true) }), Answer.struct({ changes: Answer.string() })),
      '{"approve":true} or {"changes":"<what>"}'
    )

    const decided = catching(
      ['ask'],
      Effect.map(
        ask('review', {
          prompt: 'Review it',
          answer: Decision,
          recommended: { approve: true },
          recommendationReason: 'It reads right.',
          default: { approve: true },
          timeout: '1 hour'
        }),
        ({ answer, by }) => `${'approve' in answer ? 'approved' : `changes: ${answer.changes}`} by ${by}`
      )
    )

    it.effect('gives the answer its schema takes and who gave it, and puts the schema with the Question', () =>
      Effect.gen(function* () {
        const run = yield* testLoop(decided, {
          input: {},
          attended: true,
          answers: { review: '{"changes":"Split it"}' }
        })

        expect(run.result).toEqual(Exit.succeed('changes: Split it by person'))
        expect(run.questions).toEqual([
          { step: 'review', prompt: 'Review it', answerSchema: Decision, default: '{"approve":true}' }
        ])
        expect((yield* testLoop(decided, { input: {} })).result).toEqual(Exit.succeed('approved by default'))
      })
    )

    it.effect('refuses an answer its schema does not take, as words that only look like a decision', () =>
      Effect.gen(function* () {
        for (const words of ['approve', 'lgtm', '{"approve":false}', '{"approve":true,"changes":"x"}']) {
          const run = yield* testLoop(decided, { input: {}, answers: { review: words } })

          expect(run.result).toEqual(Exit.succeed('QuestionRefused'))
        }
      })
    )

    it.effect('refuses before asking a default its schema does not take, or one too long to store', () =>
      Effect.gen(function* () {
        const asking = (fallback: { readonly changes: string }) =>
          catching(
            ['ask'],
            Effect.as(
              ask('review', {
                prompt: 'Review it',
                answer: Answer.struct({ changes: Answer.string({ minLength: 2 }) }),
                recommended: { changes: 'ok' },
                recommendationReason: 'It reads right.',
                default: fallback
              }),
              'asked'
            )
          )

        for (const fallback of [{ changes: 'x' }, { changes: 'x'.repeat(5000) }]) {
          const run = yield* testLoop(asking(fallback), { input: {}, answers: { review: '{"changes":"ok"}' } })

          expect(run.result).toEqual(Exit.succeed('StepFailed'))
          expect(run.questions).toEqual([])
        }
      })
    )

    it.effect('refuses a Question that declares more than one way to answer it', () =>
      Effect.gen(function* () {
        // SAFETY: stands in for a Loop built without types, which can declare options and free text together.
        const both = {
          prompt: 'Pick',
          options: ['a'],
          freeText: true,
          recommended: 'a',
          recommendationReason: 'r'
        } as never

        const run = yield* testLoop(catching(['ask'], ask('pick', both)), { input: {}, answers: { pick: 'a' } })

        expect(run.result).toEqual(Exit.succeed('StepFailed'))
        expect(run.questions).toEqual([])
      })
    )

    it('types a Question with one way to answer it only', () => {
      const optionsAndWords = {
        prompt: 'Pick',
        options: ['a'],
        freeText: true,
        recommended: 'a',
        recommendationReason: 'r'
      } as const

      const schemaAndOptions = {
        prompt: 'Pick',
        answer: Answer.boolean(),
        options: ['a'],
        recommended: true,
        recommendationReason: 'r'
      } as const

      const declaringTwo = [
        // @ts-expect-error options and free text together declare two ways to answer
        () => ask('pick', optionsAndWords),
        // @ts-expect-error a schema and options together declare two ways to answer
        () => ask('pick', schemaAndOptions)
      ]

      expect(declaringTwo).toHaveLength(2)
    })
  })

  it.effect('gives a free-text answer as words to hand on', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        Effect.map(
          ask('why', { prompt: 'Why?', freeText: true, informationOnly: true, recommendationReason: 'Only you know.' }),
          words => `Because ${words.text}${words.blank ? 'nothing' : ''}`
        )
      )

      expect((yield* testLoop(loop, { input: {}, answers: { why: 'it is late' } })).result).toEqual(
        Exit.succeed('Because it is late')
      )
      expect((yield* testLoop(loop, { input: {}, answers: { why: ' ' } })).result).toEqual(
        Exit.succeed('Because  nothing')
      )
    })
  )

  it.effect('refuses a default that is not one of the options before asking', () =>
    Effect.gen(function* () {
      // Options widened to string[] let any default through the type, as in a Loop built without types.
      const options: readonly string[] = ['a', 'b']

      const loop = catching(
        ['ask'],
        ask('pick', {
          prompt: 'Pick',
          options,
          recommended: 'a',
          recommendationReason: 'It is the first.',
          default: 'c'
        })
      )

      const run = yield* testLoop(loop, { input: {}, answers: { pick: 'a' } })

      expect(run.result).toEqual(Exit.succeed('QuestionRefused'))
    })
  )

  it.effect('times out a waitFor with no Event', () =>
    Effect.gen(function* () {
      const loop = catching(
        [],
        waitFor('ci', {
          event: 'forge.pipeline.finished',
          filter: { status: ['success', 'failed'] },
          timeout: '1 minute'
        }).pipe(Effect.as('event'))
      )

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('WaitTimedOut'))
    })
  )

  it.effect('fails a child that failed with child failed', () =>
    Effect.gen(function* () {
      const loop = catching(['call'], call('review', reviewLoop, { branch: 'b' }).pipe(Effect.as('approved')))

      const run = yield* testLoop(loop, { input: {}, children: { review: scriptedFailure('reviewer gave up') } })

      expect(run.result).toEqual(Exit.succeed('ChildFailed'))
    })
  )

  it.effect(
    'calls a Loop by an id read from its Input, after reading what the Run may call, and gets its Output as JSON',
    () =>
      Effect.gen(function* () {
        const router = defineLoop({
          id: 'router',
          title: 'Router',
          input: Schema.Struct({ work: Schema.Array(Schema.Struct({ taskId: Schema.String, loop: Schema.String })) }),
          output: Schema.Array(Schema.Json),
          agents: {},
          checkout: 'none',
          capabilities: ['call', 'agent_work'],
          run: ({ work }) =>
            Effect.gen(function* () {
              const { loops } = yield* callableLoops('catalog', { taskId: 'KIT-1' })

              return yield* Effect.forEach(
                work.filter(item => loops.some(loop => loop.id === item.loop)),
                item => call(`run:${item.taskId}`, { id: item.loop }, { taskId: item.taskId })
              )
            })
        })

        const build: CallableLoop = {
          id: 'build',
          title: 'Build',
          input: [{ name: 'taskId', type: 'string', required: true }],
          inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
          output: { type: 'object' },
          ends: [{ statuses: ['done'] }],
          capabilities: ['agent_work']
        }

        const asked: (string | undefined)[] = []

        const run = yield* testLoop(router, {
          input: {
            work: [
              { taskId: 'KIT-1', loop: 'build' },
              { taskId: 'KIT-2', loop: 'deploy' }
            ]
          },
          activities: {
            loopCatalog: {
              callable: request => Effect.sync(() => asked.push(request.taskId)).pipe(Effect.as({ loops: [build] }))
            }
          },
          children: { 'run:KIT-1': { status: 'done', changeRequestUrl: 'test://change-requests/1' } }
        })

        expect(run.result).toEqual(Exit.succeed([{ status: 'done', changeRequestUrl: 'test://change-requests/1' }]))
        expect(asked).toEqual(['KIT-1'])
        expect(run.childLaunches).toEqual([
          { step: 'run:KIT-1', loop: 'build', input: { taskId: 'KIT-1' }, byId: true }
        ])
        expect(run.steps.map(step => [step.name, step.kind])).toEqual([
          ['catalog', 'callable_loops'],
          ['run:KIT-1', 'call']
        ])
      })
  )

  it.effect('fails a call by id with what Kitman refused it for', () =>
    Effect.gen(function* () {
      const loop = catching(['call'], call('child', { id: 'build' }, {}).pipe(Effect.as('called')))

      const run = yield* testLoop(loop, {
        input: {},
        refusedChildren: { child: { code: 'loop_input_invalid', reason: 'Loop "build" refuses the Input: /: taskId' } }
      })

      expect(run.result).toEqual(Exit.succeed('StepFailed'))
      expect(run.childLaunches).toEqual([])
    })
  )

  it.effect('denies a Step whose capability was not granted', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['ask'],
        ask('pick', { prompt: 'Pick', options: ['a'], recommended: 'a', recommendationReason: 'It is the first.' })
      )

      const run = yield* testLoop(loop, { input: {}, answers: { pick: 'a' }, grant: [] })

      expect(run.result).toEqual(Exit.succeed('CapabilityDenied'))
      expect(run.steps).toEqual([])
    })
  )
})

describe('branch and changeRequest between branches', () => {
  const releasing = (capabilities: readonly LoopCapability[]) =>
    defineLoop({
      id: 'releasing',
      title: 'Releasing',
      input: Schema.Struct({}),
      output: Schema.Json,
      agents: {},
      checkout: 'none',
      capabilities,
      run: () =>
        Effect.gen(function* () {
          const first = yield* branch('cut', { branch: 'release/1.0', from: 'develop' })
          const again = yield* branch('cut-again', { branch: 'release/1.0', from: 'develop' })

          const opened = yield* changeRequest('deliver', {
            title: 'Release 1.0',
            body: 'Delivers 1.0.',
            source: 'release/1.0',
            target: 'main'
          })

          const found = yield* changeRequest('deliver-again', {
            title: 'Release 1.0',
            body: 'Delivers 1.0.',
            source: 'release/1.0',
            target: 'main'
          })

          return { first, again, opened, found }
        })
    })

  it.effect('makes a branch once and opens one ChangeRequest between two branches by default', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(releasing(['create_branch', 'change_request']), { input: {} })

      expect(run.result).toEqual(
        Exit.succeed({
          first: { repoBindingId: 'repo', branch: 'release/1.0', revision: 'release/1.0-head', created: true },
          again: { repoBindingId: 'repo', branch: 'release/1.0', revision: 'release/1.0-head', created: false },
          opened: {
            status: 'open',
            id: 'change-request-2',
            number: '2',
            url: 'test://change-requests/2',
            opened: true
          },
          found: { status: 'open', id: 'change-request-2', number: '2', url: 'test://change-requests/2', opened: false }
        })
      )
      expect(run.steps.map(step => step.kind)).toEqual(['branch', 'branch', 'change_request', 'change_request'])
    })
  )

  it.effect('scripts a ChangeRequest between branches as nothing to deliver or held elsewhere', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(releasing(['create_branch', 'change_request']), {
        input: {},
        activities: {
          changeRequest: {
            between: (_request, step) =>
              Effect.succeed(
                step === 'deliver' ? { status: 'nothing' as const } : { status: 'elsewhere' as const, team: 'Ops' }
              )
          }
        }
      })

      expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
        opened: { status: 'nothing' },
        found: { status: 'elsewhere', team: 'Ops' }
      })
    })
  )

  it.effect('denies a branch Step to a Loop without create_branch', () =>
    Effect.gen(function* () {
      const loop = catching(['change_request'], branch('cut', { branch: 'release/1.0' }).pipe(Effect.as('made')))

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('CapabilityDenied'))
      expect(run.steps).toEqual([])
    })
  )

  it.effect('denies a ChangeRequest between branches to a Loop without change_request', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['create_branch'],
        changeRequest('deliver', { title: 'T', body: 'B', source: 'release/1.0', target: 'main' }).pipe(
          Effect.as('opened')
        )
      )

      const run = yield* testLoop(loop, { input: {} })

      expect(run.result).toEqual(Exit.succeed('CapabilityDenied'))
    })
  )
})

describe('Secrets', () => {
  const reading = defineLoop({
    id: 'reading',
    title: 'Reading',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: { implementer: 'implementer' },
    checkout: 'none',
    capabilities: ['agent_work'],
    secrets: ['GRAFANA_TOKEN'],
    run: () =>
      Effect.gen(function* () {
        const token = yield* Config.Redacted('GRAFANA_TOKEN')

        yield* agent('implementer')('query', {
          prompt: 'Query Grafana',
          output: Schema.Struct({}),
          secrets: ['GRAFANA_TOKEN']
        })

        return Redacted.value(token)
      })
  })

  it.effect('the program reads a declared Secret through Config, and a Step names it for its sandbox', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(reading, {
        input: {},
        outputs: { query: {} },
        secrets: { GRAFANA_TOKEN: 'token-1' }
      })

      expect(run.result).toEqual(Exit.succeed('token-1'))
      expect(run.agentLaunches).toEqual([
        {
          step: 'query',
          agent: 'implementer',
          prompt: expect.any(String),
          output: expect.any(Object),
          secrets: ['GRAFANA_TOKEN']
        }
      ])
      expect(encodeJsonStringSync(run.journal)).not.toContain('token-1')
    })
  )

  it.effect('fails a Step that names a Secret its Loop does not declare with CapabilityDenied', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['agent_work'],
        agent('implementer')('query', {
          prompt: 'Query',
          output: Schema.String,
          secrets: ['GRAFANA_TOKEN']
        })
      )

      const run = yield* testLoop(loop, { input: {}, outputs: { query: 'done' } })

      expect(run.result).toEqual(Exit.succeed('CapabilityDenied'))
      expect(run.agentLaunches).toEqual([])
    })
  )

  it.effect("puts the declared Secrets in the Loop's manifest", () =>
    Effect.gen(function* () {
      expect(yield* loopManifest(reading)).toMatchObject({ secrets: ['GRAFANA_TOKEN'] })
    })
  )
})

describe('loopManifest', () => {
  it.effect('carries a semver version, and refuses one that is not semver', () =>
    Effect.gen(function* () {
      expect(yield* loopManifest(defineLoop({ ...sampleLoop, version: '2.0.0' }))).toMatchObject({ version: '2.0.0' })
      expect('version' in (yield* loopManifest(sampleLoop))).toBe(false)

      const refused = yield* Effect.flip(loopManifest(defineLoop({ ...sampleLoop, version: 'v2' })))

      expect(refused).toBeInstanceOf(ManifestInvalid)
      expect(refused.loop).toBe('sample')
      expect(refused.message).toContain('not semver')
    })
  )

  it.effect('names each When Clause, by its Event type when it is the only clause of that type', () =>
    Effect.gen(function* () {
      const clause = { event: 'change_request.ready', input: { ticket: 'taskId' } }

      const manifest = yield* loopManifest(
        defineLoop({
          ...sampleLoop,
          when: [
            { ...clause, name: 'ready-to-ship' },
            { ...clause, name: 'ready-again' },
            { event: 'release.due', input: { ticket: 'taskId' } }
          ]
        })
      )

      expect(manifest.when.map(when => when.name)).toEqual(['ready-to-ship', 'ready-again', 'release-due'])
    })
  )

  it.effect(
    'refuses two When Clauses with one name, a name that is not kebab-case, and an unnamed clause sharing its Event type',
    () =>
      Effect.gen(function* () {
        const clause = { event: 'release.due', input: { ticket: 'taskId' } }

        const refusal = (when: readonly WhenClause[]) =>
          Effect.flip(loopManifest(defineLoop({ ...sampleLoop, when }))).pipe(Effect.map(error => error.message))

        expect(
          yield* refusal([
            { ...clause, name: 'due' },
            { ...clause, name: 'due' }
          ])
        ).toContain('two When Clauses are named "due"')
        expect(yield* refusal([clause, { ...clause, event: 'release_due' }])).toContain(
          'two When Clauses are named "release-due"'
        )
        expect(yield* refusal([{ ...clause, name: 'Milestone_Done' }])).toContain('"Milestone_Done" is not kebab-case')
        expect(yield* refusal([clause, { ...clause, name: 'other' }])).toContain(
          'a When Clause of release.due needs a name: another When Clause has its Event type'
        )
      })
  )

  it.effect('carries a one-line description, and refuses one that is not one line', () =>
    Effect.gen(function* () {
      const description = 'Reviews a ChangeRequest and posts one summary.'

      expect(yield* loopManifest(defineLoop({ ...sampleLoop, description }))).toMatchObject({ description })
      expect('description' in (yield* loopManifest(sampleLoop))).toBe(false)

      for (const refusedDescription of ['', 'First line.\nSecond line.', 'x'.repeat(161)]) {
        const refused = yield* Effect.flip(loopManifest(defineLoop({ ...sampleLoop, description: refusedDescription })))

        expect(refused).toBeInstanceOf(ManifestInvalid)
        expect(refused.message).toContain('description')
      }
    })
  )

  it.effect('turns a definition into data without calling run', () =>
    Effect.gen(function* () {
      const loop = defineLoop({
        ...sampleLoop,
        run: () => Effect.die('run must not be called')
      })

      const manifest = yield* loopManifest(loop)

      expect(yield* decodeJsonString(encodeJsonStringSync(manifest))).toEqual(manifest)
      expect(manifest).toMatchObject({
        id: 'sample',
        title: 'Sample',
        outcome: 'feature',
        agents: { implementer: 'implementer' },
        checkout: 'write',
        when: [
          {
            name: 'tracker-issue-labelled',
            event: 'tracker.issue.labelled',
            filter: { label: 'agent' },
            input: { ticket: 'issue.key' }
          }
        ],
        offers: [{ id: 'code-quality', title: 'Run Code Quality', loop: 'code-quality' }],
        capabilities: ['agent_work', 'ask', 'call', 'verify', 'change_request', 'write_back']
      })
      expect(manifest.input).toMatchObject({ type: 'object', required: ['ticket'] })
      expect(manifest.output).toMatchObject({ type: 'object', properties: { approved: { type: 'boolean' } } })
    })
  )

  it('keeps When Clauses and waitFor filters as data in the types', () => {
    defineLoop({
      ...sampleLoop,
      // @ts-expect-error a When Clause filter is data, never a predicate
      when: [{ event: 'tracker.issue.labelled', filter: { label: () => true }, input: {} }]
    })

    const wait = waitFor('ci', {
      event: 'forge.pipeline.finished',
      // @ts-expect-error a waitFor filter is data, never a predicate
      filter: () => true,
      timeout: '1 minute'
    })

    expect(wait).toBeDefined()
  })
})
