import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { replaceSecretReferences, secretReferencesIn } from '@kitman/core/secret'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- srt's filter callback runs outside Effect, in srt-step's plain process
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { egressAllowed } from './egress-proxy'

/** What the proxy swaps a reference for, and where it may. */
export type SecretRegistryEntry = { readonly value: string; readonly hosts: readonly string[] }

/** The references a Step holds, by reference. One removed is revoked: the proxy refuses it from then on. */
export type SecretRegistry = Readonly<Record<string, SecretRegistryEntry>>

/** The proxy refused a request that carried `reference`, or a tunnel it could not see into, and sent nothing of it on. */
export type SecretRefusal = { readonly reference?: string; readonly host: string; readonly reason: string }

export type SecretRequest = {
  readonly headers: readonly (readonly [string, string])[]
  readonly host: string
  readonly port: number
  /** The path and query as the client sent them. */
  readonly target: string
  readonly scheme: 'http' | 'https'
}

export type SecretDecision =
  | { readonly action: 'allow'; readonly setHeaders?: readonly (readonly [string, string])[] }
  | { readonly action: 'deny'; readonly reason: string; readonly refusals: readonly SecretRefusal[] }

const basicPrefix = /^basic\s+/i

/**
 * Endpoints that answer a credential with a new one in their response, which the proxy cannot keep from the sandbox:
 * Copilot's token exchange, Copilot's Auto routing session token and Claude Code's API key creation. On `hosts`, or on
 * any host where none are given.
 */
const tokenIssuingEndpoints: readonly { readonly path: string; readonly hosts?: readonly string[] }[] = [
  { path: '/copilot_internal/v2/token' },
  { path: '/auto', hosts: ['*.githubcopilot.com', 'api.githubcopilot.com'] },
  { path: '/api/oauth/claude_cli/create_api_key' }
]

/** The path as a server reads it: decoded, without its query, dot segments, repeated or trailing slashes, in lower case. */
const normalizedPath = (target: string) => {
  const path = (URL.canParse(target) ? new URL(target).pathname : target).split(/[?#]/, 1)[0] ?? ''
  const decoded = Option.getOrElse(Option.liftThrowable(decodeURIComponent)(path), () => path)

  const segments: string[] = []

  for (const segment of decoded.toLowerCase().split('/')) {
    if (segment === '..') segments.pop()
    else if (segment !== '' && segment !== '.') segments.push(segment)
  }

  return `/${segments.join('/')}`
}

const issuesTokens = (request: SecretRequest) => {
  const path = normalizedPath(request.target)

  return tokenIssuingEndpoints.some(
    endpoint =>
      (path === endpoint.path || path.startsWith(`${endpoint.path}/`)) &&
      (endpoint.hosts === undefined || egressAllowed(endpoint.hosts, request.host, request.port))
  )
}

/** A Basic credential holds its reference base64-encoded, as git and most HTTP clients send one. */
const basicCredential = (value: string) => {
  if (!basicPrefix.test(value)) return undefined
  const decoded = Buffer.from(value.replace(basicPrefix, ''), 'base64').toString('utf8')

  return secretReferencesIn(decoded).length === 0 ? undefined : decoded
}

const referencesInHeader = (value: string) => [
  ...new Set([...secretReferencesIn(value), ...secretReferencesIn(basicCredential(value) ?? '')])
]

const swapped = (value: string, registry: SecretRegistry) => {
  const swap = (reference: string) => registry[reference]?.value ?? reference
  const basic = basicCredential(value)

  return basic === undefined
    ? replaceSecretReferences(value, swap)
    : `Basic ${Buffer.from(replaceSecretReferences(basic, swap)).toString('base64')}`
}

/**
 * Swaps each reference in a request's headers for its value where the request goes to one of that Secret's hosts over
 * HTTPS, and refuses the whole request otherwise: a reference that is unknown or revoked, sent to another host, sent in
 * the clear, written into the URL, or sent to an endpoint that would answer it with a new token. A request with no
 * reference passes untouched. A body is never read or changed, so a reference written there stays a reference.
 */
export const decideSecretRequest = (
  request: SecretRequest,
  readRegistry: () => SecretRegistry | undefined
): SecretDecision => {
  const carrying = request.headers.flatMap(([name, value]) => {
    const references = referencesInHeader(value)

    return references.length === 0 ? [] : [{ name, value, references }]
  })

  const inTarget = secretReferencesIn(request.target)

  if (carrying.length === 0 && inTarget.length === 0) return { action: 'allow' }
  const registry = readRegistry()
  const carried = [...new Set(carrying.flatMap(header => header.references))]

  const refusals = [
    ...inTarget.map(reference => ({
      reference,
      host: request.host,
      reason: 'A reference is swapped only in a header, never in a URL.'
    })),
    ...(issuesTokens(request)
      ? carried.map(reference => ({
          reference,
          host: request.host,
          reason: 'This endpoint answers with a new token, which the Runner obtains itself outside the sandbox.'
        }))
      : []),
    ...carried.flatMap(reference => {
      const entry = registry?.[reference]

      const reason =
        entry === undefined
          ? 'The reference is unknown or revoked.'
          : request.scheme !== 'https'
            ? 'A reference is swapped only over HTTPS.'
            : !egressAllowed(entry.hosts, request.host, request.port)
              ? `The Secret may be sent only to ${entry.hosts.join(', ')}.`
              : undefined

      return reason === undefined ? [] : [{ reference, host: request.host, reason }]
    })
  ]

  if (refusals.length > 0)
    return {
      action: 'deny',
      reason: `Kitman refused this request: ${refusals.map(refusal => `${refusal.reference}: ${refusal.reason}`).join(' ')}`,
      refusals
    }

  // `setHeaders` replaces every spelling of a name, so each value of a name that carries a reference is set again.
  const names = new Set(carrying.map(header => header.name.toLowerCase()))

  return {
    action: 'allow',
    setHeaders: request.headers
      .filter(([name]) => names.has(name.toLowerCase()))
      .map(([name, value]) => [name, registry === undefined ? value : swapped(value, registry)] as const)
  }
}

const Registry = Schema.Record(
  Schema.String,
  Schema.Struct({ value: Schema.String, hosts: Schema.Array(Schema.String) })
)

const Refusal = Schema.Struct({
  reference: Schema.optionalKey(Schema.String),
  host: Schema.String,
  reason: Schema.String
})

/** The registry, or undefined when it cannot be read, which refuses every reference. */
export const readSecretRegistry = (file: string): SecretRegistry | undefined => {
  try {
    return Option.getOrUndefined(
      Option.flatMap(decodeJsonStringOption(readFileSync(file, 'utf8')), Schema.decodeUnknownOption(Registry))
    )
  } catch {
    return undefined
  }
}

/** Replaces the registry whole, so the proxy never reads half of one. Only the Runner's user may read it. */
export const writeSecretRegistry = (file: string, registry: SecretRegistry) => {
  const next = `${file}.next`

  writeFileSync(next, encodeUnknownJsonStringSync(registry), { mode: 0o600 })
  renameSync(next, file)
}

/** Where the proxy appends its refusals, beside the registry. */
export const secretRefusalLog = (registryFile: string) => `${registryFile}.refused`

export const appendSecretRefusals = (registryFile: string, refusals: readonly SecretRefusal[]) =>
  appendFileSync(
    secretRefusalLog(registryFile),
    refusals.map(refusal => `${encodeUnknownJsonStringSync(refusal)}\n`).join(''),
    { mode: 0o600 }
  )

/** The refusals in a log's text, skipping a line cut short by a write still under way. */
export const parseSecretRefusals = (text: string): SecretRefusal[] =>
  text
    .split('\n')
    .flatMap(line => Option.toArray(Option.flatMap(decodeJsonStringOption(line), Schema.decodeUnknownOption(Refusal))))
