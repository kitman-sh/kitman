import { digestSha256 } from '@kitman/core/crypto'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'

/** A release archive, and the only content of it Kitman unpacks. */
export type PinnedArchive = { readonly url: string; readonly sha256: string }

export class ArchiveUnavailable extends Data.TaggedError('ArchiveUnavailable')<{
  readonly url: string
  readonly reason: string
  /** Whether the server may give it to the same request a little later. */
  readonly mayPass: boolean
}> {
  override get message() {
    return `Downloading ${this.url} failed: ${this.reason}`
  }
}

export class ArchiveChanged extends Data.TaggedError('ArchiveChanged')<{
  readonly url: string
  readonly expected: string
  readonly found: string
}> {
  override get message() {
    return `${this.url} does not match its pinned sha256: expected ${this.expected}, found ${this.found}`
  }
}

/** Release servers refuse a busy network's addresses for a while, GitHub with 403 as well as 429. */
const mayPass = (status: number) => status === 403 || status === 408 || status === 429 || status >= 500

/** The archive's bytes, kept in memory until their hash is the pinned one, so no other archive reaches the disk. */
export const downloadPinnedArchive = ({ url, sha256 }: PinnedArchive) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch
    const failed = (reason: string, mayPass = false) => new ArchiveUnavailable({ url, reason, mayPass })

    const bytes = yield* Effect.tryPromise({
      try: signal => fetch(url, { signal }),
      catch: error => failed(String(error), true)
    }).pipe(
      Effect.timeoutOrElse({
        duration: '30 seconds',
        orElse: () => Effect.fail(failed('the server did not answer within 30 seconds'))
      }),
      Effect.filterOrFail(
        response => response.ok,
        response => failed(`the server answered ${response.status}`, mayPass(response.status))
      ),
      Effect.flatMap(response =>
        Effect.tryPromise({ try: () => response.arrayBuffer(), catch: error => failed(String(error), true) })
      ),
      Effect.map(buffer => new Uint8Array(buffer)),
      Effect.timeoutOrElse({
        duration: '10 minutes',
        orElse: () => Effect.fail(failed('it took more than 10 minutes'))
      })
    )

    const found = digestSha256(bytes, 'hex')

    return found === sha256 ? bytes : yield* new ArchiveChanged({ url, expected: sha256, found })
  })

/**
 * As `downloadPinnedArchive`, but asks again after 2, 4, 8 and 16 seconds while the server refuses for now. For an
 * archive nothing can go on without: a Harness has its previous version to fall back to instead.
 */
export const downloadNeededArchive = (archive: PinnedArchive) =>
  downloadPinnedArchive(archive).pipe(
    Effect.retry({
      schedule: Schedule.exponential('2 seconds'),
      times: 4,
      while: error => Predicate.isTagged(error, 'ArchiveUnavailable') && error.mayPass
    })
  )
