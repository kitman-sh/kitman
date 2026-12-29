import { mintProgramCredential, type OrchestrationWorkUnit } from '@kitman/core'
import { buildKit } from '@kitman-sh/sdk/build'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { KitWorkUnit } from './program-process'

const secret = 'program-process-test-secret'

/** The value the server gives for the Secret `RELAY_TOKEN`. */
export const relayToken = 'relay-token-value'

const Call = Schema.Struct({
  rpc: Schema.String,
  payload: Schema.Unknown,
  credential: Schema.String,
  accepted: Schema.Boolean
})

type Call = typeof Call.Type

/** What a program journals of an Activity. */
export const RecordedActivity = Schema.Struct({ name: Schema.String, attempt: Schema.Int, exit: Schema.Json })

const ServerLine = Schema.fromJsonString(Schema.Union([Schema.Struct({ port: Schema.Finite }), Call]))

const fixtures = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '../fixtures'))

/** The relay fixture built as ticket 05's build builds a Kit, with this checkout's SDK and Effect installed. */
export const buildRelayKit = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sdk = path.resolve(import.meta.dirname, '../../sdk')
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-relay-' })

  yield* fs.makeDirectory(path.join(base, 'node_modules/@kitman-sh'), { recursive: true })
  yield* fs.symlink(sdk, path.join(base, 'node_modules/@kitman-sh/sdk'))
  yield* fs.symlink(yield* fs.realPath(path.join(sdk, 'node_modules/effect')), path.join(base, 'node_modules/effect'))
  yield* fs.copy(path.join(yield* fixtures, 'packages/relay'), path.join(base, 'relay'))

  return yield* buildKit(path.join(base, 'relay'))
}).pipe(Effect.scoped)

/** The in-memory Runner RPC server, the calls it took or refused, and a way to revoke a lease there. */
export const rpcServer = Effect.gen(function* () {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const commands = yield* Queue.unbounded<string>()

  const server = yield* spawner.spawn(
    ChildProcess.make('bun', [path.join(yield* fixtures, 'program-rpc-server.ts'), secret, relayToken], {
      stdin: Stream.encodeText(Stream.fromQueue(commands)),
      stderr: 'inherit'
    })
  )

  const lines = yield* Queue.unbounded<typeof ServerLine.Type>()

  yield* server.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect(line => Schema.decodeEffect(ServerLine)(line)),
    Stream.runForEach(line => Queue.offer(lines, line)),
    Effect.forkScoped
  )

  const listening = yield* Queue.take(lines)

  if (!('port' in listening)) return yield* Effect.die('the server did not say its port first')
  const calls: Call[] = []

  return {
    apiUrl: `http://127.0.0.1:${listening.port}`,
    revoke: (leaseId: string) => Queue.offer(commands, `revoke ${leaseId}\n`),
    /** Every call up to and including the first to `rpc`. */
    callsUntil: (rpc: string) =>
      Effect.gen(function* () {
        while (!calls.some(call => call.rpc === rpc)) {
          const line = yield* Queue.take(lines)

          if ('rpc' in line) calls.push(line)
        }

        return [...calls]
      })
  }
})

/** Work of the relay Kit, whose credential the server takes. */
export const workFor = (input: {
  readonly digest: string
  readonly mode: 'write' | 'hold' | 'exit'
  /** The relay Loop by default. */
  readonly loop?: 'relay' | 'reader' | 'prober' | 'missing'
  readonly attempt?: number
  readonly journal?: OrchestrationWorkUnit['journal']
  /** The lease the credential was minted for, when not this one. */
  readonly credentialFor?: string
}): KitWorkUnit => {
  const attempt = input.attempt ?? 1
  const lease = { workUnitId: 'work-1', leaseId: `lease-${attempt}`, fencingToken: `${attempt}` }

  return {
    kind: 'orchestration',
    id: lease.workUnitId,
    teamId: 'team-1',
    runId: 'run-1',
    loopDigest: input.digest,
    input: input.loop === 'reader' ? {} : { mode: input.mode },
    granted: ['agent_work'],
    lease: {
      leaseOwnerId: 'runner-1',
      runnerReplicaId: 'replica-1',
      leaseId: lease.leaseId,
      attempt,
      fencingToken: lease.fencingToken,
      capacitySlot: 'slot-1',
      leaseExpiresAt: '2999-01-01T00:00:00.000Z',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z'
    },
    journal: input.journal ?? { activities: {}, deferreds: {} },
    program: {
      loopId: input.loop ?? 'relay',
      credential: mintProgramCredential(secret, { ...lease, leaseId: input.credentialFor ?? lease.leaseId })
    }
  }
}
