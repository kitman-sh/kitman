import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import * as Effect from 'effect/Effect'
import { createServer } from 'node:net'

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

const redirect = 2

const addressBytes = { 4: 4, 6: 16 } as const

/** The prelude of a SMOLMEG2 connection, or undefined until all of it is in `bytes`. */
const readFlow = (bytes: Buffer): EgressFlow | undefined => {
  if (bytes.length < 73) return undefined
  const family = bytes.readUInt8(72)

  if (family !== 4 && family !== 6) throw new Error(`No IP family is ${family}`)
  const addressEnd = 75 + addressBytes[family]

  if (bytes.length < addressEnd + 2 || bytes.length < addressEnd + 2 + bytes.readUInt16BE(addressEnd)) return undefined
  const address = bytes.subarray(75, addressEnd)

  return {
    protocol: bytes.toString('latin1', 0, 8),
    token: bytes.toString('hex', 8, 40),
    machine: bytes.toString('hex', 40, 56),
    parent: bytes.toString('hex', 56, 72),
    destination: `${family === 4 ? address.join('.') : address.toString('hex')}:${bytes.readUInt16BE(73)}`
  }
}

/** Decides on the connections of mediated VMs until its scope closes: it takes each over, and answers it itself. */
export const egressDecider = Effect.gen(function* () {
  const flows: EgressFlow[] = []

  const server = yield* listening(
    createServer(socket => {
      let received = Buffer.alloc(0)
      socket.on('error', () => socket.destroy())

      const read = (chunk: Buffer) => {
        received = Buffer.concat([received, chunk])
        const flow = readFlow(received)

        if (flow === undefined) return
        socket.off('data', read)
        socket.resume()
        flows.push(flow)
        socket.end(Buffer.concat([Buffer.from([redirect]), Buffer.from(`${deciderAnswer}\n`)]))
      }

      socket.on('data', read)
    })
  )

  return { address: `127.0.0.1:${yield* portOf(server)}`, flows }
})
