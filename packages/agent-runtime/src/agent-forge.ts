import type { AgentStepWorkUnit } from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { secretReference } from '@kitman/core/secret'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import type { GitCredential } from './agent-step-executor'
import { egressAllowed, egressBlocked } from './egress-proxy'
import type { WithPrivateHosts } from './repository-profile'
import { controlFailureKind } from './runner-replica'
import type { SecretRegistryEntry } from './secret-proxy'

type RepoBinding = NonNullable<AgentStepWorkUnit['repoBinding']>

/** How an agent in an Environment reaches its forge: by a reference that stays the same while its value is renewed. */
export type AgentForgeAccess = {
  readonly reference: string
  readonly entry: SecretRegistryEntry
  /** Has `git` and the forge's own command use the reference. */
  readonly env: Readonly<Record<string, string>>
  /**
   * Gives `hold` a new value at once, since the first may be near its end by the time work starts, and then before each
   * ends. One that cannot be renewed is kept, since the forge ends it.
   */
  readonly renewing: (
    hold: (reference: string, entry: SecretRegistryEntry) => Effect.Effect<void>,
    every?: Duration.Input
  ) => Effect.Effect<never>
}

/** What decides whether the Step's Environment reaches a forge. */
export type ForgeReach = Pick<AgentStepWorkUnit, 'blockedHosts'> & WithPrivateHosts

export type AgentForge = {
  /** What the Step's brief says of it. */
  readonly note: string
  readonly access?: AgentForgeAccess
}

/** Shorter than what is left of the shortest-lived token a forge may answer with. */
const renewEvery: Duration.Input = '4 minutes'

const renewAgainAfter: Duration.Input = '30 seconds'

/** What `gh` and `glab` reach unless told of another host. */
const publicHosts: ReadonlySet<string> = new Set(['github.com', 'gitlab.com'])

const forges = {
  github: {
    command: 'gh',
    change: 'pull requests',
    commenting: '',
    fetching: '',
    bound: {},
    hosts: (host: string) => (host === 'github.com' ? [host, 'api.github.com'] : [host]),
    env: (host: string, reference: string) => ({
      GH_TOKEN: reference,
      ...(publicHosts.has(host) ? undefined : { GH_ENTERPRISE_TOKEN: reference, GH_HOST: host })
    })
  },
  gitlab: {
    command: 'glab',
    change: 'merge requests',
    commenting: ' (`glab issue note`, or `glab mr note create --resolvable=false`; no line may start with a slash)',
    fetching: ' Git LFS files that git fetches there stay pointers.',
    bound: { use: 'gitlab_agent' },
    hosts: (host: string) => [host],
    env: (host: string, reference: string) => ({
      GITLAB_TOKEN: reference,
      // Egress refuses their download, which would fail a checkout.
      GIT_LFS_SKIP_SMUDGE: '1',
      ...(publicHosts.has(host) ? undefined : { GITLAB_HOST: host })
    })
  }
} as const

const isServed = (provider: string): provider is keyof typeof forges => provider in forges

/**
 * Git configuration that sends the reference to the one repository its token reaches, over HTTPS, also where a remote
 * names it over SSH: Egress passes no SSH on. Git rewrites by prefix, so an address without `.git` stands for both.
 */
const gitConfig = ({ host, owner, name, repositoryUrl }: RepoBinding, username: string, reference: string) => {
  const page = `https://${host}/${owner}/${name}`
  const header = `Authorization: Basic ${Buffer.from(`${username}:${reference}`).toString('base64')}`

  const others = new Set([
    `git@${host}:${owner}/${name}`,
    `ssh://git@${host}/${owner}/${name}`,
    ...(repositoryUrl === undefined || repositoryUrl.startsWith('https://')
      ? []
      : [repositoryUrl.replace(/\.git$/u, '')])
  ])

  const entries = [
    ...[page, `${page}.git`].map(at => [`http.${at}.extraHeader`, header]),
    ...[...others].map(other => [`url.${page}.insteadOf`, other])
  ]

  return Object.fromEntries([
    ['GIT_CONFIG_COUNT', String(entries.length)],
    ...entries.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value]
    ])
  ])
}

const endpointOf = (host: string) => {
  const { hostname, port } = new URL(`https://${host}`)

  return [hostname, port === '' ? 443 : Number(port)] as const
}

/** The first of `hosts` that is blocked, and by whom. */
const blockAmong = (hosts: readonly string[], blockedHosts: ForgeReach['blockedHosts'] = []) =>
  hosts.flatMap(host =>
    blockedHosts.flatMap(({ host: blocked, level }) =>
      egressBlocked([blocked], ...endpointOf(host))
        ? [`the ${level === 'workspace' ? 'Workspace' : 'Team'} blocks ${host}`]
        : []
    )
  )[0]

/** Whether `host` has a private address is known only as it is reached, so the note gives the condition. */
const privateNote = (host: string, privateHosts: readonly string[] = []) =>
  publicHosts.has(host) || egressAllowed(privateHosts, ...endpointOf(host))
    ? ''
    : ` If ${host} is on a private network, you reach it only once \`network\` in \`kitman.config.ts\` lists it with \`private: true\`.`

const asError = (cause: unknown) =>
  Predicate.isError(cause) ? cause : new Error('Kitman could not answer for a token to its forge')

/**
 * The access of an agent to the forge of its Step's repository, with what `ask` answers: a token that reads the
 * repository and comments there. Without one, or where `reach` blocks the forge, the note says why, and the agent works
 * on without its forge. Fails only when the Runner no longer holds the Step.
 */
export const agentForge = (
  repoBinding: RepoBinding,
  ask: Effect.Effect<GitCredential | undefined, Error>,
  reach: ForgeReach = {}
) =>
  Effect.gen(function* () {
    const { host, owner, name, provider } = repoBinding
    const repository = `${owner}/${name}`

    const without = (change: string, reason: string): AgentForge => ({
      note: redactCredentials(
        `You have no access to ${repository} at ${host}: ${reason.replaceAll(/\s+/gu, ' ').replace(/\.$/u, '')}. Kitman pushes, and opens, edits and merges its ${change}.`
      )
    })

    if (!isServed(provider)) return without('change requests', `Kitman gives agents none at ${provider}`)
    const forge = forges[provider]
    const block = blockAmong(forge.hosts(host), reach.blockedHosts)

    if (block !== undefined) return without(forge.change, block)

    const answered = yield* ask.pipe(
      // A Kitman from before agents were given one cannot read the question.
      Effect.catchDefect(cause => Effect.fail(asError(cause))),
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential('1 second'),
        while: error => controlFailureKind(error) === 'transient'
      }),
      Effect.catchIf(
        error => controlFailureKind(error) !== 'stale_lease',
        error =>
          Effect.as(
            Effect.logWarning('agent_forge_access_unavailable', redactCredentials(error.message)),
            without(forge.change, error.message)
          )
      )
    )

    if (answered === undefined) return without(forge.change, `Kitman has no connection to ${host}`)

    if ('note' in answered) return answered

    const reference = secretReference('forge', provider)

    const entryOf = ({ password }: GitCredential) => ({
      value: password,
      hosts: forge.hosts(host),
      ...forge.bound
    })

    return {
      note: `You may read ${repository} at ${host} and comment there with \`git\` and, where it is installed, \`${forge.command}\`${forge.commenting}; only Kitman pushes, and opens, edits, approves and merges its ${forge.change}.${forge.fetching}${privateNote(host, reach.privateHosts)}`,
      access: {
        reference,
        entry: entryOf(answered),
        env: { ...forge.env(host, reference), ...gitConfig(repoBinding, answered.username, reference) },
        renewing: (hold, every = renewEvery) =>
          ask.pipe(
            Effect.catchDefect(cause => Effect.fail(asError(cause))),
            Effect.flatMap(renewed =>
              renewed === undefined
                ? Effect.succeed(renewAgainAfter)
                : Effect.as(hold(reference, entryOf(renewed)), every)
            ),
            Effect.catch(error =>
              Effect.as(
                Effect.logWarning('agent_forge_access_not_renewed', redactCredentials(error.message)),
                renewAgainAfter
              )
            ),
            Effect.flatMap(Effect.sleep),
            Effect.forever
          )
      }
    } satisfies AgentForge
  })
