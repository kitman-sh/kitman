import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { connect, isIP, type Socket } from 'node:net'
import { connect as connectTls, type TLSSocket } from 'node:tls'

/** What came of a connection the Engine asked about: its answer, and what the program in the VM then read. */
export type Connected = { readonly answer: 'direct' | 'deny' | 'redirect' | 'none'; readonly read: string }

const answers = ['direct', 'deny', 'redirect'] as const

export type FakeConnection = {
  readonly token: string
  readonly vm: string
  /** The address and port the program dialled. */
  readonly to: { readonly address: string; readonly port: number }
  /** What the Engine read before it asked. */
  readonly firstBytes?: Uint8Array | string
  /** What the program sends once it is redirected. */
  readonly later?: Uint8Array | string
  /** Whether it stops sending after its first bytes, and still reads. */
  readonly stopsSending?: boolean
  readonly magic?: string
}

/** `address` as smolvm writes it: its family, and the bytes of the address. */
const dialled = (address: string) => {
  if (!address.includes(':')) return { family: 4, bytes: Buffer.from(address.split('.').map(Number)) }
  const [head = [], tail = []] = address.split('::').map(half => half.split(':').filter(group => group !== ''))
  const groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => '0'), ...tail]

  return { family: 6, bytes: Buffer.from(groups.map(group => group.padStart(4, '0')).join(''), 'hex') }
}

export const preludeBytes = ({ token, vm, to, firstBytes = '', magic = 'SMOLMEG2' }: FakeConnection) => {
  const payload = Buffer.from(firstBytes)
  const { family, bytes } = dialled(to.address)
  const destination = Buffer.alloc(3)
  destination.writeUInt8(family, 0)
  destination.writeUInt16BE(to.port, 1)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(payload.length)

  return Buffer.concat([
    Buffer.from(magic, 'latin1'),
    Buffer.from(token, 'hex'),
    Buffer.from(vm, 'hex'),
    Buffer.alloc(16),
    destination,
    bytes,
    length,
    payload
  ])
}

/** Asks what listens on `port` of loopback about one connection of a VM, as smolvm 1.45.0 does, until it is closed. */
export const engineConnection = (port: number, connection: FakeConnection) =>
  Effect.callback<Connected>(resume => {
    const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true }, () => {
      socket.write(preludeBytes(connection))

      if (connection.stopsSending === true) socket.end()
    })

    let received = Buffer.alloc(0)
    let sent = false

    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])

      if (sent || received[0] !== 2 || connection.later === undefined) return
      sent = true
      socket.write(connection.later)
    })
    socket.on('end', () => socket.end())
    socket.on('error', () => socket.destroy())
    socket.on('close', () =>
      resume(
        Effect.succeed({
          answer: received[0] === undefined ? 'none' : (answers[received[0]] ?? 'none'),
          read: received.subarray(1).toString()
        })
      )
    )

    return Effect.sync(() => socket.destroy())
  })

class HandshakeFailed extends Data.TaggedError('HandshakeFailed')<{ readonly reason: string }> {}

/**
 * The connection of a program in a VM that Egress reads on, at what the program itself sends next: over TLS, where it
 * trusts `ca`, or in the clear.
 */
export const programConnection = (
  port: number,
  connection: FakeConnection,
  secure?: { readonly host: string; readonly ca: string }
) =>
  Effect.gen(function* () {
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => connect({ host: '127.0.0.1', port })),
      opened => Effect.sync(() => opened.destroy())
    )

    socket.on('error', () => socket.destroy())
    socket.write(preludeBytes(connection))
    yield* Effect.callback<void>(resume => {
      socket.once('data', () => resume(Effect.void))
      socket.once('close', () => resume(Effect.void))
    })

    if (secure === undefined) return socket
    const { host, ca } = secure

    return yield* Effect.callback<TLSSocket, HandshakeFailed>(resume => {
      const inside = connectTls({ socket, ca, host, ...(isIP(host) === 0 ? { servername: host } : undefined) })
      inside.once('secureConnect', () => resume(Effect.succeed(inside)))
      inside.on('error', error => resume(Effect.fail(new HandshakeFailed({ reason: error.message }))))
      inside.once('close', () => resume(Effect.fail(new HandshakeFailed({ reason: 'it was closed' }))))
    })
  })

/** Sends `request` and gives all that comes back until the connection closes, or until `until` is in it. */
export const answerTo = (socket: Socket, request: string, until?: string) =>
  Effect.callback<string>(resume => {
    let answer = ''
    const done = () => resume(Effect.succeed(answer))

    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('latin1')

      if (until !== undefined && answer.includes(until)) done()
    })
    socket.once('close', done)

    if (socket.destroyed) return done()
    socket.write(request)
  })

/** A ClientHello as a TLS record, naming `serverName` if given. */
export const clientHello = (serverName?: string) => {
  const u16 = (value: number) => Buffer.from([value >> 8, value & 0xff])
  const sized = (body: Buffer) => Buffer.concat([u16(body.length), body])

  const extensions =
    serverName === undefined
      ? Buffer.concat([u16(0x2b), sized(Buffer.from([2, 3, 4]))])
      : Buffer.concat([u16(0), sized(sized(Buffer.concat([Buffer.from([0]), sized(Buffer.from(serverName))])))])

  const body = Buffer.concat([
    Buffer.from([3, 3]),
    Buffer.alloc(32),
    Buffer.from([0]),
    sized(Buffer.from([0x13, 0x01])),
    Buffer.from([1, 0]),
    sized(extensions)
  ])

  return Buffer.concat([Buffer.from([0x16, 3, 1]), sized(Buffer.concat([Buffer.from([1, 0]), u16(body.length), body]))])
}
