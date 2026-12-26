import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import * as Effect from 'effect/Effect'
import { connect, createServer, type Socket } from 'node:net'

/** One connection out of a VM, as smolvm names it to what decides on it. */
export type EgressFlow = {
  readonly protocol: string
  readonly token: string
  /** The VM's `mediationMachineId`, new at each start and resume. */
  readonly machine: string
  /** That of the VM it was branched from, or all zeros. */
  readonly parent: string
  readonly destination: string
}

/** What a VM whose connection was redirected to the decider reads there. */
export const deciderAnswer = 'decided'

/** The byte that hands a connection to the decider, which then speaks for its destination. */
export const redirect = 2

/** The byte that refuses a connection. */
export const deny = 1

const addressBytes = { 4: 4, 6: 16 } as const

/** The prelude of a SMOLMEG2 connection and the VM's first bytes it holds, or undefined until all of it is in `bytes`. */
const readPrelude = (bytes: Buffer): { readonly flow: EgressFlow; readonly firstBytes: Buffer } | undefined => {
  if (bytes.length < 73) return undefined
  const family = bytes.readUInt8(72)

  if (family !== 4 && family !== 6) throw new Error(`No IP family is ${family}`)
  const addressEnd = 75 + addressBytes[family]

  const start = addressEnd + 2

  if (bytes.length < start || bytes.length < start + bytes.readUInt16BE(addressEnd)) return undefined
  const address = bytes.subarray(75, addressEnd)

  return {
    flow: {
      protocol: bytes.toString('latin1', 0, 8),
      token: bytes.toString('hex', 8, 40),
      machine: bytes.toString('hex', 40, 56),
      parent: bytes.toString('hex', 56, 72),
      destination: `${family === 4 ? address.join('.') : address.toString('hex')}:${bytes.readUInt16BE(73)}`
    },
    firstBytes: bytes.subarray(start)
  }
}

/** Gives `decide` each connection of mediated VMs until its scope closes, paused after its first bytes. */
export const egressDeciderBy = Effect.fnUntraced(function* (
  decide: (connection: { readonly flow: EgressFlow; readonly firstBytes: Buffer; readonly socket: Socket }) => void
) {
  const flows: EgressFlow[] = []

  const server = yield* listening(
    createServer(socket => {
      let received = Buffer.alloc(0)
      socket.on('error', () => socket.destroy())

      const read = (chunk: Buffer) => {
        received = Buffer.concat([received, chunk])
        const prelude = readPrelude(received)

        if (prelude === undefined) return
        socket.off('data', read)
        socket.pause()
        flows.push(prelude.flow)
        decide({ ...prelude, socket })
      }

      socket.on('data', read)
    })
  )

  return { address: `127.0.0.1:${yield* portOf(server)}`, flows }
})

/** Decides on the connections of mediated VMs until its scope closes: it takes each over, and answers it itself. */
export const egressDecider = egressDeciderBy(({ socket }) => {
  socket.resume()
  socket.end(Buffer.concat([Buffer.from([redirect]), Buffer.from(`${deciderAnswer}\n`)]))
})

/** Takes the connections of mediated VMs to `destination` to `port` of this machine, and refuses every other one. */
export const egressDeciderTo = ({ destination, port }: { readonly destination: string; readonly port: number }) =>
  egressDeciderBy(({ flow, firstBytes, socket }) => {
    if (flow.destination !== destination) return void socket.end(Buffer.from([deny]))

    const upstream = connect(port, '127.0.0.1')
    upstream.on('error', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
    socket.write(Buffer.from([redirect]))
    upstream.write(firstBytes)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
