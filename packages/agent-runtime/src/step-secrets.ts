import { secretReference } from '@kitman/core/secret'
import type { SecretDestination } from '@kitman/core/work-unit'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import { AgentStepFailure } from './agent-step-attempt'
import { databaseAt } from './database-ports'
import type { EnvironmentSecrets } from './egress/policy'
import type { HarnessLaunch } from './harness-adapters'
import { secretRefusalLog, type SecretRegistry, type SecretRegistryEntry, writeSecretRegistry } from './secret-proxy'

export class SecretRegistryUnwritable extends Data.TaggedError('SecretRegistryUnwritable')<{
  readonly cause: unknown
}> {}

/** The owner part of a reference to a login the Runner holds, such as its Harness's provider key. */
export const runnerSecretOwner = 'runner'

/** Whether the launch carries a login or key file of the operator's, which a sandboxed Step holds as placeholders. */
export const carriesLogin = (launch: Pick<HarnessLaunch, 'renewedLogin' | 'operatorFiles' | 'globalConfig'>) =>
  [launch.renewedLogin, launch.operatorFiles?.login, launch.operatorFiles?.providers, launch.globalConfig].some(
    file => file !== undefined
  )

/** Where an attempt's registry lives, under the Runner's home and the same across the Runner's restarts. */
export const stepSecretDirectory = (home: string, attemptId: string) =>
  `${home}/.cache/kitman/step-secrets/${attemptId}`

/** A Step whose Secrets include one with no hosts may not start: its reference could be swapped nowhere. */
export const requireSecretHosts = (
  secrets: Readonly<Record<string, string>> | undefined,
  destinations: Readonly<Record<string, SecretDestination>> | undefined
) => {
  const unbound = Object.keys(secrets ?? {}).filter(name => (destinations?.[name]?.hosts.length ?? 0) === 0)

  return unbound.length === 0
    ? Effect.void
    : Effect.fail(
        new AgentStepFailure({
          reason: 'secret_hosts_missing',
          summary: `The Secrets ${unbound.join(', ')} name no host a Step may send them to, so no Step may take them; set them again with kitman secret set <name> --host <host>.`
        })
      )
}

/**
 * Work that would hold a Secret of a database as a reference may not start: no proxy can swap it, as the database's
 * protocol is not HTTP.
 */
export const requireSecretsInHeaders = (
  secrets: Readonly<Record<string, string>>,
  destinations: Readonly<Record<string, SecretDestination>> | undefined
) => {
  const databases = Object.keys(secrets).flatMap(name =>
    (destinations?.[name]?.hosts ?? []).flatMap(host => {
      const database = databaseAt(Number(host.split(':')[1]))

      return database === undefined ? [] : [`${name} may be sent to ${host}, a port of ${database}`]
    })
  )

  return databases.length === 0
    ? Effect.void
    : Effect.fail(
        new AgentStepFailure({
          reason: 'secret_not_in_header',
          summary: `secret_not_in_header: The Secret ${databases.join('; the Secret ')}, which does not speak HTTP. In a sandbox Kitman swaps a Secret only in the header of an HTTPS request, so this one would never reach its host as its value.`
        })
      )
}

const secretsNamed = (references: readonly string[]) => {
  const names = [...new Set(references.map(reference => reference.split('/').at(-1)))]

  return `${names.length === 1 ? 'the Secret' : 'the Secrets'} ${names.join(', ')}`
}

/** What work says that connected to the hosts of the Secrets of `references` without HTTP. */
export const secretsNotInHeader = (references: readonly string[]) =>
  `secret_not_in_header: A connection to a host of ${secretsNamed(references)} was not HTTP. In a sandbox Kitman swaps a Secret only in the header of an HTTPS request, so it cannot reach its host as its value this way.`

/** What work that failed says of connections that named no host, and so may have been for those of the Secrets `refused`. */
export const secretsPerhapsNotInHeader = (
  refused: readonly { readonly port: number; readonly reference: string }[]
) => {
  const ports = [...new Set(refused.map(({ port }) => port))]
  const secrets = secretsNamed(refused.map(({ reference }) => reference))

  return `secret_not_in_header: A connection to port ${ports.join(' and to port ')} that was not HTTP named no host, and was refused. If it was for a host of ${secrets}: in a sandbox Kitman swaps a Secret only in the header of an HTTPS request.`
}

/** Each Secret's reference by name, and what the proxy swaps each reference for. */
export const secretReferences = (
  secrets: Readonly<Record<string, string>>,
  destinations: Readonly<Record<string, SecretDestination>>
) => {
  const named = Object.entries(secrets).flatMap(([name, value]) => {
    const destination = destinations[name]

    return destination === undefined
      ? []
      : [{ name, reference: secretReference(destination.scope, name), value, hosts: destination.hosts }]
  })

  return {
    references: Object.fromEntries(named.map(secret => [secret.name, secret.reference])),
    registry: Object.fromEntries(
      named.map(secret => [secret.reference, { value: secret.value, hosts: secret.hosts }])
    ) satisfies SecretRegistry
  }
}

/**
 * The registry a Step's proxy reads, at `directory`, which only the Runner's user may read and the sandbox may not. The
 * path stays the same for an attempt, so a terminal reattached after the Runner restarts reads the registry written now.
 * `hold` and `revoke` replace the file whole, so a revoked reference fails from the proxy's next request on. The
 * directory goes when the scope closes.
 */
export const stepSecretRegistry = (
  directory: string,
  initial: SecretRegistry,
  references: Readonly<Record<string, string>>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(directory, 'registry.json')
    const entries = new Map(Object.entries(initial))

    const write = Effect.try({
      try: () => writeSecretRegistry(file, Object.fromEntries(entries)),
      catch: cause => new SecretRegistryUnwritable({ cause })
    })

    yield* Effect.acquireRelease(fs.makeDirectory(directory, { recursive: true, mode: 0o700 }), () =>
      Effect.ignore(fs.remove(directory, { recursive: true }))
    )
    yield* fs.chmod(directory, 0o700)
    yield* write
    // Refusals a reattached terminal's proxy logged before were recorded by the run that read them.
    yield* fs.writeFileString(secretRefusalLog(file), '', { mode: 0o600 })

    return {
      directory,
      file,
      hold: (reference: string, entry: SecretRegistryEntry) =>
        Effect.suspend(() => {
          const held = entries.get(reference)

          if (held?.value === entry.value && held.hosts.join() === entry.hosts.join()) return Effect.void
          entries.set(reference, entry)

          return write
        }),
      /** Stops swapping the named Secrets; returns those it revoked now. */
      revoke: (names: readonly string[]) =>
        Effect.suspend(() => {
          const revoked = names.filter(name => {
            const reference = references[name]

            return reference !== undefined && entries.delete(reference)
          })

          return revoked.length === 0 ? Effect.succeed(revoked) : Effect.as(write, revoked)
        })
    }
  })

export type StepSecretRegistry = Effect.Success<ReturnType<typeof stepSecretRegistry>>

/**
 * As `stepSecretRegistry`, for work in an Environment, whose Egress is given each change of `held`. A revoked reference
 * keeps its hosts, for Egress to go on refusing requests there that carry it.
 */
export const environmentSecretRegistry = (initial: SecretRegistry, references: Readonly<Record<string, string>>) =>
  Effect.map(SubscriptionRef.make<EnvironmentSecrets>(initial), held => ({
    held,
    hold: (reference: string, entry: SecretRegistryEntry) =>
      SubscriptionRef.update(held, entries => ({ ...entries, [reference]: entry })),
    revoke: (names: readonly string[]) =>
      SubscriptionRef.modify(held, entries => {
        const revoked = names.filter(name => entries[references[name] ?? '']?.value !== undefined)

        if (revoked.length === 0) return [revoked, entries]
        const theirs = revoked.map(name => references[name])

        return [
          revoked,
          Object.fromEntries(
            Object.entries(entries).map(([reference, entry]) => [
              reference,
              theirs.includes(reference) ? { hosts: entry.hosts } : entry
            ])
          )
        ]
      })
  }))
