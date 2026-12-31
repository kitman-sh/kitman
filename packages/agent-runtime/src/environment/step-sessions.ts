import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import { runCommand } from '../command'
import type { EngineFiles } from './engine-files'
import { environmentExec } from './environment-exec'

/** Where Claude Code keeps its sessions, under its home directory. */
export const sessions = '.claude/projects'

const readEvery = '2 seconds'

const chunkBytes = 4 * 1024 * 1024

/** The agent may write any files there, so no more of them than these are listed or copied to this machine. */
const limits = { files: 1_000, bytes: 1024 ** 3, listedBytes: 1024 ** 2 }

/** Upper bound on the Claude Code status line JSON copied back from an Environment. */
const maxRateLimitsBytes = 64 * 1024

const list = `cd "$1" 2>/dev/null || exit 0
find . -type f -name '*.jsonl' -printf '%s %P\\n' | head -c "$2"`

const read = 'tail -c "+$2" -- "$1" | head -c "$3" | base64 -w0'

const snapshotDb = `set -e
src="$1"; snap="$2"; backup="$3"
[ -f "$src" ] || exit 0
rm -f "$snap" "$snap-wal" "$snap-shm" "$snap-journal"
"$backup" opencode-backup "$src" "$snap"
[ -f "$snap" ] || exit 0
size="$(stat -c '%s' "$snap")"
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s %s\\n' "$size" "$(sha256sum "$snap" | cut -d' ' -f1)"
else
  printf '%s\\n' "$size"
fi`

const cleanupDb = 'rm -f "$1" "$1-wal" "$1-shm" "$1-journal"'

const sha256Hex = /^[0-9a-f]{64}$/u

const parseSnapshotMeta = (said: string): { readonly size: number; readonly digest?: string } | undefined => {
  const trimmed = said.trim()

  if (trimmed === '') return undefined
  const [rawSize, rawDigest] = trimmed.split(/\s+/u)
  const size = Number(rawSize)

  if (!Number.isFinite(size) || !Number.isInteger(size) || size <= 0) return undefined

  return rawDigest !== undefined && sha256Hex.test(rawDigest) ? { size, digest: rawDigest } : { size }
}

const fileDigest = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(file)
    const hasher = new Bun.CryptoHasher('sha256')
    hasher.update(bytes)

    return hasher.digest('hex')
  })

/** A session file as Claude Code, Codex or Pi names them, staying under the session root (depth 0 when PI_CODING_AGENT_SESSION_DIR is set). */
const sessionFile = /^(\d+) ((?:[\w-][\w.-]*\/){0,4}[\w-][\w.-]*\.jsonl)$/u

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index])

const parts = (size: number, from: number) => ({ from: size < from ? 0 : from, isRewritten: size < from })

type SessionPlaces = {
  readonly files: EngineFiles
  readonly environment: string
  readonly guestHome: string
  readonly home: string
  /** Relative session root under the home directory; defaults to Claude Code's `.claude/projects`. */
  readonly sessions?: string
  /** Optional status line rate-limits snapshot copied from guest to host (Claude Code subscriptions only). */
  readonly rateLimits?: { readonly guestFile: string; readonly hostFile: string }
  /** Relative SQLite database path under `guestHome` and `home` (e.g. `data/opencode/opencode.db`), copied consistently. */
  readonly database?: string
  /** Program in the Environment supporting `opencode-backup <src> <dst>` for consistent SQLite snapshots. */
  readonly backupProgram?: string
}

/**
 * What copies to `home` of this machine what was added since to the sessions a Harness writes under `guestHome` of an
 * Environment. A session that is there already is carried on.
 */
const sessionCopier = (options: SessionPlaces) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { files, environment, guestHome, home, sessions: sessionsRoot = sessions, database, backupProgram } = options

    const guest = `${guestHome}/${sessionsRoot}`
    const copied = new Map<string, number>()
    let copiedBytes = 0

    const run = (script: string, ...args: readonly string[]) => {
      const [program, given] = environmentExec(files, environment, ['sh', '-c', script, 'sh', ...args])

      return runCommand(program, given, { timeout: '1 minute' })
    }

    const sizeHere = (file: string) =>
      fs.stat(file).pipe(
        Effect.map(({ size }) => Number(size)),
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(0))
      )

    const copy = (name: string, size: number) =>
      Effect.gen(function* () {
        const file = path.join(home, sessionsRoot, name)
        const { from, isRewritten } = parts(size, copied.get(name) ?? (yield* sizeHere(file)))
        copied.set(name, from)
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })

        if (isRewritten) yield* fs.writeFile(file, new Uint8Array())

        for (let at = from; at < size && copiedBytes < limits.bytes;) {
          const said = yield* run(read, `${guest}/${name}`, String(at + 1), String(Math.min(chunkBytes, size - at)))
          const bytes = Uint8Array.fromBase64(said.trim())

          if (bytes.byteLength === 0) return
          at += bytes.byteLength
          copiedBytes += bytes.byteLength

          yield* fs
            .writeFile(file, bytes, { flag: 'a' })
            .pipe(Effect.andThen(Effect.sync(() => copied.set(name, at))), Effect.uninterruptible)
        }
      })

    const { rateLimits } = options

    const copyRateLimits =
      rateLimits === undefined
        ? Effect.void
        : Effect.gen(function* () {
            const { guestFile, hostFile } = rateLimits

            const encoded = yield* run(
              `[ -f "$1" ] && head -c "$2" -- "$1" | base64 -w0 || true`,
              guestFile,
              String(maxRateLimitsBytes)
            )

            const trimmed = encoded.trim()

            if (trimmed.length === 0) return
            const bytes = Uint8Array.fromBase64(trimmed)

            const existing = yield* fs
              .readFile(hostFile)
              .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined))

            if (existing !== undefined && sameBytes(existing, bytes)) return
            yield* fs.makeDirectory(path.dirname(hostFile), { recursive: true })
            yield* fs.writeFile(hostFile, bytes, { mode: 0o600 })
          }).pipe(Effect.ignore)

    let lastDatabaseDigest: string | undefined

    const copyDatabase = (relativeDb: string, backup: string) =>
      Effect.gen(function* () {
        const src = `${guestHome}/${relativeDb}`
        const snap = `${src}.kitman-snap`
        const local = path.join(home, relativeDb)
        const next = `${local}.next`

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const meta = parseSnapshotMeta(yield* run(snapshotDb, src, snap, backup))

            // Enforce a per-snapshot budget rather than accumulating across periodic re-reads.
            if (meta === undefined || meta.size > limits.bytes) return
            const { size, digest } = meta
            const localSize = yield* sizeHere(local)

            if (digest !== undefined && digest === lastDatabaseDigest && localSize === size) return

            yield* fs.makeDirectory(path.dirname(local), { recursive: true })
            yield* fs.writeFile(next, new Uint8Array())
            const hasher = new Bun.CryptoHasher('sha256')
            let at = 0

            for (; at < size;) {
              const chunk = yield* run(read, snap, String(at + 1), String(Math.min(chunkBytes, size - at)))
              const bytes = Uint8Array.fromBase64(chunk.trim())

              if (bytes.byteLength === 0 || at + bytes.byteLength > size) break
              at += bytes.byteLength
              hasher.update(bytes)
              yield* fs.writeFile(next, bytes, { flag: 'a' })
            }

            if (at !== size) return
            const writtenDigest = hasher.digest('hex')

            if (digest !== undefined && writtenDigest !== digest) return

            if (localSize === size && (yield* fileDigest(local)) === writtenDigest) {
              lastDatabaseDigest = writtenDigest

              return
            }

            // Replace atomically and drop any stale WAL/SHM/journal files beside the host copy.
            yield* Effect.ignore(fs.remove(`${local}-wal`, { force: true }))
            yield* Effect.ignore(fs.remove(`${local}-shm`, { force: true }))
            yield* Effect.ignore(fs.remove(`${local}-journal`, { force: true }))
            yield* fs.rename(next, local)
            lastDatabaseDigest = writtenDigest
          }),
          Effect.all([Effect.ignore(fs.remove(next, { force: true })), Effect.ignore(run(cleanupDb, snap))], {
            discard: true
          })
        )
      })

    const update = Effect.gen(function* () {
      if (database !== undefined && backupProgram !== undefined) {
        yield* copyDatabase(database, backupProgram)

        return
      }

      for (const line of (yield* run(list, guest, String(limits.listedBytes))).split('\n')) {
        const [, size, name] = sessionFile.exec(line) ?? []

        if (name === undefined || Number(size) === copied.get(name)) continue

        if (copied.has(name) || copied.size < limits.files) yield* copy(name, Number(size))
      }

      yield* copyRateLimits
    })

    return { update }
  })

/** Copies the sessions as they are now, and fails when one cannot be read. */
export const copySessions = (options: SessionPlaces) => Effect.flatMap(sessionCopier(options), ({ update }) => update)

/**
 * Keeps the sessions a Harness writes under `guestHome` of an Environment also under `home` of this machine, where the
 * Transcript is read, until the scope ends. A session that is there already is carried on. `lastUpdate` brings them up to
 * date once the Harness has ended.
 */
export const followSessions = (options: SessionPlaces) =>
  Effect.gen(function* () {
    const { environment } = options
    let isUnread = false

    const update = (yield* sessionCopier(options)).update.pipe(
      Effect.tap(() => Effect.sync(() => (isUnread = false))),
      Effect.catch(({ message }) =>
        Effect.suspend(() => {
          if (isUnread) return Effect.void
          isUnread = true

          return Effect.logWarning('environment_sessions_unread', { environment, message })
        })
      )
    )

    const following = yield* Effect.forkScoped(Effect.repeat(update, Schedule.spaced(readEvery)))

    return { lastUpdate: Effect.andThen(Fiber.interrupt(following), update) }
  })
