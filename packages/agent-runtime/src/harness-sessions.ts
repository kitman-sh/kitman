import { Compression } from '@kitman/core/compression'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's open takes no O_NOFOLLOW or O_NONBLOCK
import { constants, type BigIntStats } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { lstat, open, readdir, stat, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { HarnessAdapter } from './harness-adapters'
import { readOpencode, type OpencodeStore } from './opencode-store'
import { isPathWithin } from './skill-materializer'

/** A Harness session file on this machine. */
export type HarnessSessionFile = {
  readonly id: string
  readonly name: string
  readonly path: string
  /** The directory it must really be in: the agent can write there, and the Runner reads it outside the sandbox. */
  readonly confinedTo?: string
}

type SessionLocation = NonNullable<HarnessAdapter['session']>['location']

type Place = {
  readonly home: string
  readonly worktree: string
  /** The directory the agent cannot replace, around a `home` it can write and the Runner reads outside the sandbox. */
  readonly confinedTo?: string
}

const projectDirectory = (worktree: string) => worktree.replace(/[^a-zA-Z0-9]/g, '-')

const stampedDirectory = (worktree: string) => `--${worktree.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`

/**
 * Removes Claude Code's per-worktree project directory under `home/.claude/projects/` for a removed worktree.
 * Best-effort: never fails if the directory is missing or cannot be removed.
 */
export const pruneClaudeWorktreeProjectDir = (
  worktree: string,
  home: string = homedir(),
  realWorktree?: string
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const targets = new Set([`${home}/.claude/projects/${projectDirectory(worktree)}`])

    if (realWorktree !== undefined && realWorktree !== worktree)
      targets.add(`${home}/.claude/projects/${projectDirectory(realWorktree)}`)

    for (const dir of targets) yield* Effect.ignore(fs.remove(dir, { recursive: true, force: true }))
  })

/** Claude's or another per-directory Harness's session directory for this worktree under `home`; undefined for any other layout. */
export const worktreeSessionDirectory = (adapter: HarnessAdapter, home: string, worktree: string) => {
  const location = adapter.session?.location

  if (location === undefined || location.inConfigDir === true) return undefined

  if (location.layout === 'per_directory') return `${home}/${location.root}/${projectDirectory(worktree)}`

  if (location.layout === 'per_directory_stamped') return `${home}/${location.root}/${stampedDirectory(worktree)}`

  return undefined
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Under a conversation's directory: its transcript with each tool call's arguments as JSON. */
const conversationTranscript = '.system_generated/logs/transcript_full.jsonl'

const toMillis = (date: Date) => date.getTime()

const rolloutId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/

const filesIn = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* fs.exists(directory))) return []

    return (yield* fs.readDirectory(directory)).map(file => `${directory}/${file}`)
  })

/** An attempt's home starts empty and holds a few sessions. */
const maxConfinedEntries = 1024

/** Listing a directory takes all of it at once, on the Runner's thread; its size shows how many entries it has first. */
const maxConfinedDirectoryBytes = 1024 * 1024

type WalkLimit = { entriesLeft: number; readonly directoryBytes: number }

const walkLimit = (confinedTo: string | undefined): WalkLimit =>
  confinedTo === undefined
    ? { entriesLeft: Infinity, directoryBytes: Infinity }
    : { entriesLeft: maxConfinedEntries, directoryBytes: maxConfinedDirectoryBytes }

const entriesIn = (directory: string, limit: WalkLimit) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (limit.entriesLeft <= 0 || Number((yield* fs.stat(directory)).size) > limit.directoryBytes) return []

    const entries = (yield* Effect.tryPromise(() => readdir(directory, { withFileTypes: true }))).slice(
      0,
      limit.entriesLeft
    )

    limit.entriesLeft -= entries.length

    return entries
  }).pipe(Effect.orElseSucceed(() => []))

/** Files `depth` directories below `directory`, reached through real directories only. */
const filesBelow = (
  directory: string,
  depth: number,
  limit: WalkLimit
): Effect.Effect<string[], never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const entries = yield* entriesIn(directory, limit)

    if (depth === 0) return entries.map(entry => `${directory}/${entry.name}`)

    const below = entries.filter(entry => entry.isDirectory())

    return (yield* Effect.forEach(below, entry => filesBelow(`${directory}/${entry.name}`, depth - 1, limit))).flat()
  })

/** Files `depth` directories below a session root, which must really be inside the directory it is confined to. */
const sessionFiles = (root: string, depth: number, confinedTo: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (
      confinedTo !== undefined &&
      !isPathWithin(yield* Path.Path, yield* fs.realPath(confinedTo), yield* fs.realPath(root))
    )
      return []

    return yield* filesBelow(root, depth, walkLimit(confinedTo))
  }).pipe(Effect.orElseSucceed((): string[] => []))

/** Far above the 23 KB of a real rollout's first line. */
const maxFirstLineBytes = 1024 * 1024

/** The working directory the rollout's first line names. */
const readRolloutDirectory = (file: SessionPlace) =>
  Effect.gen(function* () {
    const start = new TextDecoder().decode(yield* readSessionRange(file, 0, maxFirstLineBytes))
    const line = Option.getOrUndefined(decodeJsonStringOption(start.split('\n', 1)[0] ?? ''))
    const payload = RuntimeType.isJsonObject(line) ? line.payload : undefined

    return RuntimeType.isJsonObject(payload) && RuntimeType.isString(payload.cwd) ? payload.cwd : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))

/** Each rollout's working directory by its device and inode, as read from the file with that stamp. */
export type RolloutDirectories = Map<string, { readonly stamp: SessionStamp; readonly directory: string | undefined }>

const rolloutDirectory = (file: SessionPlace, known: RolloutDirectories | undefined) =>
  Effect.gen(function* () {
    if (known === undefined) return yield* readRolloutDirectory(file)

    const stamp = yield* sessionStamp(file).pipe(Effect.orElseSucceed(() => undefined))

    if (stamp === undefined) return yield* readRolloutDirectory(file)
    const key = `${stamp.dev}:${stamp.ino}`
    const cached = known.get(key)

    if (cached !== undefined && sameSessionStamp(cached.stamp, stamp)) return cached.directory

    const directory = yield* readRolloutDirectory(file)
    known.set(key, { stamp, directory })

    return directory
  })

const confinement = (location: SessionLocation, place: Place) => {
  const confinedTo = location.inConfigDir === true ? place.home : place.confinedTo

  return confinedTo === undefined ? undefined : { confinedTo }
}

/**
 * The session the Harness keeps for this worktree: the one with `id` when Kitman knows it, otherwise, for a Harness
 * that names its own sessions, the one started in the worktree.
 */
export const findSession = (
  adapter: HarnessAdapter,
  place: Place & { readonly id?: string },
  rolloutDirectories?: RolloutDirectories
) =>
  Effect.gen(function* () {
    const location = adapter.session?.location

    if (location === undefined) return undefined
    const root = `${place.home}/${location.root}`
    const confined = confinement(location, place)

    if (location.layout === 'per_directory') {
      if (place.id === undefined) return undefined
      const name = `${place.id}.jsonl`
      const own = `${root}/${projectDirectory(place.worktree)}/${name}`
      const fs = yield* FileSystem.FileSystem

      let path: string | undefined

      if (yield* fs.exists(own)) path = own
      else {
        const realWorktree = yield* fs.realPath(place.worktree).pipe(Effect.orElseSucceed(() => undefined))

        if (realWorktree !== undefined && realWorktree !== place.worktree) {
          const realOwn = `${root}/${projectDirectory(realWorktree)}/${name}`

          if (yield* fs.exists(realOwn)) path = realOwn
        }

        // Only walk all project dirs inside a confined per-attempt home, never the host's ~/.claude/projects.
        if (path === undefined && confined?.confinedTo !== undefined)
          path = (yield* sessionFiles(root, 1, confined.confinedTo)).find(file => file.endsWith(`/${name}`))
      }

      return path === undefined ? undefined : { id: place.id, name, path, ...confined }
    }

    if (location.layout === 'per_conversation') {
      const fs = yield* FileSystem.FileSystem

      // Each conversation is a directory named by its id; the newest is the attempt's, whose home holds no others.
      const conversations = (yield* sessionFiles(root, 0, confined?.confinedTo)).flatMap(directory => {
        const id = directory.slice(directory.lastIndexOf('/') + 1)

        return uuid.test(id) && (place.id === undefined || id === place.id)
          ? [{ id, path: `${directory}/${conversationTranscript}` }]
          : []
      })

      let newest: { readonly id: string; readonly path: string; readonly changed: number } | undefined

      for (const conversation of conversations) {
        const stat = yield* fs.stat(conversation.path).pipe(Effect.option)

        if (Option.isNone(stat) || stat.value.type !== 'File') continue
        const changed = Option.getOrElse(Option.map(stat.value.mtime, toMillis), () => 0)

        if (newest === undefined || changed > newest.changed) newest = { ...conversation, changed }
      }

      return newest === undefined
        ? undefined
        : { id: newest.id, name: conversationTranscript, path: newest.path, ...confined }
    }

    if (location.layout === 'per_directory_stamped') {
      if (place.id === undefined) return undefined
      const ending = `_${place.id}.jsonl`

      const path =
        (yield* filesIn(`${root}/${stampedDirectory(place.worktree)}`)).find(file => file.endsWith(ending)) ??
        (yield* filesIn(root)).find(file => file.endsWith(ending))

      return path === undefined
        ? undefined
        : { id: place.id, name: path.slice(path.lastIndexOf('/') + 1), path, ...confined }
    }

    for (const path of (yield* sessionFiles(root, 3, confined?.confinedTo))
      .filter(file => rolloutId.test(file))
      .sort()
      .reverse()) {
      const name = path.slice(path.lastIndexOf('/') + 1)
      const id = rolloutId.exec(name)?.[1]

      if (id === undefined) continue

      const file = { id, name, path, ...confined }

      if (
        place.id === undefined
          ? (yield* rolloutDirectory(file, rolloutDirectories)) === place.worktree
          : id === place.id
      )
        return file
    }

    return undefined
  }).pipe(Effect.orElseSucceed(() => undefined))

/** A session file the agent could have aimed at something else. */
export class SessionFileRefused extends Data.TaggedError('SessionFileRefused')<{
  readonly path: string
  readonly root: string
}> {
  override get message() {
    return `The session file ${this.path} is not a plain file of a readable size in ${this.root}`
  }
}

/** Never waits on a FIFO the agent left, or follows a link it left in the file's place. */
const confinedOpen = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/** Well above a real session; a sparse file passes every other check. Only a read of the whole file needs a limit. */
const maxConfinedBytes = 256 * 1024 * 1024

/** What a Step holds of a checkpoint, twice over while it packs the next. The largest real session packs to 12 MiB. */
const maxPackedBytes = 32 * 1024 * 1024

const packSliceBytes = 1024 * 1024

type SessionPlace = { readonly path: string; readonly confinedTo?: string }

/** The file, open, once it is a regular file with one name, really inside the directory it is confined to. */
const openSession = (file: SessionPlace) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = file.confinedTo

    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise(() => open(file.path, root === undefined ? constants.O_RDONLY : confinedOpen)),
      opened => Effect.promise(() => opened.close())
    )

    // Taken before any read, so a write meanwhile leaves a stamp the next checkpoint sees changed.
    const opened = yield* Effect.tryPromise(() => handle.stat({ bigint: true }))

    if (root !== undefined) {
      const real = yield* fs.realPath(file.path)
      const named = yield* fs.stat(real)

      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        named.dev !== opened.dev ||
        Option.getOrUndefined(named.ino) !== opened.ino ||
        !isPathWithin(yield* Path.Path, yield* fs.realPath(root), real)
      )
        return yield* new SessionFileRefused({ path: file.path, root })
    }

    return { handle, size: Number(opened.size), stamp: stampOf(opened) }
  })

const readAt = (handle: FileHandle, position: number, length: number) =>
  Effect.map(
    Effect.tryPromise(() => handle.read(new Uint8Array(length), 0, length, position)),
    ({ buffer, bytesRead }) => buffer.subarray(0, bytesRead)
  )

/** At most `length` of the file's bytes from `position`, whatever its size; none past its end. */
export const readSessionRange = (
  file: SessionPlace,
  position: number,
  length: number
): Effect.Effect<Uint8Array, Error, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { handle, size } = yield* openSession(file)

    return yield* readAt(handle, position, Math.max(0, Math.min(length, size - position)))
  }).pipe(Effect.scoped)

export const sessionFileSize = (file: SessionPlace): Effect.Effect<number, Error, FileSystem.FileSystem | Path.Path> =>
  Effect.map(openSession(file), ({ size }) => size).pipe(Effect.scoped)

/** A real session has a few subagents. */
const maxSubagentFiles = 1024

/** The files the subagents of a session write beside it, with their sizes and when each last changed. */
export const subagentFiles = (
  file: SessionPlace & { readonly subagents?: string }
): Effect.Effect<
  readonly { readonly path: string; readonly size: number; readonly modifiedAt?: number }[],
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (file.subagents === undefined) return []
    const found = yield* sessionFiles(file.subagents, 0, file.confinedTo)

    return yield* Effect.forEach(found.slice(0, maxSubagentFiles), path =>
      fs.stat(path).pipe(
        Effect.map(info => {
          const modifiedAt = Option.getOrUndefined(info.mtime)?.getTime()

          return { path, size: Number(info.size), ...(modifiedAt === undefined ? undefined : { modifiedAt }) }
        }),
        Effect.orElseSucceed(() => ({ path, size: 0 }))
      )
    )
  })

/** How far a session has got, counting the subagents that write beside it. */
export const sessionExtent = (
  file: SessionPlace & { readonly subagents?: string }
): Effect.Effect<number, Error, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const own = yield* sessionFileSize(file)
    const subagents = yield* subagentFiles(file)

    return subagents.reduce((total, { size }) => total + size, own)
  })

export type SessionStamp = {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

const stampOf = (info: BigIntStats): SessionStamp => ({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  mtimeNs: info.mtimeNs
})

/** A symbolic link left in a confined session's place never matches the file it was packed from. */
export const sessionStamp = (file: SessionPlace): Effect.Effect<SessionStamp, Error> =>
  Effect.map(
    Effect.tryPromise(() =>
      file.confinedTo === undefined ? stat(file.path, { bigint: true }) : lstat(file.path, { bigint: true })
    ),
    stampOf
  )

export const sameSessionStamp = (left: SessionStamp | undefined, right: SessionStamp | undefined) =>
  left !== undefined &&
  right !== undefined &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs

/** A session the agent can write, as one zstd frame a slice: memory follows what it packs to, not what it reads. */
const packConfined = (handle: FileHandle, size: number, file: SessionPlace, root: string) =>
  Effect.gen(function* () {
    if (size > maxConfinedBytes) return yield* new SessionFileRefused({ path: file.path, root })

    const compression = yield* Compression
    const frames: Uint8Array[] = []
    let packedBytes = 0
    let position = 0

    do {
      const slice = yield* readAt(handle, position, Math.min(packSliceBytes, size - position))
      const frame = yield* compression.zstd.compress(slice)
      packedBytes += frame.length

      if (packedBytes > maxPackedBytes) return yield* new SessionFileRefused({ path: file.path, root })

      frames.push(frame)
      position = slice.length === 0 ? size : position + slice.length
    } while (position < size)

    const packed = new Uint8Array(packedBytes)
    let offset = 0

    for (const frame of frames) {
      packed.set(frame, offset)
      offset += frame.length
    }

    return packed
  })

/** The session file, zstd-compressed for Kitman's asset storage off the thread that keeps the Runner's leases, with the stamp of the file it read. */
export const packStampedSession = (
  file: SessionPlace
): Effect.Effect<
  { readonly content: Uint8Array; readonly stamp: SessionStamp },
  Error,
  FileSystem.FileSystem | Path.Path | Compression
> =>
  Effect.gen(function* () {
    const { handle, size, stamp } = yield* openSession(file)
    const compression = yield* Compression

    const content =
      file.confinedTo === undefined
        ? yield* compression.zstd.compress(yield* Effect.tryPromise(() => handle.readFile()))
        : yield* packConfined(handle, size, file, file.confinedTo)

    return { content, stamp }
  }).pipe(Effect.scoped)

export const packSession = (
  file: SessionPlace
): Effect.Effect<Uint8Array, Error, FileSystem.FileSystem | Path.Path | Compression> =>
  Effect.map(packStampedSession(file), ({ content }) => content)

/** Puts a stored session where the Harness looks for it from this worktree; one stored before zstd is gzip. */
export const restoreSession = (
  adapter: HarnessAdapter,
  place: Place & { readonly session: { readonly id: string; readonly name: string; readonly content: Uint8Array } }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const location = adapter.session?.location

    if (location === undefined) return yield* Effect.die(`${adapter.id} keeps no session to restore`)
    const root = `${place.home}/${location.root}`
    const today = toDate(wallClockMillis()).toISOString().slice(0, 10).replaceAll('-', '/')

    const directory = {
      per_directory: `${root}/${projectDirectory(place.worktree)}`,
      per_directory_stamped: `${root}/${stampedDirectory(place.worktree)}`,
      by_date: `${root}/${today}`,
      per_conversation: `${root}/${place.session.id}`
    }[location.layout]

    const path = `${directory}/${place.session.name}`
    // A conversation's transcript is in directories of its own below.
    yield* fs.makeDirectory(path.slice(0, path.lastIndexOf('/')), { recursive: true })
    const content = yield* (yield* Compression).decompress(place.session.content)
    yield* fs.writeFile(path, content)

    return {
      id: place.session.id,
      name: place.session.name,
      path,
      ...confinement(location, place)
    } satisfies HarnessSessionFile
  })

/** Where the relay reads a session: the Harness's session file, or OpenCode's session in its database. */
export type TranscriptSource =
  | { readonly kind: 'file'; readonly path: string; readonly confinedTo?: string; readonly subagents?: string }
  | ({ readonly kind: 'opencode' } & OpencodeStore)
  | ({ readonly kind: 'opencode_v2' } & OpencodeStore)
  /** A database the agent can write, whose session the relay finds with its first read of it. */
  | {
      readonly kind: 'opencode_database'
      readonly database: string
      readonly confinedTo: string
      readonly worktree: string
      readonly startedAt: number
    }

export const transcriptSource = (
  adapter: HarnessAdapter,
  place: Place & { readonly id?: string; readonly startedAt?: number; readonly configDir?: string }
) =>
  Effect.gen(function* () {
    if (adapter.sessionDatabase === undefined) {
      const file = yield* findSession(adapter, place)

      return file === undefined
        ? undefined
        : ({
            kind: 'file',
            path: file.path,
            ...(file.confinedTo === undefined ? undefined : { confinedTo: file.confinedTo }),
            ...(adapter.session?.location.subagentFiles === true
              ? { subagents: file.path.replace(/\.jsonl$/, '/subagents') }
              : undefined)
          } satisfies TranscriptSource)
    }

    const fs = yield* FileSystem.FileSystem
    const sandboxed = adapter.sandboxHome?.sessionDatabase

    // A sandboxed attempt's database is in its config directory, and its agent can replace anything there or in its home.
    const store =
      place.configDir !== undefined && sandboxed !== undefined && (yield* fs.exists(`${place.configDir}/${sandboxed}`))
        ? { database: `${place.configDir}/${sandboxed}`, confinedTo: place.configDir }
        : place.confinedTo === undefined
          ? { database: `${place.home}/${adapter.sessionDatabase}` }
          : undefined

    if (store === undefined || !(yield* fs.exists(store.database))) return undefined

    if (store.confinedTo !== undefined)
      return {
        kind: 'opencode_database',
        ...store,
        worktree: place.worktree,
        startedAt: place.startedAt ?? 0
      } satisfies TranscriptSource

    const session = yield* readOpencode(store, 'newestSession', {
      worktree: place.worktree,
      startedAt: place.startedAt ?? 0
    })

    return session === null
      ? undefined
      : ({ ...store, kind: session.kind, sessionId: session.id } satisfies TranscriptSource)
  }).pipe(Effect.orElseSucceed(() => undefined))
