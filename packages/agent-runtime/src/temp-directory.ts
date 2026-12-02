// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem reads names as strings, which need not be UTF-8
import { chmodSync, lstatSync, readdirSync } from 'node:fs'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'

/**
 * Gives the owner write access to `directory` and every directory under it, without following links.
 * Names are walked as bytes, since one need not be UTF-8.
 */
const makeRemovable = (directory: Buffer): void => {
  try {
    chmodSync(directory, 0o700)

    for (const name of readdirSync(directory, { encoding: 'buffer' })) {
      const entry = Buffer.concat([directory, Buffer.from('/'), name])

      if (lstatSync(entry).isDirectory()) makeRemovable(entry)
    }
  } catch {
    // What stays unremovable is reported when the removal is tried again.
  }
}

/**
 * A temporary directory removed when its scope closes, even with read-only directories left in it.
 *
 * Unlike `FileSystem.makeTempDirectoryScoped`, a failed removal is logged and left behind,
 * never raised: a Step whose work is done must not fail because its scratch space could not be deleted.
 */
export const tempDirectoryScoped = (
  fs: FileSystem.FileSystem,
  options?: Parameters<FileSystem.FileSystem['makeTempDirectory']>[0]
) =>
  Effect.acquireRelease(fs.makeTempDirectory(options), directory => {
    const remove = fs.remove(directory, { recursive: true, force: true })

    return remove.pipe(
      Effect.catch(() =>
        Effect.andThen(
          Effect.sync(() => makeRemovable(Buffer.from(directory))),
          remove
        )
      ),
      Effect.catch(error => Effect.logWarning('temp_directory_not_removed', { directory, error: error.message }))
    )
  })
