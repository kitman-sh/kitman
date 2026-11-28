import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { once } from 'node:events'
import { createServer, type AddressInfo, type Server } from 'node:net'

const answer = (status: string) => `HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`

const healthcheckExitCode = (port: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const healthcheck = yield* spawner.spawn(
      ChildProcess.make('bun', [`${import.meta.dirname}/index.ts`, '--healthcheck'], {
        env: { KITMAN_API_PORT: String(port) },
        extendEnv: true
      })
    )

    return yield* healthcheck.exitCode
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

const codeModeCheck = (env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const check = yield* spawner.spawn(
      ChildProcess.make('bun', [`${import.meta.dirname}/index.ts`, '--code-mode-check'], { env, extendEnv: true })
    )

    const [stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(check.stderr)), check.exitCode], {
      concurrency: 2
    })

    return { stderr, exitCode }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('API entry point --healthcheck', () => {
  let api: Server
  let unusedPort: number

  // SAFETY: a TCP server listening on a port reports an AddressInfo, never a pipe name.
  const port = (server: Server) => (server.address() as AddressInfo).port

  beforeAll(() => {
    api = createServer(socket =>
      socket.once('data', request =>
        socket.end(answer(request.toString().startsWith('GET /v1/health ') ? '200 OK' : '404 Not Found'))
      )
    ).listen(0, '127.0.0.1')
    const closed = createServer().listen(0, '127.0.0.1')

    return Promise.all([once(api, 'listening'), once(closed, 'listening')]).then(() => {
      unusedPort = port(closed)
      closed.close()
    })
  })

  afterAll(() => {
    api.close()
  })

  it.live('exits 0 while the API answers its health route', () =>
    Effect.gen(function* () {
      expect(yield* healthcheckExitCode(port(api))).toBe(0)
    })
  )

  it.live('exits non-zero when nothing is listening', () =>
    Effect.gen(function* () {
      expect(yield* healthcheckExitCode(unusedPort)).not.toBe(0)
    })
  )
})

describe('API entry point --code-mode-check', () => {
  it.live(
    'exits 0 once a Code Mode execution has called back into the host, without config or a database',
    () =>
      Effect.gen(function* () {
        expect(yield* codeModeCheck({ POSTGRES_URL: '' })).toEqual({ stderr: '', exitCode: 0 })
      }),
    30_000
  )

  it.live(
    'exits non-zero with the reason when Code Mode cannot start',
    () =>
      Effect.gen(function* () {
        const result = yield* codeModeCheck({ SECURE_EXEC_SIDECAR_BIN: '/bin/false' })

        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain('Code Mode secure-exec could not start')
      }),
    30_000
  )
})
