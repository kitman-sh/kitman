import { canonicalHost } from '../egress-proxy'
import type { VmId } from './policy'

/** The byte smolvm reads as the answer about a connection. Egress never gives `0`, which connects it directly. */
export const engineAnswer = { deny: 1, redirect: 2 } as const

export type EnginePrelude = {
  readonly token: Buffer
  readonly vm: VmId
  /** The address the program dialled. Only a connection without a name may be judged by it. */
  readonly address: string
  readonly port: number
  /** What the program has sent, which smolvm does not send again. */
  readonly firstBytes: Buffer
}

const magic = Buffer.from('SMOLMEG2', 'latin1')

const at = { token: 8, vm: 40, parent: 56, family: 72, port: 73, address: 75 } as const

const addressBytes = new Map([
  [4, 4],
  [6, 16]
])

const spelled = (bytes: Buffer) => {
  const address =
    bytes.length === 4
      ? bytes.join('.')
      : Array.from({ length: 8 }, (_, group) => bytes.readUInt16BE(group * 2).toString(16)).join(':')

  return canonicalHost(address) ?? address
}

/** What smolvm says of a connection before its bytes, once all of it is in `bytes`; `none` if smolvm did not write them. */
export const readPrelude = (bytes: Buffer): EnginePrelude | 'none' | undefined => {
  if (!magic.subarray(0, bytes.length).equals(bytes.subarray(0, magic.length))) return 'none'

  if (bytes.length < at.address) return undefined
  const address = addressBytes.get(bytes.readUInt8(at.family))

  if (address === undefined) return 'none'
  const start = at.address + address + 2

  if (bytes.length < start || bytes.length < start + bytes.readUInt16BE(start - 2)) return undefined

  return {
    token: bytes.subarray(at.token, at.vm),
    // SAFETY: 16 bytes in hex are the 32 digits of a VmId.
    vm: bytes.toString('hex', at.vm, at.parent) as VmId,
    address: spelled(bytes.subarray(at.address, at.address + address)),
    port: bytes.readUInt16BE(at.port),
    firstBytes: bytes.subarray(start)
  }
}
