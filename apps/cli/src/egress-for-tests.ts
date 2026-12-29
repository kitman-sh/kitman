// Egress as `kitman egress serve` runs it, but for the names under `.test`: those are this machine's loopback, where the
// servers of tests listen.
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import * as Effect from 'effect/Effect'

/** Where the Runner of an Egress for tests, which keeps its files in `directory`, has its authorities. */
export const egressAuthorities = (directory: string) => `${directory}/authorities`

const option = (name: string) => Bun.argv[Bun.argv.indexOf(name) + 1] ?? ''

if (import.meta.main)
  startEgress({
    files: egressFilesIn(option('--directory')),
    authorities: egressAuthorities(option('--directory')),
    port: Number(option('--port')),
    lookup: host => (host.endsWith('.test') ? Effect.succeed(['127.0.0.1']) : machineLookup(host)),
    addressGuard: { allowedDomains: ['127.0.0.1'] }
  }).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain)
