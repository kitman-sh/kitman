import { permitsAddress, runnerAddressGuard } from '../docker-secret-proxy'

/** Private networks, where a host that a policy lists as private may be. */
const privateNetworks = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  // Shared address space, which carriers and overlay networks use.
  '100.64.0.0/10',
  'fc00::/7',
  'fec0::/10'
]

/** Refused whatever a policy lists, beyond the loopback, link-local and metadata addresses every guard refuses. */
const neverReached = [
  // Device benchmarks, and the placeholder every name has inside an Environment.
  '198.18.0.0/15',
  // Translates to any IPv4 address, also one refused here.
  '64:ff9b:1::/48'
]

/**
 * Whether an Environment may be connected to an address: never one of the Runner's machine itself, and a private one
 * only for a host its policy lists as private.
 */
export const environmentAddressGuard = (
  options: NonNullable<Parameters<typeof runnerAddressGuard>[0]> = {},
  interfaces?: Parameters<typeof runnerAddressGuard>[1]
) => {
  const refusing = (networks: readonly string[]) =>
    runnerAddressGuard(
      { ...options, deniedResolvedAddresses: [...networks, ...(options.deniedResolvedAddresses ?? [])] },
      interfaces
    )

  const publicOnly = refusing([...neverReached, ...privateNetworks])
  const privateToo = refusing(neverReached)

  return (address: string, port: number, listedAsPrivate: boolean) =>
    permitsAddress(listedAsPrivate ? privateToo : publicOnly, address, port)
}
