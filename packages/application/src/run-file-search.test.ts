import { describe, expect, it } from '@effect/vitest'
import { makeCompression } from '@kitman/core/compression'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import type { ObjectStorageValue } from './object-storage'
import { ApplicationError } from './errors'
import { lineMatcher } from './run-file-line-matcher'
import {
  failedTestsFromJunitFiles,
  runFileLineLink,
  scanStreamLines,
  streamRunFileBytes,
  streamRunFileBytesFrom,
  type ScanBudget
} from './run-file-search'

const memoryObjects = (entries: Record<string, Uint8Array>): Pick<ObjectStorageValue, 'readRange'> => ({
  readRange: (key, { start, length }) => {
    const bytes = entries[key] ?? new Uint8Array()

    return Effect.succeed(bytes.subarray(start, Math.min(bytes.byteLength, start + length)))
  }
})

const unbounded: ScanBudget = { bytes: Number.MAX_SAFE_INTEGER, deadline: Number.MAX_SAFE_INTEGER }

const lineBytes = 1024

const matching = (matches: (line: string) => boolean) => ({
  match: (lines: readonly string[]) => Effect.succeed(lines.map(matches))
})

describe('run-file-search streaming helpers', () => {
  it.effect('streams and decompresses framed zstd Run Files and tracks exact line numbers and UTF-8 byte offsets', () =>
    Effect.gen(function* () {
      const compression = makeCompression()
      const line1 = 'info: starting suite\n'
      const line2 = 'warn: résumé token ghp_1234567890abcdefghij1234567890abcdef\r\n'
      const line3 = 'ERROR: timeout waiting for db\n'
      const line4 = 'ERROR: second timeout\n'
      const raw = new TextEncoder().encode(`${line1}${line2}${line3}${line4}`)

      const compressed = yield* Stream.mkUint8Array(
        compression.zstd.compressFramed({ frameBytes: 24 })(Stream.make(raw))
      )

      const objects = memoryObjects({ 'k/log.zst': compressed })

      const stream = streamRunFileBytes(objects, compression, {
        objectKey: 'k/log.zst',
        byteSize: compressed.byteLength,
        encoding: 'zstd'
      })

      const matcher = matching(line => line.includes('warn:') || line.includes('ERROR:'))
      const scanned = yield* scanStreamLines(stream, matcher, { maxMatches: 2, budget: unbounded, lineBytes })
      const second = scanned.found[1]

      expect(scanned.stoppedBy).toBe('limit')
      expect(scanned.resumeAt).toEqual({
        lineNumber: 4,
        byteOffset: new TextEncoder().encode(`${line1}${line2}${line3}`).byteLength
      })
      expect(scanned.found).toHaveLength(2)
      expect(scanned.found[0]).toEqual({
        lineNumber: 2,
        byteOffset: new TextEncoder().encode(line1).byteLength,
        line: expect.not.stringContaining('ghp_1234567890abcdefghij1234567890abcdef')
      })
      expect(second).toEqual({
        lineNumber: 3,
        byteOffset: new TextEncoder().encode(`${line1}${line2}`).byteLength,
        line: 'ERROR: timeout waiting for db'
      })
      expect(runFileLineLink('run-1', 'file-1', second?.lineNumber ?? 0, second?.byteOffset ?? 0)).toBe(
        `/runs/run-1?tab=files&file=file-1&line=3&offset=${second?.byteOffset ?? 0}`
      )
    })
  )

  it.effect('goes on from the line it stopped before, in the middle of a framed zstd file, to the last match', () =>
    Effect.gen(function* () {
      const compression = makeCompression()
      const lines = Array.from({ length: 40 }, (_, index) => (index % 3 === 0 ? `FAIL case ${index}` : `ok ${index}`))
      const raw = new TextEncoder().encode(`${lines.join('\n')}\n`)

      const compressed = yield* Stream.mkUint8Array(
        compression.zstd.compressFramed({ frameBytes: 32 })(Stream.make(raw))
      )

      const objects = memoryObjects({ 'k/log.zst': compressed })
      const file = { objectKey: 'k/log.zst', byteSize: compressed.byteLength, encoding: 'zstd' as const }
      const matcher = matching(line => line.startsWith('FAIL'))
      const pages: number[][] = []
      let from: { readonly lineNumber: number; readonly byteOffset: number } | undefined

      do {
        const scanned = yield* scanStreamLines(
          streamRunFileBytesFrom(objects, compression, file, from?.byteOffset ?? 0),
          matcher,
          { ...(from === undefined ? undefined : { from }), maxMatches: 4, budget: unbounded, lineBytes }
        )

        pages.push(scanned.found.map(hit => hit.lineNumber))
        from = scanned.resumeAt
      } while (from !== undefined)

      expect(pages.flat()).toEqual(lines.flatMap((line, index) => (line.startsWith('FAIL') ? [index + 1] : [])))
      expect(pages[0]).toEqual([1, 4, 7, 10])
    })
  )

  it.effect('stops before a batch once its byte budget is spent, saying where to go on', () =>
    Effect.gen(function* () {
      const scanned = yield* scanStreamLines(
        Stream.make(new TextEncoder().encode('hit 1\nmiss 2\n'), new TextEncoder().encode('hit 3\n')),
        matching(line => line.startsWith('hit')),
        { budget: { bytes: 5, deadline: Number.MAX_SAFE_INTEGER }, lineBytes }
      )

      expect(scanned.found.map(hit => hit.lineNumber)).toEqual([1])
      expect(scanned.stoppedBy).toBe('bytes')
      expect(scanned.resumeAt).toEqual({ lineNumber: 3, byteOffset: 13 })
    })
  )

  it.effect('reads a file to its last line without a newline and stops nowhere', () =>
    Effect.gen(function* () {
      const scanned = yield* scanStreamLines(
        Stream.make(new TextEncoder().encode('hit 1\nmiss 2\nhit 3')),
        matching(line => line.startsWith('hit')),
        { maxMatches: 5, budget: unbounded, lineBytes }
      )

      expect(scanned.found.map(hit => hit.lineNumber)).toEqual([1, 3])
      expect(scanned.resumeAt).toBeUndefined()
    })
  )

  it.effect('matches a line without a newline in pieces, stopping inside it once its byte budget is spent', () =>
    Effect.gen(function* () {
      const chunk = new TextEncoder().encode('é'.repeat(5))

      const scan = (from?: { readonly lineNumber: number; readonly byteOffset: number }) =>
        scanStreamLines(
          Stream.make(chunk, chunk, chunk, chunk).pipe(
            Stream.mapAccum(
              () => from?.byteOffset ?? 0,
              (skip, bytes: Uint8Array) =>
                skip >= bytes.byteLength
                  ? ([skip - bytes.byteLength, []] as const)
                  : ([0, [bytes.subarray(skip)]] as const)
            )
          ),
          matching(() => true),
          {
            ...(from === undefined ? undefined : { from }),
            budget: { bytes: 12, deadline: Number.MAX_SAFE_INTEGER },
            lineBytes: 5
          }
        )

      const first = yield* scan()

      expect(first.found).toEqual([
        { lineNumber: 1, byteOffset: 0, line: 'éé' },
        { lineNumber: 1, byteOffset: 4, line: 'éé' },
        { lineNumber: 1, byteOffset: 8, line: 'éé' },
        { lineNumber: 1, byteOffset: 12, line: 'éé' }
      ])
      expect(first.stoppedBy).toBe('bytes')
      expect(first.resumeAt).toEqual({ lineNumber: 1, byteOffset: 16 })

      const pieces = [...first.found]
      let at = first.resumeAt

      while (at !== undefined) {
        const next = yield* scan(at)
        pieces.push(...next.found)
        at = next.resumeAt
      }

      expect(pieces.map(piece => piece.line).join('')).toBe('é'.repeat(20))
      expect(pieces.at(-1)).toMatchObject({ lineNumber: 1 })
    })
  )

  it.live('matches a regex outside the process and stops one that backtracks without end', () =>
    Effect.gen(function* () {
      const quick = yield* lineMatcher('^FAIL\\b', 'regex', true)

      expect(yield* quick.match(['FAIL a', 'ok', 'FAILED'], '5 seconds')).toEqual([true, false, false])

      const endless = yield* lineMatcher('(=+)+x', 'regex', true)
      const started = yield* Clock.currentTimeMillis
      const failed = yield* Effect.flip(endless.match(['='.repeat(60)], '300 millis'))
      const took = (yield* Clock.currentTimeMillis) - started

      expect(failed).toBeInstanceOf(ApplicationError)
      expect(failed).toMatchObject({ code: 'search_timeout' })
      expect(took).toBeLessThan(5_000)
    }).pipe(Effect.scoped)
  )

  it.effect("refuses an invalid regex as the caller's error", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(lineMatcher('(', 'regex', false)).pipe(Effect.scoped)

      expect(failed).toMatchObject({ code: 'invalid_regex' })
    })
  )

  it.effect('reads all failed test cases from a zstd-compressed JUnit XML Run File', () =>
    Effect.gen(function* () {
      const compression = makeCompression()

      const xml = [
        '<testsuite name="api" tests="3" failures="2">',
        '  <testcase classname="auth.test.ts" name="logs in" />',
        '  <testcase classname="auth.test.ts" name="refreshes token"><failure message="401" /></testcase>',
        '  <testcase classname="storage.test.ts" name="frees quota"><failure message="mismatch" /></testcase>',
        '</testsuite>'
      ].join('\n')

      const compressed = yield* Stream.mkUint8Array(
        compression.zstd.compressFramed({ frameBytes: 64 })(Stream.make(new TextEncoder().encode(xml)))
      )

      const objects = memoryObjects({ 'k/junit.xml.zst': compressed })

      const reports = [
        { name: 'vitest-junit.xml', objectKey: 'k/junit.xml.zst', byteSize: compressed.byteLength, encoding: 'zstd' },
        { name: 'test.log', objectKey: 'k/ignored.log', byteSize: 10, encoding: null }
      ] as const

      const read = yield* failedTestsFromJunitFiles(objects, compression, reports, {
        reportBytes: 1024 ** 2,
        readBytes: 1024 ** 2,
        deadline: Number.MAX_SAFE_INTEGER
      })

      expect(read).toEqual({
        failed: ['auth.test.ts > refreshes token', 'storage.test.ts > frees quota'],
        unread: 0,
        bytesRead: new TextEncoder().encode(xml).byteLength
      })

      const tooLarge = yield* failedTestsFromJunitFiles(objects, compression, reports, {
        reportBytes: 64,
        readBytes: 1024 ** 2,
        deadline: Number.MAX_SAFE_INTEGER
      })

      const pastBudget = yield* failedTestsFromJunitFiles(objects, compression, reports, {
        reportBytes: 1024 ** 2,
        readBytes: 0,
        deadline: Number.MAX_SAFE_INTEGER
      })

      const pastDeadline = yield* failedTestsFromJunitFiles(objects, compression, reports, {
        reportBytes: 1024 ** 2,
        readBytes: 1024 ** 2,
        deadline: 0
      })

      expect(tooLarge).toEqual({ failed: [], unread: 1, bytesRead: 0 })
      expect(pastBudget).toEqual({ failed: [], unread: 1, bytesRead: 0 })
      expect(pastDeadline).toEqual({ failed: [], unread: 1, bytesRead: 0 })
    })
  )

  it.live('leaves a JUnit report unread when it does not finish reading by the deadline', () =>
    Effect.gen(function* () {
      const stalled: Pick<ObjectStorageValue, 'readRange'> = { readRange: () => Effect.never }

      const read = yield* failedTestsFromJunitFiles(
        stalled,
        makeCompression(),
        [{ name: 'vitest-junit.xml', objectKey: 'k/stalled.xml', byteSize: 1024, encoding: null }],
        { reportBytes: 1024 ** 2, readBytes: 1024 ** 2, deadline: (yield* Clock.currentTimeMillis) + 50 }
      )

      expect(read).toEqual({ failed: [], unread: 1, bytesRead: 0 })
    })
  )

  it.effect('matches a line ending in a newline in pieces of lineBytes, whatever chunk it arrives in', () =>
    Effect.gen(function* () {
      const long = 'x'.repeat(10)
      const seen: string[] = []

      const scanned = yield* scanStreamLines(
        Stream.make(new TextEncoder().encode(`${long}\nshort\n`)),
        {
          match: (lines: readonly string[]) => {
            seen.push(...lines)

            return Effect.succeed(lines.map(() => true))
          }
        },
        { budget: unbounded, lineBytes: 4 }
      )

      expect(seen.every(line => new TextEncoder().encode(line).byteLength <= 4)).toBe(true)
      expect(scanned.found).toEqual([
        { lineNumber: 1, byteOffset: 0, line: 'xxxx' },
        { lineNumber: 1, byteOffset: 4, line: 'xxxx' },
        { lineNumber: 1, byteOffset: 8, line: 'xx' },
        { lineNumber: 2, byteOffset: 11, line: 'shor' },
        { lineNumber: 2, byteOffset: 15, line: 't' }
      ])
    })
  )

  it.effect('matches lines redacted, so a pattern cannot find the credential a match would hide', () =>
    Effect.gen(function* () {
      const token = 'ghp_1234567890abcdefghij1234567890abcdef'
      const seen: string[] = []

      const scanned = yield* scanStreamLines(
        Stream.make(new TextEncoder().encode(`token=${token}\n`)),
        {
          match: (lines: readonly string[]) => {
            seen.push(...lines)

            return Effect.succeed(lines.map(line => line.includes('ghp_1234')))
          }
        },
        { budget: unbounded, lineBytes }
      )

      expect(scanned.found).toEqual([])
      expect(seen.join('\n')).not.toContain(token)
    })
  )
})
