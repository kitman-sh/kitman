// What the benchmarks share: the environment a step runs in, and how they count its instructions and memory.
import { dlopen, FFIType, ptr } from 'bun:ffi'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { ScriptError } from './script'

export const stepEnvironment = () => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('KITMAN_') && name !== 'POSTGRES_URL')
  ),
  CI: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
})

/** The command in a network namespace of its own, with only loopback. It keeps the pid, and so the session. */
export const offline = (command: readonly string[]) => [
  'unshare',
  '-rn',
  'sh',
  '-c',
  'ip link set lo up && exec "$@"',
  '--',
  ...command
]

const perfEventOpen = new Map([
  ['x64', 298],
  ['arm64', 241]
]).get(process.arch)

/** Counts the user-space instructions of this process and all it starts, across exec and setsid. */
export const instructionCounter = Effect.gen(function* () {
  if (perfEventOpen === undefined)
    return yield* new ScriptError({ message: `No perf_event_open number for ${process.arch}` })

  const { symbols } = dlopen('libc.so.6', {
    syscall: {
      args: [FFIType.i64, FFIType.ptr, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.u64],
      returns: FFIType.i64
    },
    read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 }
  })

  // struct perf_event_attr: PERF_TYPE_HARDWARE (0), its size, PERF_COUNT_HW_INSTRUCTIONS, inherit, exclude_kernel, exclude_hv.
  const attributes = new DataView(new ArrayBuffer(128))
  attributes.setUint32(4, attributes.byteLength, true)
  attributes.setBigUint64(8, 1n, true)
  attributes.setBigUint64(40, (1n << 1n) | (1n << 5n) | (1n << 6n), true)

  const descriptor = Number(symbols.syscall(perfEventOpen, ptr(attributes.buffer), 0, -1, -1, 0n))

  if (descriptor < 0) return yield* new ScriptError({ message: 'perf_event_open refused the instruction counter' })

  return {
    read: Effect.suspend(() => {
      const count = new BigUint64Array(1)

      return Number(symbols.read(descriptor, ptr(count), 8)) === 8
        ? Effect.succeed(Number(count[0]))
        : Effect.fail(new ScriptError({ message: 'Could not read the instruction counter' }))
    })
  }
})

const pageKb = 4

export const encodeMetrics = Schema.encodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite)))

/** Anonymous resident memory in KiB by session; each step leads its own. */
export const anonymousKbBySession = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const sessions = new Map<number, number>()
  const entries = (yield* fs.readDirectory('/proc')).filter(entry => /^\d+$/.test(entry))

  yield* Effect.forEach(
    entries,
    entry =>
      Effect.gen(function* () {
        const stat = yield* fs.readFileString(`/proc/${entry}/stat`)
        const memory = yield* fs.readFileString(`/proc/${entry}/statm`)
        const session = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3])
        const [, resident = '0', shared = '0'] = memory.split(' ')

        sessions.set(session, (sessions.get(session) ?? 0) + (Number(resident) - Number(shared)) * pageKb)
        // A process can end between the listing and the read.
      }).pipe(Effect.ignore),
    { discard: true }
  )

  return sessions
})
