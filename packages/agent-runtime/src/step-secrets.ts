import { secretReference } from '@kitman/core/secret'
import type { SecretDestination } from '@kitman/core/work-unit'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { AgentStepFailure } from './agent-step-attempt'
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
