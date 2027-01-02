import { describe, expect, it } from '@effect/vitest'
import type { AgentStepWorkUnit } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { firstMessage, prepareHarness } from './agent-step-attempt'
import type { StepSession } from './agent-step-executor'
import { agentStepExecutor, askCall, forge, kitman, services, work } from './agent-step-executor.test-support'
import { runCommand } from './command'
import type { ParkedStep } from './environment/parked-step'

const directories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return {
    rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-reply-' }),
    home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
  }
})

const writeSession = (home: string, id: string, lines: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const project = `${home}/.claude/projects/-in-the-environment`
    yield* fs.makeDirectory(project, { recursive: true })
    yield* fs.writeFileString(`${project}/${id}.jsonl`, lines)
  }).pipe(Effect.provide(services))

class TransportError extends Data.TaggedError('TransportError')<{ readonly message: string }> {}

const replyPayload = {
  questionId: 'question-1',
  messageId: 'message-1',
  prompt: 'Which layout ships?',
  words: 'Can we keep the mobile header sticky?',
  acceptsDrafts: true
} as const

describe.concurrent('agentStepExecutor reply turns', () => {
  it.live('formats firstMessage for a reply turn with the Question prompt, reply words, and draft note', () =>
    Effect.sync(() => {
      const msg = firstMessage(
        {
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Original brief', outputSchema: {} },
          stepCredential: 'cred',
          apiUrl: 'https://kitman.test',
          kitmanMcp: { command: 'kitman', args: ['mcp'] },
          preflight: () => Effect.void,
          session: { id: 'session-1', workspaceRestored: false, questionReply: replyPayload }
        },
        '/work'
      )

      expect(msg).toContain('Which layout ships?')
      expect(msg).toContain('Can we keep the mobile header sticky?')
      expect(msg).toContain('reply_to_question')
      expect(msg).toContain('draft')
      expect(msg).toContain('Do not call `submit_output`')
    })
  )

  it.live('passes KITMAN_STEP_QUESTION_ID and KITMAN_STEP_REPLY_MESSAGE_ID into MCP env', () =>
    Effect.gen(function* () {
      let env: Readonly<Record<string, string>> | undefined

      yield* prepareHarness({
        // SAFETY: prepareHarness reads only these minimal RunnerStepAttempt fields.
        attempt: {
          id: 'attempt-1',
          step: { implementation: { kind: 'agent' } },
          attempt: { execution: { metadata: {} } }
        } as never,
        agent: {
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Original brief', outputSchema: {} },
          stepCredential: 'cred',
          apiUrl: 'https://kitman.test',
          kitmanMcp: { command: 'kitman', args: ['mcp'] },
          preflight: mcp =>
            Effect.sync(() => {
              env = mcp.env
            }),
          session: { id: 'session-1', workspaceRestored: false, questionReply: replyPayload }
        },
        workspace: '/work',
        home: '/home/r',
        sandbox: 'host'
      })

      expect(env).toMatchObject({
        KITMAN_STEP_QUESTION_ID: 'question-1',
        KITMAN_STEP_REPLY_MESSAGE_ID: 'message-1'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('parks a Step on ask, resumes for a reply turn, ends once replyTurnDone is true, and saves checkpoint', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const places = yield* directories
      const fs = yield* FileSystem.FileSystem
      const { checkpoints, saved } = yield* kitman

      const replyLine = encodeJsonStringSync({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'yes' }] }
      })

      // 1. Initial turn asks a Question and parks.
      let firstSession: StepSession | undefined

      const parkedOutcome = yield* agentStepExecutor({
        ...places,
        checkpoints,
        sandbox: 'host',
        parkCheckEvery: '20 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, given) =>
          Effect.gen(function* () {
            firstSession = given
            const dir = `${places.home}/.claude/projects/${worktree.replaceAll('/', '-')}`
            yield* fs.makeDirectory(dir, { recursive: true })
            yield* fs.writeFileString(`${dir}/${given.id}.jsonl`, `${askCall}\n`)

            return yield* Effect.never
          }).pipe(Effect.orDie)
      })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

      expect(parkedOutcome).toMatchObject({ status: 'deferred' })
      expect(saved.length).toBeGreaterThanOrEqual(1)

      // 2. Reply turn resumes the same session, records reply via heartbeat signal, checkpoints, and defers again.
      let replySession: StepSession | undefined
      let replyTurnDone = false
      const ranReply = yield* Deferred.make<void>()

      const replyOutcome = yield* agentStepExecutor({
        ...places,
        checkpoints,
        sandbox: 'host',
        replyCheckEvery: '20 millis',
        heartbeat: () =>
          Effect.sync(() => ({
            settled: false,
            questionOpen: true,
            ...(replyTurnDone ? { replyTurnDone: true } : undefined)
          })),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, given) =>
          Effect.gen(function* () {
            replySession = given
            const dir = `${places.home}/.claude/projects/${worktree.replaceAll('/', '-')}`
            yield* fs.makeDirectory(dir, { recursive: true })
            yield* fs.writeFileString(`${dir}/${given.id}.jsonl`, `${askCall}\n${replyLine}\n`)
            replyTurnDone = true
            yield* Deferred.succeed(ranReply, undefined)

            return yield* Effect.never
          }).pipe(Effect.orDie)
      })(
        work(origin, {
          brief: { ...work(origin).brief, harness: 'claude' },
          attempt: 2,
          questionReply: replyPayload
        })
      )

      yield* Deferred.await(ranReply)

      expect(replyOutcome).toMatchObject({ status: 'deferred' })
      expect(replySession?.id).toBe(firstSession?.id)
      expect(replySession?.questionReply).toEqual(replyPayload)
      expect(replySession?.notes).toBeUndefined()
      expect(saved.at(-1)?.session?.id).toBe(firstSession?.id)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('defers (does not fail the Step) when a reply turn fails or ends without replying', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const places = yield* directories

      const failedOutcome = yield* agentStepExecutor({
        ...places,
        sandbox: 'host',
        replyCheckEvery: '20 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
        runAgent: () => Effect.succeed({ status: 'failed' as const, summary: 'model boom' })
      })(
        work(origin, {
          brief: { ...work(origin).brief, harness: 'claude' },
          questionReply: replyPayload
        })
      )

      expect(failedOutcome).toMatchObject({ status: 'deferred' })

      const threwOutcome = yield* agentStepExecutor({
        ...places,
        sandbox: 'host',
        replyCheckEvery: '20 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
        runAgent: () => Effect.fail(new TransportError({ message: 'transport died' }))
      })(
        work(origin, {
          brief: { ...work(origin).brief, harness: 'claude' },
          questionReply: replyPayload
        })
      )

      expect(threwOutcome).toMatchObject({ status: 'deferred' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a parked VM Environment paused during a reply turn', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const tree = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD^{tree}'])).trim()
      const discarded: string[] = []

      const parkedStep: ParkedStep = {
        environment: 'environment-1',
        isWorking: false,
        sessionId: 'session-1',
        checkout: { revision, tree },
        home: '/root',
        harness: '/opt/kitman/claude',
        kitman: '/opt/kitman/kitman',
        env: {},
        copySessions: home => Effect.orDie(writeSession(home, 'session-1', `${askCall}\n`)),
        discard: reason => Effect.sync(() => void discarded.push(reason))
      }

      let isKept: boolean | undefined

      const outcome = yield* agentStepExecutor({
        ...(yield* directories),
        sandbox: 'vm',
        parkedStep: () => Effect.succeed(parkedStep),
        replyCheckEvery: '20 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
        runAgent: (_work, _worktree, given) =>
          Effect.map(given.parks ?? Effect.undefined, kept => {
            isKept = kept

            return { status: 'finished' as const }
          })
      })(
        work(origin, {
          brief: { ...work(origin).brief, harness: 'claude' },
          questionReply: replyPayload
        } satisfies Partial<AgentStepWorkUnit>)
      )

      expect(outcome).toMatchObject({ status: 'deferred' })
      expect(isKept).toBe(true)
      expect(discarded).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
