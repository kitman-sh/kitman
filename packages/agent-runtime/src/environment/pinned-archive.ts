import { digestSha256 } from '@kitman/core/crypto'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'

/** A release archive, and the only content of it Kitman unpacks. */
export type PinnedArchive = { readonly url: string; readonly sha256: string }

export class ArchiveUnavailable extends Data.TaggedError('ArchiveUnavailable')<{
  readonly url: string
  readonly reason: string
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

/** The archive's bytes, kept in memory until their hash is the pinned one, so no other archive reaches the disk. */
export const downloadPinnedArchive = ({ url, sha256 }: PinnedArchive) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch
    const failed = (reason: string) => new ArchiveUnavailable({ url, reason })

    const bytes = yield* Effect.tryPromise({
      try: signal => fetch(url, { signal }),
      catch: error => failed(String(error))
    }).pipe(
      Effect.timeoutOrElse({
        duration: '30 seconds',
        orElse: () => Effect.fail(failed('the server did not answer within 30 seconds'))
      }),
      Effect.filterOrFail(
        response => response.ok,
        response => failed(`the server answered ${response.status}`)
      ),
      Effect.flatMap(response =>
        Effect.tryPromise({ try: () => response.arrayBuffer(), catch: error => failed(String(error)) })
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
