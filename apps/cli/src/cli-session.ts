import type { RunnerProblemReport } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { readAuthStore, sessionForApi } from './auth'
import { createSdkClient } from './client'

export const cliSessionExpired: RunnerProblemReport = {
  code: 'cli_session_expired',
  message:
    'The kitman login on this machine has expired. This Runner runs agents on the host, where the kitman commands they run now get 401.',
  fix: 'Run `kitman login` on this machine.'
}

const checkTimeout = '10 seconds'

/**
 * Whether Kitman refuses the login `kitman` uses on this machine, renewing one near its expiry. No stored login is not
 * an expired one, and a check Kitman does not answer keeps the last answer.
 */
export const cliSessionChecker = (apiUrl: string) => {
  let refused: string | undefined

  const check = Effect.gen(function* () {
    const session = sessionForApi(yield* readAuthStore(), apiUrl)

    // A refused login stays refused, so it is asked about again only once another is stored.
    if (session === undefined || session.accessToken !== refused) {
      refused = undefined

      if (session === undefined) return
      const client = yield* createSdkClient({ apiUrl, session })

      yield* client.whoami().pipe(
        Effect.catchIf(
          error => error.status === 401,
          () => Effect.sync(() => (refused = session.accessToken))
        )
      )
    }
  })

  return {
    check: check.pipe(
      Effect.timeout(checkTimeout),
      Effect.catch(error => Effect.logWarning('runner_cli_session_unchecked', error.message))
    ),
    expired: () => refused !== undefined
  }
}
