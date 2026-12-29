import { RunFileRefused, type RunFileRecord } from '@kitman/core'
import { makeCompression, sniffCompression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Stream from 'effect/Stream'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import type { CheckRunFiles } from './verification-executor'

/** Kitman's side of a check's uploads, and the storage they go to: every file is kept but those named in `refuse`. */
export const runFileCapability = (refuse: readonly string[] = []) => {
  const created: Parameters<CheckRunFiles['createRunFile']>[0][] = []
  const stored = new Map<string, string>()

  const record = (id: string): RunFileRecord => {
    const file = created.find((_, index) => `file-${index + 1}` === id)

    return {
      id,
      runId: 'run-1',
      step: file?.step ?? '',
      name: file?.name ?? '',
      contentType: file?.contentType ?? '',
      kind: 'other',
      byteSize: file?.byteSize ?? 0,
      sha256: file?.sha256 ?? '',
      status: 'uploading'
    }
  }

  const runFiles: CheckRunFiles = {
    createRunFile: input =>
      refuse.includes(input.name)
        ? Effect.fail(new RunFileRefused({ reason: 'quota', limit: 10, actual: 11 }))
        : Effect.sync(() => {
            created.push(input)
            const id = `file-${created.length}`

            return {
              file: record(id),
              upload: { kind: 'single', url: `https://storage.test/${id}`, expiresAt: '2999-01-01T00:00:00.000Z' }
            }
          }),
    runFileParts: () => Effect.die('a check file is uploaded in one part'),
    completeRunFile: ({ fileId }) => Effect.succeed({ ...record(fileId), status: 'available' })
  }

  const storage = HttpClient.make(request =>
    Effect.gen(function* () {
      const uploaded = Predicate.isTagged(request.body, 'Uint8Array') ? request.body.body : new Uint8Array()

      const content =
        sniffCompression(uploaded) === 'zstd'
          ? yield* Stream.mkUint8Array(makeCompression().zstd.decompressStream(Stream.make(uploaded))).pipe(
              Effect.orDie
            )
          : uploaded

      stored.set(request.url.split('/').at(-1) ?? '', new TextDecoder().decode(content))

      return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
    })
  )

  /** What storage holds for the file Kitman slotted under `name`, decompressed. */
  const body = (name: string) => stored.get(`file-${created.findIndex(file => file.name === name) + 1}`)

  return { runFiles, created, body, storage }
}
