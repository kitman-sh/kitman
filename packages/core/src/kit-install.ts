import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { kitMcpSecretNames, SetupArchive } from './kit-setup'
import { KitName } from './kit'
import { LoopManifest, KitDeclarations } from './kit-declarations'

const Version = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** A Kit installed from npm on the Workspace, a Team, or one person. */
export const KitInstall = Schema.Struct({
  name: KitName,
  owner: Schema.Literals(['workspace', 'team', 'personal']),
  teamId: Schema.optionalKey(Id),
  /** Absent for an install carried over from the old Kit model until a Run or a check first resolves it. */
  version: Schema.optionalKey(Version),
  /** It follows npm `latest` without one. */
  pinnedVersion: Schema.optionalKey(Version),
  lastCheckedAt: Schema.optionalKey(Timestamp),
  /** Why its last check left it at `version`. */
  problem: Schema.optionalKey(Schema.String),
  /** The person its Loops' automatic starts act for; with nobody, they start only once someone Adds it again. */
  actsFor: Schema.optionalKey(Schema.String)
})

export type KitInstall = typeof KitInstall.Type

export const KitInstallList = Schema.Struct({ items: Schema.Array(KitInstall) })

export type KitInstallList = typeof KitInstallList.Type

/** Installs on the Workspace, the Team `teamId` names, or, with `me`, the caller. */
export const KitOwnerQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  me: Schema.optionalKey(Schema.Literals(['true', 'false']))
})

export const KitAddRequest = Schema.Struct({
  name: KitName,
  teamId: Schema.optionalKey(Id),
  me: Schema.optionalKey(Schema.Boolean)
})

export type KitAddRequest = typeof KitAddRequest.Type

export const KitPinRequest = Schema.Struct({ version: Version })

/** The Kits a person's machines get, nearest first: their own, their Teams', the Workspace's, then Kitman's. */
export const KitChain = Schema.Struct({
  kits: Schema.Array(Schema.Struct({ name: KitName, version: Version, setupDigest: Schema.String })),
  /** Installs with no version to sync, and why. */
  skipped: Schema.Array(Schema.Struct({ name: KitName, problem: Schema.String }))
})

export type KitChain = typeof KitChain.Type

/** The Kits of an Owner chain, nearest first, each deployed or installed. */
export const OwnerKits = Schema.Struct({
  kits: Schema.Array(
    Schema.Struct({ name: KitName, version: Version, source: Schema.Literals(['deployed', 'installed']) })
  )
})

export type OwnerKits = typeof OwnerKits.Type

export const OwnerKitsQuery = Schema.Struct({ teamId: Schema.optionalKey(Id) })

/** A setup archive's JSON text, whose sha256 is its digest. */
export const KitSetupDownload = Schema.Struct({ archive: Schema.String })

export type KitSetupDownload = typeof KitSetupDownload.Type

export const KitPreviewQuery = Schema.Struct({ name: KitName, version: Schema.optionalKey(Version) })

/** What a Kit brings, from its published build, before it is added. */
export const KitPreview = Schema.Struct({
  name: KitName,
  version: Version,
  loops: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, when: LoopManifest.fields.when })),
  agents: Schema.Array(Schema.Struct({ id: Schema.String })),
  skills: Schema.Array(Schema.Struct({ kit: KitName, name: Schema.String })),
  plugins: Schema.Array(Schema.Struct({ kit: KitName, name: Schema.String, hooks: Schema.Array(Schema.String) })),
  mcpServers: Schema.Array(
    Schema.Struct({
      kit: KitName,
      name: Schema.String,
      /** A remote server's host; a stdio server runs `command` instead. */
      host: Schema.optionalKey(Schema.String),
      command: Schema.optionalKey(Schema.String)
    })
  ),
  /** The Secrets its MCP config names by `{env:NAME}`. */
  secrets: Schema.Array(Schema.String)
})

export type KitPreview = typeof KitPreview.Type

const decodeArchive = Schema.decodeUnknownOption(Schema.fromJsonString(SetupArchive))

const PluginHooks = Schema.fromJsonString(Schema.Struct({ hooks: Schema.Record(Schema.String, Schema.Unknown) }))

const decodeHooks = Schema.decodeUnknownOption(PluginHooks)

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url)

/** A published Kit's preview; declarations or archives that don't decode contribute nothing. */
export const kitPreview = (kit: {
  readonly name: string
  readonly version: string
  readonly declarations: unknown
  readonly setupArchives: readonly { readonly digest: string; readonly archive: Uint8Array }[]
}): KitPreview => {
  const declarations = Option.getOrUndefined(Schema.decodeUnknownOption(KitDeclarations)(kit.declarations))

  const setups = (declarations?.carried ?? []).flatMap(carried => {
    const stored = kit.setupArchives.find(archive => archive.digest === carried.setup)

    const archive =
      stored === undefined ? undefined : Option.getOrUndefined(decodeArchive(new TextDecoder().decode(stored.archive)))

    return archive === undefined ? [] : [{ kit: carried.name, archive }]
  })

  const hooksIn = (archive: SetupArchive, directory: string) => {
    const file = archive.files[`${directory.replace(/\/+$/u, '')}/hooks/hooks.json`]

    return file !== undefined && 'utf8' in file
      ? Option.match(decodeHooks(file.utf8), { onNone: () => [], onSome: hooks => Object.keys(hooks.hooks) })
      : []
  }

  const servers = setups.flatMap(({ kit: from, archive }) =>
    (archive.setup.mcpServers ?? []).map(server => ({ from, server }))
  )

  return {
    name: kit.name,
    version: kit.version,
    loops: (declarations?.loops ?? []).map(loop => ({ id: loop.id, title: loop.title, when: loop.when })),
    agents: Object.keys(declarations?.agents ?? {}).map(id => ({ id })),
    skills: setups.flatMap(({ kit: from, archive }) =>
      (archive.setup.skills ?? []).map(skill => ({ kit: from, name: skill.name }))
    ),
    plugins: setups.flatMap(({ kit: from, archive }) =>
      (archive.setup.plugins ?? []).map(plugin => ({
        kit: from,
        name: plugin.name,
        hooks: plugin.sources.flatMap(source => (source.kind === 'local_path' ? hooksIn(archive, source.path) : []))
      }))
    ),
    mcpServers: servers.map(({ from, server }) => ({
      kit: from,
      name: server.name,
      ...(server.transport.kind === 'stdio'
        ? { command: server.transport.command }
        : { host: hostOf(server.transport.url) })
    })),
    secrets: [...new Set(servers.flatMap(({ server }) => kitMcpSecretNames(server.transport)))]
  }
}
