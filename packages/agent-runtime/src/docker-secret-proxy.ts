import { createHttpProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'
import { isLoopbackName } from '@anthropic-ai/sandbox-runtime/dist/sandbox/address.js'
import { createMitmCA, disposeMitmCA } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { canonicalizeHost } from '@anthropic-ai/sandbox-runtime/dist/sandbox/parent-proxy.js'
import {
  createResolvedAddressGuard,
  type ResolvedAddressGuardOptions
} from '@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js'
import type { AgentSandboxPolicy } from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the proxy's socket is handed to docker as a file
import { chmodSync } from 'node:fs'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { egressBlocked, egressPermitted } from './egress-proxy'
import { appendSecretRefusals } from './secret-proxy'
import { isOpaqueConnectReason, opaqueTunnelRefusal, secretFilter } from './srt-step'

type NetworkInterfaces = ReturnType<typeof networkInterfaces>

export class SecretProxyUnavailable extends Data.TaggedError('SecretProxyUnavailable')<{ readonly cause: unknown }> {}

/** Where a docker Step's proxy listens, beside its registry; the egress container relays to it. */
export const dockerSecretProxySocket = (registryDirectory: string) => `${registryDirectory}/proxy.sock`

// Asks the guard whether a name may reach an address, as it does for every name it resolves.
const anyName = 'kitman-target.invalid'

const dockerBridge = (name: string) => name === 'docker0' || name === 'docker_gwbridge' || name.startsWith('br-')

/**
 * The subnets of the docker networks on the Runner's host: `docker0`, Swarm's `docker_gwbridge` and docker's `br-<id>`
 * bridges. The host routes to every one of them, though a container on one is kept out of the others.
 */
export const dockerNetworkSubnets = (interfaces: NetworkInterfaces = networkInterfaces()) =>
  Object.entries(interfaces).flatMap(([name, addresses]) =>
    dockerBridge(name) ? (addresses ?? []).flatMap(({ cidr }) => (cidr === null ? [] : [cidr])) : []
  )

/** The Runner's own addresses and the subnets of its docker networks. */
export const runnerAddresses = (interfaces: () => NetworkInterfaces = networkInterfaces) => {
  let current: NetworkInterfaces

  try {
    current = interfaces()
  } catch {
    // As srt's own guard does where interfaces cannot be listed: its fixed denied set still applies.
    return []
  }

  const own = Object.values(current).flatMap(addresses => (addresses ?? []).map(({ address }) => address))

  return [...own, ...dockerNetworkSubnets(current)]
}

/** srt's resolved-address guard, with the Runner's docker networks counted among its own addresses. */
export const runnerAddressGuard = (
  options: Omit<ResolvedAddressGuardOptions, 'localAddresses'> = {},
  interfaces: () => NetworkInterfaces = networkInterfaces
) => createResolvedAddressGuard({ ...options, localAddresses: () => runnerAddresses(interfaces) })

/** Whether `guard` lets a name have `address`, whatever the name: `localhost` too is refused what no other may have. */
export const permitsAddress = (guard: ReturnType<typeof createResolvedAddressGuard>, address: string, port: number) =>
  guard.permits(anyName, address, port)

/**
 * Whether `host` is the Runner's host itself, such as its loopback, its own addresses, link-local metadata or the
 * containers on its docker networks.
 */
export const namesRunner = (guard: ReturnType<typeof createResolvedAddressGuard>, host: string, port: number) => {
  const canonical = canonicalizeHost(host) ?? host

  if (isLoopbackName(canonical)) return !permitsAddress(guard, '127.0.0.1', port)

  return isIP(canonical) !== 0 && !permitsAddress(guard, canonical, port)
}

/**
 * The proxy a docker Step that holds Secret references reaches the network through, run in the Runner's process: srt's
 * TLS-terminating proxy with Kitman's filter, as srt-step runs it, listening on `socket`. It sends only to the network's
 * hosts, never to a blocked one, the Runner's host itself or its docker networks, swaps each reference only toward its Secret's hosts,
 * and refuses, and records beside the registry, any other use and any tunnel it cannot see into. Closed with the scope.
 */
export const startDockerSecretProxy = (input: {
  readonly registryFile: string
  readonly socket: string
  readonly network: AgentSandboxPolicy['network']
  readonly blockedHosts: AgentSandboxPolicy['blockedHosts']
  /** Trusted for the upstream leg in place of the system roots; a test seam. */
  readonly upstreamCA?: string | Buffer
  /** srt's resolved-address guard's options; a test seam. */
  readonly addressGuard?: Parameters<typeof runnerAddressGuard>[0]
}) =>
  Effect.gen(function* () {
    const ca = yield* Effect.acquireRelease(
      Effect.try({ try: () => createMitmCA({}), catch: cause => new SecretProxyUnavailable({ cause }) }),
      ca => Effect.ignore(Effect.tryPromise(() => disposeMitmCA(ca)))
    )

    const { blockedHosts, network, registryFile } = input
    const egress = { hosts: network === 'open' ? network : network.hosts, blocked: blockedHosts }
    const guard = runnerAddressGuard(input.addressGuard)

    const server = createHttpProxyServer({
      filter: (port, host, _socket, _command, explain) => {
        if (namesRunner(guard, host, port)) {
          explain?.("the Runner's own address or one of its docker networks")

          return false
        }

        if (egressPermitted(egress, host, port)) return true
        explain?.(egressBlocked(blockedHosts, host, port) ? 'host blocked' : 'host not allowed')

        return false
      },
      lookupFor: port => guard.lookupFor(port),
      mitmCA: ca,
      filterRequest: secretFilter(registryFile),
      refuseOpaqueTunnels: true,
      onFilterRequestDenied: ({ method, url, reason }) => {
        // A refused request is recorded by the filter; these CONNECTs are tunnels it never saw.
        if (method !== 'CONNECT' || !isOpaqueConnectReason(reason)) return

        try {
          appendSecretRefusals(registryFile, [{ host: url, reason: opaqueTunnelRefusal }])
        } catch {}
      },
      ...(input.upstreamCA === undefined ? undefined : { tlsTerminateUpstreamCA: input.upstreamCA })
    })

    yield* Effect.acquireRelease(
      Effect.callback<void, SecretProxyUnavailable>(resume => {
        server.once('error', cause => resume(Effect.fail(new SecretProxyUnavailable({ cause }))))
        server.listen(input.socket, () => resume(Effect.void))
      }),
      () => Effect.sync(() => server.close())
    )
    // The socket's directory keeps out everyone but the Runner's user; the egress container may run as another.
    yield* Effect.try({
      try: () => chmodSync(input.socket, 0o666),
      catch: cause => new SecretProxyUnavailable({ cause })
    })

    return { socket: input.socket, trustBundle: ca.trustBundlePath }
  })

export type DockerSecretProxy = Effect.Success<ReturnType<typeof startDockerSecretProxy>>
