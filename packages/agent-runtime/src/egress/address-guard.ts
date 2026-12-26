import { permitsAddress, runnerAddressGuard } from '../docker-secret-proxy'

/** Networks that are not the internet's, beyond the loopback, link-local and metadata addresses every guard refuses. */
const privateNetworks = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  // Shared address space, which carriers and overlay networks use.
  '100.64.0.0/10',
  // Device benchmarks, and the placeholder every name has inside an Environment.
  '198.18.0.0/15',
  'fc00::/7',
  'fec0::/10',
  '64:ff9b:1::/48'
]

/** Whether an Environment may be connected to an address: never one that is private or the Runner's machine itself. */
export const environmentAddressGuard = (
  options: NonNullable<Parameters<typeof runnerAddressGuard>[0]> = {},
  interfaces?: Parameters<typeof runnerAddressGuard>[1]
) => {
  const guard = runnerAddressGuard(
    { ...options, deniedResolvedAddresses: [...privateNetworks, ...(options.deniedResolvedAddresses ?? [])] },
    interfaces
  )

  return (address: string, port: number) => permitsAddress(guard, address, port)
}
