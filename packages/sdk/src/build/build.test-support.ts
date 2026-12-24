import type { ProgramWorkUnit } from '@kitman/core'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const RecordedCall = Schema.Struct({
  rpc: Schema.String,
  payload: Schema.Unknown,
  headers: Schema.Record(Schema.String, Schema.String)
})

const ServerLine = Schema.fromJsonString(Schema.Union([Schema.Struct({ port: Schema.Finite }), RecordedCall]))

/**
 * A Kit build starts bun install, bun build, its bundle and git, each a process that a Runner verifying several changes
 * at once can slow from under a second to over a minute.
 */
export const kitBuildTimeout = 300_000

export const sdk = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '../..'))

/**
 * Copies `fixtures/<group>` into a temporary directory whose node_modules holds this checkout's SDK and Effect, which a
 * real Kit would install, and returns the copy of `name` in it.
 */
export const fixture = (group: 'packages' | 'kits', name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* sdk
    const base = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-build-' })

    yield* fs.makeDirectory(path.join(base, 'node_modules/@kitman-sh'), { recursive: true })
    yield* fs.symlink(root, path.join(base, 'node_modules/@kitman-sh/sdk'))
    yield* fs.symlink(
      yield* fs.realPath(path.join(root, 'node_modules/effect')),
      path.join(base, 'node_modules/effect')
    )
    yield* fs.copy(path.join(root, 'fixtures', group), path.join(base, group))

    return path.join(base, group, name)
  })

export const work: ProgramWorkUnit = {
  kind: 'orchestration',
  id: 'work-1',
  teamId: 'team-1',
  runId: 'run-1',
  loopDigest: 'a'.repeat(64),
  input: { name: 'ada' },
  granted: [],
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  journal: { activities: {}, deferreds: {} }
}

/** Runs Loop `loop` of the bundle alone in an empty directory, as a Runner would, against the in-memory Runner RPC server. */
export const runBundle = (bundle: Uint8Array, loop: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const server = yield* spawner.spawn(
      ChildProcess.make('bun', [path.join(yield* sdk, 'fixtures/runner-rpc-server.ts')], { stderr: 'inherit' })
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
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundle-' })

    yield* fs.writeFile(path.join(directory, 'bundle.js'), bundle)

    const program = yield* spawner.spawn(
      ChildProcess.make('bun', ['bundle.js'], {
        cwd: directory,
        env: {
          PATH: yield* Config.String('PATH'),
          NODE_ENV: 'development',
          KITMAN_LOOP_ID: loop,
          KITMAN_API_URL: `http://127.0.0.1:${listening.port}`,
          KITMAN_PROGRAM_CREDENTIAL: 'program-credential'
        },
        stdin: Stream.encodeText(Stream.make(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(work))),
        stdout: 'inherit',
        stderr: 'inherit'
      })
    )

    const exitCode = yield* program.exitCode
    const calls: (typeof RecordedCall.Type)[] = []

    while (calls.at(-1)?.rpc !== 'FinishProgram') {
      const line = yield* Queue.take(lines)

      if ('rpc' in line) calls.push(line)
    }

    return { exitCode, calls }
  })
