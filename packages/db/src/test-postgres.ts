import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

/**
 * Its sessions commit without waiting on the WAL flush: a disposable database needs no crash durability, and each
 * commit otherwise waits on the disk (15-20 ms on a laptop's Docker volume). Options the URL already sets are kept.
 */
const withoutCommitFlush = (url: string) =>
  new URL(url).searchParams.has('options')
    ? url
    : `${url}${url.includes('?') ? '&' : '?'}options=${encodeURIComponent('-c synchronous_commit=off')}`

/** The disposable PostgreSQL URL for contract tests; undefined skips them. */
export const testPostgresUrl: string | undefined = Effect.runSync(
  Config.option(Config.String('POSTGRES_URL')).pipe(
    Effect.map(url => Option.getOrUndefined(Option.map(url, withoutCommitFlush))),
    Effect.orElseSucceed(() => undefined)
  )
)

/**
 * The Better Auth secret of every test that boots auth against the disposable database. Each boot encrypts any plaintext
 * sign-in tokens it finds there, so a test booting under its own secret would seal another's under a key it cannot read.
 */
export const testBetterAuthSecret = 'kitman-real-postgres-test-secret'
