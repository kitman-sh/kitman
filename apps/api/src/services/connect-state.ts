import { hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { HttpError } from '../http-error'

const StateLifetimeMs = 10 * 60 * 1000

const StateClaim = Schema.Struct({ w: Schema.String, u: Schema.String, e: Schema.Finite })

/**
 * The `state` a one-click forge connection carries through the forge: who started it, for which Workspace,
 * until when, signed so that nobody else can finish it.
 */
export function connectState(secret: string, provider: 'github' | 'gitlab') {
  const name = provider === 'github' ? 'GitHub' : 'GitLab'
  const purpose = provider === 'github' ? 'github-app-state' : 'gitlab-oauth-state'
  const sign = (payload: string) => hmacSha256(secret, `${purpose}.${payload}`, 'base64url')

  const invalid = () =>
    new HttpError(
      403,
      `${provider}_state_invalid`,
      `This ${name} connection was not started by you here; connect again`
    )

  return {
    issue: (workspaceId: string, userId: string) =>
      Effect.gen(function* () {
        const payload = Buffer.from(
          encodeJsonStringSync({ w: workspaceId, u: userId, e: (yield* currentDate).getTime() + StateLifetimeMs })
        ).toString('base64url')

        return `${payload}.${sign(payload)}`
      }),
    /** The Workspace `state` was issued for, when `userId` started it and it has not expired. */
    read: (state: string, userId: string) =>
      Effect.gen(function* () {
        const [payload = '', signature = '', ...rest] = state.split('.')

        if (rest.length > 0 || !timingSafeEqualText(sign(payload), signature)) return yield* invalid()

        const claim = decodeJsonStringOption(Buffer.from(payload, 'base64url').toString('utf8')).pipe(
          Option.flatMap(Schema.decodeUnknownOption(StateClaim))
        )

        if (Option.isNone(claim)) return yield* invalid()

        if (claim.value.e <= (yield* currentDate).getTime())
          return yield* new HttpError(
            410,
            `${provider}_state_expired`,
            `This ${name} connection took too long; connect again`
          )

        if (claim.value.u !== userId) return yield* invalid()

        return claim.value.w
      })
  }
}
