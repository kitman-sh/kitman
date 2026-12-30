import * as Effect from 'effect/Effect'
import type { EgressControl } from './control'
import type { EnvironmentPolicy, VmId } from './policy'

/** An Egress that only keeps policies: nothing listens where it sends a VM's connections, so no VM reaches anything. */
export const closedEgress = (): EgressControl => {
  const policies = new Map<VmId, EnvironmentPolicy>()

  return {
    version: Effect.succeed({ control: 2, swapsSecrets: false }),
    // The discard port, and a token for nobody. smolvm refuses one of zeros alone.
    binding: Effect.succeed({ address: '127.0.0.1:9', token: '1'.repeat(64) }),
    start: Effect.succeed('closed'),
    policies: Effect.sync(() => [...policies.keys()]),
    policy: vm => Effect.sync(() => policies.get(vm)),
    refusedHosts: () => Effect.succeed([]),
    setPolicy: (vm, policy) => Effect.sync(() => void policies.set(vm, policy)),
    secretRefusals: () => Effect.succeed([]),
    pushedImages: () => Effect.succeed([]),
    removePolicy: vm => Effect.sync(() => void policies.delete(vm))
  }
}
