import { createSocket } from 'node:dgram'
import { closedNetwork } from '@kitman/agent-runtime/environment/engine-http'
import { EngineConnectionFailed, requestEngine } from '@kitman/agent-runtime/environment/engine-request'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { CliError } from './errors'

/** Where smolvm asks what may leave a VM. A VM made to be mediated never starts or resumes without it. */
export type EgressBinding = { readonly address: string; readonly token: string; readonly mediated: true }

const Machine = Schema.Struct({
  name: Schema.String,
  state: Schema.String,
  pid: Schema.optionalKey(Schema.Int),
  mediationMachineId: Schema.optionalKey(Schema.String)
})

const Executed = Schema.Struct({ exitCode: Schema.Int, stdout: Schema.String, stderr: Schema.String })

const Decisions = Schema.Struct({
  events: Schema.Array(Schema.Struct({ transport: Schema.String, action: Schema.String, destination: Schema.String }))
})

/** smolvm's own API on `socket`, for what the Engine's interface does not offer yet. */
export const mediatedMachines = (socket: string) => {
  const send = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: Schema.Json) =>
    requestEngine(socket, {
      method,
      path: `/api/v1/machines${path}`,
      ...(body === undefined ? undefined : { body: { type: 'application/json', content: JSON.stringify(body) } })
    }).pipe(
      // The server may be restarting.
      Effect.retry({
        while: error => error instanceof EngineConnectionFailed,
        schedule: Schedule.spaced('100 millis')
      }),
      Effect.timeout('50 seconds'),
      Effect.filterOrFail(
        ({ status }) => status >= 200 && status < 300,
        ({ status, body: said }) =>
          new CliError({ message: `${method} ${path} answered ${status}: ${said.toString('utf8')}` })
      ),
      Effect.map(answer => answer.body)
    )

  const ask = <S extends Schema.Constraint>(schema: S, ...request: Parameters<typeof send>) =>
    Effect.flatMap(send(...request), body => Schema.decodeEffect(Schema.fromJsonString(schema))(body.toString('utf8')))

  /** Makes a machine whose name is new, deleted with the scope. */
  const made = <A, E, R>(make: (name: string) => Effect.Effect<A, E, R>) =>
    Effect.acquireRelease(
      Effect.sync(() => `test-${SecureRandom.uuidV4Unsafe()}`),
      name => Effect.ignore(send('DELETE', `/${name}?force=true`))
    ).pipe(Effect.tap(make))

  return {
    /** Makes a machine that asks its binding about each TCP connection. With `allowedHosts`, smolvm looks up no other name. */
    create: (
      image: string,
      options: {
        readonly allowedHosts?: readonly string[]
        readonly diskVolumes?: readonly string[]
        readonly cpus?: number
        readonly memoryMb?: number
        readonly mounts?: readonly { readonly source: string; readonly target: string; readonly readonly: boolean }[]
        readonly env?: Readonly<Record<string, string>>
      } = {}
    ) =>
      made(name =>
        ask(Machine, 'POST', '', {
          name,
          image,
          cpus: 1,
          memoryMb: 1024,
          network: true,
          networkBackend: 'virtio-net',
          allowedCidrs: [],
          egressRules: [...closedNetwork.egressRules, { transport: 'tcp', action: 'redirect' }],
          ...options
        })
      ),
    /** Makes a machine from the saved state in the file `checkpoint`. */
    restore: (checkpoint: string) => made(name => ask(Machine, 'POST', '', { name, from: checkpoint })),
    branch: (name: string) => made(child => ask(Machine, 'POST', `/${name}/branches`, { name: child })),
    /** Starts a machine that can be branched. */
    start: (name: string, egressInterceptor: EgressBinding) =>
      ask(Machine, 'POST', `/${name}/start`, { branchable: true, egressInterceptor }),
    pause: (name: string) => ask(Machine, 'POST', `/${name}/pause`),
    resume: (name: string, egressInterceptor: EgressBinding) =>
      ask(Machine, 'POST', `/${name}/resume`, { egressInterceptor }),
    inspect: (name: string) => ask(Machine, 'GET', `/${name}`),
    /** A running machine's memory, disks and processes, as a file `restore` takes. */
    checkpoint: (name: string) => send('POST', `/${name}/checkpoint`),
    decisions: (name: string) => Effect.map(ask(Decisions, 'GET', `/${name}/mediation-events`), ({ events }) => events),
    /** What a shell script prints in a machine, as its image's user or another; it fails unless it exits with 0. */
    shell: (name: string, script: string, user?: string) =>
      ask(Executed, 'POST', `/${name}/exec`, {
        command: ['sh', '-c', script],
        autoStart: false,
        ...(user === undefined ? undefined : { user })
      }).pipe(
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ exitCode, stderr }) => new CliError({ message: `${script} exited with ${exitCode}: ${stderr}` })
        ),
        Effect.map(({ stdout }) => stdout)
      )
  }
}

/** A UDP port of this machine, and what arrives there. */
export const udpListener = Effect.gen(function* () {
  const received: string[] = []
  const socket = createSocket('udp4', message => received.push(message.toString('utf8')))

  yield* Effect.acquireRelease(
    Effect.callback<void>(resume => {
      socket.bind(0, '127.0.0.1', () => resume(Effect.void))
    }),
    () => Effect.sync(() => socket.close())
  )

  return { port: socket.address().port, received }
})
