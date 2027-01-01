import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { herdrCoreProgram } from '@kitman/agent-runtime/environment/herdr-core-program'
import { stepCheckout } from '@kitman/agent-runtime/environment/step-checkout'
import { environmentRoot } from '@kitman/agent-runtime/environment-shell'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import {
  dockerObstacle,
  EngineFilesUnderTest,
  kitmanImage,
  obstacle,
  realEngineTests
} from './environments.test-support'
import { ownHerdrCore } from './own-herdr-core.test-support'
import {
  environmentHerdrVia,
  environmentShellCommand,
  findAgentTerminalAddress,
  guestHerdrCore,
  withResumedEnvironment,
  type TerminalLaunchSpec
} from './run-terminal'

const terminalObstacle =
  dockerObstacle ??
  obstacle ??
  (await Effect.runPromise(
    herdrCoreProgram.pipe(
      Effect.as(undefined),
      Effect.catch(({ message }) => Effect.succeed(message))
    )
  ))

const runSpecInPty = (spec: TerminalLaunchSpec, commands: string, extraEnv: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder()
    let output = ''

    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn([spec.binary, ...spec.args], {
          env: spec.env === undefined ? { ...process.env, ...extraEnv } : { ...spec.env, ...extraEnv },
          terminal: {
            cols: 120,
            rows: 40,
            name: 'xterm-256color',
            data: (_terminal, bytes) => {
              output += decoder.decode(bytes, { stream: true })
            }
          }
        })
      ),
      proc =>
        Effect.gen(function* () {
          proc.kill('SIGKILL')
          yield* Effect.promise(() => proc.exited)
          proc.terminal?.close()
        })
    )

    yield* Effect.sleep('500 millis')
    child.terminal?.write(commands)
    const exitCode = yield* Effect.promise(() => child.exited).pipe(Effect.timeout('30 seconds'))

    return { exitCode, output }
  }).pipe(Effect.scoped)

const Started = Schema.fromJsonString(Schema.Struct({ address: Schema.String }))

const fullScreenProgram = `stty -echo
lines=0 last=
draw() { printf '\\033[?1049h\\033[H\\033[2J[%s] %s:%s.' "$(stty size)" "$lines" "$last"; }
trap draw WINCH
draw
while :; do
  if read -r -t 1 line; then
    lines=$((lines + 1))
    last=$(echo "$line" | tr a-z A-Z)
    draw
  fi
done`

realEngineTests(it => {
  it.effect(
    'opens a shell as the project user in a paused Environment checkout, writes a file, keeps host secrets out, and pauses it again',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const engine = yield* Engine
        const files = yield* EngineFilesUnderTest
        const image = yield* kitmanImage

        const env = yield* Effect.acquireRelease(
          engine.create({
            runnerId: 'runner-1',
            work: { kind: 'agent', runId: 'run-term-1', workUnitId: 'attempt-1', repoBindingId: undefined },
            image,
            cpus: 1,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(env.id)

        const setup = yield* engine.run(env.id, {
          command: ['sh', '-c', `mkdir -p ${stepCheckout} && chown 1000:1000 ${environmentRoot} ${stepCheckout}`],
          user: '0'
        })

        expect((yield* readCommandOutput(setup)).exit?.exitCode).toBe(0)

        yield* engine.pause(env.id)
        const [paused] = yield* engine.list({ runnerId: 'runner-1', runId: 'run-term-1' })

        if (paused === undefined) throw new Error('expected paused Environment')
        expect(paused.state).toBe('paused')

        const ran = yield* withResumedEnvironment(engine, paused, active =>
          runSpecInPty(
            environmentShellCommand(files, active.id, { tty: true }),
            [
              'echo from-terminal > human.txt',
              'whoami > who.txt',
              'id -u > uid.txt',
              'pwd > pwd.txt',
              'printf "%s" "${KITMAN_HOST_CANARY:-clean}" > canary.txt',
              'exit'
            ].join('; ') + '\r',
            { KITMAN_HOST_CANARY: 'do-not-leak-into-vm' }
          )
        )

        expect(ran.exitCode).toBe(0)

        const [afterClose] = yield* engine.list({ runnerId: 'runner-1', runId: 'run-term-1' })
        expect(afterClose?.state).toBe('paused')

        yield* engine.resume(env.id)
        const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim()

        expect(decode(yield* engine.readFile(env.id, `${stepCheckout}/human.txt`, 1024))).toBe('from-terminal')
        expect(decode(yield* engine.readFile(env.id, `${stepCheckout}/who.txt`, 1024))).toBe('kitman')
        expect(decode(yield* engine.readFile(env.id, `${stepCheckout}/uid.txt`, 1024))).toBe('1000')
        expect(decode(yield* engine.readFile(env.id, `${stepCheckout}/pwd.txt`, 1024))).toBe(stepCheckout)
        expect(decode(yield* engine.readFile(env.id, `${stepCheckout}/canary.txt`, 1024))).toBe('clean')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'discovers and takes over the agent terminal inside an Environment, types into it, and hands it back',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(terminalObstacle !== undefined, terminalObstacle)

        const fs = yield* FileSystem.FileSystem
        const engine = yield* Engine
        const files = yield* EngineFilesUnderTest
        const image = yield* kitmanImage

        const env = yield* Effect.acquireRelease(
          engine.create({
            runnerId: 'runner-1',
            work: { kind: 'agent', runId: 'run-attach-1', workUnitId: 'attempt-attach-1', repoBindingId: undefined },
            image,
            cpus: 1,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(env.id)
        yield* engine.writeFile(env.id, guestHerdrCore, yield* fs.readFile(yield* herdrCoreProgram))

        const started = yield* engine.run(env.id, {
          command: ['sh', '-c', `chmod 755 ${guestHerdrCore} && ${guestHerdrCore} ls --json`]
        })

        expect((yield* readCommandOutput(started)).exit?.exitCode).toBe(0)

        const launched = yield* engine.run(env.id, {
          command: [
            guestHerdrCore,
            'run',
            '--bg',
            '--json',
            '--label',
            'kitman.run=run-attach-1',
            '--label',
            'kitman.attempt=attempt-attach-1',
            '--',
            'bash',
            '-c',
            fullScreenProgram
          ]
        })

        const launchedResult = yield* readCommandOutput(launched)
        expect(launchedResult.exit?.exitCode).toBe(0)
        const { address: guestAddress } = yield* Schema.decodeEffect(Started)(launchedResult.output.trim())

        const found = yield* findAgentTerminalAddress(files, env.id, {
          runId: 'run-attach-1',
          stepAttemptId: 'attempt-attach-1'
        })

        expect(found).toBe(guestAddress)

        const core = yield* ownHerdrCore
        yield* core.addMachine('environment', environmentHerdrVia(files, env.id))

        const window = yield* core.attach(`environment/${found}`, { cols: 80, rows: 24 }, '[24 80] 0:.')
        yield* window.type('takeover\r')
        yield* window.shows('[24 80] 1:TAKEOVER.')
        expect(yield* window.detach).toBe(0)

        // Agent's session remains alive and remembers what was typed after hand-back.
        const again = yield* core.attach(`environment/${found}`, { cols: 80, rows: 24 }, '[24 80] 1:TAKEOVER.')
        expect(yield* again.detach).toBe(0)

        expect(
          yield* findAgentTerminalAddress(files, env.id, { runId: 'run-attach-1', stepAttemptId: 'attempt-attach-1' })
        ).toBe(guestAddress)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
