import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import {
  extractReviewFindingsFromData,
  formatReviewFindingSourceId,
  MAX_EMBEDDING_SOURCE_ID_LENGTH,
  parseReviewFindingSourceId,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE,
  reviewFindingEnqueueInputs,
  RUN_ARTIFACT_PARENT_TYPE,
  RUN_OUTPUT_SOURCE_TYPE
} from '@kitman/db/embeddings'
import {
  computeReviewFindingContentHash,
  REVIEW_FINDING_SLICER_VERSION,
  sliceReviewFindingContent
} from './review-finding-embedding-source'
import {
  ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS,
  computeRunOutputContentHash,
  isAllowedRunOutputArtifactKind,
  RUN_OUTPUT_SLICER_VERSION,
  sliceRunOutputContent
} from './run-output-embedding-source'

describe('run_output embedding allowlist and slicing', () => {
  it('allows only the seven explicit artifact kinds and rejects transcripts, review, and gate failures', () => {
    expect([...ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS]).toEqual([
      'summary',
      'research_report',
      'investigation_conclusion',
      'plan_spec',
      'release_notes',
      'tidy_report',
      'sweep_report'
    ])

    for (const kind of ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS) {
      expect(isAllowedRunOutputArtifactKind(kind)).toBe(true)
    }

    for (const disallowed of [
      'transcripts',
      'review',
      'review-findings',
      'gate_failure',
      'gate_failures',
      'note',
      ''
    ]) {
      expect(isAllowedRunOutputArtifactKind(disallowed)).toBe(false)
    }
  })

  it('slices title and Markdown sections with deterministic contentHash', () => {
    const text = [
      '## Context',
      'Background line.',
      '',
      '```bash',
      '# not a heading',
      'echo ok',
      '```',
      '',
      '## Decision',
      'Ship it.'
    ].join('\r\n')

    const sliced = sliceRunOutputContent({ title: '  Weekly summary  ', text })

    expect(sliced.slicerVersion).toBe(RUN_OUTPUT_SLICER_VERSION)
    expect(sliced.slices.map(slice => [slice.sliceKind, slice.sliceId])).toEqual([
      ['title', 'title'],
      ['section', 'section:0'],
      ['section', 'section:1']
    ])
    expect(sliced.slices[0]?.text).toBe('Weekly summary')
    expect(sliced.slices[1]?.text).toContain('# not a heading')
    expect(sliced.slices[2]?.text).toBe('## Decision\nShip it.')
    expect(sliced.contentHash).toBe(computeRunOutputContentHash(RUN_OUTPUT_SLICER_VERSION, sliced.slices))

    const bumped = sliceRunOutputContent({ title: 'Weekly summary', text }, `${RUN_OUTPUT_SLICER_VERSION}-bumped`)

    expect(bumped.contentHash).not.toBe(sliced.contentHash)
  })
})

describe('review_finding parsing and slicing', () => {
  it('formats and parses source_id on the first colon so finding IDs containing colons round-trip', () => {
    const sourceId = formatReviewFindingSourceId('art-123', 'packages/foo/bar.ts:42')

    expect(sourceId).toBe('art-123:packages/foo/bar.ts:42')
    expect(parseReviewFindingSourceId(sourceId)).toEqual({
      artifactId: 'art-123',
      findingId: 'packages/foo/bar.ts:42'
    })

    expect(parseReviewFindingSourceId('no-colon')).toBeUndefined()
    expect(parseReviewFindingSourceId(':missing-artifact')).toBeUndefined()
    expect(parseReviewFindingSourceId('missing-finding:')).toBeUndefined()
    expect(parseReviewFindingSourceId('  :finding')).toBeUndefined()
    expect(parseReviewFindingSourceId('artifact:   ')).toBeUndefined()
  })

  it('safely skips malformed findings, missing/blank IDs, empty detail, duplicates, and oversized source IDs', () => {
    expect(extractReviewFindingsFromData(null)).toEqual([])
    expect(extractReviewFindingsFromData('not-an-object')).toEqual([])
    expect(extractReviewFindingsFromData({ findings: 'not-an-array' })).toEqual([])

    const data = {
      findings: [
        null,
        'str',
        42,
        { detail: 'missing id' },
        { id: '', detail: 'blank id' },
        { id: '   ', detail: 'whitespace id' },
        { id: 123, detail: 'non-string id' },
        { id: 'f-no-detail' },
        { id: 'f-blank-detail', detail: '  \r\n\t ' },
        { id: 'f-non-string-detail', detail: { nested: true } },
        { id: 'src/a.ts:10', detail: '  First detail\r\nline 2  ' },
        { id: 'src/a.ts:10', detail: 'Duplicate ID ignored' },
        { id: '  src/b.ts:20  ', detail: 'Second detail' }
      ]
    }

    expect(extractReviewFindingsFromData(data)).toEqual([
      { id: 'src/a.ts:10', detail: 'First detail\nline 2' },
      { id: 'src/b.ts:20', detail: 'Second detail' }
    ])

    const oversizedId = `f-${'x'.repeat(MAX_EMBEDDING_SOURCE_ID_LENGTH)}`

    const inputs = reviewFindingEnqueueInputs({
      workspaceId: 'ws-1',
      artifactId: 'art-1',
      ownerTeamId: 'team-1',
      data: {
        findings: [
          { id: 'src/a.ts:10', detail: 'Valid detail' },
          { id: oversizedId, detail: 'Too long to fit EmbeddingSourceItem.sourceId' }
        ]
      }
    })

    expect(inputs).toEqual([
      {
        workspaceId: 'ws-1',
        sourceType: REVIEW_FINDING_SOURCE_TYPE,
        sourceId: 'art-1:src/a.ts:10',
        parentType: RUN_ARTIFACT_PARENT_TYPE,
        parentId: 'art-1',
        ownerTeamId: 'team-1',
        now: undefined
      }
    ])
  })

  it('slices a finding into one normalized detail slice', () => {
    const sliced = sliceReviewFindingContent('  Missing null check\r\non teamId.  ')

    expect(sliced.slicerVersion).toBe(REVIEW_FINDING_SLICER_VERSION)
    expect(sliced.slices).toHaveLength(1)
    expect(sliced.slices[0]?.sliceKind).toBe('detail')
    expect(sliced.slices[0]?.sliceId).toBe('detail')
    expect(sliced.slices[0]?.text).toBe('Missing null check\non teamId.')
    expect(sliced.contentHash).toBe(computeReviewFindingContentHash(REVIEW_FINDING_SLICER_VERSION, sliced.slices))
    expect(sliceReviewFindingContent('   \n  ').slices).toEqual([])
  })
})

const collectSourceFiles = (fs: FileSystem.FileSystem, path: Path.Path, dir: string): Effect.Effect<string[], Error> =>
  Effect.gen(function* () {
    const exists = yield* fs.exists(dir)

    if (!exists) return []

    const entries = yield* fs.readDirectory(dir)
    const results: string[] = []

    for (const entry of entries) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.nuxt' || entry === '.output') continue
      const fullPath = path.join(dir, entry)
      const info = yield* fs.stat(fullPath)

      if (info.type === 'Directory') {
        results.push(...(yield* collectSourceFiles(fs, path, fullPath)))
      } else if (
        (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
        !entry.endsWith('.test.ts') &&
        !entry.endsWith('.spec.ts') &&
        !entry.endsWith('.d.ts')
      ) {
        results.push(fullPath)
      }
    }

    return results
  })

describe('every embedding source writer excludes Transcript entries and Run files', () => {
  const allowedSourceTypes = new Set(['task', 'memory', 'decision', RUN_OUTPUT_SOURCE_TYPE, REVIEW_FINDING_SOURCE_TYPE])
  const forbiddenSourceTypePattern = /sourceType\s*:\s*['"]([^'"]+)['"]/g

  it.effect('ensures no production source writer enqueues Transcripts or Run files', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repoRoot = path.resolve(import.meta.dirname, '../../..')

      const files = [
        ...(yield* collectSourceFiles(fs, path, path.join(repoRoot, 'packages'))),
        ...(yield* collectSourceFiles(fs, path, path.join(repoRoot, 'apps')))
      ]

      const checkedWriters: string[] = []

      for (const file of files) {
        const content = yield* fs.readFileString(file)

        const usesEnqueue =
          content.includes('enqueueEmbeddingSourceIn(') ||
          content.includes('enqueueEmbeddingSourcesIn(') ||
          content.includes('upsertEmbeddingSourcesForEmbedderIn(')

        if (!usesEnqueue) continue

        checkedWriters.push(file)

        // No file that writes Transcripts or Run files may enqueue embeddings.
        expect(file).not.toMatch(/transcript/i)
        expect(file).not.toMatch(/run-file/i)
        expect(content).not.toMatch(/insert\s*\(\s*(transcriptEntries|runFiles)\s*\)/)

        for (const match of content.matchAll(forbiddenSourceTypePattern)) {
          const literal = match[1]

          expect(allowedSourceTypes.has(literal ?? ''), `Unexpected sourceType literal "${literal}" in ${file}`).toBe(
            true
          )
        }
      }

      expect(checkedWriters.length).toBeGreaterThanOrEqual(5)

      // Verify transcript-reads.ts and run-file.store.ts never touch embedding queues.
      for (const neverFile of [
        path.join(repoRoot, 'packages/application/src/program-run/transcript-reads.ts'),
        path.join(repoRoot, 'packages/application/src/transcript.store.ts'),
        path.join(repoRoot, 'packages/application/src/run-file.store.ts')
      ]) {
        const content = yield* fs.readFileString(neverFile)

        expect(content).not.toContain('enqueueEmbeddingSource')
        expect(content).not.toContain('upsertEmbeddingSourcesForEmbedderIn')
        expect(content).not.toContain('embeddingSources')
      }

      // Verify storeArtifact gates enqueueing strictly by the explicit allowlist and review-findings kind.
      const artifactsSource = yield* fs.readFileString(
        path.join(repoRoot, 'packages/application/src/program-run/artifacts.ts')
      )

      expect(artifactsSource).toContain('isAllowedRunOutputArtifactKind')
      expect(artifactsSource).toContain('REVIEW_FINDING_ARTIFACT_KIND')
      expect(REVIEW_FINDING_ARTIFACT_KIND).toBe('review-findings')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('registers only the allowed source handlers in API and worker layers', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repoRoot = path.resolve(import.meta.dirname, '../../..')

      const allowedHandlerNames = new Set([
        'taskEmbeddingSource',
        'memoryEmbeddingSource',
        'decisionEmbeddingSource',
        'runOutputEmbeddingSource',
        'reviewFindingEmbeddingSource',
        'makeKitmanFeedbackEmbeddingSource',
        'makeDocEmbeddingSource'
      ])

      const splitTopLevelEntries = (source: string): string[] => {
        const entries: string[] = []
        let depth = 0
        let start = 0

        for (let i = 0; i < source.length; i++) {
          const ch = source[i]

          if (ch === '(' || ch === '{' || ch === '[') depth++
          else if (ch === ')' || ch === '}' || ch === ']') depth = Math.max(0, depth - 1)
          else if (ch === ',' && depth === 0) {
            const entry = source.slice(start, i).trim()

            if (entry.length > 0) entries.push(entry)
            start = i + 1
          }
        }

        const tail = source.slice(start).trim()

        if (tail.length > 0) entries.push(tail)

        return entries
      }

      for (const layerPath of [
        path.join(repoRoot, 'apps/api/src/layer.ts'),
        path.join(repoRoot, 'apps/worker/src/layer.ts')
      ]) {
        const content = yield* fs.readFileString(layerPath)
        const match = /EmbeddingSourceRegistryLive\(\[([\s\S]*?)\]\)/.exec(content)

        expect(match, `Missing EmbeddingSourceRegistryLive in ${layerPath}`).not.toBeNull()

        const registered = splitTopLevelEntries(match?.[1] ?? '').map(item => {
          if (/^makeKitmanFeedbackEmbeddingSource\(\{ destination: [^,{}]+ \}\)$/.test(item))
            return 'makeKitmanFeedbackEmbeddingSource'

          if (/^makeDocEmbeddingSource\(\{ guides: [^,{}]+, kitmanVersion(?:: [^,{}]+)? \}\)$/.test(item))
            return 'makeDocEmbeddingSource'

          return item
        })

        expect(new Set(registered)).toEqual(allowedHandlerNames)
      }
    }).pipe(Effect.provide(BunServices.layer))
  )
})
