import { toDate } from '@kitman/core/time'
import * as ByteSize from 'effect/ByteSize'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'

type Entry = { readonly bytes: number; usedAt: number }

const none = Option.none()

/** Files in memory, each a size and when it was last used; a directory is there while it has a file, or was made. */
export const makeMemoryFiles = () => {
  const files = new Map<string, Entry>()
  const directories = new Map<string, Entry>()
  /** What was removed, in the order it was. */
  const removed: string[] = []
  // It finds no file, as a real one does.
  const empty = FileSystem.makeNoop({})
  let made = 0

  const isIn = (path: string, directory: string) => path === directory || path.startsWith(`${directory}/`)

  const has = (path: string) =>
    files.has(path) || directories.has(path) || [...files.keys()].some(name => isIn(name, path))

  const forget = (path: string) => {
    for (const held of [files, directories]) for (const name of held.keys()) if (isIn(name, path)) held.delete(name)
  }

  const fs = FileSystem.makeNoop({
    exists: path => Effect.sync(() => has(path)),
    realPath: path => (has(path) ? Effect.succeed(path) : empty.realPath(path)),
    readDirectory: path =>
      Effect.suspend(() => {
        const names = [...files.keys(), ...directories.keys()].flatMap(name =>
          name.startsWith(`${path}/`) ? [name.slice(path.length + 1).split('/')[0] ?? ''] : []
        )

        return has(path) ? Effect.succeed([...new Set(names)]) : empty.readDirectory(path)
      }),
    stat: path =>
      Effect.suspend(() => {
        const file = files.get(path)
        const usedAt = (file ?? directories.get(path))?.usedAt ?? 0

        return has(path)
          ? Effect.succeed({
              type: file === undefined ? ('Directory' as const) : ('File' as const),
              mtime: Option.some(toDate(usedAt)),
              atime: none,
              birthtime: none,
              dev: 0n,
              ino: none,
              mode: 0o600,
              nlink: none,
              uid: none,
              gid: none,
              rdev: none,
              size: ByteSize.bytes(file?.bytes ?? 0),
              blksize: none,
              blocks: none
            })
          : empty.stat(path)
      }),
    remove: path =>
      Effect.sync(() => {
        removed.push(path)
        forget(path)
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        for (const held of [files, directories])
          for (const [name, entry] of held) if (isIn(name, from)) held.set(`${to}${name.slice(from.length)}`, entry)
        removed.push(from)
        forget(from)
      }),
    makeTempDirectoryScoped: ({ directory = '/tmp', prefix = '' } = {}) =>
      Effect.acquireRelease(
        Effect.map(Clock.currentTimeMillis, usedAt => {
          made += 1
          const path = `${directory}/${prefix}${made}`
          directories.set(path, { bytes: 0, usedAt })

          return path
        }),
        path => Effect.sync(() => forget(path))
      )
  })

  return {
    fs,
    removed,
    /** Puts a file of `bytes` at `path`; it, and the directory `usedBy` when given, were last used at `usedAt`. */
    put: (path: string, bytes: number, usedAt: number, usedBy?: string) => {
      files.set(path, { bytes, usedAt })

      if (usedBy !== undefined) directories.set(usedBy, { bytes: 0, usedAt })
    },
    has,
    forget,
    /** The bytes in `path`. */
    bytesIn: (path: string) =>
      [...files].reduce((total, [name, { bytes }]) => (isIn(name, path) ? total + bytes : total), 0)
  }
}

export type MemoryFiles = ReturnType<typeof makeMemoryFiles>
