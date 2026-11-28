import * as Effect from 'effect/Effect'
import { SourceResolutionFailed, SourceResolver } from './source-resolver'

/**
 * Resolves `heads[url]` for a default branch, `heads[url#ref]` for a ref, and `latest[package]` from npm; anything else
 * fails. The records stay mutable, so a test can publish a newer version between syncs.
 */
export const fakeSourceResolver = (heads: Record<string, string>, latest: Record<string, string> = {}) => {
  const asked: string[] = []

  const answer = (key: string) =>
    Effect.suspend(() => {
      asked.push(key)
      const version = heads[key] ?? latest[key]

      return version === undefined
        ? Effect.fail(new SourceResolutionFailed({ reason: `nothing published for ${key}` }))
        : Effect.succeed(version)
    })

  return {
    asked,
    provide: Effect.provideService(SourceResolver, {
      gitCommit: (url, ref) => answer(ref === undefined ? url : `${url}#${ref}`),
      npmLatest: answer
    })
  }
}
