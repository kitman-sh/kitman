import {
  buildCommandName,
  registryApiHost,
  type PushedImage,
  type RegistryPushAccess,
  type VerificationWorkUnit
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { secretReference } from '@kitman/core/secret'
import { programLease } from '@kitman-sh/sdk/program'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type { RunCheckouts } from './agent-step-executor'
import type { MergedUse } from './command-repositories'
import { environmentBundle } from './environment/environment-trust'
import {
  configProfile,
  headRef,
  profileAtHeadOf,
  profileImageBuild,
  profileNetwork,
  repositoryCommand,
  type ProfileSource,
  type RepositoryCommandLine,
  type RepositoryNetwork
} from './repository-profile'
import type { SecretRegistry } from './secret-proxy'

/** Kitman's answer to a `build` that would push images with the Registry Connection `connection`. */
export type RegistryPush = (work: VerificationWorkUnit, connection: string) => Effect.Effect<RegistryPushAccess, Error>

export const rpcRegistryPush =
  (rpc: Pick<RunnerRpcClient, 'registryPushAccess'>): RegistryPush =>
  (work, connection) =>
    rpc.registryPushAccess({ lease: programLease(work), connection })

export class ImagePushRefused extends Data.TaggedError('ImagePushRefused')<{ readonly message: string }> {}

const refused = (message: string) => new ImagePushRefused({ message })

/** What a merge to the default branch approved for a `build` that pushes images with `connection`. */
export type ApprovedImageBuild = MergedUse & {
  readonly connection: string
  readonly line: RepositoryCommandLine
  readonly network: RepositoryNetwork
}

/**
 * The `build` as the default branch has it, for a Run whose base branch pushes images with `connection`: a Run can be
 * given any branch as its base, and only a merge changes the default one. Fails unless that pushes with it too. A build
 * for one platform runs `lineAtRevision` instead, which `requireMerged` then holds to merged code.
 */
export const approvedImageBuild = (
  source: ProfileSource,
  checkouts: RunCheckouts,
  connection: string,
  lineAtRevision?: RepositoryCommandLine
) =>
  Effect.gen(function* () {
    const branch = source.repoBinding.defaultTargetBranch
    const { read } = yield* profileAtHeadOf(source, checkouts, branch, headRef(branch))
    const line = yield* repositoryCommand(read, buildCommandName)
    const config = configProfile(read)

    if (line === undefined || config === undefined || profileImageBuild(read)?.connection !== connection)
      return yield* refused(
        `the default branch ${branch} has no \`build\` with \`platforms\` and the Registry Connection ${connection} in \`sandbox.registry\`, so no merge has approved it`
      )

    return {
      connection,
      line: lineAtRevision ?? line,
      network: profileNetwork(config.profile),
      uses: `the Registry Connection ${connection}`,
      branch
    } satisfies ApprovedImageBuild
  })

/** The least time between two requests for a token, however short-lived the registry's are. */
const renewAtMostEvery = Duration.seconds(5)

/** Docker's own name in its configuration for the registry of images without a host. */
const dockerConfigHost = (host: string) => (host === 'docker.io' ? 'https://index.docker.io/v1/' : host)

/** What a `build` pushes its images with, for the scope it was opened in. */
export type ImagePush = {
  /** The registry, for the Environment to reach. */
  readonly hosts: readonly string[]
  /** What Egress swaps the reference in Docker's configuration for, with a new token when the last one is ageing. */
  readonly registry: Effect.Effect<SecretRegistry, Error>
  /** The files of the command's Docker configuration directory, by their path in it. */
  readonly dockerConfig: Readonly<Record<string, string>>
  /** Every token Egress was given, renewed ones too. */
  readonly secretValues: () => readonly string[]
  /** Those of the images Egress saw pushed that went to the connection's repository. */
  readonly pushed: (images: readonly PushedImage[]) => readonly PushedImage[]
  /** Gives `hold` a new token before the last one expires, until the scope closes. */
  readonly renewing: (
    hold: (reference: string, entry: SecretRegistry[string]) => Effect.Effect<void, Error>
  ) => Effect.Effect<void>
}

/**
 * Opens the repository of the Registry Connection `connection` for the `build` that `work` runs in an Environment. Its
 * Docker holds a reference as the registry's token, so neither it nor BuildKit logs in, and Egress swaps that for a
 * short-lived token of the one repository.
 */
export const openImagePush = (input: {
  readonly source: RegistryPush | undefined
  readonly work: VerificationWorkUnit
  readonly connection: string
}) =>
  Effect.gen(function* () {
    const { source, work, connection } = input

    if (source === undefined)
      return yield* refused(`this Runner cannot ask Kitman for the Registry Connection ${connection}`)

    const given = new Set<string>()

    const issue = source(work, connection).pipe(
      Effect.mapError(error => refused(`the Registry Connection ${connection}: ${error.message}`)),
      Effect.tap(({ token }) => Effect.sync(() => given.add(token)))
    )

    /** An access and when to replace it: halfway to its end. */
    const dated = (access: RegistryPushAccess) =>
      Effect.map(Clock.currentTimeMillis, now => ({
        access,
        renewAt: now + Math.max(0, Date.parse(access.expiresAt) - now) / 2
      }))

    let current = yield* Effect.flatMap(issue, dated)
    const { host, repository } = current.access
    const apiHost = registryApiHost(host)
    const reference = secretReference('registry', connection)
    // With its port, so that a connection to another port of the host is not taken for one to the registry.
    const hosts = [apiHost.includes(':') ? apiHost : `${apiHost}:443`]
    const entryOf = ({ token }: RegistryPushAccess) => ({ value: token, hosts, repository })

    const renew = Effect.gen(function* () {
      const next = yield* issue

      // Egress goes on swapping only for the repository the work began with.
      if (next.host !== host || next.repository !== repository)
        return yield* refused(`the Registry Connection ${connection} is now for another repository`)

      current = yield* dated(next)
    })

    const opened: ImagePush = {
      hosts,
      registry: Effect.gen(function* () {
        if ((yield* Clock.currentTimeMillis) >= current.renewAt) yield* renew

        return { [reference]: entryOf(current.access) }
      }),
      dockerConfig: {
        'config.json': encodeUnknownJsonStringSync({
          auths: { [dockerConfigHost(host)]: { registrytoken: reference } }
        }),
        // A builder in a container has a trust store of its own, without the certificate of Egress. BuildKit looks a
        // registry up by the host in the image's name, not by that of its API.
        'buildx/buildkitd.default.toml': `[registry."${host}"]\n  ca = ["${environmentBundle}"]\n`
      },
      secretValues: () => [...given],
      pushed: images =>
        images.flatMap(image =>
          image.host === apiHost && image.repository === repository ? [{ ...image, host }] : []
        ),
      renewing: hold =>
        Effect.gen(function* () {
          const wait = Duration.millis(Math.max(0, current.renewAt - (yield* Clock.currentTimeMillis)))
          yield* Effect.sleep(Duration.max(renewAtMostEvery, wait))
          yield* renew
          yield* hold(reference, entryOf(current.access))
        }).pipe(
          Effect.catch(error => Effect.logWarning('registry_push_not_renewed', work.id, error.message)),
          Effect.forever
        )
    }

    return opened
  })
