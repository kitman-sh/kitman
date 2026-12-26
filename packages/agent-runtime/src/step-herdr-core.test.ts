import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runnerAgentSandboxPolicy, type RunnerStepAttempt } from '@kitman/core'
import { toIso } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { AgentBackend, type AgentBackendRequest } from './agent-backend'
import { runCommand } from './command'
import { processAlive, stopProcess } from './detached-process.test-support'
import { optionalEnv } from './env'
import { herdrCoreAgentBackendLayer } from './herdr-core-agent-backend'
import { HerdrCore, herdrCoreLayer } from './herdr-core-connection'
import { stepHerdrCoreEnvironment } from './step-herdr-core'
import { stepProcessesLayer } from './step-processes'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import { runLocalChecks } from './verification-executor'

/** A sandboxed check reaches no herdr-core socket. */
const herdrCoreRuns =
  unixSocketsAllowed &&
  (await Effect.runPromise(
    Effect.gen(function* () {
      if ((yield* optionalEnv('KITMAN_CHECK_SANDBOX')) !== undefined) return false

      return yield* runCommand('herdr-core', ['--version']).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    }).pipe(Effect.provide(BunServices.layer))
  ))

const decodeCore = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite })))

const decodeStopped = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ stopped: Schema.Boolean })))

const readPid = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { pid } = yield* decodeCore(yield* fs.readFileString(file))

    yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

    return pid
  })

const removeSessionState = (session: string) =>
  Effect.ignore(runCommand('sh', ['-c', `rm -rf "\${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/${session}"`]))

/** Ends a script that would otherwise reach the person's own herdr-core. */
const requiresOwnSession = '[ -n "$HC_SESSION" ] || exit 1'

/** Leaves a herdr-core running a program, whose environments name no attempt or check Kitman could find them by. */
const leavesHerdrCore = (
  dir: string
) => `env -i PATH="$PATH" HOME="$HOME" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" XDG_STATE_HOME="$XDG_STATE_HOME" HC_SESSION="$HC_SESSION" herdr-core server start > "${dir}/left.json"
herdr-core run --bg --name left env -i sleep 300 > /dev/null
herdr-core get left --json > "${dir}/program.json"`

/** A stand-in for Pi, which works once it is sent its brief. */
const agentScript = (dir: string) => `#!/bin/sh
${requiresOwnSession}
status() { printf '\\033]7501;state=%s\\033\\\\' "$1"; }
stty -icanon -echo
status idle
dd bs=1 count=1 > /dev/null 2>&1
status working
herdr-core server start > "${dir}/own.json"
herdr-core server stop > "${dir}/stopped.json"
${leavesHerdrCore(dir)}
touch "${dir}/submitted"
status done
sleep 300
`

const runnerId = `runner-herdr-session-${process.pid}`

const attempt = (id: string): RunnerStepAttempt =>
  // SAFETY: a fixed, schema-valid claimed step attempt; the literal widens its tagged unions.
  ({
    kind: 'step_attempt',
    attempt: {
      id,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      runId: 'run-1',
      loopId: 'loop-1',
      stepSnapshotId: 'snapshot-1',
      stepKey: 'implement',
      sequence: 1,
      required: true,
      attempt: 1,
      status: 'waiting',
      inputManifest: { manifestVersion: 1, assembledAt: toIso(0), entries: [] },
      execution: { metadata: {} },
      reviewEvidence: [],
      lease: {
        ownerId: runnerId,
        runnerReplicaId: 'replica-1',
        leaseId: 'lease-1',
        fencingToken: 'fence-1',
        capacitySlot: 'replica-1:slot:1',
        expiresAt: toIso(60_000)
      },
      createdAt: toIso(0),
      updatedAt: toIso(0)
    },
    step: {
      title: 'Implement',
      implementation: { kind: 'agent', agentId: 'agent-1', taskIdRef: 'task.id', runtimeKind: 'herdr' },
      inputSchemaRef: { kind: 'typebox_ref', name: 'task-execution-input' },
      outputSchemaRef: { kind: 'typebox_ref', name: 'task-execution-output' },
      allowedCapabilities: [{ capability: 'execute_agent' }],
      retryPolicy: { maxAttempts: 1, backoff: 'none' },
      timeoutPolicy: { timeoutSeconds: 900 },
      metadata: {}
    }
  }) as RunnerStepAttempt

const stepRequest = (input: {
  readonly id: string
  readonly workspace: string
  readonly path: string
  readonly settled: Effect.Effect<boolean>
}): AgentBackendRequest => ({
  runnerId,
  sharedRunner: false,
  attempt: attempt(input.id),
  workspace: { path: input.workspace },
  launch: {
    brief: { stepAttemptId: input.id, harness: 'pi', prompt: 'Do the Task.', outputSchema: { type: 'object' } },
    stepCredential: 'ksa1.credential',
    apiUrl: 'https://kitman.test',
    kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
    preflight: () => Effect.void
  },
  sandbox: {
    backend: 'host',
    // The workspace holds the stand-in for Pi.
    policy: { ...runnerAgentSandboxPolicy(), environment: { PATH: `${input.workspace}:${input.path}` } }
  },
  settled: input.settled,
  executionTimeoutMs: 30_000
})

describe.skipIf(!herdrCoreRuns)('the herdr-core a Step or check reaches', () => {
  it.live(
    "is its own: stopping it leaves the Runner's and another Step's terminal running, and it is gone once the Step ends",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-herdr-' })
        const runnerSession = `kitman-test-runner-${process.pid}`
        const id = `attempt-herdr-session-${process.pid}`

        const runnerCore = (args: readonly string[]) =>
          runCommand('herdr-core', args, { env: { HC_SESSION: runnerSession } })

        const path = (yield* optionalEnv('PATH')) ?? ''

        yield* fs.writeFileString(`${dir}/pi`, agentScript(dir))
        yield* fs.chmod(`${dir}/pi`, 0o755)

        yield* Effect.addFinalizer(() =>
          Effect.ignore(runnerCore(['server', 'stop'])).pipe(
            Effect.andThen(removeSessionState(runnerSession)),
            Effect.andThen(removeSessionState(stepHerdrCoreEnvironment(id).HC_SESSION))
          )
        )

        const core = herdrCoreLayer({ session: runnerSession }).pipe(Layer.provide(BunServices.layer))

        yield* Effect.gen(function* () {
          const connection = yield* (yield* HerdrCore).connect

          const otherStep = yield* connection.run({
            argv: ['sleep', '300'],
            noParent: true,
            labels: { 'kitman.attempt': 'another-attempt' }
          })

          const before = yield* decodeCore(yield* runnerCore(['server', 'status', '--json']))

          const outcome = yield* AgentBackend.use(backend =>
            backend.execute(
              stepRequest({
                id,
                workspace: dir,
                path,
                settled: fs.exists(`${dir}/submitted`).pipe(Effect.orElseSucceed(() => false))
              })
            )
          )

          expect(outcome).toEqual({ status: 'settled' })
          expect(yield* decodeStopped(yield* fs.readFileString(`${dir}/stopped.json`))).toEqual({ stopped: true })
          expect(yield* decodeCore(yield* runnerCore(['server', 'status', '--json']))).toEqual(before)
          expect((yield* connection.get(otherStep.address)).state).toBe('live')

          const own = yield* readPid(`${dir}/own.json`)
          const left = yield* readPid(`${dir}/left.json`)
          const program = yield* readPid(`${dir}/program.json`)

          expect(own).not.toBe(before.pid)
          expect(left).not.toBe(before.pid)
          expect([own, left, program].filter(processAlive)).toEqual([])
        }).pipe(
          Effect.provide(
            herdrCoreAgentBackendLayer({
              teardownDelayMs: 0,
              idleGraceMs: 30,
              outputPollMs: 10,
              home: dir,
              sandboxBackends: ['host']
            }).pipe(Layer.provide(stepProcessesLayer), Layer.provideMerge(core))
          )
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'is gone, with what it runs, once the check that started it ends',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-check-herdr-' })

        const ran = yield* runLocalChecks({
          checkout: dir,
          checks: [
            {
              name: 'leaves',
              command: `${requiresOwnSession}\nprintf %s "$HC_SESSION" > leaves.session\n${leavesHerdrCore(dir)}`
            },
            { name: 'next', command: `${requiresOwnSession}\nprintf %s "$HC_SESSION" > next.session` }
          ],
          setup: undefined,
          network: [],
          secrets: {},
          repositoryHost: undefined
        })

        expect(ran).toMatchObject([
          { name: 'leaves', status: 'passed' },
          { name: 'next', status: 'passed' }
        ])

        const session = yield* fs.readFileString(`${dir}/leaves.session`)

        yield* Effect.addFinalizer(() => removeSessionState(session))

        const left = yield* readPid(`${dir}/left.json`)
        const program = yield* readPid(`${dir}/program.json`)

        expect([left, program].filter(processAlive)).toEqual([])
        expect(yield* fs.readFileString(`${dir}/next.session`)).not.toBe(session)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})
