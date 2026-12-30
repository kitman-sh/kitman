import { runnerDataLayout } from '../runner-storage'

/** Where one Runner's Engine lives. Runners on a machine share a data directory, so each Engine has its own part of it. */
export type EngineFiles = {
  readonly directory: string
  /** One directory per unpacked smolvm version. */
  readonly versions: string
  /** smolvm's machines, images and database, apart from any smolvm the user runs. */
  readonly state: string
  /** The only directory whose image archives the Engine boots. */
  readonly images: string
  /** What its repositories' next Environments start from. */
  readonly snapshots: string
  /** The Harnesses mounted in its Environments, a directory per version, and the `kitman` program. */
  readonly harnesses: string
  /** The Loop bundles mounted in its programs' Environments, a directory for each. */
  readonly programs: string
  /** The Unix socket the Engine's API answers on. */
  readonly socket: string
}

/** The files of the Engine whose directory is `directory`. */
export const engineFilesIn = (directory: string): EngineFiles => ({
  directory,
  versions: `${directory}/versions`,
  state: `${directory}/state`,
  images: `${directory}/images`,
  snapshots: `${directory}/snapshots`,
  harnesses: `${directory}/harnesses`,
  programs: `${directory}/programs`,
  socket: `${directory}/engine.sock`
})

/** The files of Runner `runnerId`'s Engine under the Runner's data directory. */
export const engineFiles = (dataDir: string, runnerId: string) =>
  engineFilesIn(`${runnerDataLayout(dataDir).engines}/${runnerId}`)

/** The program that version `version` of the Engine starts with. */
export const engineProgram = (files: EngineFiles, version: string) => `${files.versions}/${version}/smolvm`

/** What serves version `version` of the Engine on its socket. It holds `port`, so each Engine of a machine has its own. */
export const engineCommand = (files: EngineFiles, version: string, port: number): readonly [string, ...string[]] => [
  engineProgram(files, version),
  'serve',
  '--state-dir',
  files.state,
  'start',
  '--listen',
  `unix://${files.socket}`,
  '--guest-rollout-port',
  String(port),
  '--local-image-dir',
  files.images
]
