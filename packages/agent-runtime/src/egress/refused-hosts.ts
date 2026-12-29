import type { RefusedHost } from './refusal'
import type { VmId } from './policy'

/** A program can name any number of hosts. */
const keptForVm = 100

/** The hosts each VM was refused, the newest `keptForVm` of them, once each. A restart forgets them. */
export const refusedHostsByVm = () => {
  const byVm = new Map<VmId, Map<string, RefusedHost>>()

  return {
    add: (vm: VmId, refused: RefusedHost) => {
      const hosts = byVm.get(vm) ?? new Map<string, RefusedHost>()
      byVm.set(vm, hosts)
      hosts.delete(refused.host)
      hosts.set(refused.host, refused)
      const [oldest] = hosts.keys()

      if (hosts.size > keptForVm && oldest !== undefined) hosts.delete(oldest)
    },
    of: (vm: VmId): readonly RefusedHost[] => [...(byVm.get(vm)?.values() ?? [])],
    forget: (vm: VmId) => void byVm.delete(vm)
  }
}

export type RefusedHosts = ReturnType<typeof refusedHostsByVm>
