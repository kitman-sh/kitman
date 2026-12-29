import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { type HarnessSpend } from './runner-replica'
import { agentStepExecutor, work } from './agent-step-executor.test-support'

/**
 * An attempt whose session holds `lines`, which ends with `ended` after `endsAfter` (1.5 s), or never by itself.
 * `writesAfterStallCheck` writes the session only once the stall check has begun, as a busy host can.
 */
export const attemptThatSaid = (input: {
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
  readonly watchCommands?: Parameters<typeof agentStepExecutor>[0]['watchCommands']
  /** Fails every heartbeat, as while Kitman is away. */
  readonly unreachable?: true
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
      ...(input.watchCommands === undefined ? undefined : { watchCommands: input.watchCommands }),
      // The stall check waits on the heartbeat, so a busy host cannot stall the attempt before its session is written.
      heartbeat: () =>
        Effect.andThen(
          Effect.andThen(Deferred.succeed(stallChecked, undefined), Deferred.await(sessionWritten)),
          input.unreachable === true
            ? Effect.fail(new Cause.TimeoutError('Kitman cannot be reached'))
            : Effect.succeed({
                settled: input.settled === true,
                outputSubmitted: input.outputSubmitted === true
              })
        ),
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

export const piReply = (fields: JsonObject) => ({
  type: 'message',
  message: { role: 'assistant', content: [], provider: 'anthropic', model: 'opus', ...fields }
})

export const idleInError = { summary: 'The Harness stopped in its error state before it submitted its Output.' }
