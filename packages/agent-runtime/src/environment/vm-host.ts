// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads /proc and /sys synchronously, for callers given no FileSystem
import { readFileSync } from 'node:fs'
import * as Effect from 'effect/Effect'

/** What the machine that runs the VMs says of them, each undefined where it cannot be read. */
export type VmHost = {
  /** Another after each restart of the machine. */
  readonly bootId: Effect.Effect<string | undefined>
  /** The cgroup of a VM's process, which the Engine gives each VM alone and keeps once the VM has ended. */
  readonly cgroupOf: (pid: number) => Effect.Effect<string | undefined>
  /** How many processes of a cgroup the kernel has killed for memory. */
  readonly oomKills: (cgroup: string) => Effect.Effect<number | undefined>
}

const read = (path: string) =>
  Effect.sync(() => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  })

export const linuxVmHost: VmHost = {
  bootId: Effect.map(read('/proc/sys/kernel/random/boot_id'), text => text?.trim()),
  cgroupOf: pid => Effect.map(read(`/proc/${pid}/cgroup`), text => /^0::(\/.*\/vm-\d+)$/mu.exec(text ?? '')?.[1]),
  oomKills: cgroup =>
    Effect.map(read(`/sys/fs/cgroup${cgroup}/memory.events`), text => {
      const kills = /^oom_kill (\d+)$/mu.exec(text ?? '')?.[1]

      return kills === undefined ? undefined : Number(kills)
    })
}
