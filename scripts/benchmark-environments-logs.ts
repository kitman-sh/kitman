import type { CheckEvidence, RunFileRecord } from '@kitman/core'
import type { CheckRunFiles } from '@kitman/agent-runtime/verification-executor'
import { makeCompression, sniffCompression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Stream from 'effect/Stream'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'

/** Keeps in memory the logs a Runner uploads of its checks, as Kitman and its storage do. */
export const checkLogs = () => {
  const slotted = new Map<string, RunFileRecord>()
  const stored = new Map<string, string>()

  const client: CheckRunFiles = {
    createRunFile: ({ step, name, contentType, byteSize, sha256 }) =>
      Effect.sync(() => {
        const id = `log-${slotted.size + 1}`

        const file: RunFileRecord = {
          id,
          runId: 'benchmark',
          step,
          name,
          contentType,
          kind: 'other',
          byteSize,
          sha256,
          status: 'uploading'
        }

        slotted.set(id, file)

        return {
          file,
          upload: { kind: 'single', url: `https://storage.invalid/${id}`, expiresAt: '2999-01-01T00:00:00.000Z' }
        }
      }),
    runFileParts: () => Effect.die('a log is uploaded in one part'),
    completeRunFile: ({ fileId }) => {
      const file = slotted.get(fileId)

      return file === undefined
        ? Effect.die(`no log is kept as ${fileId}`)
        : Effect.succeed({ ...file, status: 'available' })
    }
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

      return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"log"' } }))
    })
  )

  return {
    runFiles: { client, storage },
    /** All a check printed, or the end of it when its log was not kept. */
    outputOf: ({ fileIds, outputTail }: Pick<CheckEvidence, 'fileIds' | 'outputTail'>) =>
      stored.get(fileIds?.[0] ?? '') ?? outputTail
  }
}
