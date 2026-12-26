import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { DeployTargetName } from './deploy'

/** A Secret's name, which a Loop reads through Effect `Config`. */
export const SecretName = Schema.String.check(
  Schema.isPattern(new RegExp('^[A-Za-z_][A-Za-z0-9_]*$', 'u')),
  Schema.isMinLength(1),
  Schema.isMaxLength(128)
)

export const SecretScope = Schema.Union([Schema.Literal('workspace'), Schema.Literal('team')])

export type SecretScope = (typeof SecretScope)['Type']

/** Where a Secret's reference may be swapped for its value: `host`, `host:port`, or `*.domain` for its subdomains. */
export const SecretHost = Schema.String.check(
  Schema.isPattern(
    new RegExp(
      '^(\\*\\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[0-9]{1,5})?$',
      'u'
    )
  ),
  Schema.isMaxLength(260)
)

export const SecretHosts = Schema.Array(SecretHost).check(Schema.isMaxLength(32))

/**
 * What a Step holds in place of a Secret's value. A proxy outside its sandbox swaps the value in where the Step sends
 * the reference, and only to the Secret's hosts.
 */
export const secretReference = (owner: string, name: string) => `secret://${owner}/${name}`

const referencePattern = /secret:\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/

const placeholderMarker = 'kitmanref'

const tokenCharacter = '[A-Za-z0-9._~+/-]'

/** A GitHub Copilot token's field naming its API endpoint, which Harnesses read from it. */
const copilotEndpoint = /(?:^|;)(proxy-ep=[A-Za-z0-9.-]+)(?:;|$)/

/**
 * A placeholder token: the shape a Harness checks, ending in its reference hex-encoded. It starts only where a token
 * does, so a long run of token characters is scanned once.
 */
const placeholderPattern = new RegExp(
  `(?<!${tokenCharacter})(?:proxy-ep=[A-Za-z0-9.-]+;)?${tokenCharacter}*${placeholderMarker}((?:[0-9a-f]{2})+)`
)

const anyReference = new RegExp(`${referencePattern.source}|${placeholderPattern.source}`, 'g')

const hex = (text: string) =>
  [...new TextEncoder().encode(text)].map(byte => byte.toString(16).padStart(2, '0')).join('')

const unhex = (text: string) =>
  new TextDecoder().decode(Uint8Array.from(text.match(/../g) ?? [], pair => Number.parseInt(pair, 16)))

const isReference = (text: string) => new RegExp(`^${referencePattern.source}$`).test(text)

/** The kind of token a provider prefix names, which Harnesses read, such as Anthropic's OAuth `sk-ant-oat01-`. */
const tokenPrefix = /^(?:sk-ant-[a-z]+[0-9]*-|sk-proj-|sk-or-v[0-9]+-|sk-|ya29\.|gh[opsu]_|github_pat_|xai-|gsk_|AIza)/

/**
 * `token` with its secret part replaced by `reference`, keeping what a Harness parses: a JWT's header and claims, a
 * Copilot token's endpoint, or a prefix such as `sk-ant-oat01-`. The proxy swaps the whole placeholder for the value, as
 * it does a reference.
 */
export const secretPlaceholder = (token: string, reference: string) => {
  const marker = `${placeholderMarker}${hex(reference)}`
  const jwt = /^([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)[A-Za-z0-9_-]*$/.exec(token)

  if (jwt !== null) return `${jwt[1]}${marker}`
  const endpoint = copilotEndpoint.exec(token)

  if (endpoint !== null) return `${endpoint[1]};${marker}`

  return `${tokenPrefix.exec(token)?.[0] ?? ''}${marker}`
}

/** The reference a match of `anyReference` stands for, or undefined for a placeholder that encodes none. */
const referenceOf = (match: string, encoded: string | undefined) => {
  if (encoded === undefined) return match
  const reference = unhex(encoded)

  return isReference(reference) ? reference : undefined
}

const wholePlaceholder = new RegExp(
  `^(?:[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.|proxy-ep=[A-Za-z0-9.-]+;|${tokenPrefix.source.slice(1)})?${placeholderMarker}((?:[0-9a-f]{2})+)$`
)

/** Whether `text` is wholly a reference, or a placeholder `secretPlaceholder` made for one, and holds no secret. */
export const isSecretReference = (text: string) => {
  if (isReference(text)) return true
  const encoded = wholePlaceholder.exec(text)?.[1]

  return encoded !== undefined && isReference(unhex(encoded))
}

/** `text` with each reference or placeholder in it replaced by `swap`'s answer for its reference. */
export const replaceSecretReferences = (text: string, swap: (reference: string) => string) =>
  text.replace(anyReference, (match: string, encoded: string | undefined) => {
    const reference = referenceOf(match, encoded)

    return reference === undefined ? match : swap(reference)
  })

/** The references in `text`, held plainly or in placeholders, each once. */
export const secretReferencesIn = (text: string) => [
  ...new Set(
    [...text.matchAll(anyReference)].flatMap(match => {
      const reference = referenceOf(match[0], match[1])

      return reference === undefined ? [] : [reference]
    })
  )
]

/** A repository's Deploy Target, whose approved deploys on the target's own Runners alone get the Secrets set for it. */
export const SecretDeployTarget = Schema.Struct({ repoBindingId: Id, target: DeployTargetName })

export type SecretDeployTarget = (typeof SecretDeployTarget)['Type']

/** A Secret as anyone may see it: never its value. */
export const SecretSummary = Schema.Struct({
  name: SecretName,
  scope: SecretScope,
  teamId: Schema.optionalKey(Id),
  /** Where a Step's reference to it may be swapped for its value; with none, no Step may take it. */
  hosts: SecretHosts,
  /** The Deploy Target it is for; no Step, check or other deploy gets it. */
  deployTarget: Schema.optionalKey(SecretDeployTarget),
  setByActorType: ActorType,
  setByActorId: Schema.String,
  setAt: Timestamp
})

export type SecretSummary = (typeof SecretSummary)['Type']

/** Why Secrets that name no host may go to no Step: a reference to one could be swapped nowhere. */
export const secretHostsMissing = (names: readonly string[]) =>
  `The Secrets ${names.join(', ')} name no host a Step may send them to, so no Step may take them; set them again with kitman secret set <name> --host <host>.`

export const SecretList = Schema.Struct({ items: Schema.Array(SecretSummary) })

export type SecretList = (typeof SecretList)['Type']

export const secretSetRefused =
  'A Secret takes a value of 1 to 65536 characters, an optional teamId, up to 32 hosts such as api.github.com, *.example.com or example.com:8443, and in place of hosts an optional deployTarget of a repoBindingId and a target'

/** Sets a Secret for the Workspace, or for one of its Teams; a refusal never quotes the value. */
export const SecretSet = Schema.Struct({
  value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)),
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  hosts: Schema.optionalKey(SecretHosts),
  deployTarget: Schema.optionalKey(SecretDeployTarget)
}).check(
  Schema.makeFilter(secret =>
    secret.deployTarget === undefined || secret.hosts === undefined
      ? undefined
      : 'A Secret for a Deploy Target takes no hosts'
  )
)

export type SecretSet = (typeof SecretSet)['Type']

export const SecretScopeQuery = Schema.Struct({ teamId: Schema.optionalKey(Id) })

export type SecretScopeQuery = (typeof SecretScopeQuery)['Type']

/** Which of the Secrets of one name: a Deploy Target's takes both its repository and the target. */
export const SecretRefQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  repoBindingId: Schema.optionalKey(Id),
  deployTarget: Schema.optionalKey(DeployTargetName)
}).check(
  Schema.makeFilter(query =>
    (query.repoBindingId === undefined) === (query.deployTarget === undefined)
      ? undefined
      : 'A Secret for a Deploy Target is named by repoBindingId and deployTarget together'
  )
)

export type SecretRefQuery = (typeof SecretRefQuery)['Type']
