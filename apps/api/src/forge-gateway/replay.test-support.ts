import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { isString, type JsonValue } from '@kitman/core/runtime-type'
import type { FetchLike } from 'forges'
import github from './recorded/github.json' with { type: 'json' }
import githubRefusals from './recorded/github-refusals.json' with { type: 'json' }
import forgejo from './recorded/forgejo.json' with { type: 'json' }
import gitlab from './recorded/gitlab.json' with { type: 'json' }
import gitlabTokens from './recorded/gitlab-tokens.json' with { type: 'json' }
import { forgeProvider, type KitmanForge } from './provider'

export interface Exchange {
  readonly request: { readonly method: string; readonly url: string; readonly body?: JsonValue }
  readonly response: { readonly status: number; readonly headers?: Record<string, string>; readonly body?: JsonValue }
}

export interface RecordedDelivery {
  readonly secret: string
  readonly headers: Record<string, string>
  readonly body: string
}

interface Recordings {
  readonly [step: string]: readonly Exchange[] | RecordedDelivery
  readonly 'webhook-delivery': RecordedDelivery
}

type RecordedForge = KitmanForge | 'forgejo'

const recordings: Record<RecordedForge, Recordings> = { github, gitlab, forgejo }

/** The exchanges `forges` recorded for `step` against the real forge. */
export function recorded(forge: RecordedForge, step: string): readonly Exchange[] {
  const exchanges = recordings[forge][step]

  if (!Array.isArray(exchanges)) throw new Error(`No ${forge} recording named ${step}`)

  return exchanges
}

/** What GitLab answered for `step` of making, using and revoking a token for one project. */
export function recordedTokenCall(step: keyof typeof gitlabTokens): Exchange {
  const [exchange] = gitlabTokens[step]

  if (exchange === undefined) throw new Error(`No token recording named ${step}`)

  return exchange
}

/** GitHub's answer to a GraphQL mutation it refused: HTTP 200 with an `errors` list. */
export function recordedRefusal(step: keyof typeof githubRefusals): Exchange {
  const [exchange] = githubRefusals[step]

  if (exchange === undefined) throw new Error(`No refusal recording named ${step}`)

  return exchange
}

export function recordedDelivery(forge: RecordedForge): RecordedDelivery {
  return recordings[forge]['webhook-delivery']
}

export function recordedHeader(delivery: RecordedDelivery, name: string) {
  const value = delivery.headers[name]

  if (value === undefined) throw new Error(`The recorded delivery has no ${name} header`)

  return value
}

const pageSize = new Set(['per_page', 'limit'])

/** The request half of a recording, matched ignoring page size, which is not part of any contract. */
function sameRequest(exchange: Exchange, method: string, url: string) {
  if (exchange.request.method !== method) return false
  const expected = new URL(exchange.request.url)
  const actual = new URL(url)

  const query = (target: URL) =>
    [...target.searchParams].filter(([key]) => !pageSize.has(key)).sort(([left], [right]) => left.localeCompare(right))

  return (
    expected.origin === actual.origin &&
    decodeURIComponent(expected.pathname) === decodeURIComponent(actual.pathname) &&
    JSON.stringify(query(expected)) === JSON.stringify(query(actual))
  )
}

export interface SentRequest {
  readonly method: string
  readonly url: string
  readonly body: JsonValue | undefined
}

/** A fetch that answers each request with the first unused matching exchange, and a 501 when none matches. */
export function replay(...exchanges: readonly Exchange[]) {
  const pending = [...exchanges]
  const sent: SentRequest[] = []

  const fetch: FetchLike = (url, init) =>
    Promise.try(() => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const text = isString(init?.body) ? init.body : ''
      sent.push({ method, url, body: text.length === 0 ? undefined : decodeJsonStringSync(text) })
      const index = pending.findIndex(exchange => sameRequest(exchange, method, url))

      if (index === -1) return Response.json({ message: `No recording for ${method} ${url}` }, { status: 501 })
      const [exchange] = pending.splice(index, 1)
      const { link, ...headers } = exchange?.response.headers ?? {}
      const response = exchange?.response ?? { status: 501 }
      const next = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
      // A recording holds the pages it read; a link to one it did not read would ask for a page that was never recorded.
      const recordedNext = next !== undefined && pending.some(candidate => sameRequest(candidate, 'GET', next))

      return new Response(
        response.body === undefined || response.status === 204 ? null : encodeJsonStringSync(response.body),
        {
          status: response.status,
          headers: { 'content-type': 'application/json', ...headers, ...(recordedNext && link ? { link } : undefined) }
        }
      )
    })

  return { fetch, sent, unused: pending }
}

/** A gateway provider for `forge` answered from `exchanges`. */
export function replayedProvider(forge: KitmanForge, exchanges: readonly Exchange[], installation = false) {
  const replayed = replay(...exchanges)
  const host = forge === 'github' ? 'github.com' : 'gitlab.com'

  return { ...replayed, provider: forgeProvider({ forge, host, token: 'test-token', installation }, replayed.fetch) }
}

/** A hand-written exchange for a raw call `forges` has no recording of, shaped as the forge's API documents it. */
export function documented(method: string, url: string, status: number, body?: JsonValue): Exchange {
  return { request: { method, url }, response: { status, ...(body === undefined ? undefined : { body }) } }
}
