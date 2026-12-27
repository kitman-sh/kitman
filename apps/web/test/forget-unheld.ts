import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

declare const Bun: { readonly gc: (force: boolean) => void }

setFlagsFromString('--expose-gc')

// The root run is under Bun, which has no `gc` global, and the workspace's own under Node.
const collectGarbage: () => void = 'Bun' in globalThis ? () => Bun.gc(true) : runInNewContext('gc')

/** Collects what nothing holds, in a later task: a WeakRef keeps its value until the task that made or read it ends. */
export const forgetUnheld = async () => {
  await new Promise(resolve => setTimeout(resolve))
  collectGarbage()
  await new Promise(resolve => setTimeout(resolve))
}
