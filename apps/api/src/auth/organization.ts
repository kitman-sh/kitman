import { getOrgAdapter } from 'better-auth/plugins/organization'
import * as Effect from 'effect/Effect'
import { toApiError } from '../http-error'
import type { BetterAuthService } from './auth'

/** Runs one call against better-auth's typed organization adapter. */
export const organizationCall = <A>(
  auth: BetterAuthService['Service']['auth'],
  run: (adapter: ReturnType<typeof getOrgAdapter>) => Promise<A>
) =>
  Effect.tryPromise({
    // SAFETY: better-auth types the organization plugin context separately from the auth instance's context.
    try: () => auth.$context.then(context => run(getOrgAdapter(context as never))),
    catch: toApiError
  })
