import { detectHarnesses } from '@kitman/agent-runtime/harness-detection'
import {
  harnessNames,
  isKitHarness,
  kitHarnesses,
  type KitHarness,
  type KitSetupEntry
} from '@kitman/agent-runtime/kit-setup-materializer'
import { digestSha256 } from '@kitman/core/crypto'
import { encodePrettyJsonString } from '@kitman/core/json'
import { SetupArchive } from '@kitman/core/kit-setup'
import type { SyncedKits } from '@kitman/agent-runtime/kit-setup-sync'
import type { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { kitSetupCacheDir, userHarnessSyncPath } from './config'
import { CliError } from './errors'
import { managedKitmanPath, runningManagedInstall } from './managed-install'

const SyncedHarnesses = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      skills: Schema.Array(Schema.String),
      mcpServers: Schema.Array(Schema.String),
      plugins: Schema.optionalKey(Schema.Array(Schema.String))
    })
  )
)

const decodeArchive = Schema.decodeEffect(Schema.fromJsonString(SetupArchive))

const listed = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? 'none') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** A Kit's setup archive, from the cache when this machine fetched it before. */
const setupArchive = (client: KitmanEffectClient, workspaceId: string, digest: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const cached = path.join(yield* kitSetupCacheDir, `${digest}.json`)

    if (yield* fs.exists(cached)) return yield* fs.readFileString(cached)

    const { archive } = yield* client.getKitSetup(workspaceId, digest)

    if (digestSha256(archive, 'hex') !== digest)
      return yield* new CliError({ message: `The setup archive Kitman served for ${digest} does not match its digest` })

    yield* fs.makeDirectory(path.dirname(cached), { recursive: true })
    yield* fs.writeFileString(cached, archive)

    return archive
  })

/** The person's Kit chain with each Kit's setup archive, as `kitman sync` renders it; a skipped Kit is warned about. */
export const kitSetupEntries = (client: KitmanEffectClient, workspaceId: string) =>
  Effect.gen(function* () {
    const chain = yield* client.getKitChain(workspaceId)

    for (const { name, problem } of chain.skipped) yield* Console.log(`Warning: skipped Kit ${name}: ${problem}`)

    return yield* Effect.forEach(chain.kits, kit =>
      Effect.map(
        Effect.flatMap(setupArchive(client, workspaceId, kit.setupDigest), decodeArchive),
        (archive): KitSetupEntry => ({ name: kit.name, version: kit.version, archive })
      )
    )
  })

/** Which Harnesses to sync: the one `--harness` names, else every one this machine has and is logged in to. */
const syncTargets = (harness: string | undefined) =>
  Effect.gen(function* () {
    const detected = yield* detectHarnesses

    if (harness !== undefined && !isKitHarness(harness))
      return yield* new CliError({
        message: `Kitman syncs no Harness "${harness}". It found ${listed(detected.harnesses)} here, and syncs ${listed(kitHarnesses)}.`
      })

    if (harness !== undefined) return [harness]

    if (detected.harnesses.length === 0)
      return yield* new CliError({
        message: [
          'Kitman found no Harness to sync. It looked for:',
          ...detected.unavailable.map(
            ({ harness: id, missing }) => `- ${isKitHarness(id) ? harnessNames[id] : id}: ${missing.join('; ')}`
          ),
          'Install and log in to one, or name one with --harness, then run kitman sync again.'
        ].join('\n')
      })

    return detected.harnesses
  })

/**
 * `kitman sync`: renders the person's Kit chain into each Harness this machine has, as a Runner renders it for a Step,
 * with the `kitman` MCP server. A Kit with no version to sync is skipped with a warning.
 */
export const syncKits = (input: {
  readonly client: KitmanEffectClient
  readonly workspaceId: string
  readonly harness?: string | undefined
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { syncKitSetup } = yield* Effect.promise(() => import('@kitman/agent-runtime/kit-setup-sync'))
    const harnesses: readonly KitHarness[] = yield* syncTargets(input.harness)
    const kits = yield* kitSetupEntries(input.client, input.workspaceId)

    const manifest = yield* userHarnessSyncPath

    const previous: Readonly<Record<string, SyncedKits>> = yield* fs.readFileString(manifest).pipe(
      Effect.flatMap(Schema.decodeEffect(SyncedHarnesses)),
      Effect.orElseSucceed(() => ({}))
    )

    const kitman = (yield* runningManagedInstall(process.platform)) ? yield* managedKitmanPath : 'kitman'
    const home = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => '/')
    const synced = { ...previous }

    for (const harness of harnesses) {
      const result = yield* syncKitSetup({
        harness,
        kits,
        home,
        kitman: { command: kitman, args: ['mcp', 'run'] },
        previous: previous[harness]
      })

      synced[harness] = result.synced

      for (const line of result.unsupported) yield* Console.log(`Warning: ${harnessNames[harness]} skipped ${line}`)
    }

    yield* fs.makeDirectory((yield* Path.Path).dirname(manifest), { recursive: true })
    yield* fs.writeFileString(manifest, `${yield* encodePrettyJsonString(synced)}\n`)
    yield* Console.log(
      `Synced ${kits.length} Kit${kits.length === 1 ? '' : 's'} into ${listed(harnesses.map(harness => harnessNames[harness]))}.`
    )

    return harnesses
  })
