import { Compression } from '@kitman/core/compression'
import { conversationSessionName } from '@kitman/core/harness-session'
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
  /** When true, resolve an `inConfigDir` database session under `home` (the `vm` config directory). */
  readonly inConfigDir?: boolean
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

/** `cut`: the walk left out entries to stay within its limit. */
type WalkLimit = { entriesLeft: number; readonly directoryBytes: number; cut: boolean }

const walkLimit = (confinedTo: string | undefined): WalkLimit =>
  confinedTo === undefined
    ? { entriesLeft: Infinity, directoryBytes: Infinity, cut: false }
    : { entriesLeft: maxConfinedEntries, directoryBytes: maxConfinedDirectoryBytes, cut: false }

const entriesIn = (directory: string, limit: WalkLimit) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (limit.entriesLeft <= 0 || Number((yield* fs.stat(directory)).size) > limit.directoryBytes) {
      limit.cut = true

      return []
    }

    const all = yield* Effect.tryPromise(() => readdir(directory, { withFileTypes: true }))
    const entries = all.slice(0, limit.entriesLeft)

    if (entries.length < all.length) limit.cut = true
    limit.entriesLeft -= entries.length

    return entries
  }).pipe(
    Effect.orElseSucceed(() => {
      limit.cut = true

      return []
    })
  )

/**
 * Files `depth` directories below `directory`, reached through real directories only. `everyLevel` takes every file
 * down to that depth instead, and cuts the walk at a directory below it.
 */
const filesBelow = (
  directory: string,
  depth: number,
  limit: WalkLimit,
  everyLevel = false
): Effect.Effect<string[], never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const entries = yield* entriesIn(directory, limit)

    if (depth === 0 && !everyLevel) return entries.map(entry => `${directory}/${entry.name}`)

    if (depth === 0 && entries.some(entry => entry.isDirectory())) limit.cut = true

    const here = everyLevel ? entries.filter(entry => entry.isFile()).map(entry => `${directory}/${entry.name}`) : []
    const below = depth === 0 ? [] : entries.filter(entry => entry.isDirectory())

    return [
      ...here,
      ...(yield* Effect.forEach(below, entry =>
        filesBelow(`${directory}/${entry.name}`, depth - 1, limit, everyLevel)
      )).flat()
    ]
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

    if (location.layout === 'database') {
      if (location.inConfigDir === true && place.inConfigDir !== true) return undefined
      const database = `${root}/opencode.db`
      const fs = yield* FileSystem.FileSystem

      if (!(yield* fs.exists(database))) return undefined

      const store = {
        database,
        ...(confined?.confinedTo === undefined ? undefined : { confinedTo: confined.confinedTo })
      }

      if (place.id !== undefined) return { id: place.id, name: 'opencode.db', path: database, ...confined }

      // OpenCode names its own sessions; read the newest root session for this worktree directly.
      const session = yield* readOpencode(store, 'newestSession', {
        worktree: place.worktree,
        startedAt: 0
      }).pipe(Effect.orElseSucceed(() => null))

      return session === null ? undefined : { id: session.id, name: 'opencode.db', path: database, ...confined }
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

/** How far a session has got, and the subagents that write beside it. */
export const sessionExtent = (
  file: SessionPlace & { readonly subagents?: string }
): Effect.Effect<{ readonly own: number; readonly subagents: number }, Error, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const own = yield* sessionFileSize(file)
    const subagents = yield* subagentFiles(file)

    return { own, subagents: subagents.reduce((total, { size }) => total + size, 0) }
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

/** Takes what may not leave this machine out of a file's bytes, which it is given in parts. */
export type BytesRedaction = {
  readonly next: (part: Uint8Array) => Uint8Array
  readonly end: () => Uint8Array
}

const redactedPart = (part: Uint8Array, redaction: BytesRedaction | undefined, isLast: boolean) =>
  redaction === undefined
    ? part
    : isLast
      ? Buffer.concat([redaction.next(part), redaction.end()])
      : redaction.next(part)

/** A session the agent can write, as one zstd frame a slice: memory follows what it packs to, not what it reads. */
const packConfined = (
  handle: FileHandle,
  size: number,
  file: SessionPlace,
  root: string,
  redaction: BytesRedaction | undefined
) =>
  Effect.gen(function* () {
    if (size > maxConfinedBytes) return yield* new SessionFileRefused({ path: file.path, root })

    const compression = yield* Compression
    const frames: Uint8Array[] = []
    let packedBytes = 0
    let position = 0

    do {
      const slice = yield* readAt(handle, position, Math.min(packSliceBytes, size - position))
      position = slice.length === 0 ? size : position + slice.length

      const frame = yield* compression.zstd.compress(redactedPart(slice, redaction, position >= size))
      packedBytes += frame.length

      if (packedBytes > maxPackedBytes) return yield* new SessionFileRefused({ path: file.path, root })

      frames.push(frame)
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
  file: SessionPlace,
  redaction?: BytesRedaction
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
        ? yield* compression.zstd.compress(
            redactedPart(yield* Effect.tryPromise(() => handle.readFile()), redaction, true)
          )
        : yield* packConfined(handle, size, file, file.confinedTo, redaction)

    return { content, stamp }
  }).pipe(Effect.scoped)

export const packSession = (
  file: SessionPlace
): Effect.Effect<Uint8Array, Error, FileSystem.FileSystem | Path.Path | Compression> =>
  Effect.map(packStampedSession(file), ({ content }) => content)

export { conversationSessionName }

/** A conversation the Runner could not pack whole, or put back from what was stored. */
export class ConversationNotKept extends Data.TaggedError('ConversationNotKept')<{ readonly reason: string }> {
  override get message() {
    return `The conversation was not kept: ${this.reason}`
  }
}

/** Above this, a file in a conversation's directories, such as a command's whole output, is left out. */
const maxConversationFileBytes = 1024 * 1024

const maxConversationDepth = 8

const conversationMagic = new TextEncoder().encode('kitman-conversation 1\n')

type ConversationEntry = { readonly path: string; readonly content: Uint8Array }

const conversationFiles = (adapter: HarnessAdapter, id: string) => {
  const session = adapter.session
  const conversation = session?.conversation

  if (session === undefined || conversation === undefined || session.location.layout !== 'per_conversation')
    return undefined
  const named = (path: string) => path.replaceAll('{session}', id)
  const databases = conversation.databases.map(named)

  return {
    location: session.location,
    databases,
    directories: conversation.directories.map(named),
    required: [databases[0], `${session.location.root}/${id}/${conversationTranscript}`].filter(
      (path): path is string => path !== undefined
    )
  }
}

const encodeConversation = (entries: readonly ConversationEntry[]) => {
  const encoder = new TextEncoder()
  const paths = entries.map(entry => encoder.encode(entry.path))

  const size = entries.reduce(
    (total, entry, index) => total + 8 + (paths[index]?.length ?? 0) + entry.content.length,
    0
  )

  const bytes = new Uint8Array(conversationMagic.length + size)
  const view = new DataView(bytes.buffer)
  bytes.set(conversationMagic)
  let offset = conversationMagic.length

  for (const [index, entry] of entries.entries()) {
    const path = paths[index] ?? new Uint8Array()
    view.setUint32(offset, path.length)
    bytes.set(path, offset + 4)
    offset += 4 + path.length
    view.setUint32(offset, entry.content.length)
    bytes.set(entry.content, offset + 4)
    offset += 4 + entry.content.length
  }

  return bytes
}

const decodeConversation = (bytes: Uint8Array): ConversationEntry[] | undefined => {
  if (!sameBytesAt(bytes, conversationMagic)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder()
  const entries: ConversationEntry[] = []
  let offset = conversationMagic.length

  while (offset < bytes.length) {
    if (offset + 4 > bytes.length) return undefined
    const pathEnd = offset + 4 + view.getUint32(offset)

    if (pathEnd + 4 > bytes.length) return undefined
    const contentEnd = pathEnd + 4 + view.getUint32(pathEnd)

    if (contentEnd > bytes.length) return undefined
    entries.push({
      path: decoder.decode(bytes.subarray(offset + 4, pathEnd)),
      content: bytes.subarray(pathEnd + 4, contentEnd)
    })
    offset = contentEnd
  }

  return entries
}

const sameBytesAt = (bytes: Uint8Array, prefix: Uint8Array) =>
  bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte)

/** The file's first `size` bytes, or undefined where it ends sooner. */
const readWhole = (handle: FileHandle, size: number) =>
  Effect.gen(function* () {
    const content = new Uint8Array(size)
    let filled = 0

    while (filled < size) {
      const { bytesRead } = yield* Effect.tryPromise(() => handle.read(content, filled, size - filled, filled))

      if (bytesRead === 0) return undefined
      filled += bytesRead
    }

    return content
  })

/**
 * A file of the conversation, read whole when it is at most `maxBytes`; undefined where it is absent or refused. One
 * that cannot be read to the size it had when opened fails the pack.
 */
const conversationFile = (file: SessionPlace, path: string, maxBytes: number) =>
  Effect.gen(function* () {
    const opened = yield* Effect.option(openSession(file))

    if (Option.isNone(opened)) return undefined
    const { handle, size, stamp } = opened.value

    if (size > maxBytes) return { size }

    const content = yield* readWhole(handle, size).pipe(Effect.orElseSucceed(() => undefined))

    if (content === undefined) return yield* new ConversationNotKept({ reason: `${path} could not be read whole` })

    return { size, content, stamp }
  }).pipe(Effect.scoped)

/** Most entries a conversation's directories hold, directories and links among them; one with more is not packed. */
const maxConversationEntries = 8192

const conversationTooLarge = new ConversationNotKept({ reason: 'it is larger than a session Kitman keeps' })

/**
 * The conversation `id` the Harness resumes from, packed for Kitman's asset storage. Read only once the Harness has
 * stopped: its databases are copied with their WALs, and fail the pack if either changed while they were read.
 */
export const packConversation = (
  adapter: HarnessAdapter,
  place: {
    readonly home: string
    readonly confinedTo?: string
    readonly id: string
    readonly maxEntries?: number
    readonly holdsLogin?: (content: Uint8Array) => boolean
  }
): Effect.Effect<Uint8Array, ConversationNotKept, FileSystem.FileSystem | Path.Path | Compression> =>
  Effect.gen(function* () {
    const files = conversationFiles(adapter, place.id)

    if (files === undefined) return yield* new ConversationNotKept({ reason: `${adapter.id} keeps no conversation` })

    if (!uuid.test(place.id)) return yield* new ConversationNotKept({ reason: `${place.id} is no conversation id` })
    const confinedTo = place.confinedTo ?? place.home
    const at = (path: string) => ({ path: `${place.home}/${path}`, confinedTo })
    const entries: ConversationEntry[] = []
    const stamps: { readonly path: string; readonly stamp: SessionStamp | undefined }[] = []
    let bytesLeft = maxConfinedBytes - conversationMagic.length
    const entryHeader = (path: string) => 8 + new TextEncoder().encode(path).length
    const roomFor = (path: string) => bytesLeft - entryHeader(path)

    const keep = (path: string, content: Uint8Array) => {
      entries.push({ path, content })
      bytesLeft -= entryHeader(path) + content.length
    }

    for (const database of files.databases)
      for (const path of [database, `${database}-wal`]) {
        const read = yield* conversationFile(at(path), path, roomFor(path))

        if (read !== undefined && read.content === undefined) return yield* conversationTooLarge
        stamps.push({ path, stamp: read?.stamp })

        if (read?.content !== undefined) keep(path, read.content)
      }

    const limit: WalkLimit = {
      entriesLeft: place.maxEntries ?? maxConversationEntries,
      directoryBytes: maxConfinedDirectoryBytes,
      cut: false
    }

    const fs = yield* FileSystem.FileSystem

    for (const directory of files.directories) {
      const real = yield* Effect.option(
        Effect.all([fs.realPath(confinedTo), fs.realPath(`${place.home}/${directory}`)])
      )

      if (Option.isNone(real) || !isPathWithin(yield* Path.Path, real.value[0], real.value[1])) continue

      const found = yield* filesBelow(`${place.home}/${directory}`, maxConversationDepth, limit, true)

      if (limit.cut) return yield* new ConversationNotKept({ reason: `${directory} could not be walked whole` })

      for (const file of found) {
        const path = file.slice(place.home.length + 1)
        const required = files.required.includes(path)
        const maxBytes = required ? roomFor(path) : Math.min(maxConversationFileBytes, roomFor(path))
        const read = yield* conversationFile(at(path), path, maxBytes)

        if (read !== undefined && read.content === undefined && (required || read.size <= maxConversationFileBytes))
          return yield* conversationTooLarge

        if (read?.content !== undefined) keep(path, read.content)
      }
    }

    for (const path of files.required)
      if (!entries.some(entry => entry.path === path))
        return yield* new ConversationNotKept({ reason: `${path} could not be read` })

    for (const { path, stamp } of stamps) {
      const now = yield* sessionStamp(at(path)).pipe(Effect.orElseSucceed(() => undefined))

      if (stamp === undefined ? now !== undefined : !sameSessionStamp(stamp, now))
        return yield* new ConversationNotKept({ reason: `${path} changed while it was read` })
    }

    // Its databases cannot be rewritten in place, so one that holds a login is not kept.
    for (const { path, content } of entries)
      if (place.holdsLogin?.(content) === true)
        return yield* new ConversationNotKept({ reason: `${path} holds a subscription login of this Runner` })

    const bundle = encodeConversation(entries)

    const packed = yield* (yield* Compression).zstd
      .compress(bundle)
      .pipe(Effect.mapError(error => new ConversationNotKept({ reason: error.message })))

    if (packed.length > maxPackedBytes)
      return yield* new ConversationNotKept({ reason: 'it packs larger than a session Kitman keeps' })

    return packed
  })

/** A stored conversation's files put back under `home`, each only where the Harness keeps that conversation. */
const restoreConversation = (
  adapter: HarnessAdapter,
  place: Place & { readonly session: { readonly id: string; readonly name: string; readonly content: Uint8Array } }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { id, name, content } = place.session
    const files = conversationFiles(adapter, id)

    if (files === undefined || !uuid.test(id))
      return yield* new ConversationNotKept({ reason: `${adapter.id} keeps no conversation ${id}` })

    if (name !== conversationSessionName)
      return yield* new ConversationNotKept({ reason: 'only its session file was stored' })

    const entries = decodeConversation(
      yield* (yield* Compression)
        .decompress(content)
        .pipe(Effect.mapError(error => new ConversationNotKept({ reason: error.message })))
    )

    const kept = (path: string) =>
      path.split('/').every(part => part !== '' && part !== '.' && part !== '..') &&
      (files.databases.some(database => path === database || path === `${database}-wal`) ||
        files.directories.some(directory => path.startsWith(`${directory}/`)))

    if (entries === undefined || !entries.every(entry => kept(entry.path)))
      return yield* new ConversationNotKept({ reason: 'what was stored is not a conversation' })

    for (const path of files.required)
      if (!entries.some(entry => entry.path === path))
        return yield* new ConversationNotKept({ reason: `${path} was not stored` })

    for (const entry of entries) {
      const path = `${place.home}/${entry.path}`
      yield* fs.makeDirectory(path.slice(0, path.lastIndexOf('/')), { recursive: true })
      yield* fs.writeFile(path, entry.content)
    }

    return {
      id,
      name: conversationTranscript,
      path: `${place.home}/${files.location.root}/${id}/${conversationTranscript}`,
      ...confinement(files.location, place)
    } satisfies HarnessSessionFile
  })

/** Puts a stored session where the Harness looks for it from this worktree; one stored before zstd is gzip. */
export const restoreSession = (
  adapter: HarnessAdapter,
  place: Place & { readonly session: { readonly id: string; readonly name: string; readonly content: Uint8Array } }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const location = adapter.session?.location

    if (location === undefined) return yield* Effect.die(`${adapter.id} keeps no session to restore`)

    if (adapter.session?.conversation !== undefined) return yield* restoreConversation(adapter, place)

    if (location.layout === 'database' && location.inConfigDir === true && place.inConfigDir !== true)
      return yield* new ConversationNotKept({
        reason: `${adapter.id} database sessions are only restored in a vm config directory`
      })

    const root = `${place.home}/${location.root}`
    const today = toDate(wallClockMillis()).toISOString().slice(0, 10).replaceAll('-', '/')

    const directory = {
      per_directory: `${root}/${projectDirectory(place.worktree)}`,
      per_directory_stamped: `${root}/${stampedDirectory(place.worktree)}`,
      by_date: `${root}/${today}`,
      per_conversation: `${root}/${place.session.id}`,
      database: root
    }[location.layout]

    const path = `${directory}/${place.session.name}`
    // A conversation's transcript is in directories of its own below.
    yield* fs.makeDirectory(path.slice(0, path.lastIndexOf('/')), { recursive: true })

    if (location.layout === 'database') {
      yield* Effect.ignore(fs.remove(`${path}-wal`, { force: true }))
      yield* Effect.ignore(fs.remove(`${path}-shm`, { force: true }))
      yield* Effect.ignore(fs.remove(`${path}-journal`, { force: true }))
    }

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
