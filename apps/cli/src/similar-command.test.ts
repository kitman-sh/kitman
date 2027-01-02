import { describe, expect, it, test } from '@effect/vitest'
import { generatedOpenApiSchemas } from '@kitman-sh/sdk'
import { SimilarKinds, type SimilarResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { runEffect } from './commands'
import { formatSimilarResult, parseSimilarArgs } from './similar-command'
import { cliTest, logged } from './test-support'

const FindSimilarKindsContract = Schema.Struct({
  properties: Schema.Struct({
    input: Schema.Struct({
      properties: Schema.Struct({
        kinds: Schema.Struct({
          items: Schema.Struct({
            enum: Schema.Array(Schema.String)
          })
        })
      })
    })
  })
})

const sdkServedSimilarKinds = Effect.map(
  Schema.decodeUnknownEffect(FindSimilarKindsContract)(generatedOpenApiSchemas['findSimilar.input']),
  contract => contract.properties.input.properties.kinds.items.enum
)

describe('parseSimilarArgs', () => {
  test('parses a Task key with default kinds and Workspace scope', () => {
    expect(parseSimilarArgs(['glo-69'])).toEqual({
      ok: true,
      options: {
        target: { kind: 'task_key', key: 'GLO-69' },
        kinds: [...SimilarKinds],
        json: false
      }
    })
  })

  test('parses kind:id including review_finding ids containing colons', () => {
    expect(
      parseSimilarArgs([
        'review_finding:art-1:finding-2',
        '--kinds',
        'task,review_finding,task',
        '--team',
        'PLAT',
        '--limit',
        '12',
        '--json'
      ])
    ).toEqual({
      ok: true,
      options: {
        target: { kind: 'source', sourceKind: 'review_finding', id: 'art-1:finding-2' },
        kinds: ['task', 'review_finding'],
        team: 'PLAT',
        limit: 12,
        json: true
      }
    })
  })

  test('parses --text queries', () => {
    expect(parseSimilarArgs(['--text', 'runner sandbox timeout', '--limit', '5'])).toEqual({
      ok: true,
      options: {
        target: { kind: 'text', text: 'runner sandbox timeout' },
        kinds: [...SimilarKinds],
        limit: 5,
        json: false
      }
    })
  })

  test('rejects invalid targets, unknown kinds, conflicting target modes, and bad limits', () => {
    expect(parseSimilarArgs([])).toMatchObject({ ok: false })
    expect(parseSimilarArgs(['KIT-42', '--text', 'hello'])).toMatchObject({
      ok: false,
      message: 'Pass either <task-key|kind:id> or --text "<words>", not both'
    })
    expect(parseSimilarArgs(['not-a-key'])).toMatchObject({ ok: false })
    expect(parseSimilarArgs(['bogus:123'])).toMatchObject({
      ok: false,
      message: `Unknown kind bogus; expected one of ${SimilarKinds.join(', ')}`
    })
    expect(parseSimilarArgs(['task:'])).toMatchObject({ ok: false, message: 'Expected task:<id>' })
    expect(parseSimilarArgs(['--text', '   '])).toMatchObject({ ok: false })
    expect(parseSimilarArgs(['KIT-42', '--kinds', 'task,nope'])).toMatchObject({
      ok: false,
      message: `Unknown kind nope; expected one of ${SimilarKinds.join(', ')}`
    })
    expect(parseSimilarArgs(['KIT-42', '--limit', '0'])).toMatchObject({ ok: false })
    expect(parseSimilarArgs(['KIT-42', '--limit', '51'])).toMatchObject({ ok: false })
    expect(parseSimilarArgs(['KIT-42', '--bogus'])).toMatchObject({ ok: false })
  })
})

describe('formatSimilarResult', () => {
  test('orders items by rank and prints kind, key or id, title, Owner, and link', () => {
    const result: SimilarResult = {
      mode: 'hybrid',
      items: [
        {
          kind: 'decision',
          id: 'dec-1',
          title: 'Use RRF for ranking',
          owner: { kind: 'workspace' },
          link: '/knowledge?tab=decisions#decision-dec-1',
          matchedBy: 'vector',
          rank: 2
        },
        {
          kind: 'task',
          id: 'task-uuid-42',
          title: 'Retry failed sandbox boots',
          owner: { kind: 'team', teamId: 'team-plat' },
          link: '/work/tasks/KIT-42',
          matchedBy: 'both',
          rank: 1
        }
      ],
      pageInfo: { limit: 10, hasNextPage: false }
    }

    const formatted = formatSimilarResult(result, new Map([['team-plat', 'PLAT']]))

    expect(formatted).toBe(
      [
        '1. [task] KIT-42  Retry failed sandbox boots',
        '   owner: team:PLAT   link: /work/tasks/KIT-42',
        '2. [decision] dec-1  Use RRF for ranking',
        '   owner: workspace   link: /knowledge?tab=decisions#decision-dec-1'
      ].join('\n')
    )
    expect(formatted).not.toContain('found by words only')
  })

  test('prints the found by words only header with the reason when mode is lexical_only', () => {
    const result: SimilarResult = {
      mode: 'lexical_only',
      lexicalReason: 'no_runner',
      items: [],
      pageInfo: { limit: 24, hasNextPage: false }
    }

    expect(formatSimilarResult(result)).toBe(
      'Mode: found by words only (no_runner — no capable Runner is online)\nNo similar items found.'
    )
  })
})

describe('kitman similar --help', () => {
  it.effect('lists exactly the SDK served kinds', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['similar', '--help'])
        const help = yield* logged
        const sdkKinds = yield* sdkServedSimilarKinds
        const match = /\(kinds: ([^)]+)\)/.exec(help)
        const listed = match?.[1]?.split(', ') ?? []

        expect(sdkKinds).toEqual([...SimilarKinds])
        expect(listed).toEqual(sdkKinds)
      })
    )
  )
})
