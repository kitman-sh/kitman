// Egress as `kitman egress serve` runs it, but for the names under `.test`: those are this machine's loopback, where the
// servers of tests listen. With `--upstream-ca` it also trusts the authority in that file, and with `--at <host>=<address>`
// it finds that host at an address of this machine.
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import * as Effect from 'effect/Effect'

/** Where the Runner of an Egress for tests, which keeps its files in `directory`, has its authorities. */
export const egressAuthorities = (directory: string) => `${directory}/authorities`

const given = (name: string) => (Bun.argv.includes(name) ? Bun.argv[Bun.argv.indexOf(name) + 1] : undefined)

const option = (name: string) => given(name) ?? ''

if (import.meta.main) {
  const [placedHost, placedAddress] = option('--at').split('=')
  const caFile = given('--upstream-ca')
  const upstreamCA = caFile === undefined ? undefined : await Bun.file(caFile).text()

  startEgress({
    files: egressFilesIn(option('--directory')),
    authorities: egressAuthorities(option('--directory')),
    port: Number(option('--port')),
    ...(upstreamCA === undefined ? undefined : { upstreamCA }),
    lookup: host => {
      if (placedAddress !== undefined && host === placedHost) return Effect.succeed([placedAddress])

      return host.endsWith('.test') ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
    },
    addressGuard: { allowedDomains: ['127.0.0.1', ...(placedAddress === undefined ? [] : [placedAddress])] }
  }).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain)
}
