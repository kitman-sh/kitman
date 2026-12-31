import { describe, expect, it } from '@effect/vitest'
import {
  CommandEvent,
  EngineRefused,
  type EngineValue,
  type Environment,
  type EnvironmentPort
} from '@kitman/agent-runtime/environment/engine'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { OpenRunnerEngine } from './runner-engine'
import {
  closeRunPortCommand,
  FreeLoopbackPort,
  listRunPortsCommand,
  mergeListeningPorts,
  openPortsFile,
  openRunPortCommand,
  parseProcNetTcp,
  reconcileOpenPorts
} from './run-ports'
import { engineOf } from './runner-engine'
import { cliTest } from './test-support'

const sampleTcp4 = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 100 1 0 100 0 0 10 0
   1: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 101 1 0 100 0 0 10 0
   2: 0100007F:9999 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000  1000        0 102 1 0 100 0 0 10 0
`

const sampleTcp6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 200 1 0 100 0 0 10 0
   1: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 201 1 0 100 0 0 10 0
   2: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 202 1 0 100 0 0 10 0
`

const makeEnv = (overrides: Partial<Environment> = {}): Environment => ({
  id: 'env-1',
  runnerId: 'runner-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'attempt-1', repoBindingId: 'repo-1' },
  state: 'running',
  ...overrides
})

const makeFakeEngine = (
  initialEnvs: readonly Environment[],
  options: {
    readonly events?: string[]
    readonly procOutput?: string
    readonly setPorts?: (id: string, ports: readonly EnvironmentPort[]) => Effect.Effect<void, EngineRefused>
  } = {}
) => {
  let envs = initialEnvs.map(item => ({ ...item }))
  const events = options.events ?? []

  const engine: Partial<EngineValue> = {
    list: () => Effect.sync(() => envs),
    resume: id =>
      Effect.sync(() => {
        events.push(`resume:${id}`)
        envs = envs.map(item => (item.id === id ? { ...item, state: 'running' as const } : item))
      }),
    pause: id =>
      Effect.sync(() => {
        events.push(`pause:${id}`)
        envs = envs.map(item => (item.id === id ? { ...item, state: 'paused' as const } : item))
      }),
    run: () => Effect.succeed({ environment: 'env-1', id: 'cmd-1' }),
    follow: () =>
      Stream.fromIterable([
        CommandEvent.Output({
          bytes: new TextEncoder().encode(options.procOutput ?? `${sampleTcp4}\n---KITMAN-TCP6---\n${sampleTcp6}`),
          next: 100
        }),
        CommandEvent.Exited({ exit: { exitCode: 0 } })
      ]),
    setPorts: (id, ports) => {
      events.push(`setPorts:${id}:${JSON.stringify(ports)}`)

      if (options.setPorts !== undefined) return options.setPorts(id, ports)

      envs = envs.map(item => {
        if (item.id !== id) return item
        const { ports: _ignored, ...rest } = item

        return ports.length === 0 ? rest : { ...rest, ports: [...ports] }
      })

      return Effect.void
    }
  }

  return {
    // SAFETY: test double implementing only the Engine methods exercised by run-ports helpers.
    engine: engine as EngineValue,
    envs: () => envs,
    events
  }
}

describe('run-ports', () => {
  it('parses /proc/net/tcp and /proc/net/tcp6 LISTEN entries and deduplicates favoring non-loopback', () => {
    const tcp4 = parseProcNetTcp(sampleTcp4, 'tcp4')
    const tcp6 = parseProcNetTcp(sampleTcp6, 'tcp6')
    const merged = mergeListeningPorts([...tcp4, ...tcp6], [{ host: 43210, guest: 3000 }])

    expect(merged).toEqual([
      {
        port: 3000,
        address: '0.0.0.0',
        family: 'tcp4',
        loopbackOnly: false,
        host: 43210,
        url: 'http://127.0.0.1:43210'
      },
      { port: 5173, address: '127.0.0.1', family: 'tcp4', loopbackOnly: true },
      { port: 8080, address: '127.0.0.1', family: 'tcp6', loopbackOnly: true }
    ])
  })

  it.effect('refuses to touch the Engine when the API denies the caller', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let engineTouched = false

        const failure = yield* openRunPortCommand({
          // SAFETY: test double providing only `authorizeRunPorts` for this unit test.
          client: {
            authorizeRunPorts: () =>
              Effect.fail(
                new KitmanClientError({
                  operation: 'authorizeRunPorts',
                  status: 403,
                  code: 'forbidden',
                  message: "Only runner-1's owner may access ports on it."
                })
              )
          } as never,
          runId: 'run-1',
          portArg: '3000'
        }).pipe(
          Effect.provideService(OpenRunnerEngine, () =>
            Effect.sync(() => {
              engineTouched = true

              return makeFakeEngine([makeEnv()]).engine
            })
          ),
          Effect.flip
        )

        expect(failure).toMatchObject({ status: 403 })
        expect(engineTouched).toBe(false)
      })
    )
  )

  it.effect('resumes a paused Environment to list listening ports and pauses it again', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const fake = makeFakeEngine([makeEnv({ state: 'paused', ports: [{ host: 45678, guest: 3000 }] })])

        const result = yield* listRunPortsCommand({
          // SAFETY: test double providing only `authorizeRunPorts` for this unit test.
          client: {
            authorizeRunPorts: () => Effect.succeed({ runId: 'run-1', runnerId: 'runner-1', action: 'list' as const })
          } as never,
          runId: 'run-1'
        }).pipe(Effect.provideService(OpenRunnerEngine, () => Effect.succeed(fake.engine)))

        expect(fake.events).toEqual(['resume:env-1', 'pause:env-1'])
        expect(result.ports.find(item => item.port === 3000)).toMatchObject({
          host: 45678,
          url: 'http://127.0.0.1:45678'
        })
      })
    )
  )

  it.effect(
    'retries on PORT_IN_USE, persists the mapping, is idempotent, closes cleanly, and reconciles on restart',
    () =>
      cliTest(root =>
        Effect.gen(function* () {
          const candidates = [40001, 40002]
          let attempt = 0

          const fake = makeFakeEngine([makeEnv()], {
            setPorts: (_id, ports) => {
              if (ports.some(item => item.host === 40001))
                return Effect.fail(new EngineRefused({ operation: 'set ports', reason: 'PORT_IN_USE' }))

              return Effect.void
            }
          })

          const client = {
            authorizeRunPorts: (_runId: string, input: { action: 'list' | 'open' | 'close'; port?: number }) =>
              Effect.succeed({
                runId: 'run-1',
                runnerId: 'runner-1',
                action: input.action,
                ...(input.port === undefined ? undefined : { port: input.port })
              })
          }

          const opened = yield* openRunPortCommand({
            // SAFETY: test double providing only `authorizeRunPorts`.
            client: client as never,
            runId: 'run-1',
            portArg: '3000'
          }).pipe(
            Effect.provideService(OpenRunnerEngine, () => Effect.succeed(fake.engine)),
            Effect.provideService(
              FreeLoopbackPort,
              Effect.sync(() => candidates[attempt++] ?? 40003)
            )
          )

          expect(opened).toMatchObject({ guest: 3000, host: 40002, url: 'http://127.0.0.1:40002', alreadyOpen: false })

          // Reconcile after Runner restart when Engine reports no ports yet: restores saved mapping.
          const { files } = yield* engineOf('runner-1')
          const restarted = makeFakeEngine([makeEnv()])
          yield* reconcileOpenPorts(restarted.engine, openPortsFile(files.directory), 'runner-1')
          expect(restarted.envs()[0]?.ports).toEqual([{ host: 40002, guest: 3000 }])

          // Idempotent re-open returns existing host port.
          const again = yield* openRunPortCommand({
            // SAFETY: test double providing only `authorizeRunPorts`.
            client: client as never,
            runId: 'run-1',
            portArg: '3000'
          }).pipe(Effect.provideService(OpenRunnerEngine, () => Effect.succeed(restarted.engine)))

          expect(again).toMatchObject({ guest: 3000, host: 40002, alreadyOpen: true })

          // Close removes mapping from Engine and persisted file.
          const closed = yield* closeRunPortCommand({
            // SAFETY: test double providing only `authorizeRunPorts`.
            client: client as never,
            runId: 'run-1',
            portArg: '3000'
          }).pipe(Effect.provideService(OpenRunnerEngine, () => Effect.succeed(restarted.engine)))

          expect(closed.closed).toBe(true)
          expect(restarted.envs()[0]?.ports).toBeUndefined()

          const fs = yield* FileSystem.FileSystem
          const saved = yield* fs.readFileString(openPortsFile(files.directory))
          expect(decodeJsonStringSync(saved)).toEqual({ ports: [] })
          expect(root.length).toBeGreaterThan(0)
        })
      )
  )
})
