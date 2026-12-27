import * as Context from 'effect/Context'
import { kitmanVersion } from './kitman-version'

/** The `kitman` version this process runs; tests substitute one. */
export const RunningKitmanVersion = Context.Reference<string | undefined>('kitman/cli/RunningKitmanVersion', {
  defaultValue: () => kitmanVersion
})
