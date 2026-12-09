import { guard } from '@kitman/core/schema'
import { LoopManifest, ProgramWorkUnit } from '@kitman/core'
import { type LoopRequirements, StepManifest } from '@kitman/core/kit-declarations'
import { KitSetup } from '@kitman/core/kit-setup'
import type { ProgramLease } from '@kitman/live/rpc/runner'
import {
  makeProgramRpcClient,
  runnerRpcUrl,
  runnerWebSocketProtocol,
  type ProgramRpcClient
} from '@kitman/live/rpc/runner-client'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { checkLoop, LoopCheckError } from '../loop/check'
import type { KitConfig } from '../loop/config'
import { hostSteps } from '../loop/activities'
import { loopManifest, ManifestInvalid } from '../loop/define'
import { definedSteps, stepManifests } from '../loop/step'
import { programLease, refusedStep, rpcProgramPorts, runProgram, type ProgramJournal } from './engine'

/** Asks a bundle for its declarations and check results instead of running a program. */
export const describeFlag = '--kitman-describe'

declare global {
  /** Replaced with the release version when the release packs this SDK. */
  var KITMAN_CLI_VERSION: string | undefined
}

const requirements: LoopRequirements = {
  hostSteps: [...new Set(hostSteps.map(step => step.id))],
  ...(globalThis.KITMAN_CLI_VERSION === undefined ? undefined : { kitman: globalThis.KITMAN_CLI_VERSION })
}

const DescribedKit = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  loops: Schema.Array(LoopManifest),
  agents: Schema.Record(Schema.String, Schema.Json),
  schedules: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  setup: Schema.optionalKey(KitSetup),
  /** The Kits its `extends` lists. */
  extends: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })))
})

/** Each Kit the bundle carries, the built Kit first, or the first refusal. */
export const Described = Schema.Union([
  Schema.TaggedStruct('Described', {
    kits: Schema.Array(DescribedKit),
    /** Every Step the bundle defines, with the module it is defined in; the build tells which Package that is. */
    steps: Schema.optionalKey(
      Schema.Array(Schema.Struct({ ...StepManifest.fields, definedAt: Schema.optionalKey(Schema.String) }))
    )
  }),
  Schema.TaggedStruct('Refused', { error: Schema.Union([ManifestInvalid, LoopCheckError]) })
])

const encodeDescribed = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(Described)))

class ProgramRefused extends Schema.TaggedError<ProgramRefused>()('ProgramRefused', { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

type SecretsRpc = Pick<ProgramRpcClient, 'programSecrets' | 'finishProgram'>

/**
 * The Secrets the Loop declares, or none when Kitman refuses them (one deleted while the Run waited): the Run fails
 * then, saying why, since a replay would only be refused again.
 */
export const programSecrets = (rpc: SecretsRpc, lease: ProgramLease) =>
  rpc.programSecrets({ lease }).pipe(
    Effect.asSome,
    Effect.catchIf(refusedStep, error =>
      Effect.as(
        rpc.finishProgram({
          lease,
          outcome: { status: 'failed', failureSummary: `Kitman refused the Loop its Secrets: ${error.message}` }
        }),
        Option.none()
      )
    )
  )

/** Kitman's API host and the Loop's declared hosts, comma-separated, as the Runner passes them; unset for `open`. */
export const programHostsEnv = 'KITMAN_PROGRAM_HOSTS'

/** `fail` where the Runner sandboxes the program, `warn` where it runs on its owner's host. */
export const undeclaredHostsEnv = 'KITMAN_UNDECLARED_HOSTS'

type Fetch = (resource: string | URL | Request, init?: RequestInit) => Promise<Response>

const allows = (hosts: readonly string[], host: string) =>
  hosts.some(entry => entry === host || (entry.startsWith('*.') && host.endsWith(entry.slice(1))))

const redirectStatuses = new Set([301, 302, 303, 307, 308])

const maxRedirects = 20

const requestBodyHeaders = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location'
]

const credentialHeaders = ['authorization', 'cookie', 'proxy-authorization']

/**
 * `fetch` limited to `hosts`, redirect hops included. An undeclared host is refused, and fails the Run with its name
 * whatever the program then reports; under `warn` it is let through, with one warning per host.
 */
export const networkGuard = (input: {
  readonly hosts: readonly string[]
  readonly undeclared: 'fail' | 'warn'
  readonly fetch: Fetch
  readonly warn: (line: string) => void
}) => {
  const warned = new Set<string>()
  let refused: string | undefined

  const refusalOf = (host: string) => {
    if (allows(input.hosts, host)) return undefined
    const undeclared = `The program called ${host}, a host its Loop does not declare. Add it to \`network\` in defineLoop`

    if (input.undeclared === 'fail') {
      refused ??= `${undeclared}.`

      return new Error(`${undeclared}.`)
    }

    if (!warned.has(host)) input.warn(`${undeclared}; a shared Runner refuses it.`)
    warned.add(host)

    return undefined
  }

  const follow = (first: Request) =>
    Effect.gen(function* () {
      let request = first

      for (let hops = 0; ; hops++) {
        const refusal = refusalOf(new URL(request.url).hostname)

        if (refusal !== undefined) return yield* Effect.die(refusal)
        const sent = request

        if (sent.redirect !== 'follow') return yield* Effect.promise(() => input.fetch(sent))
        const resend = sent.clone()
        const response = yield* Effect.promise(() => input.fetch(sent, { redirect: 'manual' }))

        const location = response.headers.get('location')

        if (!redirectStatuses.has(response.status) || location === null) return response

        if (hops === maxRedirects) return yield* Effect.die(new TypeError('The program followed too many redirects.'))
        void response.body?.cancel()
        const url = new URL(location, sent.url)

        const asGet =
          (response.status === 303 && sent.method !== 'HEAD') ||
          ((response.status === 301 || response.status === 302) && sent.method === 'POST')

        const headers = new Headers(Array.from(resend.headers))

        if (asGet) for (const name of requestBodyHeaders) headers.delete(name)

        if (url.origin !== new URL(sent.url).origin) for (const name of credentialHeaders) headers.delete(name)

        request = new Request(url.href, {
          method: asGet ? 'GET' : resend.method,
          headers,
          body: asGet || resend.body === null ? null : yield* Effect.promise(() => resend.arrayBuffer()),
          signal: sent.signal
        })
      }
    })

  // Failures are defects so the program's promise rejects with the error itself, as an unguarded fetch's would.
  const fetch: Fetch = (resource, init) =>
    Effect.runPromise(
      Effect.suspend(() =>
        follow(
          resource instanceof Request
            ? new Request(resource, init)
            : new Request(resource instanceof URL ? resource.href : resource, init)
        )
      )
    )

  const refusal = () => (refused === undefined ? undefined : { status: 'failed' as const, failureSummary: refused })

  const journal = <Journal extends Pick<ProgramJournal, 'suspend' | 'finish'>>(journal: Journal): Journal => ({
    ...journal,
    suspend: Effect.suspend(() => {
      const failed = refusal()

      return failed === undefined ? journal.suspend : journal.finish(failed)
    }),
    finish: outcome => Effect.suspend(() => journal.finish(refusal() ?? outcome))
  })

  return { fetch, journal }
}

/** A Kit's package name and version, as its build reads them from `package.json`. */
export type KitIdentity = { readonly name: string; readonly version: string }

type CarriedKit = {
  readonly identity: KitIdentity
  readonly config: KitConfig
  readonly extends: readonly KitIdentity[]
}

/**
 * The Kit and each Kit it extends, in priority order: the Kit, then each `extends` entry and what it extends, in turn.
 * A Kit met twice keeps its first place and its highest version. `packages` names each Kit module the build found; a
 * Kit in `extends` that none names is refused.
 */
export const carriedKits = (
  config: KitConfig,
  identity: KitIdentity,
  packages: readonly (readonly [KitConfig, KitIdentity])[]
): readonly CarriedKit[] => {
  const identities = new Map(packages)
  const carried: CarriedKit[] = []
  const visited = new Set<KitConfig>()

  const visit = (kit: CarriedKit) => {
    if (visited.has(kit.config)) return
    visited.add(kit.config)
    const index = carried.findIndex(known => known.identity.name === kit.identity.name)
    const known = carried[index]

    if (known === undefined) carried.push(kit)
    else if (Bun.semver.order(kit.identity.version, known.identity.version) > 0) carried[index] = kit

    for (const nested of kit.config.extends ?? []) visit(carry(kit.identity, nested))
  }

  const extended = (kit: KitConfig) =>
    (kit.extends ?? []).flatMap(nested => {
      const nestedIdentity = identities.get(nested)

      return nestedIdentity === undefined ? [] : [nestedIdentity]
    })

  const carry = (by: KitIdentity, kit: KitConfig): CarriedKit => {
    const kitIdentity = identities.get(kit)

    if (kitIdentity === undefined)
      throw new Error(
        `${by.name} extends a Kit the build cannot name: import it from a package it depends on, or from a local module with its own package.json`
      )

    return { identity: kitIdentity, config: kit, extends: extended(kit) }
  }

  visit({ identity, config, extends: extended(config) })

  return carried
}

const bundledModule = /^\/\/ (\S+)$/u

/**
 * The module a definition site is in. In a bundle, the site is a line of the bundle, which Bun heads each module's code
 * with a `// <module>` comment for; elsewhere it is the module's own.
 */
export const sourceOf = (bundle: { readonly path: string; readonly lines: readonly string[] }) => (site: string) => {
  const at = /^(?:file:\/\/)?(.+):(\d+):\d+$/u.exec(site)

  if (at === null || at[1] !== bundle.path) return site

  for (let line = Number(at[2]) - 1; line >= 0; line--) {
    const module = bundledModule.exec(bundle.lines[line] ?? '')?.[1]

    if (module !== undefined && module !== '@bun') return module
  }

  return site
}

const runningBundle = Effect.tryPromise(() => Bun.file(Bun.main).text()).pipe(
  Effect.map(text => ({ path: Bun.main, lines: text.split('\n') })),
  Effect.orElseSucceed(() => ({ path: Bun.main, lines: [] }))
)

/**
 * Reads every carried Loop's manifest and the bundle's defined Steps without calling `run`, then runs each Loop's
 * checks; stops at the first refusal.
 */
const describe = (carried: readonly CarriedKit[]) =>
  Effect.gen(function* () {
    const kits = []
    const steps = yield* stepManifests(definedSteps(), sourceOf(yield* runningBundle))

    for (const { identity, config, extends: extendedKits } of carried) {
      kits.push({
        ...identity,
        loops: yield* Effect.forEach(config.loops, loop =>
          Effect.map(loopManifest(loop), manifest => ({ ...manifest, requires: requirements }))
        ),
        agents: config.agents ?? {},
        ...(config.schedules === undefined ? undefined : { schedules: config.schedules }),
        ...(config.setup === undefined ? undefined : { setup: config.setup }),
        ...(extendedKits.length === 0 ? undefined : { extends: extendedKits })
      })

      for (const loop of config.loops) for (const check of loop.checks ?? []) yield* checkLoop(loop, check)
    }

    return { _tag: 'Described' as const, kits, ...(steps.length === 0 ? undefined : { steps }) }
  }).pipe(
    Effect.catch(error => Effect.succeed({ _tag: 'Refused' as const, error })),
    Effect.flatMap(encodeDescribed),
    // Exiting before the write drains loses it when stdout is a pipe.
    Effect.flatMap(described =>
      Effect.callback<void>(resume => void process.stdout.write(described, () => resume(Effect.void)))
    ),
    Effect.as(0)
  )

// Bun's own stdin: its Node-compatible `process.stdin`, which Effect's Stdio reads, takes ~10 ms to start, every resume.
const readStdin = Effect.tryPromise(() => Bun.stdin.text())

const isWorkUnit = guard(ProgramWorkUnit)

/**
 * Runs or replays one Loop the Kit carries for the orchestration lease on stdin, over the Runner RPC with the program
 * credential. The program's `Config` reads only the Secrets its Loop declares. Exits 0 once the program suspended,
 * completed or failed, and 1 when its lease was lost.
 */
const host = (carried: readonly CarriedKit[]) =>
  Effect.gen(function* () {
    const loopId = yield* Config.String('KITMAN_LOOP_ID')
    const apiUrl = yield* Config.String('KITMAN_API_URL')
    const credential = yield* Config.Redacted('KITMAN_PROGRAM_CREDENTIAL')
    const work = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* readStdin)

    if (!isWorkUnit(work)) return yield* new ProgramRefused({ reason: 'stdin holds no orchestration Work Unit' })
    const loop = carried.flatMap(kit => kit.config.loops).find(candidate => candidate.id === loopId)

    if (loop === undefined) return yield* new ProgramRefused({ reason: `The Kit carries no Loop "${loopId}"` })

    const hosts = yield* Config.option(Config.String(programHostsEnv))
    const undeclared = yield* Config.option(Config.Literals(['fail', 'warn'], undeclaredHostsEnv))
    // Inside a SandboxBackend, Kitman is reached only through its egress proxy.
    const proxy = yield* Config.option(Config.String('HTTPS_PROXY'))

    const rpc = yield* makeProgramRpcClient({
      runnerId: work.lease.leaseOwnerId,
      bearer: Effect.sync(() => Redacted.value(credential)),
      protocol: runnerWebSocketProtocol(runnerRpcUrl(apiUrl), Option.isSome(proxy) ? { proxy: proxy.value } : {})
    })

    const secrets = (loop.secrets ?? []).length === 0 ? Option.some({}) : yield* programSecrets(rpc, programLease(work))

    if (Option.isNone(secrets)) return 0

    const guard = Option.isNone(hosts)
      ? undefined
      : networkGuard({
          hosts: hosts.value.split(',').filter(host => host.length > 0),
          undeclared: Option.getOrElse(undeclared, () => 'warn' as const),
          fetch: globalThis.fetch,
          warn: line => void process.stderr.write(`${line}\n`)
        })

    if (guard !== undefined) globalThis.fetch = Object.assign(guard.fetch, { preconnect: globalThis.fetch.preconnect })
    const ports = rpcProgramPorts(rpc, work)

    return yield* runProgram(
      loop,
      work,
      guard === undefined ? ports : { ...ports, journal: guard.journal(ports.journal) }
    ).pipe(
      Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(secrets.value)),
      Effect.as(0),
      Effect.catchTag('JournalWriteFailed', error => Effect.as(Effect.logError(error.message), 1))
    )
  }).pipe(
    Effect.scoped,
    Effect.catch(error => Effect.as(Effect.logError(error.message), 2))
  )

/** The entry of every Kit bundle, given the Kit's identity and that of each Kit package it depends on. */
export const runKit = (
  config: KitConfig,
  identity: KitIdentity,
  packages: readonly (readonly [KitConfig, KitIdentity])[]
) => {
  const carried = carriedKits(config, identity, packages)
  const program = process.argv.includes(describeFlag) ? describe(carried) : host(carried)

  // runMain keeps the process alive until the program settles; Bun 1.3 otherwise exits while it waits.
  BunRuntime.runMain(program.pipe(Effect.flatMap(code => Effect.sync(() => process.exit(code)))))
}
