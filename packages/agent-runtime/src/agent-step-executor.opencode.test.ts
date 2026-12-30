import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { type AgentStepWorkUnit, type TranscriptAppendEntry, type WorkUnitHeartbeatResult } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Clock from 'effect/Clock'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as TestClock from 'effect/testing/TestClock'
import { DatabaseSync } from 'node:sqlite'
import { openCodeRunning, realOpenCode2 } from './real-opencode.test-support'
import { agentStepExecutor, kitman, services, submitted, work } from './agent-step-executor.test-support'

describe.concurrent('agentStepExecutor', () => {
  const openCodeBrief = {
    checkout: 'none',
    brief: { stepAttemptId: 'attempt-1', harness: 'opencode', prompt: 'Draft it', outputSchema: { type: 'object' } }
  } as const

  /** An agent whose OpenCode 2.x session holds one running call, and which says nothing more for `runs`. */
  const inOpenCodeCall =
    (home: string, call: { readonly name: string; readonly input: JsonObject }, runs?: Duration.Input) =>
    (_work: AgentStepWorkUnit, worktree: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
        const now = yield* Clock.currentTimeMillis
        const db = new DatabaseSync(`${home}/.local/share/opencode/opencode.db`)
        db.exec(
          'create table session_v2 (id text primary key, parent_id text, directory text, time_created integer);' +
            'create table session_message (id text primary key, session_id text, type text, seq integer, time_updated integer, data text)'
        )
        db.prepare('insert into session_v2 values (?, ?, ?, ?)').run('ses_1', null, worktree, now)
        db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?)').run(
          'msg_1',
          'ses_1',
          'assistant',
          1,
          now,
          encodeJsonStringSync({
            time: { created: now },
            content: [
              {
                type: 'tool',
                id: 'call_1',
                name: call.name,
                state: { status: 'running', input: call.input, metadata: {} }
              }
            ]
          })
        )
        db.close()

        if (runs === undefined) return yield* Effect.never
        yield* Effect.sleep(runs)

        return { status: 'finished' as const }
      }).pipe(Effect.orDie, Effect.provide(services))

  const runningScript = (home: string, code: string, runs?: Duration.Input) =>
    inOpenCodeCall(home, { name: 'execute', input: { code } }, runs)

  const stepDirectories = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return {
      rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
      home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
    }
  })

  it.live.each([
    ['calls ask directly', 'await tools.kitman.ask({ prompt: "Which?" })'],
    ['calls ask through a renamed variable', 'const { ask: put } = tools.kitman; await put({ prompt: "Which?" })'],
    ['calls ask by a computed name', 'await tools["kit" + "man"][["a", "sk"].join("")]({ prompt: "Which?" })'],
    ['calls submit_output, refused twice', 'await tools.kitman.submit_output({ output: {} })']
  ] as const)(
    'parks an OpenCode Step on its open Question while its script %s',
    ([, code]) =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, code)
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'parks an OpenCode Step whose `ask` is a call of its own',
    () =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: inOpenCodeCall(directories.home, { name: 'kitman_ask', input: { prompt: 'Which?' } })
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live.each([
    ['is not open at two checks in a row', Effect.succeed({ settled: false, outputSubmitted: true })],
    ['cannot be read at every other check', Effect.fail(new TestFailure({ message: 'Kitman is away' }))]
  ] as const)(
    'leaves an OpenCode Step running its script while a Question %s',
    ([, between]) =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories
        let beats = 0
        let finished = false

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: (): Effect.Effect<WorkUnitHeartbeatResult, TestFailure> =>
            ++beats % 2 === 0 && !finished
              ? between
              : Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (unit, worktree) =>
            runningScript(
              directories.home,
              'await tools.kitman.ask({ prompt: "Which?" })',
              '3 seconds'
            )(unit, worktree).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  finished = true
                })
              )
            )
        })(work('unused', openCodeBrief))

        expect(beats).toBeGreaterThan(4)
        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'never ends an OpenCode Step at the stall limit while its script waits on an open Question',
    () =>
      Effect.gen(function* () {
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          stallAfter: '100 millis',
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, 'await tools.kitman.ask({ prompt: "Which?" })', '4 seconds')
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.effect(
    'gives a script the stall limit again from a Question answered between two stall checks',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories
        const beats: number[] = []
        let scriptRead = false

        const liveUntil = <E>(reached: Effect.Effect<boolean, E>) =>
          TestClock.withLive(
            Effect.gen(function* () {
              while (!(yield* reached)) yield* Effect.sleep('5 millis')
            })
          )

        const step = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          stallAfter: '3 seconds',
          parkCheckEvery: '4 seconds',
          // Open at the park check at 4 seconds only, so neither stall check around it, at 3 and 6 seconds, sees it.
          heartbeat: () =>
            Effect.map(Clock.currentTimeMillis, now => {
              beats.push(now)

              return { settled: false, questionOpen: now === 4000, outputSubmitted: true }
            }),
          transcripts: (_work, entries) =>
            Effect.sync(() => {
              scriptRead ||= entries.some(({ event }) => event.kind === 'tool_call')
            }),
          runAgent: runningScript(directories.home, 'await tools.kitman.ask({ prompt: "Which?" })', '7 seconds')
        })(work('unused', openCodeBrief)).pipe(Effect.forkChild)

        yield* liveUntil(fs.exists(`${directories.home}/.local/share/opencode/opencode.db`))
        yield* TestClock.adjust('2 seconds')
        yield* liveUntil(Effect.sync(() => scriptRead))

        for (const at of [3000, 4000, 6000]) {
          yield* TestClock.setTime(at)
          yield* liveUntil(Effect.sync(() => beats.includes(at)))
        }

        yield* TestClock.adjust('1 second')

        expect(yield* Fiber.join(step)).toEqual({ status: 'completed', tokens: 'none' })
        expect(beats.slice(0, 3)).toEqual([3000, 4000, 6000])
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 60_000 }
  )

  it.live(
    'ends a quiet OpenCode Step at the stall limit when no Question is open, though its script names ask',
    () =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          stallAfter: '1 second',
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: false }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, '// tools.kitman.ask\nawait work("await tools.kitman.ask({})")')
        })(work('unused', openCodeBrief))

        expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  describe.runIf(realOpenCode2)('on the installed OpenCode 2.x', () => {
    it.live(
      'offers Kitman’s tools through execute, and records the ask and submit_output its script completes',
      () =>
        Effect.gen(function* () {
          const directories = yield* stepDirectories
          const sent: TranscriptAppendEntry[] = []

          const { offered, called, run } = yield* openCodeRunning(
            'const { answer } = JSON.parse(await tools.kitman.ask({ prompt: "Which colour?" })); return await tools.kitman.submit_output({ output: { answer } })',
            { ask: { questionId: 'q1', answer: 'Blue' }, submit_output: { accepted: true } }
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            heartbeat: () => Effect.succeed(submitted),
            transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
            runAgent: (_work, worktree) =>
              Effect.gen(function* () {
                const ran = yield* run(directories.home, worktree)
                expect(ran).toMatchObject({ exitCode: 0 })

                return { status: 'finished' as const }
              }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          const events = sent.map(({ event }) => event)
          const names = events.flatMap(event => (event.kind === 'tool_call' ? [event.name] : []))

          expect(outcome).toMatchObject({ status: 'completed' })
          expect(offered).toContain('execute')
          expect(offered.filter(name => name.includes('kitman'))).toEqual([])
          expect(called).toEqual([
            expect.objectContaining({ name: 'ask', arguments: { prompt: 'Which colour?' } }),
            expect.objectContaining({ name: 'submit_output', arguments: { output: { answer: 'Blue' } } })
          ])
          expect(names).toEqual(['execute', 'kitman_ask', 'kitman_submit_output'])
          expect(events).toContainEqual({ kind: 'question', text: 'Which colour?' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )

    it.live(
      'parks a Step whose script waits in an ask it calls by a computed name',
      () =>
        Effect.gen(function* () {
          const { checkpoints } = yield* kitman
          const directories = yield* stepDirectories

          const { called, run } = yield* openCodeRunning(
            'const { kitman: k } = tools; return await k[["a", "sk"].join("")]({ prompt: "Which colour?" })',
            {}
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            checkpoints,
            parkCheckEvery: '200 millis',
            heartbeat: () => Effect.succeed({ settled: false, questionOpen: called.length > 0 }),
            transcripts: () => Effect.void,
            runAgent: (_work, worktree) =>
              Effect.as(run(directories.home, worktree), { status: 'finished' as const }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          expect(called).toHaveLength(1)
          expect(outcome).toMatchObject({ status: 'deferred' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )

    it.live.each([
      ['config', { config: { experimental: { full_codemode: true } } }],
      ['environment', { env: { OPENCODE_FLAGS: 'all,full_codemode' } }]
    ] as const)(
      'parks a Step whose script asks to run in the background, where the operator’s %s turns that on',
      ([, setup]) =>
        Effect.gen(function* () {
          const { checkpoints } = yield* kitman
          const directories = yield* stepDirectories

          const { called, run } = yield* openCodeRunning(
            'return await tools.kitman.ask({ prompt: "Which colour?" })',
            {},
            { ...setup, input: { background: true } }
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            checkpoints,
            parkCheckEvery: '200 millis',
            heartbeat: () => Effect.succeed({ settled: false, questionOpen: called.length > 0, outputSubmitted: true }),
            transcripts: () => Effect.void,
            runAgent: (_work, worktree) =>
              Effect.as(run(directories.home, worktree), { status: 'finished' as const }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          expect(called).toHaveLength(1)
          expect(outcome).toMatchObject({ status: 'deferred' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )
  })
})
