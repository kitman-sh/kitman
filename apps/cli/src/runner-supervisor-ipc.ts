import { timingSafeEqualText } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Config from 'effect/Config'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import { connect, createServer, type Socket } from 'node:net'

/**
 * A supervisor stays on the `kitman` that started the service while its workers move to later ones, so messages and
 * their fields are only ever added, and either side ignores what it does not know.
 */
export const supervisorProtocolVersion = 1

/** How much of a Runner's budget a worker's work takes. */
const Usage = { io: Schema.Finite, compute: Schema.Finite, exclusive: Schema.Finite }

export const WorkerHeld = Schema.Struct({
  ...Usage,
  activeRunIds: Schema.Array(Schema.String),
  activeAttemptIds: Schema.Array(Schema.String)
})

/** What a worker holds: slots of each pool, how many of them `exclusive`, its Runs and its attempts. */
export type WorkerHeld = typeof WorkerHeld.Type

const Hello = Schema.TaggedStruct('hello', {
  protocolVersion: Schema.Finite,
  token: Schema.String,
  workerId: Schema.String
})

const PermitRequest = { requestId: Schema.String }

export const WorkerMessage = Schema.Union([
  /** It registered its replica, was heard by Kitman and opened its Runner RPC. */
  Schema.TaggedStruct('ready', {}),
  /** It stops for a Problem only a person can fix. */
  Schema.TaggedStruct('stopped', { reason: Schema.String }),
  /** Asks for a worker of release `version` beside it. */
  Schema.TaggedStruct('handoff', { version: Schema.String, kitman: Schema.String }),
  /** Its work ended and it is about to exit; asks whether it is the last to. */
  Schema.TaggedStruct('leaving', {}),
  /** `final` once it claims nothing more, so what it holds only shrinks. */
  Schema.TaggedStruct('occupied', { ...WorkerHeld.fields, final: Schema.Boolean }),
  Schema.TaggedStruct('request_compute_permit', PermitRequest),
  /** Also withdraws a request not granted yet. */
  Schema.TaggedStruct('release_compute_permit', PermitRequest),
  Schema.TaggedStruct('compute_permit_granted', PermitRequest)
]).pipe(Schema.toTaggedUnion('_tag'))

export type WorkerMessage = typeof WorkerMessage.Type

export const SupervisorMessage = Schema.Union([
  /** What the workers older than this one hold; the first tells a worker beside others that it may claim. */
  Schema.TaggedStruct('occupied', {
    ...Usage,
    drainingRunIds: Schema.Array(Schema.String),
    hasDrainingWork: Schema.Boolean
  }),
  Schema.TaggedStruct('handoff_ready', {}),
  Schema.TaggedStruct('handoff_failed', { reason: Schema.String }),
  /** The answer to `leaving`: whether no worker goes on or still leaves after it. */
  Schema.TaggedStruct('may_leave', { last: Schema.Boolean }),
  Schema.TaggedStruct('request_compute_permit', PermitRequest),
  Schema.TaggedStruct('release_compute_permit', PermitRequest),
  Schema.TaggedStruct('compute_permit_granted', PermitRequest),
  /** Attempts of a worker that crashed, whose processes are still to be stopped. */
  Schema.TaggedStruct('reap_attempts', { attemptIds: Schema.Array(Schema.String) })
]).pipe(Schema.toTaggedUnion('_tag'))

export type SupervisorMessage = typeof SupervisorMessage.Type

const decodeAddress = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))

const decodeHello = Schema.decodeUnknownOption(Schema.fromJsonString(Hello))

const decodeWorkerMessage = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerMessage))

const decodeSupervisorMessage = Schema.decodeUnknownOption(Schema.fromJsonString(SupervisorMessage))

/** Longer than any message: a peer that sends more without a line break speaks something else. */
const maxLineLength = 4 * 1024 * 1024

/** How long a connection may take to say who it is. */
const helloWithinMs = 5_000

const loopback = '127.0.0.1'

const onLines = (socket: Socket, take: (line: string) => void) => {
  let buffered = ''

  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    const lines = (buffered + chunk).split('\n')

    buffered = lines.pop() ?? ''

    for (const line of lines) if (!socket.destroyed) take(line)

    if (buffered.length > maxLineLength) socket.destroy()
  })
}

const sender =
  <Message extends SupervisorMessage | WorkerMessage>(socket: Socket) =>
  (message: Message) =>
    Effect.sync(() => {
      if (!socket.destroyed) socket.write(`${encodeJsonStringSync(message)}\n`)
    })

export class SupervisorUnavailable extends Data.TaggedError('SupervisorUnavailable')<{ readonly reason: string }> {
  override get message() {
    return `The Runner's worker lost its supervisor: ${this.reason}`
  }
}

/** A worker's connection, as its supervisor sees it. */
export type WorkerConnection = {
  readonly workerId: string
  readonly send: (message: SupervisorMessage) => Effect.Effect<void>
}

/** Listens for workers on a loopback port of its own; one that does not send `token` first is cut off. */
export const listenForWorkers = (input: {
  readonly token: string
  readonly connected: (connection: WorkerConnection) => void
  readonly received: (workerId: string, message: WorkerMessage) => void
  readonly closed: (workerId: string) => void
}) => {
  const sockets = new Set<Socket>()

  const server = createServer(socket => {
    let workerId: string | undefined

    sockets.add(socket)
    socket.setTimeout(helloWithinMs, () => socket.destroy())
    // Its `close` follows, which is all that matters of an error.
    socket.on('error', () => undefined)
    socket.on('close', () => {
      sockets.delete(socket)

      if (workerId !== undefined) input.closed(workerId)
    })

    onLines(socket, line => {
      if (workerId !== undefined) {
        const message = decodeWorkerMessage(line)

        if (Option.isSome(message)) input.received(workerId, message.value)

        return
      }

      const hello = decodeHello(line)

      if (
        Option.isNone(hello) ||
        hello.value.protocolVersion !== supervisorProtocolVersion ||
        !timingSafeEqualText(hello.value.token, input.token)
      )
        return void socket.destroy()

      socket.setTimeout(0)
      workerId = hello.value.workerId
      input.connected({ workerId, send: sender<SupervisorMessage>(socket) })
    })
  })

  return Effect.acquireRelease(
    Effect.callback<number, SupervisorUnavailable>(resume => {
      server.once('error', error => resume(Effect.fail(new SupervisorUnavailable({ reason: error.message }))))
      server.listen(0, loopback, () => {
        resume(
          Option.match(decodeAddress(server.address()), {
            onNone: () => Effect.fail(new SupervisorUnavailable({ reason: 'it has no port' })),
            onSome: ({ port }) => Effect.succeed(port)
          })
        )
      })
    }),
    () =>
      Effect.sync(() => {
        server.close()

        for (const socket of sockets) socket.destroy()
      })
  )
}

/**
 * How a supervisor starts a worker: `cold` alone, by `handoff` beside the one that claims, or as the `replacement` of
 * one that crashed, beside workers that only finish.
 */
export type WorkerMode = 'cold' | 'handoff' | 'replacement'

export const workerModeOf = (mode: string | undefined): WorkerMode =>
  mode === 'handoff' || mode === 'replacement' ? mode : 'cold'

export type WorkerEnvironment = {
  readonly port: number
  readonly token: string
  readonly workerId: string
  readonly mode: WorkerMode
}

const variables = {
  port: 'KITMAN_SUPERVISOR_PORT',
  token: 'KITMAN_SUPERVISOR_TOKEN',
  workerId: 'KITMAN_WORKER_ID',
  mode: 'KITMAN_WORKER_MODE'
} as const

export const workerVariables = (environment: WorkerEnvironment) => ({
  [variables.port]: String(environment.port),
  [variables.token]: environment.token,
  [variables.workerId]: environment.workerId,
  [variables.mode]: environment.mode
})

const forgetWorkerVariables = () => {
  // oxlint-disable-next-line effecttsgo/process-env -- a Config reads the environment, and cannot take from it
  for (const name of Object.values(variables)) delete process.env[name]
}

/** What this process was given as a supervisor's worker; undefined when it is none. What it starts does not inherit it. */
export const takeWorkerEnvironment = Effect.gen(function* () {
  const found = yield* Config.all({
    port: Config.option(Config.Int(variables.port)),
    token: Config.option(Config.String(variables.token)),
    workerId: Config.option(Config.String(variables.workerId)),
    mode: Config.option(Config.String(variables.mode))
  })

  yield* Effect.sync(forgetWorkerVariables)

  if (Option.isNone(found.port) || Option.isNone(found.token) || Option.isNone(found.workerId)) return undefined

  return {
    port: found.port.value,
    token: found.token.value,
    workerId: found.workerId.value,
    mode: workerModeOf(Option.getOrUndefined(found.mode))
  } satisfies WorkerEnvironment
})

/** Connects a worker to its supervisor until the scope closes, once what it sent has left. */
export const connectToSupervisor = ({ port, token, workerId }: WorkerEnvironment) =>
  Effect.gen(function* () {
    const messages = yield* Queue.unbounded<SupervisorMessage>()
    const lost = yield* Deferred.make<never, SupervisorUnavailable>()

    const socket = yield* Effect.acquireRelease(
      Effect.callback<Socket, SupervisorUnavailable>(resume => {
        const opening = connect({ host: loopback, port }, () => resume(Effect.succeed(opening)))

        opening.on('error', error => resume(Effect.fail(new SupervisorUnavailable({ reason: error.message }))))
      }),
      opened =>
        Effect.callback<void>(resume => {
          if (opened.destroyed) return resume(Effect.void)
          opened.end(() => resume(Effect.void))
        }).pipe(Effect.timeoutOption('1 second'), Effect.andThen(Effect.sync(() => opened.destroy())))
    )

    socket.on('close', () => {
      Deferred.doneUnsafe(lost, Exit.fail(new SupervisorUnavailable({ reason: 'its connection closed' })))
    })
    onLines(socket, line => {
      const message = decodeSupervisorMessage(line)

      if (Option.isSome(message)) Queue.offerUnsafe(messages, message.value)
    })
    socket.write(
      `${encodeJsonStringSync(Hello.make({ protocolVersion: supervisorProtocolVersion, token, workerId }))}\n`
    )

    return { send: sender<WorkerMessage>(socket), receive: Queue.take(messages), lost: Deferred.await(lost) }
  })

export type SupervisorConnection = Effect.Success<ReturnType<typeof connectToSupervisor>>
