import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { SecretScope } from './secret'

/** The name a repository's `sandbox.registry` gives a Registry Connection. */
export const RegistryConnectionName = Schema.String.check(
  Schema.isPattern(new RegExp('^[A-Za-z0-9][A-Za-z0-9._-]*$', 'u')),
  Schema.isMaxLength(128)
)

export const registryConnectionNameRefused =
  'A Registry Connection name is up to 128 letters, digits, dots, underscores and hyphens, starting with a letter or digit'

/** A registry's host as an image reference writes it: `registry.gitlab.com` or `registry.example.com:5000`. */
export const RegistryHost = Schema.String.check(
  Schema.isPattern(new RegExp('^[a-z0-9.:-]+$', 'u')),
  Schema.isMaxLength(260),
  Schema.makeFilter(host => URL.parse(`https://${host}`)?.host === host || 'Expected a host, with an optional :port')
)

/** An image repository's path in its registry, without the host, a tag or a digest. */
export const RegistryRepository = Schema.String.check(
  Schema.isPattern(
    new RegExp('^[a-z0-9]+(?:(?:[.]|_{1,2}|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[.]|_{1,2}|-+)[a-z0-9]+)*)*$', 'u')
  ),
  Schema.isMaxLength(255)
)

export const isUnderPathPrefix = (repository: string, pathPrefix: string) =>
  repository === pathPrefix || repository.startsWith(`${pathPrefix}/`)

/** Where a registry's API answers: Docker Hub's image references name one host and its API answers on another. */
export const registryApiHost = (host: string) => (host === 'docker.io' ? 'registry-1.docker.io' : host)

/** What a Runner pushes images with: a short-lived token for one repository, never the connection's credential. */
export const RegistryPushAccess = Schema.Struct({
  host: RegistryHost,
  repository: RegistryRepository,
  token: Schema.String,
  expiresAt: Timestamp
})

export type RegistryPushAccess = (typeof RegistryPushAccess)['Type']

export const ImageDigest = Schema.String.check(
  Schema.isPattern(new RegExp('^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[0-9a-f]{32,128}$', 'u'))
)

export const ImageTag = Schema.String.check(Schema.isPattern(new RegExp('^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$', 'u')))

/** The most images kept of one command: a build for several platforms pushes a few manifests for each. */
export const pushedImagesMax = 200

/** An image a command pushed, as its registry took it. */
export const PushedImage = Schema.Struct({
  host: RegistryHost,
  repository: RegistryRepository,
  /** Left out for one pushed by its digest alone, as a build for several platforms pushes each platform's. */
  tag: Schema.optionalKey(ImageTag),
  digest: ImageDigest
})

export type PushedImage = (typeof PushedImage)['Type']

/** A Registry Connection as anyone may see it: never its credential. */
export const RegistryConnectionSummary = Schema.Struct({
  name: RegistryConnectionName,
  scope: SecretScope,
  teamId: Schema.optionalKey(Id),
  host: RegistryHost,
  /** The only repositories it pushes to: this one and those below it. */
  pathPrefix: Schema.optionalKey(RegistryRepository),
  username: Schema.String,
  setByActorType: ActorType,
  setByActorId: Schema.String,
  setAt: Timestamp
})

export type RegistryConnectionSummary = (typeof RegistryConnectionSummary)['Type']

export const RegistryConnectionList = Schema.Struct({ items: Schema.Array(RegistryConnectionSummary) })

export type RegistryConnectionList = (typeof RegistryConnectionList)['Type']

export const registryConnectionAddRefused =
  'A Registry Connection takes a host such as registry.gitlab.com, a username without a colon, a credential of 1 to 65536 characters, and an optional teamId, pathPrefix and repository, both lowercase paths such as acme/app'

/** Adds a Registry Connection for the Workspace, or for one of its Teams; a refusal never quotes the credential. */
export const RegistryConnectionAdd = Schema.Struct({
  host: RegistryHost,
  pathPrefix: Schema.optionalKey(RegistryRepository),
  username: Schema.String.check(Schema.isPattern(new RegExp('^[^:\\p{Cc}]+$', 'u')), Schema.isMaxLength(256)),
  credential: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)),
  /** The repository Kitman asks to push to when it checks the credential; the path prefix when left out. */
  repository: Schema.optionalKey(RegistryRepository),
  teamId: Schema.optionalKey(Id)
})

export type RegistryConnectionAdd = (typeof RegistryConnectionAdd)['Type']

export const RegistryConnectionQuery = Schema.Struct({ teamId: Schema.optionalKey(Id) })

export type RegistryConnectionQuery = (typeof RegistryConnectionQuery)['Type']
