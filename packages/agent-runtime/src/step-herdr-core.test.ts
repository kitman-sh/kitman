import * as BunServices from '@effect/platform-bun/BunServices'
import { afterEach, describe, expect, it, vi } from '@effect/vitest'
import { runnerAgentSandboxPolicy, type RunnerStepAttempt } from '@kitman/core'
import { toIso } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import { AgentBackend, type AgentBackendRequest } from './agent-backend'
import { runCommand } from './command'
import { processAlive } from './detached-process.test-support'
import { optionalEnv } from './env'
import { herdrCoreAgentBackendLayer } from './herdr-core-agent-backend'
import { HerdrCore, herdrCoreLayer } from './herdr-core-connection'
import {
  activeHerdrCoreShutdownMarkers,
  herdrCoreServerShutdown,
  serveUnitFromCgroup,
  shutdownMarkersFromAfter,
  stepHerdrCoreEnvironment,
  stepHerdrCores,
  stopUnreferencedShutdownMarkers
} from './step-herdr-core'
import {
  makeStepProcesses,
  stepProcessEnvironment,
  StepProcesses,
  stepProcessesLayer,
  systemProcessTable
} from './step-processes'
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

    return (yield* decodeCore(yield* fs.readFileString(file))).pid
  })

/** Waits for them to end: `herdr-core server stop` returns while its server is still exiting. */
const areGone = (pids: readonly number[]) =>
  Effect.promise(() => vi.waitFor(() => expect(pids.filter(processAlive)).toEqual([]), { timeout: 10_000 }))

const sessionState = (session: string) =>
  Effect.gen(function* () {
    const stateHome = (yield* optionalEnv('XDG_STATE_HOME')) ?? `${yield* optionalEnv('HOME')}/.local/state`

    return `${stateHome}/herdr-core/${session}`
  })

const sessionStateExists = (session: string) =>
  Effect.gen(function* () {
    return yield* (yield* FileSystem.FileSystem).exists(yield* sessionState(session))
  })

const removeSessionState = (session: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* fs.remove(yield* sessionState(session), { recursive: true, force: true })
  }).pipe(Effect.ignore)

const stopSessionWithMarker = (session: string) =>
  Effect.gen(function* () {
    const env = { HC_SESSION: session, HC_SOCKET: '' }
    const shutdown = yield* herdrCoreServerShutdown(env, session)

    yield* Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env })).pipe(
      Effect.ensuring(
        shutdown === undefined
          ? Effect.void
          : stopUnreferencedShutdownMarkers(shutdown.markers, { waitForServeUnit: shutdown.serveUnit })
      )
    )
  })

/** Ends what a failed test leaves in `session`. */
const stopsSession = (session: string) =>
  Effect.addFinalizer(() => stopSessionWithMarker(session).pipe(Effect.andThen(removeSessionState(session))))

/** Ends a script that would otherwise reach the person's own herdr-core. */
const requiresOwnSession = 'case "$HC_SESSION" in kitman-step-*) ;; *) exit 1 ;; esac'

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
  checkHosts: [],
  settled: input.settled,
  executionTimeoutMs: 30_000
})

const stepProcesses = stepProcessesLayer.pipe(Layer.provideMerge(BunServices.layer))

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
          stopSessionWithMarker(runnerSession).pipe(Effect.andThen(removeSessionState(runnerSession)))
        )

        const session = stepHerdrCoreEnvironment(runnerId, id).HC_SESSION
        yield* stopsSession(session)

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
          yield* areGone([own, left, program])
          expect(yield* sessionStateExists(session)).toBe(false)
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
          network: { hosts: [], privateHosts: [] },
          secrets: {},
          repositoryHost: undefined
        })

        expect(ran).toMatchObject([
          { name: 'leaves', status: 'passed' },
          { name: 'next', status: 'passed' }
        ])

        const session = yield* fs.readFileString(`${dir}/leaves.session`)

        expect(session).toMatch(/^kitman-step-/u)
        yield* stopsSession(session)

        const left = yield* readPid(`${dir}/left.json`)
        const program = yield* readPid(`${dir}/program.json`)

        yield* areGone([left, program])
        expect(yield* sessionStateExists(session)).toBe(false)
        expect(yield* fs.readFileString(`${dir}/next.session`)).not.toBe(session)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    "is gone, as another Runner's stays, once the Runner that crashed during the Step or check starts again",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const processes = yield* StepProcesses
        const directory = fs.makeTempDirectoryScoped({ prefix: 'kitman-crash-herdr-' })
        const [check, step, other, stepState] = yield* Effect.all([directory, directory, directory, directory])
        const crashed = `runner-herdr-crashed-${process.pid}`
        const neighbour = `runner-herdr-neighbour-${process.pid}`

        const pidsIn = (dir: string) => Effect.all([readPid(`${dir}/left.json`), readPid(`${dir}/program.json`)])

        const attemptLeaves = (runner: string, dir: string, env: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            const own = stepProcessEnvironment(runner, `attempt-${process.pid}`)

            yield* stopsSession(own.HC_SESSION)
            yield* runCommand('sh', ['-c', leavesHerdrCore(dir)], { env: { ...own, ...env } })

            return yield* pidsIn(dir)
          })

        yield* runLocalChecks({
          checkout: check,
          checks: [
            {
              name: 'leaves',
              command: `${requiresOwnSession}\nprintf %s "$HC_SESSION" > leaves.session\n${leavesHerdrCore(check)}`
            }
          ],
          setup: undefined,
          network: { hosts: [], privateHosts: [] },
          secrets: {},
          repositoryHost: undefined,
          processes: { runnerId: crashed, reap: () => Effect.void }
        })

        const checkSession = yield* fs.readFileString(`${check}/leaves.session`)
        yield* stopsSession(checkSession)

        const left = [
          ...(yield* pidsIn(check)),
          // As OpenCode's Steps have.
          ...(yield* attemptLeaves(crashed, step, { XDG_STATE_HOME: stepState }))
        ]

        const neighbours = yield* attemptLeaves(neighbour, other, {})

        expect(left.filter(processAlive)).toEqual(left)

        yield* processes.reapRunner(crashed)

        yield* areGone(left)
        expect(neighbours.filter(processAlive)).toEqual(neighbours)
        expect(yield* sessionStateExists(checkSession)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(stepProcesses)),
    60_000
  )

  it.live(
    'is gone when a process starts it again while the ended Step is being stopped',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        // A busy machine may take longer to start herdr-core than an ended Step's processes have. It lasts until they end.
        const processes = makeStepProcesses(yield* systemProcessTable, {
          herdrCores: yield* stepHerdrCores,
          termGraceMs: 30_000
        })

        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-late-herdr-' })
        const id = `attempt-late-${process.pid}`
        const env = stepProcessEnvironment(runnerId, id)

        yield* stopsSession(env.HC_SESSION)
        yield* fs.writeFileString(
          `${dir}/late.sh`,
          `late() {\n${leavesHerdrCore(dir)}\nexit\n}\ntrap late TERM\ntouch "${dir}/ready"\nwhile :; do sleep 0.05; done\n`
        )
        yield* runCommand(
          'sh',
          ['-c', `setsid sh "${dir}/late.sh" > /dev/null 2>&1 &\nuntil [ -e "${dir}/ready" ]; do sleep 0.02; done`],
          { env, timeout: '10 seconds' }
        )

        yield* processes.reapAttempt(runnerId, id)

        const left = yield* readPid(`${dir}/left.json`)
        const program = yield* readPid(`${dir}/program.json`)

        yield* areGone([left, program])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})

describe('a herdr-core Kitman cannot stop', () => {
  afterEach(() => vi.unstubAllEnvs())

  /** What removing a Step's session logs where `herdr-core` is `script`, or missing without one. */
  const logged = (script?: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-herdr-stub-' })
      const messages: unknown[] = []

      if (script !== undefined)
        yield* fs.writeFileString(`${bin}/herdr-core`, `#!/bin/sh\n${script}\n`, { mode: 0o755 })

      vi.stubEnv('PATH', bin)

      const cores = yield* stepHerdrCores

      yield* cores
        .remove('runner-1', 'attempt-1')
        .pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void messages.push(message))])))

      return messages
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

  it.live('is logged with its session', () =>
    Effect.gen(function* () {
      expect(yield* logged('echo refused >&2; exit 1')).toEqual([
        [
          'step_herdr_core_left',
          {
            session: stepHerdrCoreEnvironment('runner-1', 'attempt-1').HC_SESSION,
            error: 'herdr-core failed: exit code 1: refused'
          }
        ]
      ])
    })
  )

  it.live('is not logged on a host without herdr-core', () =>
    Effect.gen(function* () {
      expect(yield* logged()).toEqual([])
    })
  )
})

describe('herdr-core shutdown marker cleanup', () => {
  it('extracts hc-serve units and hc-shutdown markers', () => {
    expect(
      serveUnitFromCgroup('0::/user.slice/user-1000.slice/user@1000.service/app.slice/hc-serve-ab12.service')
    ).toBe('hc-serve-ab12.service')
    expect(serveUnitFromCgroup('0::/user.slice/other.service')).toBeUndefined()
    expect(
      shutdownMarkersFromAfter(
        'basic.target hc-shutdown-1111aaaa.service hc-shutdown-1111aaaa.service hc-shutdown-2222bbbb.service'
      )
    ).toEqual(['hc-shutdown-1111aaaa.service', 'hc-shutdown-2222bbbb.service'])
  })

  it.live('stops only unreferenced hc-shutdown markers and never touches live or non-marker units', () =>
    Effect.gen(function* () {
      const stopped: string[] = []

      yield* stopUnreferencedShutdownMarkers(
        [
          'hc-shutdown-dead1.service',
          'hc-shutdown-live1.service',
          'hc-serve-live1.service',
          'hc-shutdown-dead1.service'
        ],
        {
          referenced: Effect.succeed(new Set(['hc-shutdown-live1.service'])),
          stopUnit: unit => Effect.sync(() => void stopped.push(unit))
        }
      )

      expect(stopped).toEqual(['hc-shutdown-dead1.service'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('stops nothing when active hc-serve units cannot be listed', () =>
    Effect.gen(function* () {
      const stopped: string[] = []

      yield* stopUnreferencedShutdownMarkers(['hc-shutdown-dead1.service'], {
        referenced: Effect.undefined,
        stopUnit: unit => Effect.sync(() => void stopped.push(unit))
      })

      expect(stopped).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('stops nothing when its hc-serve unit is still running', () =>
    Effect.gen(function* () {
      const stopped: string[] = []

      const fiber = yield* Effect.forkChild(
        stopUnreferencedShutdownMarkers(['hc-shutdown-dead1.service'], {
          waitForServeUnit: 'hc-serve-still.service',
          serveRunning: () => Effect.succeed(true),
          referenced: Effect.succeed(new Set()),
          stopUnit: unit => Effect.sync(() => void stopped.push(unit))
        })
      )

      for (let tick = 0; tick < 105; tick += 1) yield* TestClock.adjust('100 millis')
      yield* Fiber.join(fiber)

      expect(stopped).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  describe.skipIf(process.platform !== 'linux')('with a stubbed systemctl', () => {
    afterEach(() => vi.unstubAllEnvs())

    const withSystemctlStub = (script: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-systemctl-stub-' })
        const log = `${dir}/calls.log`

        yield* fs.writeFileString(`${dir}/systemctl`, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${script}\n`, {
          mode: 0o755
        })
        vi.stubEnv('PATH', dir)

        const readCalls = fs.readFileString(log).pipe(
          Effect.map(text =>
            text
              .trim()
              .split('\n')
              .filter(line => line.length > 0)
          ),
          Effect.orElseSucceed((): readonly string[] => [])
        )

        return { dir, readCalls }
      })

    it.live('fails safe and passes all running/transitional states when listing hc-serve units', () =>
      Effect.gen(function* () {
        const { readCalls } = yield* withSystemctlStub(
          'printf "%s\\n" "hc-serve-ok1.service loaded active running" "hc-serve-with-hyphen.service loaded active running"'
        )

        expect(yield* activeHerdrCoreShutdownMarkers).toBeUndefined()
        expect(yield* readCalls).toEqual([
          '--user list-units --state=active,activating,reloading,deactivating --no-legend --plain --type=service hc-serve-*'
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('stops nothing when list-units returns an unrecognized hc-serve line', () =>
      Effect.gen(function* () {
        const { readCalls } = yield* withSystemctlStub(
          'printf "%s\\n" "hc-serve-with-hyphen.service loaded active running"'
        )

        yield* stopUnreferencedShutdownMarkers(['hc-shutdown-dead1.service'])

        expect(yield* readCalls).toEqual([
          '--user list-units --state=active,activating,reloading,deactivating --no-legend --plain --type=service hc-serve-*'
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    for (const transitionalState of ['activating', 'reloading'])
      it.live(`waits while its hc-serve unit reports ${transitionalState}`, () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-systemctl-state-' })
          const marker = `${dir}/seen`

          const { readCalls } = yield* withSystemctlStub(`case "$2" in
  show)
    if [ -f "${marker}" ]; then
      printf "inactive\\n"
    else
      : > "${marker}"
      printf "${transitionalState}\\n"
    fi
    ;;
  list-units)
    ;;
esac`)

          yield* stopUnreferencedShutdownMarkers(['hc-shutdown-dead1.service'], {
            waitForServeUnit: 'hc-serve-wait1.service'
          })

          expect(yield* readCalls).toEqual([
            '--user show hc-serve-wait1.service --property=ActiveState --value',
            '--user show hc-serve-wait1.service --property=ActiveState --value',
            '--user list-units --state=active,activating,reloading,deactivating --no-legend --plain --type=service hc-serve-*',
            '--user stop hc-shutdown-dead1.service'
          ])
          expect(yield* fs.exists(marker)).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
  })
})
