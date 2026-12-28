import { encodeJsonStringSync } from '@kitman/core/json'
import { type AgentStepWorkUnit, type TranscriptAppendEntry } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Scope from 'effect/Scope'
import { DatabaseSync } from 'node:sqlite'
import { agentStepExecutor as stepExecutorOf } from './agent-step-executor'
import { type HarnessSpend } from './runner-replica'
import { agentStepExecutor, askCall, services, work } from './agent-step-executor.test-support'

describe('agent Step Transcript', () => {
  it.effect('relays the session between its start and its end, with each steer as it is delivered', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      const said = (text: string) =>
        `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${text}"}]}}\n`

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session, steered) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Reading'))
            yield* steered({ messageId: 'message-1', text: 'Use main' })
            yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Done'), { flag: 'a' })

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(sent).toEqual([
        { sequence: 1, event: { kind: 'lifecycle', state: 'started' } },
        { sequence: 2, event: { kind: 'steer', messageId: 'message-1', text: 'Use main' } },
        { sequence: 3, event: { kind: 'message', role: 'assistant', text: 'Reading' } },
        { sequence: 4, event: { kind: 'message', role: 'assistant', text: 'Done' } },
        { sequence: 5, event: { kind: 'lifecycle', state: 'finished' } }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('gives way on its last flush, so the closing lifecycle entry passes an entry the API fails', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) =>
          entries.some(({ event }) => event.kind === 'message')
            ? Effect.fail(Object.assign(new Error('failed'), { status: 500 }))
            : Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'claude',
            prompt: 'Draft it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(sent.map(({ event }) => event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  describe('in an outage at the end of an attempt', () => {
    const outage = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []
      const api = { down: true }

      const sessionDirectory = (worktree: string) =>
        `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`

      const options = {
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work: AgentStepWorkUnit, entries: readonly TranscriptAppendEntry[]) =>
          api.down
            ? Effect.fail(Object.assign(new Error('down'), { status: 503 }))
            : Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work: AgentStepWorkUnit, worktree: string, session: { readonly id?: string }) =>
          Effect.gen(function* () {
            const directory = sessionDirectory(worktree)
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      }

      const unit = work('unused', {
        checkout: 'none',
        brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
      })

      return { api, fs, options, sent, sessionDirectory, unit }
    })

    const sentCount = (sent: readonly TranscriptAppendEntry[], count: number) =>
      Effect.sleep('50 millis').pipe(Effect.repeat({ until: () => sent.length >= count }))

    it.live('reads the session of a docker Step from the home in its config directory', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, unit } = yield* outage
        api.down = false

        const result = yield* agentStepExecutor({
          ...options,
          sandbox: 'docker',
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/${session.id}.jsonl`,
                '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
              )

              return { status: 'finished' as const }
            })
        })(unit)

        expect(result).toEqual({ status: 'settled', tokens: 'none' })
        yield* sentCount(sent, 3)
        expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('takes a Step that requires docker for one, whatever the Runner’s default', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, unit } = yield* outage
        api.down = false

        yield* agentStepExecutor({
          ...options,
          sandbox: 'srt',
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/${session.id}.jsonl`,
                '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
              )

              return { status: 'finished' as const }
            })
        })({ ...unit, sandbox: 'docker' })

        yield* sentCount(sent, 3)
        expect(sent.map(({ event }) => event.kind)).toContain('message')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live(
      'in srt, reads the session from the directory it emptied for the agent, never through a link out of it',
      () =>
        Effect.gen(function* () {
          const { api, fs, options, sent, sessionDirectory, unit } = yield* outage
          api.down = false
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
          yield* fs.writeFileString(
            `${outside}/auth.json`,
            '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"secret"}]}}\n'
          )
          const found: string[][] = []

          const run = (link: boolean) =>
            agentStepExecutor({
              ...options,
              sandbox: 'srt',
              runAgent: (_work, worktree, session) =>
                Effect.gen(function* () {
                  const directory = sessionDirectory(worktree)
                  found.push(yield* fs.readDirectory(directory))

                  if (link) yield* fs.symlink(`${outside}/auth.json`, `${directory}/${session.id}.jsonl`)
                  else
                    yield* fs.writeFileString(
                      `${directory}/${session.id}.jsonl`,
                      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
                    )

                  return { status: 'finished' as const }
                })
            })(unit)

          yield* run(false)
          yield* sentCount(sent, 3)
          expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])

          sent.length = 0
          yield* run(true)
          yield* sentCount(sent, 2)
          expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'lifecycle'])
          expect(found).toEqual([[], []])
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('sends what it held back once Kitman is back, though the Step has settled', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage

        expect(yield* agentStepExecutor(options)(unit)).toEqual({ status: 'settled', tokens: 'none' })
        expect(sent).toEqual([])

        api.down = false
        yield* sentCount(sent, 3)

        expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3])
        expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('numbers a re-claimed attempt after what the last one still had to send', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage
        const execute = agentStepExecutor(options)

        yield* execute(unit)
        const again = yield* Effect.forkChild(execute(unit))
        yield* Effect.sleep('100 millis')
        api.down = false
        yield* Fiber.join(again)
        yield* sentCount(sent, 4)

        const numbers = sent.map(({ sequence }) => sequence)

        expect(numbers).toEqual([...new Set(numbers)].sort((left, right) => left - right))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('numbers a parked Step after a send that ended before its next attempt looked for it', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, sessionDirectory, unit } = yield* outage
        let attempts = 0

        const execute = agentStepExecutor({
          ...options,
          checkpoints: {
            save: () => Effect.void,
            sessionUpdated: () => Effect.never,
            // The send ends here: after the claim read its sequence, before the attempt looks for the send.
            resume: () =>
              Effect.gen(function* () {
                attempts += 1

                if (attempts === 1) return undefined

                api.down = false
                yield* sentCount(sent, 5)
                yield* Effect.sleep('50 millis')

                return undefined
              })
          },
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: attempts > 1, questionOpen: attempts === 1 }),
          runAgent: (running, worktree, session) =>
            attempts === 1
              ? options.runAgent(running, worktree, session).pipe(
                  Effect.andThen(
                    fs.writeFileString(`${sessionDirectory(worktree)}/${session.id}.jsonl`, `${askCall}\n`, {
                      flag: 'a'
                    })
                  ),
                  Effect.andThen(Effect.never)
                )
              : options.runAgent(running, worktree, session)
        })

        expect(yield* execute(unit)).toEqual({ status: 'deferred', tokens: 'none' })
        yield* execute(unit)
        yield* sentCount(sent, 8)

        expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('stops sending with the Runner', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage
        const runnerScope = Scope.makeUnsafe()

        yield* agentStepExecutor({ ...options, runnerScope })(unit)
        yield* Scope.close(runnerScope, Exit.void)
        api.down = false
        yield* Effect.sleep('1500 millis')

        expect(sent).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  it.live('stops an agent whose session gains nothing for the stall limit', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        stallAfter: '200 millis',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: () => Effect.never
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops a Claude Code out of quota and reports it held until its limit resets', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const limit = 'You’ve hit your weekly limit · resets Nov 14, 4pm (Europe/Copenhagen)'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: limit }] },
                apiError: 'usage_limit_reached',
                apiErrorParams: {
                  rate_limit_info: { status: 'rejected', resetsAt: 1_794_668_400, rateLimitType: 'seven_day' }
                },
                error: 'rate_limit',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota', until: '2026-11-14T15:00:00.000Z' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'stops a Pi whose provider hit its usage limit and reports it held, so the Step moves to its next choice',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const limit = 'Codex error: The usage limit has been reached'

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: false }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/2026-11-09T10-00-00-000Z_${session.id}.jsonl`,
                `${encodeJsonStringSync({
                  type: 'message',
                  message: {
                    role: 'assistant',
                    content: [],
                    api: 'openai-codex-responses',
                    provider: 'openai-codex',
                    model: 'gpt-6.2-sol',
                    stopReason: 'error',
                    errorMessage: limit
                  }
                })}\n`
              )

              // Pi then sits idle in its error state; this attempt never ends unless the error is noticed.
              yield* Effect.sleep('5 seconds')

              return { status: 'failed' as const, summary: 'The agent finished without submitting its Output.' }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
          })
        )

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: limit,
          harnessHold: { reason: 'out_of_quota' },
          tokens: 'none'
        })
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  /**
   * An attempt whose session holds `lines`, which ends with `ended` after `endsAfter` (1.5 s), or never by itself.
   * `writesAfterStallCheck` writes the session only once the stall check has begun, as a busy host can.
   */
  const attemptThatSaid = (input: {
    readonly harness?: 'pi' | 'codex'
    readonly lines: readonly JsonValue[]
    readonly ended?: { readonly summary: string; readonly status?: 'failed' | 'canceled' | 'finished' }
    readonly endsAfter?: Duration.Input
    readonly stallAfter?: Duration.Input
    readonly sandbox?: 'docker'
    readonly outputSubmitted?: true
    readonly writesAfterStallCheck?: true
    readonly settled?: true
    readonly spending?: Map<string, HarnessSpend>
    readonly written?: Deferred.Deferred<void>
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const harness = input.harness ?? 'pi'
      const sessionWritten = yield* Deferred.make<void>()
      const stallChecked = yield* Deferred.make<void>()

      return yield* agentStepExecutor({
        rootDir,
        home,
        ...(input.sandbox === undefined ? undefined : { sandbox: input.sandbox }),
        ...(input.stallAfter === undefined ? undefined : { stallAfter: input.stallAfter }),
        ...(input.spending === undefined ? undefined : { spending: input.spending }),
        // The stall check waits on the heartbeat, so a busy host cannot stall the attempt before its session is written.
        heartbeat: () =>
          Effect.as(Effect.andThen(Deferred.succeed(stallChecked, undefined), Deferred.await(sessionWritten)), {
            settled: input.settled === true,
            outputSubmitted: input.outputSubmitted === true
          }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const [directory, file, lines] =
              harness === 'pi'
                ? [
                    `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`,
                    `2026-11-09T10-00-00-000Z_${session.id}.jsonl`,
                    input.lines
                  ]
                : [
                    `${home}/.codex/sessions/2026/11/09`,
                    'rollout-2026-11-09T10-00-00-01a1c17c-3ee0-7e53-af83-d64fb82b0ee2.jsonl',
                    [{ type: 'session_meta', payload: { cwd: worktree } }, ...input.lines]
                  ]

            if (input.writesAfterStallCheck === true) yield* Deferred.await(stallChecked)
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${file}`,
              lines.map(line => `${encodeJsonStringSync(line)}\n`).join('')
            )
            yield* Deferred.succeed(sessionWritten, undefined)

            if (input.written !== undefined) yield* Deferred.succeed(input.written, undefined)

            if (input.ended === undefined) return yield* Effect.never
            yield* Effect.sleep(input.endsAfter ?? '1500 millis')
            const { status = 'failed', summary } = input.ended

            return status === 'finished' ? { status } : { status, summary }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness, prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )
    })

  const piReply = (fields: JsonObject) => ({
    type: 'message',
    message: { role: 'assistant', content: [], provider: 'anthropic', model: 'opus', ...fields }
  })

  const idleInError = { summary: 'The Harness stopped in its error state before it submitted its Output.' }

  it.live('stops a Pi whose provider refused its login, and holds it so the Step moves to its next choice', () =>
    Effect.gen(function* () {
      const refused = '401 Unauthorized: invalid x-api-key'
      const outcome = yield* attemptThatSaid({ lines: [piReply({ stopReason: 'error', errorMessage: refused })] })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: refused,
        harnessHold: { reason: 'login_refused' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('in docker, passes over for the Step alone what the provider refused the Step’s own Secrets', () =>
    Effect.gen(function* () {
      const limit = 'Codex error: The usage limit has been reached'

      const outcome = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: limit })],
        sandbox: 'docker'
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota', scope: 'step' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('delivers the Output an agent submitted before its provider refused it', () =>
    Effect.gen(function* () {
      const refusedAtOnce = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: 'Codex error: The usage limit has been reached' })],
        outputSubmitted: true
      })

      expect(refusedAtOnce).toEqual({ status: 'completed', tokens: 'none' })

      const refusedAtTheEnd = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: '429 Too Many Requests' })],
        ended: idleInError,
        outputSubmitted: true
      })

      expect(refusedAtTheEnd).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds a Pi whose attempt ended on a rate limit it gave up retrying, as rate limited', () =>
    Effect.gen(function* () {
      const limited = '429 Too Many Requests'

      const outcome = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: limited })],
        ended: idleInError
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limited,
        harnessHold: { reason: 'rate_limited' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops a Codex whose turn ended on its usage limit, and holds it', () =>
    Effect.gen(function* () {
      const limit = 'You’ve hit your usage limit. Upgrade to Pro or try again at Nov 10th, 2026 9:40 AM.'

      const outcome = yield* attemptThatSaid({
        harness: 'codex',
        lines: [
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_1' } },
          {
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: 'turn_1',
              last_agent_message: null,
              error: { message: limit, codex_error_info: 'usage_limit_exceeded' }
            }
          }
        ]
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** Codex's real lines at its usage limit, trimmed: the full window, the premium line after it, the failed turn. */
  const codexAtItsLimit = [
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 100, window_minutes: 300, resets_at: 1_793_741_755 },
          secondary: { used_percent: 42, window_minutes: 10_080, resets_at: 1_794_100_000 }
        }
      }
    },
    {
      type: 'event_msg',
      payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'premium', primary: null, secondary: null } }
    },
    {
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn_1',
        last_agent_message: null,
        error: { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' }
      }
    }
  ]

  const outOfQuota = {
    status: 'failed',
    failureSummary: 'You’ve hit your usage limit.',
    harnessHold: { reason: 'out_of_quota', until: '2026-11-03T21:35:55.000Z' },
    tokens: 'none'
  }

  it.live('holds a Harness out of quota whose attempt ended as output missing, blocked or stalled', () =>
    Effect.gen(function* () {
      for (const summary of ['The agent finished without submitting its Output.', 'The agent is blocked.']) {
        const outcome = yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { summary },
          endsAfter: '1 millis'
        })

        expect({ summary, outcome }).toEqual({ summary, outcome: outOfQuota })
      }

      expect(yield* attemptThatSaid({ harness: 'codex', lines: codexAtItsLimit, stallAfter: '100 millis' })).toEqual(
        outOfQuota
      )
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds a stalled Harness out of quota whose session was written only after the stall check began', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          stallAfter: '100 millis',
          writesAfterStallCheck: true
        })
      ).toEqual(outOfQuota)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds no Harness for an attempt that submitted its Output or was canceled, whatever its session says', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'finished', summary: '' },
          endsAfter: '1 millis',
          outputSubmitted: true
        })
      ).toEqual({ status: 'completed', tokens: 'none' })

      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'canceled', summary: 'Canceled by a person.' },
          endsAfter: '1 millis'
        })
      ).toEqual({ status: 'canceled', failureSummary: 'Canceled by a person.', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reports the tokens the session says the attempt spent', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          lines: [
            piReply({ stopReason: 'stop', usage: { input: 900, output: 40, cacheRead: 3_000, cacheWrite: 100 } }),
            piReply({ stopReason: 'stop', usage: { input: 50, output: 10, cacheRead: 4_000, cacheWrite: 0 } })
          ],
          ended: { status: 'finished', summary: 'Done.' },
          endsAfter: '1 millis',
          outputSubmitted: true
        })
      ).toEqual({ status: 'completed', tokens: { input: 1_050, output: 50, cached: 7_000 }, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const spentLines = [
    piReply({ stopReason: 'stop', usage: { input: 900, output: 40, cacheRead: 3_000, cacheWrite: 0 } })
  ]

  const spentTokens = { input: 900, output: 40, cached: 3_000 }

  it.live('reports the tokens of an attempt Kitman settled before the Runner reported it', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          lines: spentLines,
          ended: { status: 'finished', summary: 'Done.' },
          endsAfter: '1 millis',
          outputSubmitted: true,
          settled: true
        })
      ).toEqual({ status: 'settled', tokens: spentTokens, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves the tokens and model of an attempt cut off before it returned for its Runner to report', () =>
    Effect.gen(function* () {
      const spending = new Map<string, HarnessSpend>()
      const written = yield* Deferred.make<void>()
      const attempt = yield* Effect.forkChild(attemptThatSaid({ lines: spentLines, spending, written }))

      yield* Deferred.await(written)
      yield* Fiber.interrupt(attempt)

      expect(spending.get('attempt-1')).toEqual({ tokens: spentTokens, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves no spend to release for an attempt cut off before its Harness started', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const spending = new Map<string, HarnessSpend>()
      const preparing = yield* Deferred.make<void>()

      const attempt = yield* Effect.forkChild(
        stepExecutorOf({
          rootDir,
          home,
          spending,
          heartbeat: () => Effect.succeed({ settled: false }),
          transcripts: () => Effect.void,
          runAgent: () => Effect.andThen(Deferred.succeed(preparing, undefined), Effect.never)
        })(
          work('unused', {
            checkout: 'none',
            brief: {
              stepAttemptId: 'attempt-1',
              harness: 'claude',
              prompt: 'Draft it',
              outputSchema: { type: 'object' }
            }
          })
        )
      )

      yield* Deferred.await(preparing)
      yield* Fiber.interrupt(attempt)

      expect(spending.has('attempt-1')).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells Kitman its Harness started as soon as it does, before the agent ends', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const preparing = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<string>()
      const started: string[] = []

      const attempt = yield* Effect.forkChild(
        stepExecutorOf({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: false }),
          harnessStarted: work =>
            Effect.andThen(
              Effect.sync(() => started.push(work.id)),
              Deferred.succeed(reported, work.id)
            ),
          transcripts: () => Effect.void,
          runAgent: (_work, _worktree, _session, _steered, _refused, launched) =>
            Effect.andThen(Deferred.succeed(preparing, undefined), Effect.andThen(launched, Effect.never))
        })(
          work('unused', {
            checkout: 'none',
            brief: {
              stepAttemptId: 'attempt-1',
              harness: 'claude',
              prompt: 'Draft it',
              outputSchema: { type: 'object' }
            }
          })
        )
      )

      yield* Deferred.await(preparing)
      expect(yield* Deferred.await(reported)).toBe('attempt-1')
      yield* Fiber.interrupt(attempt)

      expect(started).toEqual(['attempt-1'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds no Harness for a rate limit Pi got past, nor for an error of the agent’s own work', () =>
    Effect.gen(function* () {
      const recovered = yield* attemptThatSaid({
        lines: [
          piReply({ stopReason: 'error', errorMessage: '429 Too Many Requests' }),
          piReply({ stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] })
        ],
        ended: { summary: 'The agent finished without submitting its Output.' }
      })

      expect(recovered).toEqual({
        status: 'failed',
        failureSummary: 'The agent finished without submitting its Output.',
        tokens: 'none'
      })

      const ownError = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: 'prompt is too long: 210000 tokens' })],
        ended: idleInError
      })

      expect(ownError).toEqual({ status: 'failed', failureSummary: idleInError.summary, tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops a Claude Code whose login was revoked and asks for the Step to start again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        restart: { reason: 'login_revoked' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('asks to start a Step again whose Harness stopped in its error state, and records what it said of it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const stopped = 'The Harness stopped in its error state before it submitted its Output.'
      const conversation = '7f3c2a91-4e5b-4d8a-9c1e-2b6f0a8d3e47'
      const sent: TranscriptAppendEntry[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'docker',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs`
            const logs = `${session.configDir}/.gemini/antigravity-cli/log`

            yield* fs.makeDirectory(logs, { recursive: true })
            yield* fs.writeFileString(
              `${logs}/cli-20261129_180000.log`,
              'E1129 18:00:00.000000 1 old.go:1] an earlier run\n'
            )
            yield* fs.writeFileString(
              `${logs}/cli-20261129_181000.log`,
              [
                'I1129 18:10:00.000000 1 server.go:2812] Starting language server',
                'E1129 18:12:01.000000 74 planner.go:91] RPC error in StreamGenerate (error ID: 7f3c2a91): UNAVAILABLE: 503',
                ''
              ].join('\n')
            )

            const error = {
              step_index: 3,
              source: 'MODEL',
              type: 'ERROR_MESSAGE',
              status: 'ERROR',
              content: 'INTERNAL: 503'
            }

            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/transcript_full.jsonl`, `${encodeJsonStringSync(error)}\n`)
            yield* Effect.sleep('2 seconds')

            return { status: 'failed', summary: stopped, restart: { reason: 'harness_error' } } as const
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'antigravity',
            prompt: 'Review it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: `${stopped} Its Transcript records what the Harness said of the error.`,
        restart: { reason: 'harness_error' }
      })
      expect(outcome).not.toHaveProperty('harnessHold')
      expect(sent.map(entry => entry.event)).toContainEqual({
        kind: 'harness_error',
        text: [
          "Its session's last error: INTERNAL: 503",
          'Its log ended with these errors:',
          '- RPC error in StreamGenerate (error ID: 7f3c2a91): UNAVAILABLE: 503'
        ].join('\n')
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    { sandbox: 'docker', names: true },
    { sandbox: 'host', names: false }
  ] as const)('names the blocks between a Harness and its models when its Step fails in $sandbox: $names', given =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const summary = 'The Harness stopped in its error state before it submitted its Output.'

      const outcome = yield* agentStepExecutor({
        rootDir,
        sandbox: given.sandbox,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: () => Effect.succeed({ status: 'failed', summary, restart: { reason: 'harness_error' } } as const)
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Draft it', outputSchema: { type: 'object' } },
          blockedHosts: [
            { host: 'api.openai.com', level: 'workspace' },
            { host: '*.chatgpt.com', level: 'team' },
            { host: 'chatgpt.com', level: 'team' },
            { host: 'openrouter.ai', level: 'workspace' }
          ]
        })
      )

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: given.names
          ? `Blocked hosts where codex reaches its models: api.openai.com (by the Workspace), chatgpt.com (by the Team). ${summary}`
          : summary
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const antigravityStoppedOnItsLog = (logLines: readonly string[]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'host',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            const logs = `${session.configDir}/.gemini/antigravity-cli/log`

            yield* fs.makeDirectory(logs, { recursive: true })
            yield* fs.writeFileString(`${logs}/cli-20261215_190000.log`, [...logLines, ''].join('\n'))

            return {
              status: 'failed',
              summary: 'The Harness stopped in its error state before it submitted its Output.',
              restart: { reason: 'harness_error' }
            } as const
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'antigravity',
            prompt: 'Review it',
            outputSchema: { type: 'object' }
          }
        })
      )

      return { outcome, said: sent.flatMap(entry => (entry.event.kind === 'harness_error' ? [entry.event] : [])) }
    })

  it.live('holds an Antigravity whose log says it is not logged in', () =>
    Effect.gen(function* () {
      const { outcome, said } = yield* antigravityStoppedOnItsLog([
        'I1215 19:00:00.100000     100 server.go:2812] Starting language server',
        'W1215 19:00:01.612425      84 cache.go:272] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.',
        'E1215 19:00:02.320940     130 errorreport.go:282] error getting token source: You are not logged into Antigravity.'
      ])

      expect(said).not.toEqual([])
      expect(outcome).toMatchObject({ status: 'failed', harnessHold: { reason: 'login_refused' } })
      expect('harnessHold' in outcome ? outcome.harnessHold : undefined).not.toHaveProperty('scope')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds an Antigravity whose log says its quota is spent, until the reset it names', () =>
    Effect.gen(function* () {
      const quotaReached =
        'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h59m17s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h59m17s.'

      const startedAt = yield* Clock.currentTimeMillis

      const { outcome, said } = yield* antigravityStoppedOnItsLog([
        'I1215 19:00:00.100000     244 quota_manager.go:74] doRefreshQuota: starting reload (force=false)',
        'I1215 19:00:01.570255  120901 quota_pause.go:49] native swarm: coordinator ran out of quota; it sits out until the swarm moves past #8',
        `E1215 19:00:01.579522  120901 errorreport.go:282] agent executor error: generating and executing: ${quotaReached}`,
        `E1215 19:00:01.581704  120901 errorreport.go:282] generating and executing: ${quotaReached}`
      ])

      expect(said).not.toEqual([])
      expect(outcome).toMatchObject({
        status: 'failed',
        harnessHold: { reason: 'out_of_quota', until: expect.any(String) }
      })
      expect('harnessHold' in outcome ? outcome.harnessHold : undefined).not.toHaveProperty('scope')

      const until = Date.parse(('harnessHold' in outcome ? outcome.harnessHold?.until : undefined) ?? '')
      const named = 1 * 3_600_000 + 59 * 60_000 + 17_000
      const endedAt = yield* Clock.currentTimeMillis

      expect(until).toBeGreaterThanOrEqual(startedAt + named - 60_000)
      expect(until).toBeLessThanOrEqual(endedAt + named + 60_000)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('in docker, passes over for the Step alone a Claude Code whose login its provider refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'docker',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        harnessHold: { reason: 'login_refused', scope: 'step' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('delivers the Output a Claude Code submitted before its login was revoked', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps an agent that shows no progress while a Question is open, as a subagent’s `ask` leaves it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      let questionOpen = true

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        stallAfter: '100 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen }),
        transcripts: () => Effect.void,
        runAgent: () =>
          Effect.sleep('400 millis').pipe(
            Effect.andThen(
              Effect.sync(() => {
                questionOpen = false
              })
            ),
            Effect.andThen(Effect.never)
          )
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(questionOpen).toBe(false)
      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells a Step that carries on what it was away for, and writes after the Transcript it holds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sequences: number[] = []
      let notes: readonly string[] | undefined

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: (_work, entries) =>
          Effect.sync(() => void sequences.push(...entries.map(entry => entry.sequence))),
        runAgent: (_work, _worktree, session) =>
          Effect.sync(() => {
            notes = session.notes

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          resumeNotes: ['The answer: Yes'],
          transcriptSequence: 7,
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(notes).toEqual(['The answer: Yes'])
      expect(sequences[0]).toBe(8)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('relays a pi session it started with the id Kitman chose', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`,
              '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Reading"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'message', role: 'assistant', text: 'Reading' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'records how an attempt ended though its session is too large to finish reading',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const sent: TranscriptAppendEntry[] = []

        yield* agentStepExecutor({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: true }),
          transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
              const path = `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(path, '')
              yield* fs.truncate(path, 1024 ** 4)

              return { status: 'finished' as const }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
          })
        )

        expect(sent.at(-1)?.event).toEqual({ kind: 'lifecycle', state: 'finished' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    20_000
  )

  it.effect('relays the opencode session its worktree started, from OpenCode’s database', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
            const db = new DatabaseSync(`${home}/.local/share/opencode/opencode.db`)
            db.exec(
              'create table session (id text primary key, parent_id text, directory text, time_created integer);' +
                'create table message (id text primary key, session_id text, time_created integer, data text);' +
                'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
            )
            db.prepare('insert into session values (?, ?, ?, ?)').run('ses_1', null, worktree, 1)
            db.prepare('insert into message values (?, ?, ?, ?)').run('msg_1', 'ses_1', 1, '{"role":"assistant"}')
            db.prepare('insert into part values (?, ?, ?, ?, ?)').run(
              'prt_1',
              'msg_1',
              'ses_1',
              1,
              '{"type":"text","text":"Reading","time":{"start":1,"end":2}}'
            )
            db.close()

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'opencode',
            prompt: 'Draft it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'message', role: 'assistant', text: 'Reading' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
