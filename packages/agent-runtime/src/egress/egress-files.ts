import { runnerDataLayout } from '../runner-storage'

/** Where one Runner's Egress keeps its files, which only the Runner's user can open. */
export type EgressFiles = {
  readonly directory: string
  /** One copy of `kitman` per version it was started with, which an update of the Runner's leaves alone. */
  readonly versions: string
  /** One file per Environment, named by its VM's id. */
  readonly policies: string
  /** What the Engine shows with each connection, as 64 hex digits. Kept, as running VMs hold it. */
  readonly token: string
  /** The Unix socket on which the Runner gives Egress its policies. */
  readonly socket: string
}

export const egressFilesIn = (directory: string): EgressFiles => ({
  directory,
  versions: `${directory}/versions`,
  policies: `${directory}/policies`,
  token: `${directory}/token`,
  socket: `${directory}/control.sock`
})

/** The files of Runner `runnerId`'s Egress under the Runner's data directory. */
export const egressFiles = (dataDir: string, runnerId: string) =>
  egressFilesIn(`${runnerDataLayout(dataDir).egress}/${runnerId}`)
