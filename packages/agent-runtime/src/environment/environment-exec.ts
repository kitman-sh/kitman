import type { EngineFiles } from './engine-files'
import { engineProgram } from './engine-files'
import { pinnedEngine } from './engine-release'

/** What runs `argv` in an Environment as a child of this machine's process, with its stdin and stdout. */
export const environmentExec = (files: EngineFiles, environment: string, argv: readonly string[]) =>
  [
    engineProgram(files, pinnedEngine.version),
    ['machine', 'exec', '--state-dir', files.state, '--name', environment, '-i', '--', ...argv]
  ] as const
