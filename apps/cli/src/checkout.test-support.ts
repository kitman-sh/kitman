import { type EngineFiles, engineProgram } from '@kitman/agent-runtime/environment/engine-files'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'

/** A started machine of the Engine with `files`. */
export type EngineMachine = { readonly files: EngineFiles; readonly name: string }

/** The command that runs `script` in a machine through smolvm's own CLI, which can stream and waits for a long script. */
export const inMachine = (
  { files, name }: EngineMachine,
  script: string,
  options: { readonly stdin?: boolean; readonly user?: string } = {}
) => [
  engineProgram(files, pinnedEngine.version),
  'machine',
  'exec',
  '--state-dir',
  files.state,
  '--name',
  name,
  '--timeout',
  '90m',
  ...(options.stdin === true ? ['-i'] : []),
  ...(options.user === undefined ? [] : ['--user', options.user]),
  '--',
  'sh',
  '-c',
  script
]

/** The command that copies `entry` of `directory` into the directory `to` of a machine, as one stream. */
export const copyIn = (
  machine: EngineMachine,
  { directory, entry, to }: { readonly directory: string; readonly entry: string; readonly to: string }
) => [
  'bash',
  '-o',
  'pipefail',
  '-c',
  'tar -C "$1" -cf - "$2" | "${@:3}"',
  'bash',
  directory,
  entry,
  ...inMachine(machine, `mkdir -p '${to}' && tar -C '${to}' -xf -`, { stdin: true })
]

/** The command that writes the files of the commit checked out in the `.git` copied to `directory` of a machine. */
export const checkOutInside = (machine: EngineMachine, directory: string) =>
  // The machine may reach no LFS server.
  inMachine(machine, `cd '${directory}' && GIT_LFS_SKIP_SMUDGE=1 git reset --quiet --hard && sync`)
