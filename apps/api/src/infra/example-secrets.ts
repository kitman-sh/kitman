import { InternalError } from '../http-error'

/** Every secret written in Kitman's repository, now or in an earlier release, so that a copy runs without settings. */
const examples = new Set([
  'local-dev-secret-change-me-in-production-32-characters',
  'local-dev-credential-encryption-key-change-me',
  'replace-with-at-least-32-random-characters',
  'a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s='
])

const isLocal = (address: string) => {
  if (!URL.canParse(address)) return false
  const { hostname } = new URL(address)

  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/u.test(hostname)
  )
}

/** The key a keyring wraps new Secrets with: the first of its `id:key` entries. */
const wrappingKey = (keyring: string) => {
  const [first = ''] = keyring.split(',')

  return first.slice(first.indexOf(':') + 1).trim()
}

type Settings = {
  readonly betterAuthUrl: string
  readonly webAppUrl: string
  readonly betterAuthSecret: string
  readonly credentialEncryptionKey: string
  readonly secretKeyring: string
}

/** Why Kitman does not start: a secret anyone can read in its repository, at an address others can reach. */
export const exampleSecretInUse = (settings: Settings) => {
  if (isLocal(settings.betterAuthUrl) && isLocal(settings.webAppUrl)) return undefined

  const problems = [
    ...(examples.has(settings.betterAuthSecret.trim())
      ? ['BETTER_AUTH_SECRET: set it to what `openssl rand -base64 32` prints. Everyone signs in again.']
      : []),
    ...(examples.has(settings.credentialEncryptionKey.trim())
      ? [
          'KITMAN_CREDENTIAL_ENCRYPTION_KEY: set it to what `openssl rand -base64 32` prints. Forges and registries already connected need connecting again.'
        ]
      : []),
    ...(examples.has(wrappingKey(settings.secretKeyring))
      ? [
          'KITMAN_SECRET_KEYRING: put `main:` and what `openssl rand -base64 32` prints first, then a comma and the keyring you have, which keeps the Secrets already set readable.'
        ]
      : [])
  ]

  return problems.length === 0
    ? undefined
    : new InternalError({
        message: [
          'Kitman does not start with example secrets from its repository, which anyone can read, unless BETTER_AUTH_URL and KITMAN_WEB_URL are on localhost. Change these for `api`, `worker` and `migrate`:',
          ...problems
        ].join('\n- ')
      })
}
