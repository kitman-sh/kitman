import { createHttpProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { connect } from 'node:net'
import { runCommand } from './command'
import { freePort, lateService, listening, portOf, sendThenRead } from './half-close.test-support'
import { startHalfCloseDecoder } from './half-close-relay'
import { halfCloseListener } from './verification-executor'

/**
 * A `docker` that logs each call as a JSON line and answers like the host's. Like Docker, it binds a missing source as
 * an empty directory: a helper script that is not a file exits, `--rm` removes its container, and connecting it fails.
 */
const fakeDocker = `#!${process.execPath}
import { appendFileSync, existsSync, statSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\\n')
const removed = process.env.FAKE_DOCKER_LOG + '.removed'
const value = flag => args[args.indexOf(flag) + 1]
if (args[0] === 'run') {
  const scripts = args.flatMap((arg, index) => (args[index - 1] === '--volume' && arg.includes(':/kitman/') ? [arg.split(':')[0]] : []))
  if (scripts.some(source => !existsSync(source) || !statSync(source).isFile())) appendFileSync(removed, value('--name') + '\\n')
} else if (args[0] === 'network' && args[1] === 'connect') {
  const container = args.at(-1)
  if (existsSync(removed) && (await Bun.file(removed).text()).split('\\n').includes(container)) {
    console.error('Error response from daemon: Container ' + container + ' is marked for removal and cannot be connected or disconnected to the network')
    process.exit(1)
  }
} else if (args[0] === 'inspect') console.log('10.0.0.2')
else if (args[0] === 'port') console.log('127.0.0.1:40000')
else if (args.includes('version')) console.log('28.0.0')
`

/** Each `--volume` that mounts a helper script at `/kitman/<name>`, by name, to its host source. */
const helperScriptMounts = (calls: readonly (readonly string[])[]) =>
  calls.flatMap(args =>
    args.flatMap((arg, index) => {
      const [source, target] = arg.split(':')

      return args[index - 1] === '--volume' && target?.startsWith('/kitman/') === true
        ? [{ name: target.slice('/kitman/'.length), source: source ?? '' }]
        : []
    })
  )

/** Whether something listens on `port` of `127.0.0.1`. */
const accepting = (port: number) =>
  Effect.callback<boolean>(resume => {
    const client = connect({ host: '127.0.0.1', port }, () => {
      client.destroy()
      resume(Effect.succeed(true))
    })

    client.on('error', () => resume(Effect.succeed(false)))
  })

const decodeCall = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      checkDocker: Schema.String,
      dockerSandbox: Schema.String,
      halfCloseEncoder: Schema.Array(Schema.String),
      linkProbe: Schema.Array(Schema.String)
    })
  )
)

describe('a compiled Runner', () => {
  it.live(
    'mounts and runs its helper scripts from real files on the host, so a pipeline check and a docker sandbox start',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.join(import.meta.dirname, '..', '..', '..')
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-compiled-helpers-' })
        const binary = path.join(dir, 'probe')
        const log = path.join(dir, 'docker.log')
        const bin = path.join(dir, 'bin')
        const home = path.join(dir, 'home')

        yield* fs.makeDirectory(bin)
        yield* fs.makeDirectory(home)
        yield* fs.writeFileString(path.join(bin, 'docker'), fakeDocker)
        yield* fs.chmod(path.join(bin, 'docker'), 0o755)

        yield* runCommand(
          process.execPath,
          [
            path.join(root, 'scripts', 'compile-kitman.ts'),
            path.join(root, 'packages', 'agent-runtime', 'fixtures', 'compiled-helper-scripts.probe.ts'),
            `bun-${process.platform}-${process.arch}`,
            binary,
            '--helper-scripts'
          ],
          { cwd: root, timeout: '5 minutes' }
        )

        const printed = yield* runCommand(binary, ['probe'], {
          cwd: dir,
          // A loaded Runner host takes over a minute to start both; the test's own 10-minute timeout still bounds it.
          timeout: '5 minutes',
          env: {
            PATH: `${bin}:${yield* Config.String('PATH')}`,
            HOME: home,
            XDG_CACHE_HOME: path.join(home, '.cache'),
            XDG_DATA_HOME: path.join(home, '.local', 'share'),
            FAKE_DOCKER_LOG: log
          }
        })

        const calls = yield* Effect.forEach((yield* fs.readFileString(log)).trim().split('\n'), line =>
          decodeCall(line)
        )

        const mounts = helperScriptMounts(calls)

        const { halfCloseEncoder, linkProbe, ...outcome } = yield* decodeOutcome(
          printed.trim().split('\n').at(-1) ?? ''
        )

        expect(outcome).toEqual({ checkDocker: 'started', dockerSandbox: 'started' })
        const [bun, halfCloseRelay = ''] = halfCloseEncoder

        expect(bun).toBe(binary)
        expect(halfCloseRelay).toMatch(new RegExp(`^${dir}/`))
        expect(yield* fs.readFileString(halfCloseRelay)).toBe(
          yield* fs.readFileString(path.join(import.meta.dirname, 'half-close-relay.ts'))
        )

        for (const [index, name] of ['unresolved-dependencies.ts', 'jsonc.ts'].entries())
          expect(yield* fs.readFileString(linkProbe[index] ?? '')).toBe(
            yield* fs.readFileString(path.join(import.meta.dirname, name))
          )

        // A pipeline check in srt runs the encoder its daemon gave, with the compiled Runner as its Bun.
        const servicePort = yield* portOf(yield* lateService)

        const decoder = yield* Effect.acquireRelease(
          Effect.promise(() => startHalfCloseDecoder({ port: 0, targetPort: servicePort })),
          server => Effect.sync(() => server.close())
        )

        const proxy = yield* listening(createHttpProxyServer({ filter: () => true }))
        const listenPort = yield* freePort

        yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
          ChildProcess.make('sh', ['-c', halfCloseListener(halfCloseEncoder, listenPort, yield* portOf(decoder))], {
            env: { HTTP_PROXY: `http://127.0.0.1:${yield* portOf(proxy)}` },
            extendEnv: true,
            stderr: 'inherit'
          })
        )

        yield* accepting(listenPort).pipe(
          Effect.filterOrFail(accepted => accepted),
          Effect.retry({ schedule: Schedule.spaced('100 millis'), times: 100 })
        )

        expect(yield* sendThenRead({ host: '127.0.0.1', port: listenPort }, 'job')).toBe('output of job')

        for (const mount of mounts) {
          expect(mount.source, `${mount.name} is mounted from outside the Runner's own files`).toMatch(
            new RegExp(`^${dir}/`)
          )
          expect(yield* fs.readFileString(mount.source).pipe(Effect.orElseSucceed(() => 'not a readable file'))).toBe(
            yield* fs.readFileString(path.join(import.meta.dirname, mount.name))
          )
        }

        expect(mounts.map(mount => mount.name).toSorted()).toEqual([
          'egress-proxy.ts',
          'egress-proxy.ts',
          'tcp-forwarder.ts'
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    600_000
  )
})
