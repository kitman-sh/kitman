import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { UnsupportedOperationError, type ForgeProvider, type ReleaseInput } from 'forges'
import { releaseHistoryOf } from '../services/forge-writes.service'
import { ForgeClient } from './client'
import { replayedProvider } from './replay.test-support'

const repository = { owner: 'acme', name: 'platform', id: '1' }

const sha = 'a'.repeat(40)

/** `provider` with every verb supported and `override` in place of its own methods. */
const with_ = (override: (provider: ForgeProvider) => Partial<ForgeProvider>) => {
  const { provider } = replayedProvider('gitlab', [])

  // SAFETY: a test double; each test overrides only the members the call under test reads.
  return new ForgeClient({ ...provider, support: () => true, ...override(provider) } as ForgeProvider, repository)
}

describe('reading and publishing releases through the gateway', () => {
  it.effect('publishes a prerelease as a plain release where the forge has no prereleases', () =>
    Effect.gen(function* () {
      const asked: ReleaseInput[] = []

      const client = with_(provider => ({
        releases: {
          ...provider.releases,
          create: (_repository, input) => {
            asked.push(input)

            // SAFETY: the client reads nothing of the release it published.
            return input.prerelease === true
              ? Promise.reject(new UnsupportedOperationError('no prereleases'))
              : Promise.resolve({ tag: input.tag } as never)
          }
        }
      }))

      yield* client.publishRelease({ tag: '1.0.0-rc.1', target: sha, name: 'rc', body: '', prerelease: true })

      expect(asked.map(input => input.prerelease)).toEqual([true, false])
    })
  )

  it.effect('says a comparison is incomplete when the forge counts more commits than it sent', () =>
    Effect.gen(function* () {
      const commits = (count: number) => Array.from({ length: count }, (_, index) => ({ sha: `c${index}` }))

      const client = (aheadBy: number | undefined, sent: number) =>
        with_(provider => ({
          contents: {
            ...provider.contents,
            // SAFETY: the client reads only the comparison's commits and their count.
            compare: () => Promise.resolve({ aheadBy, commits: commits(sent) } as never)
          }
        }))

      expect(yield* client(3, 3).commitsBetween('base', 'head', 3)).toEqual({
        commits: ['c0', 'c1', 'c2'],
        complete: true
      })
      expect((yield* client(12, 3).commitsBetween('base', 'head', 3)).complete).toBe(false)
      expect((yield* client(undefined, 3).commitsBetween('base', 'head', 3)).complete).toBe(false)
      expect((yield* client(undefined, 2).commitsBetween('base', 'head', 3)).complete).toBe(true)
    })
  )

  it.effect('lists commits a hundred to a page, and says when there were more than asked', () =>
    Effect.gen(function* () {
      const queries: unknown[] = []

      const client = (count: number) =>
        with_(provider => ({
          commits: {
            ...provider.commits,
            list: (_repository, query) => {
              queries.push(query)

              let index = 0

              const listing: AsyncIterable<{ readonly sha: string }> = {
                [Symbol.asyncIterator]: () => ({
                  next: () =>
                    Promise.resolve(
                      index < count
                        ? { value: { sha: `c${index++}` }, done: false }
                        : { value: undefined, done: true as const }
                    )
                })
              }

              // SAFETY: the client only iterates the listing, reading each commit's sha.
              return listing as never
            }
          }
        }))

      expect(yield* client(2).commitsTo('head', 2)).toEqual({ commits: ['c0', 'c1'], complete: true })
      expect(yield* client(5).commitsTo('head', 2)).toEqual({ commits: ['c0', 'c1'], complete: false })
      expect(queries[0]).toMatchObject({ ref: 'head', perPage: 100 })
    })
  )

  it.effect('reads whether a tag is reached, and what a Release adds, in the order compare takes', () =>
    Effect.gen(function* () {
      const compared: (readonly [string, string, number])[] = []

      const history = releaseHistoryOf({
        tags: () => Effect.succeed([]),
        resolveRef: () => Effect.succeed(null),
        commitsBetween: (base, head, limit) => {
          compared.push([base, head, limit])

          // v1.0.0 has a commit c9 lacks; c9 has c3, which c2 lacks.
          return Effect.succeed({ commits: head === 'v1.0.0' ? ['s1'] : base === 'c2' ? ['c3'] : [], complete: true })
        },
        commitsTo: head => Effect.succeed({ commits: [head], complete: true })
      })

      expect(yield* history.reaches('c9', 'v1.0.0')).toBe(false)
      expect(yield* history.reaches('c9', 'c8')).toBe(true)
      expect(yield* history.reaches('c9', 'c9')).toBe(true)
      expect(yield* history.commits('c2', 'c9')).toEqual({ commits: ['c3'], complete: true })
      expect(yield* history.commits(undefined, 'c9')).toEqual({ commits: ['c9'], complete: true })

      // `reaches` asks what the ancestor has that the head lacks; `commits` what the head has that the base lacks.
      expect(compared).toEqual([
        ['c9', 'v1.0.0', 1],
        ['c9', 'c8', 1],
        ['c2', 'c9', 10_000]
      ])
    })
  )
})
