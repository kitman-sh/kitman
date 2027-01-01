import { encodeJsonStringSync } from '@kitman/core/json'
import { type TranscriptAppendEntry } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { DatabaseSync } from 'node:sqlite'
import { agentStepExecutor as stepExecutorOf } from './agent-step-executor'
import { type HarnessSpend } from './runner-replica'
import { agentStepExecutor, services, work } from './agent-step-executor.test-support'
import { attemptThatSaid, idleInError, piReply } from './agent-step-executor.transcript.test-support'

describe.concurrent('agent Step Transcript', () => {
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

  it.live('holds Claude Code on the Runner when its subscription login is refused in vm', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'vm',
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
          wayIn: 'subscription',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        harnessHold: { reason: 'login_refused' },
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
