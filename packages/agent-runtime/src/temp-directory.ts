import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'

/**
 * A temporary directory removed when its scope closes.
 *
 * Unlike `FileSystem.makeTempDirectoryScoped`, a failed removal is logged and left behind,
 * never raised: a Step whose work is done must not fail because its scratch space could not be deleted.
 */
export const tempDirectoryScoped = (
  fs: FileSystem.FileSystem,
  options?: Parameters<FileSystem.FileSystem['makeTempDirectory']>[0]
) =>
  Effect.acquireRelease(fs.makeTempDirectory(options), directory =>
    fs
      .remove(directory, { recursive: true, force: true })
      .pipe(Effect.catch(error => Effect.logWarning('temp_directory_not_removed', { directory, error: error.message })))
  )
