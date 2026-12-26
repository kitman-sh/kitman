import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  symlinkSync,
  writeSync
  // oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem opens no directory, passes no O_NOFOLLOW, and reads names as strings, which need not be UTF-8
} from 'node:fs'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'

/** A file of a checkout that could not be copied. */
export class CheckoutFileUnread extends Data.TaggedError('CheckoutFileUnread')<{
  readonly path: string
  readonly reason: string
}> {
  override get message() {
    return `${this.path} could not be read: ${this.reason}`
  }
}

/** What was at a path: a file or link that was copied, one left out, nothing, or something git does not keep. */
export type Found = 'copied' | 'left' | 'gone' | 'directory' | 'other'

/** macOS refuses to open a path with a link anywhere in it; Linux refuses one only as the last name. */
const noFollowAny = 0x20000000

const noFollow = process.platform === 'darwin' ? noFollowAny : constants.O_NOFOLLOW

type Directory = { readonly fd: number; readonly path: Buffer }

const bytesOf = (path: string) => Buffer.from(path, 'latin1')

const within = (directory: Buffer, name: string) => Buffer.concat([directory, Buffer.from('/'), bytesOf(name)])

/**
 * A directory by its descriptor, so that a name in it is looked up in that very directory, whatever has its path by
 * then. macOS has no such path, and refuses the links itself.
 */
const openDirectory = (path: Buffer, flags: number): Directory => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | flags)

  return { fd, path: process.platform === 'darwin' ? path : Buffer.from(`/proc/self/fd/${fd}`) }
}

/** What an error says of a path that is not there, or not any more, or where a link or file took a directory's place. */
const absent: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EEXIST', 'EISDIR', 'ENXIO'])

const isAbsent = (cause: unknown) =>
  Predicate.hasProperty(cause, 'code') && Predicate.isString(cause.code) && absent.has(cause.code)

const chunkBytes = 1024 * 1024

const zeros = Buffer.alloc(chunkBytes)

/** How long copying may take, as any local command of the Runner's may. */
const copyTimeout = Duration.minutes(2)

/**
 * Copies `paths` of the checkout at `root` into the empty directory `target`, and says what each was. Paths are bytes,
 * one character each. No link is followed on the way to a file, even one put in a directory's place meanwhile, so
 * nothing outside the checkout is read. `leaves` picks files to leave out.
 */
export const copyFromCheckout = (
  root: string,
  target: string,
  paths: readonly string[],
  options: { readonly leaves: (path: string, file: { readonly size: number }) => boolean }
) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(copyTimeout)
    const found = new Map<string, Found>()

    const attempt = <A>(path: string, run: () => A) =>
      Effect.try(run).pipe(
        Effect.catch(({ cause }) =>
          isAbsent(cause)
            ? Effect.undefined
            : Effect.fail(new CheckoutFileUnread({ path: bytesOf(path).toString(), reason: String(cause) }))
        )
      )

    const opened = yield* Effect.acquireRelease(
      attempt('', () => [{ name: '', at: openDirectory(Buffer.from(realpathSync(root)), 0) }]),
      directories => Effect.sync(() => directories?.forEach(({ at }) => closeSync(at.fd)))
    )

    if (opened === undefined) return yield* new CheckoutFileUnread({ path: root, reason: 'it is gone' })

    /** The directory `names` leads to, keeping those on the way open for the next path. */
    const directoryOf = (names: readonly string[]) => {
      let depth = 0

      while (depth < names.length && opened[depth + 1]?.name === names[depth]) depth++

      for (const { at } of opened.splice(depth + 1)) closeSync(at.fd)

      for (const name of names.slice(depth)) {
        const parent = opened.at(-1)

        if (parent !== undefined) opened.push({ name, at: openDirectory(within(parent.at.path, name), noFollow) })
      }

      return opened.at(-1)?.at.path ?? Buffer.from(root)
    }

    for (const path of paths) {
      const names = path.split('/')
      const name = names.pop() ?? ''
      const copy = within(Buffer.from(target), path)

      const place = () => {
        if (names.length > 0) mkdirSync(within(Buffer.from(target), names.join('/')), { recursive: true })
      }

      const started = yield* attempt(path, () => {
        const file = within(directoryOf(names), name)
        const info = lstatSync(file)

        if (info.isDirectory()) return 'directory' as const

        if (info.isSymbolicLink()) {
          const link = readlinkSync(file, { encoding: 'buffer' })

          place()
          symlinkSync(link, copy)

          return 'copied' as const
        }

        if (!info.isFile()) return 'other' as const

        // Never waits on a FIFO put in the file's place.
        return { from: openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | noFollow) }
      })

      if (started === undefined || Predicate.isString(started)) {
        found.set(path, started ?? 'gone')
        continue
      }

      const { from } = started

      const copied: Found = yield* Effect.gen(function* () {
        const info = fstatSync(from)

        if (!info.isFile()) return 'other' as const

        if (options.leaves(path, info)) return 'left' as const

        const to = yield* attempt(path, () => {
          place()

          return openSync(copy, 'wx', 0o600)
        })

        if (to === undefined) return 'gone' as const

        return yield* Effect.gen(function* () {
          const chunk = Buffer.allocUnsafe(Math.min(chunkBytes, info.size))
          let position = 0

          // Only what it held when it was opened, as it may never stop growing.
          while (position < info.size) {
            const read = yield* attempt(path, () => {
              const length = readSync(from, chunk, 0, Math.min(chunk.length, info.size - position), position)
              const bytes = chunk.subarray(0, length)

              // A hole stays one, so a file of holes takes no more room here than there.
              if (!bytes.equals(zeros.subarray(0, length)))
                for (let written = 0; written < length;)
                  written += writeSync(to, bytes, written, length - written, position + written)

              return length
            })

            if (read === undefined || read === 0) break
            position += read

            if ((yield* Clock.currentTimeMillis) > deadline)
              return yield* new CheckoutFileUnread({ path, reason: 'copying the changed files timed out' })

            yield* Effect.yieldNow
          }

          ftruncateSync(to, position)
          fchmodSync(to, (info.mode & 0o777) | 0o600)

          return 'copied' as const
        }).pipe(Effect.ensuring(Effect.sync(() => closeSync(to))))
      }).pipe(Effect.ensuring(Effect.sync(() => closeSync(from))))

      found.set(path, copied)
    }

    return found
  }).pipe(Effect.scoped)
