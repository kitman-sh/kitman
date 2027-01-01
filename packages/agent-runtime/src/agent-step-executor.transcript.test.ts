import { encodeJsonStringSync } from '@kitman/core/json'
import { type AgentStepWorkUnit, type TranscriptAppendEntry } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Scope from 'effect/Scope'
import { agentStepExecutor, askCall, services, work } from './agent-step-executor.test-support'
import { attemptThatSaid, idleInError, piReply } from './agent-step-executor.transcript.test-support'

describe.concurrent('agent Step Transcript', () => {
  it.effect(
    'relays the session between its start and its end, with each steer and each command out of memory as it comes',
    () =>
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
          runAgent: (_work, worktree, session, steered, _refused, _launched, outOfMemory) =>
            Effect.gen(function* () {
              const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Reading'))
              yield* steered({ messageId: 'message-1', text: 'Use main' })
              yield* outOfMemory({ command: 'node tsc', memoryMib: 8192 })
              yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Done'), { flag: 'a' })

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

        expect(sent).toEqual([
          { sequence: 1, event: { kind: 'lifecycle', state: 'started' } },
          { sequence: 2, event: { kind: 'steer', messageId: 'message-1', text: 'Use main' } },
          { sequence: 3, event: { kind: 'command_out_of_memory', command: 'node tsc', memoryMib: 8192 } },
          { sequence: 4, event: { kind: 'message', role: 'assistant', text: 'Reading' } },
          { sequence: 5, event: { kind: 'message', role: 'assistant', text: 'Done' } },
          { sequence: 6, event: { kind: 'lifecycle', state: 'finished' } }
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

  describe('while a command its agent started still runs', () => {
    const codexCall = {
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: '{"cmd":"./measure"}' }
    }

    const finished = { status: 'finished', summary: '' } as const

    it.live('leaves an agent that waits for it running past the stall limit', () =>
      Effect.gen(function* () {
        const outcome = yield* attemptThatSaid({
          harness: 'codex',
          lines: [codexCall],
          stallAfter: '2500 millis',
          endsAfter: '7 seconds',
          ended: finished,
          outputSubmitted: true,
          watchCommands: () => () => Effect.succeed(true)
        })

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('gives the agent the stall limit again once it ends, and then stops it', () =>
      Effect.gen(function* () {
        const checks: number[] = []

        const outcome = yield* attemptThatSaid({
          harness: 'codex',
          lines: [codexCall],
          stallAfter: '2500 millis',
          // The first look, at the agent's first tool call, only remembers what its Harness runs.
          watchCommands: () => () => Effect.map(Clock.currentTimeMillis, now => checks.push(now) <= 2)
        })

        expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
        expect(checks.length).toBeGreaterThan(2)
        expect((yield* Clock.currentTimeMillis) - (checks[1] ?? 0)).toBeGreaterThanOrEqual(2500)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('looks only for what started since the agent’s first tool call, and past its Harness’s own daemons', () =>
      Effect.gen(function* () {
        const sought: { readonly startedAfter: number; readonly harnessDaemons: readonly string[] }[] = []
        const before = yield* Clock.currentTimeMillis

        yield* attemptThatSaid({
          harness: 'codex',
          lines: [codexCall],
          stallAfter: '2500 millis',
          watchCommands: (_work, harnessDaemons) => startedAfter =>
            Effect.sync(() => {
              sought.push({ startedAfter, harnessDaemons })

              return false
            })
        })

        expect(sought.length).toBeGreaterThan(0)
        expect(sought[0]?.startedAfter).toBeGreaterThanOrEqual(before)
        expect(sought[0]?.harnessDaemons).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('stops an agent that called no tool, whatever its Harness runs', () =>
      Effect.gen(function* () {
        const outcome = yield* attemptThatSaid({
          harness: 'codex',
          lines: [],
          stallAfter: '200 millis',
          watchCommands: () => () => Effect.succeed(true)
        })

        expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('looks at what its Harness runs once the agent calls a tool, before the session goes quiet', () =>
      Effect.gen(function* () {
        let looks = 0

        yield* attemptThatSaid({
          harness: 'codex',
          lines: [codexCall],
          stallAfter: '1 minute',
          endsAfter: '5 seconds',
          ended: finished,
          outputSubmitted: true,
          watchCommands: () => () => Effect.sync(() => (looks += 1) > 0)
        })

        expect(looks).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('keeps looking for it while Kitman cannot be reached', () =>
      Effect.gen(function* () {
        let looks = 0

        yield* Effect.exit(
          attemptThatSaid({
            harness: 'codex',
            lines: [codexCall],
            stallAfter: '2500 millis',
            endsAfter: '8 seconds',
            ended: finished,
            unreachable: true,
            watchCommands: () => () => Effect.sync(() => (looks += 1) > 0)
          })
        )

        expect(looks).toBeGreaterThan(1)
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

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

  const usageReading = {
    readAt: expect.any(String),
    windows: [
      { usedPercent: 100, windowMinutes: 300, resetsAt: '2026-11-03T21:35:55.000Z' },
      { usedPercent: 42, windowMinutes: 10_080, resetsAt: '2026-11-08T01:06:40.000Z' }
    ]
  }

  const outOfQuota = {
    status: 'failed',
    failureSummary: 'You’ve hit your usage limit.',
    harnessHold: { reason: 'out_of_quota', until: '2026-11-03T21:35:55.000Z' },
    tokens: 'none',
    usageReading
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
      ).toEqual({ status: 'completed', tokens: 'none', usageReading })

      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'canceled', summary: 'Canceled by a person.' },
          endsAfter: '1 millis'
        })
      ).toEqual({ status: 'canceled', failureSummary: 'Canceled by a person.', tokens: 'none', usageReading })
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
