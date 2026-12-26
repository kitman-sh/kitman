import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'

const RefreshRequest = Schema.Struct({ grant_type: Schema.Literal('refresh_token'), refresh_token: Schema.String })

const base64Url = (value: Schema.Json) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A made-up token of the shape Codex reads, which no real server signed. */
const unsignedJwt = (claims: Readonly<Record<string, Schema.Json>>) =>
  `${base64Url({ alg: 'none' })}.${base64Url(claims)}.${Buffer.from('unsigned').toString('base64url')}`

const year2100 = 4_102_444_800

const account = 'fake-account'

/** The tokens of one login after `generation` renewals. */
const tokensOf = (generation: number) => ({
  id_token: unsignedJwt({
    email: 'nobody@example.org',
    'https://api.openai.com/auth': {
      chatgpt_plan_type: 'pro',
      chatgpt_user_id: 'fake-user',
      chatgpt_account_id: account
    }
  }),
  access_token: unsignedJwt({ exp: year2100, generation }),
  refresh_token: `fake-refresh-${generation}`
})

/** What Codex keeps in its `auth.json` for the login a `fakeSignIn` starts with. */
export const fakeLoginFile = JSON.stringify({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: { ...tokensOf(0), account_id: account },
  last_refresh: '2026-12-01T00:00:00Z'
})

export type Renewal = {
  readonly presented: string
  readonly answer: 'renewed' | 'refresh_token_reused' | 'refresh_token_invalidated'
}

/**
 * A sign-in server's side of one login. Each refresh token works once, and using one again revokes the newest one too, as
 * RFC 9700 section 4.14.2 describes. Whether OpenAI's server does that is not known. An access token given before
 * keeps working.
 */
export const fakeSignIn = () => {
  const renewals: Renewal[] = []
  let generation = 0
  let oldestAccepted = 0
  let revoked = false
  let meeting: { readonly size: number; readonly full: Deferred.Deferred<void>; arrived: number } | undefined

  const renew = (presented: string): Renewal['answer'] => {
    if (revoked) return 'refresh_token_invalidated'

    if (presented !== tokensOf(generation).refresh_token) {
      revoked = true

      return 'refresh_token_reused'
    }

    generation += 1

    return 'renewed'
  }

  return {
    /** Each renewal asked for, oldest first. */
    renewals,
    /** Has the model server refuse every access token given so far, so that Codex renews the login. */
    expireAccess: () => {
      oldestAccepted = generation + 1
    },
    /** Answers no renewal until `size` were asked for. */
    holdRenewalsUntil: (size: number) => {
      meeting = { size, full: Deferred.makeUnsafe(), arrived: 0 }
    },
    accepts: (authorization: string | undefined) =>
      generation >= oldestAccepted && authorization === `Bearer ${tokensOf(generation).access_token}`,
    /** Answers `/oauth/token`, and nothing else Codex asks of its maker. */
    answer: Effect.gen(function* () {
      const { url } = yield* HttpServerRequest.HttpServerRequest

      if (url !== '/oauth/token') return HttpServerResponse.empty({ status: 404 })
      const { refresh_token: presented } = yield* HttpServerRequest.schemaBodyJson(RefreshRequest)

      if (meeting !== undefined) {
        meeting.arrived += 1

        if (meeting.arrived >= meeting.size) yield* Deferred.succeed(meeting.full, undefined)
        yield* Deferred.await(meeting.full)
      }

      const answer = renew(presented)
      renewals.push({ presented, answer })

      return answer === 'renewed'
        ? HttpServerResponse.jsonUnsafe(tokensOf(generation))
        : HttpServerResponse.jsonUnsafe({ error: { code: answer } }, { status: 401 })
    })
  }
}
