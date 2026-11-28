import { describe, expect, it } from '@effect/vitest'
import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import {
  agentWork,
  artifact,
  ask,
  call,
  defineLoop,
  file,
  loopManifest,
  ManifestInvalid,
  note,
  scriptedFailure,
  testLoop,
  waitFor,
  LoopJournal,
  type CalledLoop,
  type LoopCapability,
  type LoopServices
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

  it.effect('fails an Output that does not decode with Output invalid', () =>
    Effect.gen(function* () {
      const loop = catching(
        ['agent_work'],
        agentWork('build', {
          agent: 'implementer',
          prompt: 'Build',
          output: Schema.Struct({ revision: Schema.String })
        }).pipe(Effect.as('decoded'))
      )

      const run = yield* testLoop(loop, { input: {}, outputs: { build: { revision: 42 } } })

      expect(run.result).toEqual(Exit.succeed('OutputInvalid'))
    })
  )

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

      expect(run.questions).toEqual([{ step: 'pick', prompt: 'Pick one' }])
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
        ask('link', {
          prompt: 'Where is the design?',
          freeText: true,
          recommended: 'See https://example.com/design?page=2',
          recommendationReason: 'It is linked from the Task.'
        })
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
        ask('secret', {
          prompt: 'Which Secret holds the token?',
          freeText: true,
          informationOnly: true,
          recommendationReason: 'Only you know the name of the Secret.'
        })
      )

      const run = yield* testLoop(loop, { input: {}, answers: { secret: 'GRAFANA_TOKEN' } })

      expect(run.result).toEqual(Exit.succeed('GRAFANA_TOKEN'))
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

        yield* agentWork('query', {
          agent: 'implementer',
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
        agentWork('query', {
          agent: 'implementer',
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
        when: [{ event: 'tracker.issue.labelled', filter: { label: 'agent' }, input: { ticket: 'issue.key' } }],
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
