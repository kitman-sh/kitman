import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { encodeJsonStringSync } from '@kitman/core/json'
import { networkInterfaces } from 'node:os'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { EngineFilesUnderTest, images, realEngineTests } from './environments.test-support'
import { FreeLoopbackPort, listEnvironmentListeningPorts, openPortsFile, reconcileOpenPorts } from './run-ports'
import { withResumedEnvironment } from './run-terminal'

const hostListenersOnPort = (targetPort: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const parse = (file: string, family: 'tcp4' | 'tcp6') =>
      fs.readFileString(file).pipe(
        Effect.map(content =>
          content
            .split('\n')
            .slice(1)
            .map(line => line.trim().split(/\s+/u))
            .filter(parts => parts[3]?.toUpperCase() === '0A')
            .flatMap(parts => {
              const [addressHex = '', portHex = '0'] = (parts[1] ?? '').split(':')
              const port = Number.parseInt(portHex, 16)

              return port === targetPort ? [{ addressHex: addressHex.toUpperCase(), family, port }] : []
            })
        ),
        Effect.orElseSucceed(() => [])
      )

    const [tcp4, tcp6] = yield* Effect.all([parse('/proc/net/tcp', 'tcp4'), parse('/proc/net/tcp6', 'tcp6')])

    return [...tcp4, ...tcp6]
  })

const isLoopbackListenerHex = (addressHex: string, family: 'tcp4' | 'tcp6') =>
  family === 'tcp4' ? addressHex === '0100007F' : addressHex === '00000000000000000000000001000000'

const nonLoopbackAddresses = () =>
  Object.values(networkInterfaces())
    .flatMap(entries => entries ?? [])
    .filter(entry => !entry.internal && entry.family === 'IPv4')
    .map(entry => entry.address)

const tryHttpGet = (url: string) =>
  Effect.tryPromise({
    try: () =>
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- real loopback probe against a forwarded microVM socket
      fetch(url, { signal: AbortSignal.timeout(3000) }).then(response =>
        response.text().then(body => ({ ok: true as const, status: response.status, body }))
      ),
    catch: error => ({ ok: false as const, error: String(error) })
  }).pipe(Effect.catch(failed => Effect.succeed(failed)))

realEngineTests(it => {
  it.effect(
    'forwards a dev server strictly on host loopback, refuses when stopped, resumes paused for listing, reconciles, and closes when the Run ends',
    () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const files = yield* EngineFilesUnderTest
        const fs = yield* FileSystem.FileSystem
        const setPorts = engine.setPorts

        if (setPorts === undefined) throw new Error('expected Engine.setPorts')

        const env = yield* engine.create({
          runnerId: 'runner-ports-1',
          work: { kind: 'agent', runId: 'run-ports-1', workUnitId: 'attempt-1', repoBindingId: undefined },
          image: images.alpine,
          cpus: 1,
          memory: GiB.make(1)
        })

        let removed = false

        yield* Effect.addFinalizer(() => (removed ? Effect.void : Effect.orDie(engine.remove(env.id))))

        yield* engine.start(env.id)

        // Start a tiny HTTP server inside the Environment on port 18080.
        const startServer = yield* engine.run(env.id, {
          command: [
            'sh',
            '-c',
            `nohup sh -c 'while true; do printf "HTTP/1.1 200 OK\\r\\nContent-Length: 7\\r\\n\\r\\nkitman!" | nc -l -p 18080; done' >/dev/null 2>&1 & echo $! >/tmp/dev.pid; sleep 1`
          ]
        })

        expect((yield* readCommandOutput(startServer)).exit?.exitCode).toBe(0)

        // List listening ports through the Engine.
        const listening = yield* listEnvironmentListeningPorts(engine, env.id)
        expect(listening.some(item => item.port === 18080 && !item.loopbackOnly)).toBe(true)

        // Open on a free host loopback port.
        const hostPort = yield* yield* FreeLoopbackPort
        yield* setPorts(env.id, [{ host: hostPort, guest: 18080 }])

        // AC #1: reachable on host loopback.
        const reachable = yield* tryHttpGet(`http://127.0.0.1:${hostPort}/`)
        expect(reachable).toEqual({ ok: true, status: 200, body: 'kitman!' })

        // AC #3: bound strictly to loopback (127.0.0.1 / ::1), never 0.0.0.0, ::, or LAN IPs.
        const listeners = yield* hostListenersOnPort(hostPort)
        expect(listeners.length).toBeGreaterThan(0)
        expect(listeners.every(item => isLoopbackListenerHex(item.addressHex, item.family))).toBe(true)

        for (const nonLoopback of nonLoopbackAddresses()) {
          const probe = yield* tryHttpGet(`http://${nonLoopback}:${hostPort}/`)
          expect(probe.ok).toBe(false)
        }

        // Case: egress rules stay intact (external connection is refused by Egress).
        const egressCheck = yield* engine.run(env.id, {
          command: ['sh', '-c', 'printf "GET / HTTP/1.0\\r\\nHost: example.com\\r\\n\\r\\n" | nc -w 3 1.1.1.1 80']
        })

        const egressOut = yield* readCommandOutput(egressCheck)
        expect(egressOut.output).not.toContain('Example Domain')
        expect((yield* engine.refusedHosts(env.id)).length).toBeGreaterThan(0)

        // Case: paused Environment is resumed for a listing and paused again afterward.
        yield* engine.pause(env.id)
        const [pausedEnv] = yield* engine.list({ runnerId: 'runner-ports-1', runId: 'run-ports-1' })

        if (pausedEnv === undefined) throw new Error('expected paused Environment')

        expect(pausedEnv.state).toBe('paused')
        expect(pausedEnv.ports).toEqual([{ host: hostPort, guest: 18080 }])

        const pausedListing = yield* withResumedEnvironment(engine, pausedEnv, active =>
          listEnvironmentListeningPorts(engine, active.id)
        )

        expect(pausedListing.some(item => item.port === 18080)).toBe(true)

        const [repausedEnv] = yield* engine.list({ runnerId: 'runner-ports-1', runId: 'run-ports-1' })
        expect(repausedEnv?.state).toBe('paused')

        // Resume and stop the guest dev server: connection fails, mapping stays.
        yield* engine.resume(env.id)

        const stopServer = yield* engine.run(env.id, {
          command: ['sh', '-c', 'kill "$(cat /tmp/dev.pid)" 2>/dev/null || true; pkill -x nc || true; sleep 0.5']
        })

        expect((yield* readCommandOutput(stopServer)).exit?.exitCode).toBe(0)

        const afterStop = yield* tryHttpGet(`http://127.0.0.1:${hostPort}/`)
        expect(afterStop.ok).toBe(false)

        const [stillMapped] = yield* engine.list({ runnerId: 'runner-ports-1', runId: 'run-ports-1' })
        expect(stillMapped?.ports).toEqual([{ host: hostPort, guest: 18080 }])

        // Case: Runner restart reconciliation restores persisted mappings when missing.
        const portsFile = openPortsFile(files.directory)

        yield* fs.writeFileString(
          portsFile,
          encodeJsonStringSync({
            ports: [{ runId: 'run-ports-1', environmentId: env.id, guest: 18080, host: hostPort }]
          })
        )

        yield* setPorts(env.id, [])
        expect(yield* hostListenersOnPort(hostPort)).toEqual([])

        yield* reconcileOpenPorts(engine, portsFile, 'runner-ports-1')
        const [restored] = yield* engine.list({ runnerId: 'runner-ports-1', runId: 'run-ports-1' })
        expect(restored?.ports).toEqual([{ host: hostPort, guest: 18080 }])
        expect(
          (yield* hostListenersOnPort(hostPort)).every(item => isLoopbackListenerHex(item.addressHex, item.family))
        ).toBe(true)

        // AC #2: address is gone once the Run ends (its Environment is removed).
        yield* engine.remove(env.id)
        removed = true

        expect(yield* hostListenersOnPort(hostPort)).toEqual([])
        const afterEnd = yield* tryHttpGet(`http://127.0.0.1:${hostPort}/`)
        expect(afterEnd.ok).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 180_000 }
  )
})
