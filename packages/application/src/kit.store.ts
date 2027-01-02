import {
  createId,
  defaultKitName,
  type ActorType,
  type KitChain,
  type OwnerKits,
  type KitInstall,
  type KitPreview,
  kitPreview,
  type KitDeployRequest,
  type KitDetail,
  type KitDevRequest,
  type KitDevVersion,
  type KitPlanRequest,
  type KitPlanResult,
  type KitProvenance,
  type KitSummary,
  type KitVersionSummary
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { SetupArchive } from '@kitman/core/kit-setup'
import {
  CarriedKit,
  KitDeclarations,
  planKitDeploy,
  type KitChanges,
  type KitRecordChanges
} from '@kitman/core/kit-declarations'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { newerKitmanVersion, type ReleaseChannel } from '@kitman/core/release-channel'
import { currentDate, toDate } from '@kitman/core/time'
import {
  auditEvents,
  organizations,
  npmKitVersions,
  kitBundles,
  kitResources,
  kits,
  kitVersions,
  teamMembers,
  teams,
  runners,
  runs,
  shippedKits
} from '@kitman/db'
import { RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { NpmRegistry, type NpmRegistryError, type PublishedKit } from '@kitman/core/npm-registry'
import { and, desc, eq, exists, inArray, isNotNull, isNull, lt, ne, notExists, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { KitmanDb, type KitmanDbValue } from './db'
import { checkAgentRulesAfterKitChange } from './agent-rule'
import { replaceKitDocSectionsIn } from './doc-embedding-source'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { requireServedHostSteps } from './kit-compatibility'
import type { Transaction } from './program-journal'
import { applySchedules, archiveOwnedSchedules, ownedScheduleDrift, planScope, scheduleSnapshot } from './kit-schedules'
import { chainInstalls, kitPins, ownerChainKits, type KitChainScope } from './loop-catalog'
import { secretsWithoutValue } from './secret.store'
import { workspaceReleaseChannel } from './workspace-preferences'

type Reader = KitmanDbValue | Transaction

/** Who deploys or removes a Kit, with their Workspace role. */
export type KitActor = {
  readonly actorType: ActorType
  readonly actorId: string
  /** The person behind the actor; an actor with no person behind it may not deploy. */
  readonly userId?: string
  readonly workspaceRole?: string
  /** The Deploy Binding a pipeline deploys through, acting for the binding's maker. */
  readonly deployBindingId?: string
}

/** A Workspace's layer, or one of its Teams' when `teamId` is given, or one person's installs when `userId` is. */
export type KitScopeRef = {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly userId?: string | undefined
}

/** Where an installed version came from on npm. */
export type NpmSource = {
  readonly name: string
  readonly version: string
  readonly integrity: string | null
  readonly channel?: ReleaseChannel | undefined
}

/** The release's own build of an official Kit, at the release's version. */
export type ShippedKit = {
  readonly name: string
  readonly bundle: Uint8Array
  readonly digest: string
  readonly declarations: KitPlanRequest['declarations']
  readonly protocolVersion: number
  readonly provenance: KitProvenance
  readonly setupArchives: readonly { readonly digest: string; readonly archive: Uint8Array }[]
  readonly version: string
}

export interface KitStoreValue {
  /** Stores a bundle under its digest; idempotent, and refused when the bytes hash to something else. */
  readonly uploadBundle: (input: { readonly digest: string; readonly bundle: Uint8Array }) => Effect.Effect<void, Error>
  readonly plan: (input: KitPlanRequest & KitScopeRef) => Effect.Effect<KitPlanResult, Error>
  /** Switches the Kit's Loops and Agents in one transaction, against the version it was planned from. */
  readonly deploy: (
    input: KitDeployRequest & KitScopeRef & { readonly actor: KitActor }
  ) => Effect.Effect<KitVersionSummary, Error>
  readonly list: (scope: KitScopeRef) => Effect.Effect<readonly KitSummary[], Error>
  readonly show: (input: KitScopeRef & { readonly name: string }) => Effect.Effect<KitDetail, Error>
  readonly remove: (
    input: KitScopeRef & { readonly name: string; readonly actor: KitActor }
  ) => Effect.Effect<void, Error>
  /** Stores the author's build as a dev version, which resolves for no one; refused without their personal Runner. */
  readonly createDev: (
    input: KitDevRequest & { readonly workspaceId: string; readonly actor: KitActor }
  ) => Effect.Effect<KitDevVersion, Error>
  /** Holds each official Kit as its npm version, so installing it needs no npm. */
  readonly storeShippedKits: (kits: readonly ShippedKit[]) => Effect.Effect<void, Error>
  /** Installs the default Kit on a new Workspace for its creator; a failure is logged and leaves it out. */
  readonly installDefault: (input: {
    readonly workspaceId: string
    readonly actor: KitActor
  }) => Effect.Effect<void, Error>
  /** Deletes bundles no version has referenced for a week and no Run pins, uploads that were only planned among them. */
  readonly pruneBundles: Effect.Effect<number, Error>
  /**
   * Installs the version of Kit `name` its Workspace's release channel follows, acting for the actor's person; on a Kit already installed there, makes
   * it act for them and checks for a newer version now.
   */
  readonly install: (
    input: KitScopeRef & { readonly name: string; readonly actor: KitActor }
  ) => Effect.Effect<KitInstall, Error>
  /** What a version of Kit `name`, the one the Workspace's channel follows without one, brings; records nothing. */
  readonly preview: (input: {
    readonly workspaceId: string
    readonly name: string
    readonly version?: string | undefined
  }) => Effect.Effect<KitPreview, Error>
  /** Installs `version` and keeps the install there. */
  readonly pin: (
    input: KitScopeRef & { readonly name: string; readonly version: string; readonly actor: KitActor }
  ) => Effect.Effect<KitInstall, Error>
  /** Lets the install follow its Workspace's release channel again, checking now. */
  readonly unpin: (
    input: KitScopeRef & { readonly name: string; readonly actor: KitActor }
  ) => Effect.Effect<KitInstall, Error>
  readonly installs: (scope: KitScopeRef) => Effect.Effect<readonly KitInstall[], Error>
  /**
   * Asks npm once per Kit name and release channel which version that channel's tag names, and moves each unpinned
   * install there, in the Workspaces given or all; a failed lookup or a refused version is recorded as the install's
   * problem. Returns how many lookups it made.
   */
  readonly followReleases: (workspaceIds?: readonly string[]) => Effect.Effect<number, Error>
  /** The Kits a person's machines get; resolves carried installs, fetching from npm a version Kitman does not hold. */
  readonly chain: (person: KitChainPerson) => Effect.Effect<KitChain, Error>
  /** The setup archive `digest` names, when it is in the person's chain. */
  readonly chainSetup: (person: KitChainPerson & { readonly digest: string }) => Effect.Effect<string, Error>
  readonly ownerKits: (scope: KitScopeRef) => Effect.Effect<OwnerKits, Error>
}

type KitChainPerson = { readonly workspaceId: string; readonly userId: string }

export class KitStore extends Context.Service<KitStore, KitStoreValue>()('KitStore') {}

/** The Runner RPC protocol versions a bundle may be built for; protocols 2, 3, 5 and 6 renamed no program procedure, and 7 only added one. */
export const servedProtocolVersions: readonly number[] = [1, 2, 4, 5, 6, RunnerRpcProtocolVersion]

const bundleRetentionMs = 7 * 24 * 60 * 60 * 1000

const inLayer = (table: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn }, scope: KitScopeRef) =>
  and(
    eq(table.workspaceId, scope.workspaceId),
    scope.teamId === undefined ? isNull(table.teamId) : eq(table.teamId, scope.teamId)
  )

/** The Kits of the scope's layer; a Workspace's excludes its people's personal installs. */
const ownedBy = (scope: KitScopeRef) =>
  scope.userId === undefined
    ? and(inLayer(kits, scope), ne(kits.layer, 'personal'))
    : and(eq(kits.workspaceId, scope.workspaceId), eq(kits.userId, scope.userId))

const layerOf = (scope: KitScopeRef) =>
  scope.userId === undefined ? (scope.teamId === undefined ? 'workspace' : 'team') : 'personal'

const ownerName = (scope: KitScopeRef) =>
  scope.userId === undefined ? (scope.teamId === undefined ? 'Workspace' : 'Team') : 'person'

const decodeCarried = Schema.decodeUnknownOption(Schema.Array(CarriedKit))

const carriedOf = (declarations: JsonValue) =>
  RuntimeType.isJsonObject(declarations) ? Option.getOrElse(decodeCarried(declarations.carried), () => []) : []

const versionSummary = (row: typeof kitVersions.$inferSelect): KitVersionSummary => ({
  number: row.number,
  digest: row.bundleDigest,
  protocolVersion: row.protocolVersion,
  provenance: {
    ...(row.repository === null ? undefined : { repository: row.repository }),
    ...(row.commit === null ? undefined : { commit: row.commit }),
    clean: row.clean
  },
  deployedByActorType: row.deployedByActorType,
  deployedByActorId: row.deployedByActorId,
  ...(row.deployBindingId === null ? undefined : { deployBindingId: row.deployBindingId }),
  ...(row.setupDigests.length === 0
    ? undefined
    : { carried: carriedOf(row.declarationsJson).map(({ name, version, setup }) => ({ name, version, setup })) }),
  deployedAt: row.deployedAt.toISOString(),
  status: row.status
})

const decodeDeclarations = (declarations: KitPlanRequest['declarations'] | JsonValue) =>
  Schema.decodeUnknownEffect(KitDeclarations)(declarations).pipe(
    Effect.mapError(error => new ApplicationError('kit_declarations_invalid', error.message))
  )

const namesKits = (declarations: KitPlanRequest['declarations']) =>
  'kits' in declarations ||
  (Predicate.isObject(declarations.agents) &&
    Object.values(declarations.agents).some(agent => Predicate.hasProperty(agent, 'kits')))

/** A build's declarations; those of the old Kit records are refused, so Kitman never reads them from a new build. */
const decodeBuild = (declarations: KitPlanRequest['declarations']) =>
  namesKits(declarations)
    ? Effect.fail(
        new ApplicationError(
          'kit_declarations_invalid',
          'A Kit no longer declares Kits, nor Agents their Kits; rebuild it with defineKit, which carries its setup and the Kits it builds on'
        )
      )
    : decodeDeclarations(declarations)

const setupDigestsOf = (declarations: KitDeclarations) => [
  ...new Set((declarations.carried ?? []).map(kit => kit.setup))
]

/** Refuses declarations whose setup archives are not stored, or not stored as the bytes their digests name. */
const requireSetupArchives = (db: Reader, declarations: KitDeclarations) =>
  Effect.gen(function* () {
    const digests = setupDigestsOf(declarations)

    if (digests.length === 0) return

    const stored = yield* db.select().from(kitBundles).where(inArray(kitBundles.digest, digests))

    for (const digest of digests) {
      const row = stored.find(candidate => candidate.digest === digest)

      if (row === undefined)
        return yield* new ApplicationError('kit_setup_missing', `Upload setup archive ${digest} first`)

      if (digestSha256(row.bundle, 'hex') !== digest)
        return yield* new ApplicationError(
          'kit_setup_digest_mismatch',
          `The stored setup archive ${digest} does not hash to its digest`
        )
    }
  })

const decodeSetupArchive = Schema.decodeUnknownOption(Schema.fromJsonString(SetupArchive))

/** The Kit that gives each skill, plugin and MCP server name, and Loop and Agent with `records`, the first Kit winning. */
const kitNameOwners = (
  carried: readonly CarriedKit[],
  archives: ReadonlyMap<string, SetupArchive>,
  records: boolean
) => {
  const owners = new Map<string, { readonly what: string; readonly name: string; readonly kit: string }>()

  for (const kit of carried) {
    const setup = archives.get(kit.setup)?.setup

    const named = [
      ...(records ? kit.loops.map(name => ({ what: 'Loop', name })) : []),
      ...(records ? kit.agents.map(name => ({ what: 'Agent', name })) : []),
      ...(setup?.skills ?? []).map(entry => ({ what: 'skill', name: entry.name })),
      ...(setup?.plugins ?? []).map(entry => ({ what: 'plugin', name: entry.name })),
      ...(setup?.mcpServers ?? []).map(entry => ({ what: 'MCP server', name: entry.name }))
    ]

    for (const entry of named)
      if (!owners.has(`${entry.what} ${entry.name}`))
        owners.set(`${entry.what} ${entry.name}`, { ...entry, kit: kit.name })
  }

  return owners
}

/**
 * Refuses Kits that give a name another Kit of the Owner gives to a different Kit, among deployed Kits, or among
 * installed ones, whose Loops and Agents count too.
 */
const requireDistinctKitNames = (
  db: Reader,
  input: KitScopeRef & { readonly name: string },
  declarations: KitDeclarations,
  installed: boolean
) =>
  Effect.gen(function* () {
    const next = declarations.carried ?? []

    if (next.length === 0) return

    const others = (yield* db
      .select({ carried: sql<JsonValue | null>`${kitVersions.declarationsJson} -> 'carried'` })
      .from(kits)
      .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
      .where(and(ownedBy(input), ne(kits.name, input.name), eq(kits.source, installed ? 'npm' : 'deploy')))).map(row =>
      Option.getOrElse(decodeCarried(row.carried), () => [])
    )

    const digests = [...new Set([...next, ...others.flat()].map(kit => kit.setup))]
    const stored = yield* db.select().from(kitBundles).where(inArray(kitBundles.digest, digests))

    const archives = new Map(
      stored.flatMap(row =>
        Option.match(decodeSetupArchive(new TextDecoder().decode(row.bundle)), {
          onNone: () => [],
          onSome: archive => [[row.digest, archive] as const]
        })
      )
    )

    const owners = kitNameOwners(next, archives, installed)

    for (const other of others)
      for (const [key, theirs] of kitNameOwners(other, archives, installed)) {
        const mine = owners.get(key)

        if (mine === undefined || mine.kit === theirs.kit) continue

        const clash = `Kits ${theirs.kit} and ${mine.kit} both give this ${ownerName(input)} the ${mine.what} ${mine.name}`

        return yield* new ApplicationError(
          'kit_name_clash',
          installed
            ? `${clash}; remove one, or extend both, in the order you want them to win, in a Kit you deploy`
            : `${clash}; extend one Kit from the other, or both from one Kit, in the order you want them to win`
        )
      }
  })

const requireTeam = (db: Reader, scope: KitScopeRef) =>
  Effect.gen(function* () {
    if (scope.teamId === undefined) return

    const [team] = yield* db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, scope.teamId), eq(teams.organizationId, scope.workspaceId)))

    if (team === undefined) return yield* new ApplicationNotFoundError('Team not found')
  })

const findKit = (db: Reader, scope: KitScopeRef & { readonly name: string }, lock = false) => {
  const query = db
    .select()
    .from(kits)
    .where(and(ownedBy(scope), eq(kits.name, scope.name)))

  return Effect.map(lock ? query.for('update') : query, ([row]) => row)
}

const currentVersion = (db: Reader, kitId: string) =>
  Effect.map(
    db
      .select()
      .from(kitVersions)
      .where(and(eq(kitVersions.kitId, kitId), sql`${kitVersions.status} = 'current'`)),
    ([row]) => row
  )

/** The kinds a Team Kit may declare as well as a Workspace Kit. */
const declaredEverywhere = new Set(['loops', 'agents', 'schedules', 'carried', 'steps'])

const mutable = (changes: KitChanges) => ({
  created: [...changes.created],
  changed: [...changes.changed],
  removed: [...changes.removed]
})

const recordChanges = (changes: KitRecordChanges) => ({
  ...mutable(changes),
  adopted: changes.adopted.map(adoption => ({ ...adoption }))
})

const requireServed = (protocolVersion: number) =>
  servedProtocolVersions.includes(protocolVersion)
    ? Effect.void
    : Effect.fail(
        new ApplicationError(
          'kit_protocol_unsupported',
          `The bundle was built for Runner RPC protocol ${protocolVersion}, and this Kitman serves ${servedProtocolVersions.join(', ')}. Build it with a @kitman-sh/sdk that matches this Kitman.`
        )
      )

/** The Agents other Kits of the Workspace name: their Loops' Agents, and the Agents theirs extend. */
const agentReferences = (db: Reader, workspaceId: string, kitId: string | undefined) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ name: kits.name, declarations: kitVersions.declarationsJson })
      .from(kits)
      .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
      .where(and(eq(kits.workspaceId, workspaceId), kitId === undefined ? undefined : ne(kits.id, kitId)))

    return rows.flatMap(row => {
      const declarations = RuntimeType.isJsonObject(row.declarations) ? row.declarations : {}
      const loops = Array.isArray(declarations.loops) ? declarations.loops.filter(RuntimeType.isJsonObject) : []
      const agents = RuntimeType.isJsonObject(declarations.agents) ? declarations.agents : {}

      return [
        ...loops.flatMap(loop =>
          Object.values(RuntimeType.isJsonObject(loop.agents) ? loop.agents : {})
            .filter(RuntimeType.isString)
            .map(agent => ({ record: `Loop "${RuntimeType.isString(loop.id) ? loop.id : '?'}" of ${row.name}`, agent }))
        ),
        ...Object.entries(agents).flatMap(([id, agent]) =>
          RuntimeType.isJsonObject(agent) && RuntimeType.isString(agent.extends)
            ? [{ record: `Agent "${id}" of ${row.name}`, agent: agent.extends }]
            : []
        )
      ]
    })
  })

/** Serializes the transactions that claim Loop and Agent ids on one Owner, so each plans against the others' claims. */
const lockClaims = (tx: Transaction, scope: Partial<KitScopeRef>) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`kit_claims:${scope.workspaceId ?? ''}:${scope.teamId ?? ''}`}, 0))`
  )

/** The carried Kit that declares each Loop and Agent, by `kind:id`, the first to list it. */
const kitClaims = (declarations: KitDeclarations) => {
  const claims = new Map<string, string>()

  for (const kit of declarations.carried ?? [])
    for (const key of [...kit.loops.map(id => `loop:${id}`), ...kit.agents.map(id => `agent:${id}`)])
      if (!claims.has(key)) claims.set(key, kit.name)

  return claims
}

/**
 * Plans against the Kit's current version and the other deployed, or installed, Kits in its layer; an id another
 * Kit claims from the same carried Kit is shared, not taken.
 */
const planIn = (
  db: Reader,
  input: KitPlanRequest & KitScopeRef & { readonly npm?: NpmSource | undefined },
  lock = false,
  installed = false
) =>
  Effect.gen(function* () {
    yield* requireServed(input.protocolVersion)

    const next = yield* decodeBuild(input.declarations)
    yield* requireServedHostSteps(
      input.npm === undefined ? input.name : `${input.npm.name}@${input.npm.version}`,
      input.declarations
    )
    yield* requireTeam(db, input)

    const existing = yield* findKit(db, input, lock)
    const current = existing === undefined ? undefined : yield* currentVersion(db, existing.id)

    // A version stored under names since renamed no longer decodes; planning against an empty one keeps it from blocking the move without making it a first deploy.
    const previous: KitDeclarations | undefined =
      current === undefined
        ? undefined
        : yield* decodeDeclarations(current.declarationsJson).pipe(
            Effect.orElseSucceed((): KitDeclarations => ({ loops: [], agents: {} }))
          )

    const claimed = yield* db
      .select({
        name: kits.name,
        kind: kitResources.kind,
        resourceId: kitResources.resourceId,
        kit: kitResources.kit
      })
      .from(kitResources)
      .innerJoin(kits, eq(kits.id, kitResources.kitId))
      .where(
        and(
          inLayer(kitResources, input),
          eq(kitResources.installed, installed),
          existing === undefined ? undefined : ne(kitResources.kitId, existing.id)
        )
      )

    const shared = kitClaims(next)
    const contested = claimed.filter(row => row.kit === '' || shared.get(`${row.kind}:${row.resourceId}`) !== row.kit)

    const others = [...new Set(contested.map(row => row.name))].map(name => ({
      name,
      loops: contested.filter(row => row.name === name && row.kind === 'loop').map(row => row.resourceId),
      agents: contested.filter(row => row.name === name && row.kind === 'agent').map(row => row.resourceId)
    }))

    const beneath = yield* db
      .select({ kind: kitResources.kind, resourceId: kitResources.resourceId })
      .from(kitResources)
      .where(
        input.teamId === undefined
          ? isNull(kitResources.workspaceId)
          : or(
              isNull(kitResources.workspaceId),
              and(eq(kitResources.workspaceId, input.workspaceId), isNull(kitResources.teamId))
            )
      )

    const scope = yield* planScope(db, input)
    const schedules = yield* scheduleSnapshot(db, input, existing?.id)

    const plan = planKitDeploy({
      scope,
      ...(previous === undefined ? undefined : { current: previous }),
      next,
      otherDeclarations: Object.keys(input.declarations).filter(kind => !declaredEverywhere.has(kind)),
      others,
      elsewhere: {
        loops: beneath.filter(row => row.kind === 'loop').map(row => row.resourceId),
        agents: beneath.filter(row => row.kind === 'agent').map(row => row.resourceId)
      },
      schedules,
      outside: [...schedules.outside, ...(yield* agentReferences(db, input.workspaceId, existing?.id))]
    })

    return {
      existing,
      current,
      next,
      scope,
      owned: schedules.owned,
      adopted: plan.schedules.adopted,
      plan: {
        name: input.name,
        layer: input.teamId === undefined ? 'workspace' : 'team',
        currentVersion: current?.number ?? null,
        ...(current?.commit === null || current === undefined ? undefined : { currentCommit: current.commit }),
        loops: mutable(plan.loops),
        agents: mutable(plan.agents),
        schedules: recordChanges(plan.schedules),
        drift: plan.drift.map(drift => ({ ...drift })),
        conflicts: [...plan.conflicts],
        warnings: plan.warnings.map(warning => ({ ...warning })),
        secretsWithoutValue: yield* secretsWithoutValue(
          db,
          {
            workspaceId: input.workspaceId,
            teamId: input.teamId,
            layer: input.teamId === undefined ? 'workspace' : 'team'
          },
          [...new Set(next.loops.flatMap(loop => loop.secrets ?? []))].sort()
        )
      } satisfies KitPlanResult
    }
  })

const audit = (
  tx: Transaction,
  workspaceId: string,
  row: typeof kits.$inferSelect,
  actor: KitActor,
  action: 'kit.deployed' | 'kit.installed' | 'kit.removed',
  metadata: Readonly<Record<string, string | number>>
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action,
    entityType: 'kit',
    entityId: row.id,
    metadataJson: { name: row.name, layer: row.layer, ...metadata }
  })

/** Supersedes the Kit's current version with one of `input.digest`, and moves its claim on Loop and Agent ids. */
const switchVersion = (
  tx: Transaction,
  row: typeof kits.$inferSelect,
  current: typeof kitVersions.$inferSelect | undefined,
  input: {
    readonly digest: string
    readonly declarations: KitPlanRequest['declarations']
    readonly next: KitDeclarations
    readonly protocolVersion: number
    readonly provenance: KitProvenance
    readonly deployedBy: { readonly type: ActorType; readonly id: string; readonly forUserId: string | null }
    readonly deployBindingId: string | null
    readonly npm?: NpmSource | undefined
  }
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    if (current !== undefined)
      yield* tx.update(kitVersions).set({ status: 'superseded' }).where(eq(kitVersions.id, current.id))

    const [version] = yield* tx
      .insert(kitVersions)
      .values({
        id: createId(),
        kitId: row.id,
        number: (current?.number ?? 0) + 1,
        bundleDigest: input.digest,
        // SAFETY: the declarations were decoded from JSON, at the API boundary or out of the build.
        declarationsJson: input.declarations as JsonValue,
        setupDigests: setupDigestsOf(input.next),
        protocolVersion: input.protocolVersion,
        repository: input.provenance.repository ?? null,
        commit: input.provenance.commit ?? null,
        clean: input.provenance.clean,
        npmName: input.npm?.name ?? null,
        npmVersion: input.npm?.version ?? null,
        npmIntegrity: input.npm?.integrity ?? null,
        npmChannel: input.npm?.channel ?? null,
        deployedByActorType: input.deployedBy.type,
        deployedByActorId: input.deployedBy.id,
        deployedForUserId: input.deployedBy.forUserId,
        deployBindingId: input.deployBindingId,
        deployedAt: now,
        status: 'current'
      })
      .returning()

    if (version === undefined) return yield* new ApplicationError('kit_deploy_failed', 'The version was not stored')

    yield* tx.delete(kitResources).where(eq(kitResources.kitId, row.id))

    const claims = kitClaims(input.next)

    // A personal install claims nothing: only sync reads it.
    const resources = (
      row.layer === 'personal'
        ? []
        : [
            ...input.next.loops.map(loop => ({ kind: 'loop' as const, resourceId: loop.id })),
            ...Object.keys(input.next.agents).map(agent => ({ kind: 'agent' as const, resourceId: agent }))
          ]
    ).map(resource => ({
      ...resource,
      kit: claims.get(`${resource.kind}:${resource.resourceId}`) ?? '',
      kitId: row.id,
      workspaceId: row.workspaceId,
      teamId: row.teamId,
      installed: row.source === 'npm'
    }))

    if (resources.length > 0) yield* tx.insert(kitResources).values(resources)
    yield* tx
      .update(kitBundles)
      .set({ referencedAt: now })
      .where(
        inArray(kitBundles.digest, [
          input.digest,
          ...setupDigestsOf(input.next),
          ...(current === undefined ? [] : [current.bundleDigest, ...current.setupDigests])
        ])
      )

    if (row.layer !== 'personal') {
      yield* replaceKitDocSectionsIn(tx, {
        kit: row,
        version,
        declarations: input.next,
        now
      })
    }

    return version
  })

/** Who may change the scope's Kits: anyone for a Team or themselves, an owner or admin for the Workspace. */
const requireDeployer = (scope: KitScopeRef, actor: KitActor) => {
  if (scope.userId !== undefined)
    return scope.userId === actor.userId
      ? Effect.void
      : Effect.fail(new ApplicationError('forbidden', 'Only that person changes their own Kits'))

  return scope.teamId === undefined && actor.workspaceRole !== 'owner' && actor.workspaceRole !== 'admin'
    ? Effect.fail(new ApplicationError('forbidden', "Only a Workspace owner or admin changes the Workspace's Kits"))
    : Effect.void
}

/** The kinds an installed Kit may declare; the rest configure an Owner, which only its deployed Kit does. */
const installable = new Set(['loops', 'agents', 'carried', 'steps'])

const requireInstallable = (declarations: KitPlanRequest['declarations'], npm: NpmSource) => {
  const declared = Object.keys(declarations).filter(kind => !installable.has(kind))

  return declared.length === 0
    ? Effect.void
    : Effect.fail(
        new ApplicationError(
          'kit_install_refused',
          `${npm.name}@${npm.version} declares ${declared.join(', ')}. Only the Kit you deploy may declare these: extend ${npm.name} from it instead`
        )
      )
}

/** Refuses a deploy over an installed Kit's name, or an install over a deployed one's, naming where it came from. */
const requireOneSource = (
  existing: typeof kits.$inferSelect | undefined,
  current: typeof kitVersions.$inferSelect | undefined,
  scope: KitScopeRef & { readonly name: string },
  installed: boolean
) => {
  if (existing === undefined || (existing.source === 'npm') === installed) return Effect.void

  return Effect.fail(
    installed
      ? new ApplicationError(
          'kit_deployed_here',
          `${scope.name} is deployed to this ${ownerName(scope)} from ${current?.repository ?? 'a repository'}; change it there, or remove it before installing it from npm`
        )
      : new ApplicationError(
          'kit_installed_here',
          `${scope.name} is installed on this ${ownerName(scope)} from npm; run kitman kit remove ${scope.name} before deploying a Kit of that name`
        )
  )
}

type ExpectedInstall = {
  readonly id: string
  readonly pinnedVersion?: string | null
  readonly current?: { readonly id: string | null; readonly actsFor: string | null }
}

/**
 * Plans and applies a version in one transaction: a deploy, against the version it was planned from, or, given its npm
 * source, an install over whatever version is current.
 */
const applyIn = (
  tx: Transaction,
  input: KitDeployRequest &
    KitScopeRef & {
      readonly actor: KitActor
      readonly npm?: NpmSource | undefined
      readonly pinnedVersion?: string | null | undefined
      /** The install row the version was fetched for, with its pin and current version where those must not have changed. */
      readonly expectedInstall?: ExpectedInstall | undefined
    }
) =>
  Effect.gen(function* () {
    const installed = input.npm !== undefined
    const deployedFor = input.actor.userId

    if (deployedFor === undefined && input.expectedInstall === undefined)
      return yield* new ApplicationError(
        'forbidden',
        "A Kit is deployed by a person or their delegated agent; its Loops' automatic starts act for that person"
      )

    if (input.npm !== undefined) yield* requireInstallable(input.declarations, input.npm)
    yield* lockClaims(tx, input)

    const { existing, current, next, scope, owned, adopted, plan } =
      input.userId === undefined ? yield* planIn(tx, input, true, installed) : yield* personalPlan(tx, input)

    const expected = input.expectedInstall

    if (
      expected !== undefined &&
      (existing?.id !== expected.id ||
        (expected.pinnedVersion !== undefined && existing.pinnedVersion !== expected.pinnedVersion) ||
        (expected.current !== undefined &&
          ((current?.id ?? null) !== expected.current.id ||
            (current?.deployedForUserId ?? null) !== expected.current.actsFor)))
    )
      return yield* new ApplicationError(
        'install_superseded',
        `${input.name} was removed, pinned or added again while its new version was fetched`
      )

    yield* requireOneSource(existing, current, input, installed)

    if (!installed && plan.currentVersion !== input.expectedVersion)
      return yield* new ApplicationError(
        'kit_deploy_overtaken',
        `Another deploy changed ${input.name} since this one was planned (it is at version ${plan.currentVersion ?? 'none'}); run kitman deploy again.`
      )

    const [bundle] = yield* tx
      .select({ digest: kitBundles.digest })
      .from(kitBundles)
      .where(eq(kitBundles.digest, input.digest))

    if (bundle === undefined)
      return yield* new ApplicationError('kit_bundle_missing', `Upload bundle ${input.digest} first`)
    yield* requireSetupArchives(tx, next)
    yield* requireDistinctKitNames(tx, input, next, installed)

    if (plan.conflicts.length > 0)
      return yield* new ApplicationError(
        'kit_plan_conflicts',
        `The plan for ${input.name} has conflicts; run kitman deploy --plan to see them.`
      )

    const now = yield* currentDate

    const install = installed ? { lastCheckedAt: now, problem: null, pinnedVersion: input.pinnedVersion ?? null } : {}

    const row =
      existing === undefined
        ? (yield* tx
            .insert(kits)
            .values({
              id: createId(),
              workspaceId: input.workspaceId,
              teamId: input.teamId ?? null,
              userId: input.userId ?? null,
              name: input.name,
              layer: layerOf(input),
              source: installed ? 'npm' : 'deploy',
              ...install,
              createdAt: now
            })
            .returning())[0]
        : installed
          ? (yield* tx.update(kits).set(install).where(eq(kits.id, existing.id)).returning())[0]
          : existing

    if (row === undefined) return yield* new ApplicationError('kit_deploy_failed', 'The Kit was not stored')

    const version = yield* switchVersion(tx, row, current, {
      ...input,
      next,
      deployedBy: { type: input.actor.actorType, id: input.actor.actorId, forUserId: deployedFor ?? null },
      deployBindingId: input.actor.deployBindingId ?? null
    })

    if (row.layer !== 'personal')
      yield* applySchedules(tx, {
        kitId: row.id,
        workspaceId: input.workspaceId,
        scope,
        next,
        owned,
        adopted,
        removed: plan.schedules.removed,
        actor: { actorType: input.actor.actorType, actorId: input.actor.actorId }
      })

    yield* audit(tx, input.workspaceId, row, input.actor, installed ? 'kit.installed' : 'kit.deployed', {
      version: version.number,
      digest: input.digest,
      ...(input.npm === undefined ? undefined : { npm: `${input.npm.name}@${input.npm.version}` })
    })

    if (row.layer !== 'personal')
      yield* checkAgentRulesAfterKitChange(tx, {
        workspaceId: input.workspaceId,
        ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
        now
      })

    return versionSummary(version)
  })

/** A personal install's plan: it claims no Loops or Agents and declares nothing else, so only its current version counts. */
const personalPlan = (db: Reader, input: KitPlanRequest & KitScopeRef) =>
  Effect.gen(function* () {
    yield* requireServed(input.protocolVersion)

    const next = yield* decodeBuild(input.declarations)
    const existing = yield* findKit(db, input, true)
    const current = existing === undefined ? undefined : yield* currentVersion(db, existing.id)

    return {
      existing,
      current,
      next,
      scope: { layer: 'workspace', teams: new Map() } as const,
      owned: [],
      adopted: [],
      plan: { currentVersion: current?.number ?? null, conflicts: [], schedules: { removed: [] } }
    }
  })

const scopeOf = (row: typeof kits.$inferSelect): KitScopeRef => ({
  workspaceId: row.workspaceId ?? '',
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.userId === null ? undefined : { userId: row.userId })
})

type KitInstallVersion = Pick<typeof kitVersions.$inferSelect, 'id' | 'npmVersion' | 'npmChannel' | 'deployedForUserId'>

const kitInstallVersionColumns = {
  id: kitVersions.id,
  npmVersion: kitVersions.npmVersion,
  npmChannel: kitVersions.npmChannel,
  deployedForUserId: kitVersions.deployedForUserId
} as const

const installSummary = (row: typeof kits.$inferSelect, version: KitInstallVersion | undefined): KitInstall => {
  const actsFor = version === undefined ? row.carriedForUserId : version.deployedForUserId

  return {
    name: row.name,
    owner: row.layer,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(version?.npmVersion === null || version === undefined ? undefined : { version: version.npmVersion }),
    ...(row.pinnedVersion === null ? undefined : { pinnedVersion: row.pinnedVersion }),
    ...(row.lastCheckedAt === null ? undefined : { lastCheckedAt: row.lastCheckedAt.toISOString() }),
    ...(row.problem === null ? undefined : { problem: row.problem }),
    ...(actsFor === null ? undefined : { actsFor })
  }
}

const fromNpm = (error: NpmRegistryError) =>
  new ApplicationError(error.kind === 'unreachable' ? 'npm_unreachable' : 'kit_install_refused', error.message)

const requireServedKit = (kit: Pick<PublishedKit, 'name' | 'version' | 'protocolVersion'>) =>
  servedProtocolVersions.includes(kit.protocolVersion)
    ? Effect.void
    : Effect.fail(
        new ApplicationError(
          'kit_install_refused',
          `${kit.name}@${kit.version} was built for Runner protocol ${kit.protocolVersion}, which this Kitman no longer serves. Rebuild with kitman ≥ the release that builds protocol ${Math.min(...servedProtocolVersions.filter(version => version > kit.protocolVersion), RunnerRpcProtocolVersion)}, and publish again`
        )
      )

const uploadBundleIn = (db: Transaction, input: { readonly digest: string; readonly bundle: Uint8Array }) =>
  Effect.gen(function* () {
    if (digestSha256(input.bundle, 'hex') !== input.digest)
      return yield* new ApplicationError('bundle_digest_mismatch', 'The bundle does not hash to its digest')

    const now = yield* currentDate

    yield* db
      .insert(kitBundles)
      .values({ digest: input.digest, bundle: Buffer.from(input.bundle), uploadedAt: now, referencedAt: now })
      .onConflictDoUpdate({ target: kitBundles.digest, set: { referencedAt: now } })
  })

/** The release channel the Workspace's unpinned npm Kits follow. */
const releaseChannelIn = (db: Reader, workspaceId: string) =>
  db
    .select({ metadata: organizations.metadata })
    .from(organizations)
    .where(eq(organizations.id, workspaceId))
    .limit(1)
    .pipe(Effect.map(([row]) => workspaceReleaseChannel(row?.metadata)))

type Followed = { readonly version: string; readonly channel: ReleaseChannel }

/** An install as the worker read it before asking npm. */
type ReadInstall = { readonly row: typeof kits.$inferSelect; readonly current: KitInstallVersion | undefined }

/** The unpinned installs of one Kit on one release channel. */
type ReleaseGroup = {
  readonly name: string
  readonly channel: ReleaseChannel
  readonly installs: ReadInstall[]
}

/** Whether an unpinned install on `current` moves to the version its channel's tag names. */
const movesTo = (current: KitInstallVersion | undefined, followed: Followed) =>
  followed.version !== current?.npmVersion &&
  // Back on `stable`, only a version `next` brought waits for a newer one; else `latest` is followed even down.
  !(
    followed.channel === 'stable' &&
    current?.npmChannel === 'next' &&
    current.npmVersion !== null &&
    !newerKitmanVersion(followed.version, current.npmVersion)
  )

/** The install still has the pin and current version it was read with. */
const unchangedSince = (db: Reader, { row, current }: ReadInstall) => {
  const currentNow = (id?: string) =>
    db
      .select({ id: kitVersions.id })
      .from(kitVersions)
      .where(
        and(
          eq(kitVersions.kitId, kits.id),
          sql`${kitVersions.status} = 'current'`,
          id === undefined ? undefined : eq(kitVersions.id, id)
        )
      )

  return and(
    eq(kits.id, row.id),
    row.pinnedVersion === null ? isNull(kits.pinnedVersion) : eq(kits.pinnedVersion, row.pinnedVersion),
    current === undefined ? notExists(currentNow()) : exists(currentNow(current.id))
  )
}

const lookupTimeout = '30 seconds'

const installTimeout = '2 minutes'

/** The version an unpinned install in the Workspace follows: npm's `latest`, or on `next` the newer of `next` and it. */
const followedVersionIn = (db: Reader, name: string, workspaceId: string) =>
  Effect.gen(function* () {
    const registry = yield* NpmRegistry
    const channel = yield* releaseChannelIn(db, workspaceId)
    const version = yield* registry.latest(name, channel).pipe(Effect.mapError(fromNpm))

    return { version, channel }
  })

/**
 * Version `wanted` (npm's latest for `latest`, without one the version the Workspace's channel follows) of Kit `name`
 * as the store holds it; npm's is fetched only when it holds none, and held from then on.
 */
const heldKitIn = (db: Transaction, name: string, wanted: string | undefined, workspaceId: string) =>
  Effect.gen(function* () {
    const registry = yield* NpmRegistry

    const { version, channel: followedOn } =
      wanted === undefined
        ? yield* followedVersionIn(db, name, workspaceId)
        : {
            version: wanted === 'latest' ? yield* registry.latest(name).pipe(Effect.mapError(fromNpm)) : wanted,
            channel: undefined
          }

    const [held] = yield* db
      .select()
      .from(npmKitVersions)
      .where(and(eq(npmKitVersions.name, name), eq(npmKitVersions.version, version)))
      .limit(1)

    if (held !== undefined)
      return {
        name,
        version: held.version,
        integrity: held.integrity,
        digest: held.bundleDigest,
        declarations: held.declarationsJson,
        protocolVersion: held.protocolVersion,
        followedOn
      }

    const kit = yield* registry.kit(name, version).pipe(Effect.mapError(fromNpm))

    yield* requireServedKit(kit)
    yield* uploadBundleIn(db, kit)
    yield* Effect.forEach(kit.setupArchives, ({ digest, archive }) => uploadBundleIn(db, { digest, bundle: archive }), {
      discard: true
    })
    yield* db
      .insert(npmKitVersions)
      .values({
        name,
        version: kit.version,
        integrity: kit.integrity,
        bundleDigest: kit.digest,
        // SAFETY: JSON the registry parsed from the tarball.
        declarationsJson: kit.declarations as JsonValue,
        setupDigests: kit.setupArchives.map(archive => archive.digest),
        protocolVersion: kit.protocolVersion,
        storedAt: yield* currentDate
      })
      .onConflictDoNothing()

    return { ...kit, followedOn }
  })

/** The person's own installs and each of their Teams' chains, in name order. */
const personScopes = (db: Reader, person: KitChainPerson) =>
  db
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teams.organizationId, person.workspaceId), eq(teamMembers.userId, person.userId)))
    .orderBy(teams.name, teams.id)
    .pipe(
      Effect.map((rows): readonly KitChainScope[] => [
        person,
        ...rows.map(({ teamId }) => ({ workspaceId: person.workspaceId, teamId }))
      ])
    )

/** Nearest first: the person's own Kits, each Team's in name order, then the Workspace's. */
const chainKits = (db: Reader, scopes: readonly KitChainScope[]) =>
  Effect.gen(function* () {
    const pins = yield* Effect.forEach(scopes, scope => kitPins(db, scope))
    const own = pins[0] ?? []

    const ordered = [
      ...own.filter(pin => pin.layer === 'personal'),
      ...pins.slice(1).flatMap(teamPins => teamPins.filter(pin => pin.layer === 'team')),
      ...own.filter(pin => pin.layer !== 'personal')
    ]

    const seen = new Set<string>()

    return ordered.flatMap(({ name, version, setupDigest }) => {
      if (seen.has(name)) return []
      seen.add(name)

      return [{ name, version, setupDigest }]
    })
  })

/**
 * Gives each install in the Owner chain that has no version yet, as carried over from the old Kit model, its pinned
 * version, else the one this release holds, else the one its Workspace's release channel follows. One that fails is
 * left out, its problem recorded. With `npm: false`, as a Run's start uses, one whose version Kitman does not hold is
 * left for the worker.
 */
export const resolveCarriedInstalls = (
  tx: Transaction,
  scope: KitChainScope,
  options: { readonly npm: boolean } = { npm: true }
) =>
  Effect.gen(function* () {
    const unresolved = yield* tx
      .select({ row: kits, held: shippedKits.version })
      .from(kits)
      .leftJoin(shippedKits, eq(shippedKits.name, kits.name))
      .where(
        and(
          chainInstalls(scope),
          notExists(
            tx
              .select({ id: kitVersions.id })
              .from(kitVersions)
              .where(and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
          )
        )
      )

    const resolvable = options.npm
      ? unresolved
      : yield* Effect.filter(unresolved, ({ row, held }) =>
          Effect.gen(function* () {
            const wanted = row.pinnedVersion ?? held

            if (wanted === null) return false

            const stored = yield* tx
              .select({ version: npmKitVersions.version })
              .from(npmKitVersions)
              .where(and(eq(npmKitVersions.name, row.name), eq(npmKitVersions.version, wanted)))
              .limit(1)

            return stored.length > 0
          })
        )

    yield* Effect.forEach(
      resolvable,
      ({ row, held }) =>
        tx
          .transaction(savepoint =>
            Effect.gen(function* () {
              const kit = yield* heldKitIn(
                savepoint,
                row.name,
                row.pinnedVersion ?? held ?? undefined,
                scope.workspaceId
              )

              yield* requireServedKit(kit)
              yield* applyIn(savepoint, {
                workspaceId: scope.workspaceId,
                ...(row.teamId === null ? undefined : { teamId: row.teamId }),
                ...(row.userId === null ? undefined : { userId: row.userId }),
                name: row.name,
                actor: {
                  actorType: 'agent',
                  actorId: 'kitman',
                  ...(row.carriedForUserId === null ? undefined : { userId: row.carriedForUserId })
                },
                pinnedVersion: row.pinnedVersion === null ? null : kit.version,
                digest: kit.digest,
                // SAFETY: decoded as KitDeclarations by the plan before anything reads it.
                declarations: kit.declarations as KitPlanRequest['declarations'],
                protocolVersion: kit.protocolVersion,
                provenance: { clean: true },
                expectedVersion: null,
                npm: { name: kit.name, version: kit.version, integrity: kit.integrity, channel: kit.followedOn },
                expectedInstall: {
                  id: row.id,
                  pinnedVersion: row.pinnedVersion,
                  current: { id: null, actsFor: null }
                }
              })
            })
          )
          .pipe(
            // ponytail: npm is fetched inside the admitting transaction, once per carried install it does not hold.
            Effect.timeout('30 seconds'),
            Effect.catch(error =>
              Effect.gen(function* () {
                yield* tx
                  .update(kits)
                  .set({ problem: error.message, lastCheckedAt: yield* currentDate })
                  .where(eq(kits.id, row.id))
              })
            )
          ),
      { discard: true }
    )
  })

export const KitStoreLive = Layer.effect(
  KitStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const summaries = (rows: readonly (typeof kits.$inferSelect)[]) =>
      Effect.gen(function* () {
        const ids = rows.map(row => row.id)

        const [versions, resources] =
          ids.length === 0
            ? [[], []]
            : yield* Effect.all(
                [
                  db
                    .select()
                    .from(kitVersions)
                    .where(and(inArray(kitVersions.kitId, ids), sql`${kitVersions.status} = 'current'`)),
                  db.select().from(kitResources).where(inArray(kitResources.kitId, ids))
                ],
                { concurrency: 'unbounded' }
              )

        return rows.flatMap((row): KitSummary[] => {
          const current = versions.find(version => version.kitId === row.id)
          const owned = resources.filter(resource => resource.kitId === row.id)

          if (row.layer === 'personal') return []

          return [
            {
              name: row.name,
              layer: row.layer,
              ...(row.teamId === null ? undefined : { teamId: row.teamId }),
              ...(current === undefined ? undefined : { current: versionSummary(current) }),
              loops: owned
                .filter(resource => resource.kind === 'loop')
                .map(resource => resource.resourceId)
                .sort(),
              agents: owned
                .filter(resource => resource.kind === 'agent')
                .map(resource => resource.resourceId)
                .sort()
            }
          ]
        })
      })

    const uploadBundle = (input: { readonly digest: string; readonly bundle: Uint8Array }) => uploadBundleIn(db, input)

    const heldKit = (name: string, wanted: string | undefined, workspaceId: string) =>
      heldKitIn(db, name, wanted, workspaceId)

    const requireInstalled = (scope: KitScopeRef & { readonly name: string }) =>
      findKit(db, scope).pipe(
        Effect.filterOrFail(
          (row): row is typeof kits.$inferSelect => row?.source === 'npm',
          () => new ApplicationNotFoundError(`${scope.name} is not installed here`)
        )
      )

    /**
     * Fetches, stores and installs version `wanted` of Kit `name`, without one the version its Workspace's channel
     * follows, through the deploy transaction; a pin holds the exact version `wanted` resolved to.
     */
    const installVersion = (
      input: KitScopeRef & {
        readonly name: string
        readonly wanted: string | undefined
        readonly pinnedVersion: string | null
        readonly followedOn?: ReleaseChannel | undefined
        readonly actor: KitActor
        readonly expectedInstall?: ExpectedInstall
      }
    ) =>
      Effect.gen(function* () {
        const kit = yield* heldKit(input.name, input.wanted, input.workspaceId)

        yield* requireServedKit(kit)

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            if (input.followedOn !== undefined && (yield* releaseChannelIn(tx, input.workspaceId)) !== input.followedOn)
              return yield* new ApplicationError(
                'install_superseded',
                `${input.name}'s Workspace changed its release channel while its new version was fetched`
              )

            yield* applyIn(tx, {
              workspaceId: input.workspaceId,
              ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
              ...(input.userId === undefined ? undefined : { userId: input.userId }),
              name: input.name,
              actor: input.actor,
              pinnedVersion: input.pinnedVersion === null ? null : kit.version,
              digest: kit.digest,
              // SAFETY: decoded as KitDeclarations by the plan before anything reads it.
              declarations: kit.declarations as KitPlanRequest['declarations'],
              protocolVersion: kit.protocolVersion,
              provenance: { clean: true },
              expectedVersion: null,
              npm: {
                name: kit.name,
                version: kit.version,
                integrity: kit.integrity,
                channel: input.followedOn ?? kit.followedOn
              },
              expectedInstall: input.expectedInstall
            })
          })
        )

        const row = yield* requireInstalled(input)

        return installSummary(row, yield* currentVersion(db, row.id))
      })

    const superseded = Symbol('superseded')

    /** Records a check's outcome, unless the install or, given the channel it followed, its Workspace's channel changed. */
    const recordChecked = (install: ReadInstall, problem: string | null, channel?: ReleaseChannel) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          if (channel !== undefined && (yield* releaseChannelIn(tx, scopeOf(install.row).workspaceId)) !== channel)
            return undefined

          const [checked] = yield* tx
            .update(kits)
            .set({ lastCheckedAt: yield* currentDate, problem })
            .where(unchangedSince(tx, install))
            .returning()

          return checked
        })
      )

    /**
     * Moves an install to its pinned version or the version its Workspace's channel follows, `given` when the
     * worker already asked npm with the install as it read it; a failure leaves it where it is, as its problem. A
     * Remove, Pin or Add, or a channel change, since it was read wins.
     */
    const check = (
      row: typeof kits.$inferSelect,
      given?: { readonly followed: Followed; readonly current: KitInstallVersion | undefined }
    ) =>
      Effect.gen(function* () {
        const current = given === undefined ? yield* currentVersion(db, row.id) : given.current
        const actsFor = (current === undefined ? row.carriedForUserId : current.deployedForUserId) ?? undefined

        const moved = yield* Effect.gen(function* () {
          const followed =
            row.pinnedVersion === null
              ? (given?.followed ?? (yield* followedVersionIn(db, row.name, scopeOf(row).workspaceId)))
              : undefined

          const wanted = row.pinnedVersion ?? followed?.version

          if (
            wanted === undefined ||
            (followed === undefined ? wanted === current?.npmVersion : !movesTo(current, followed))
          )
            return undefined

          return yield* installVersion({
            ...scopeOf(row),
            name: row.name,
            wanted,
            pinnedVersion: row.pinnedVersion,
            followedOn: followed?.channel,
            actor: {
              actorType: 'agent',
              actorId: 'kitman',
              ...(actsFor === undefined ? undefined : { userId: actsFor })
            },
            expectedInstall: {
              id: row.id,
              pinnedVersion: row.pinnedVersion,
              current: { id: current?.id ?? null, actsFor: current?.deployedForUserId ?? null }
            }
          })
        }).pipe(
          Effect.timeoutOrElse({
            duration: installTimeout,
            orElse: () =>
              Effect.fail(
                new ApplicationError(
                  'npm_unreachable',
                  `Installing ${row.name} took over ${installTimeout}; trying again`
                )
              )
          }),
          Effect.catch(error =>
            Effect.succeed(
              error instanceof ApplicationError && error.code === 'install_superseded' ? superseded : error.message
            )
          )
        )

        if (moved === superseded) return installSummary(row, current)

        if (moved !== undefined && !Predicate.isString(moved)) return moved

        const checked = yield* recordChecked({ row, current }, moved ?? null, given?.followed.channel)

        return installSummary(checked ?? row, current)
      })

    return KitStore.of({
      uploadBundle,
      plan: input => Effect.map(planIn(db, input), planned => planned.plan),
      deploy: input =>
        Effect.andThen(
          requireDeployer(input, input.actor),
          db.transaction(tx => applyIn(tx, input))
        ),
      list: scope =>
        Effect.flatMap(
          db
            .select()
            .from(kits)
            .where(
              and(
                eq(kits.workspaceId, scope.workspaceId),
                ne(kits.layer, 'personal'),
                eq(kits.source, 'deploy'),
                scope.teamId === undefined
                  ? undefined
                  : sql`(${kits.teamId} IS NULL OR ${kits.teamId} = ${scope.teamId})`
              )
            )
            .orderBy(kits.layer, kits.name),
          summaries
        ),
      show: input =>
        Effect.gen(function* () {
          const row = yield* findKit(db, input)

          if (row === undefined) return yield* new ApplicationNotFoundError(`Kit ${input.name} not found`)

          const [[summary], versions, owned] = yield* Effect.all(
            [
              summaries([row]),
              db.select().from(kitVersions).where(eq(kitVersions.kitId, row.id)).orderBy(desc(kitVersions.number)),
              row.workspaceId === null
                ? Effect.succeed({ records: [], drift: [] })
                : ownedScheduleDrift(db, { workspaceId: row.workspaceId, teamId: row.teamId ?? undefined }, row.id)
            ],
            { concurrency: 'unbounded' }
          )

          if (summary === undefined) return yield* new ApplicationNotFoundError(`Kit ${input.name} not found`)

          return {
            ...summary,
            versions: versions.map(versionSummary),
            schedules: owned.records.map(record => ({ ...record })),
            drift: owned.drift.map(drift => ({ ...drift }))
          }
        }),
      remove: input =>
        db.transaction(tx =>
          Effect.gen(function* () {
            yield* requireDeployer(input, input.actor)

            const row = yield* findKit(tx, input, true)

            if (row === undefined) return yield* new ApplicationNotFoundError(`Kit ${input.name} not found`)

            const digests = yield* tx
              .select({ digest: kitVersions.bundleDigest, setupDigests: kitVersions.setupDigests })
              .from(kitVersions)
              .where(eq(kitVersions.kitId, row.id))

            yield* archiveOwnedSchedules(tx, row.id, { actorType: input.actor.actorType, actorId: input.actor.actorId })
            yield* tx
              .update(kitVersions)
              .set({ status: 'removed', kitId: null, workspaceId: input.workspaceId })
              .where(
                and(
                  eq(kitVersions.kitId, row.id),
                  exists(tx.select({ id: runs.id }).from(runs).where(eq(runs.kitVersionId, kitVersions.id)))
                )
              )
            yield* tx.delete(kits).where(eq(kits.id, row.id))

            if (digests.length > 0)
              yield* tx
                .update(kitBundles)
                .set({ referencedAt: yield* currentDate })
                .where(
                  inArray(
                    kitBundles.digest,
                    digests.flatMap(version => [version.digest, ...version.setupDigests])
                  )
                )
            yield* audit(tx, input.workspaceId, row, input.actor, 'kit.removed', {})

            if (row.layer !== 'personal')
              yield* checkAgentRulesAfterKitChange(tx, {
                workspaceId: input.workspaceId,
                ...(row.teamId === null ? undefined : { teamId: row.teamId })
              })
          })
        ),
      createDev: input =>
        Effect.gen(function* () {
          const author = input.actor.userId

          if (author === undefined)
            return yield* new ApplicationError(
              'forbidden',
              'A dev version is built by a person or their delegated agent'
            )

          yield* requireServed(input.protocolVersion)
          const next = yield* decodeBuild(input.declarations)
          yield* requireServedHostSteps('This dev build', input.declarations)

          const [runner] = yield* db
            .select({ id: runners.id })
            .from(runners)
            .where(
              and(
                eq(runners.workspaceId, input.workspaceId),
                eq(runners.scopeKind, 'personal'),
                eq(runners.ownerUserId, author),
                isNull(runners.role),
                eq(runners.status, 'active')
              )
            )
            .limit(1)

          if (runner === undefined)
            return yield* new ApplicationError(
              'personal_runner_missing',
              'A dev version runs only on your personal Runner, and you have none in this Workspace; start one with kitman runner start'
            )

          const [bundle] = yield* db
            .select({ digest: kitBundles.digest })
            .from(kitBundles)
            .where(eq(kitBundles.digest, input.digest))

          if (bundle === undefined)
            return yield* new ApplicationError('kit_bundle_missing', `Upload bundle ${input.digest} first`)
          yield* requireSetupArchives(db, next)

          const id = createId()

          yield* db.insert(kitVersions).values({
            id,
            workspaceId: input.workspaceId,
            number: 1,
            bundleDigest: input.digest,
            // SAFETY: TypeBox validated `declarations` as a JSON object at the API boundary.
            declarationsJson: input.declarations as JsonValue,
            setupDigests: setupDigestsOf(next),
            protocolVersion: input.protocolVersion,
            repository: input.provenance.repository ?? null,
            commit: input.provenance.commit ?? null,
            clean: input.provenance.clean,
            deployedByActorType: input.actor.actorType,
            deployedByActorId: input.actor.actorId,
            deployedForUserId: author,
            deployedAt: yield* currentDate,
            status: 'dev'
          })

          return { id, digest: input.digest, loops: next.loops.map(loop => loop.id) }
        }),
      storeShippedKits: kits =>
        Effect.gen(function* () {
          const held = yield* Effect.forEach(kits, kit =>
            Effect.gen(function* () {
              const declarations = yield* decodeDeclarations(kit.declarations)

              yield* uploadBundle(kit)
              yield* Effect.forEach(
                kit.setupArchives,
                ({ digest, archive }) => uploadBundle({ digest, bundle: archive }),
                { discard: true }
              )

              return {
                name: kit.name,
                version: kit.version,
                integrity: null,
                bundleDigest: kit.digest,
                // SAFETY: decoded as KitDeclarations just above.
                declarationsJson: kit.declarations as JsonValue,
                setupDigests: setupDigestsOf(declarations),
                protocolVersion: kit.protocolVersion,
                storedAt: yield* currentDate
              }
            })
          )

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              // A release's own build of its version replaces one an earlier build of that version left.
              for (const row of held)
                yield* tx
                  .insert(npmKitVersions)
                  .values(row)
                  .onConflictDoUpdate({ target: [npmKitVersions.name, npmKitVersions.version], set: row })

              yield* tx.delete(shippedKits)

              if (held.length > 0)
                yield* tx.insert(shippedKits).values(held.map(({ name, version }) => ({ name, version })))
            })
          )
        }),
      installDefault: input =>
        Effect.gen(function* () {
          const kits = yield* db.select().from(shippedKits).where(eq(shippedKits.name, defaultKitName))

          yield* Effect.forEach(
            kits,
            kit =>
              installVersion({
                workspaceId: input.workspaceId,
                name: kit.name,
                wanted: kit.version,
                pinnedVersion: null,
                actor: input.actor
              }).pipe(
                Effect.catch(error =>
                  Effect.logError('kit.default_install_failed').pipe(
                    Effect.annotateLogs({ workspace_id: input.workspaceId, kit: kit.name, error: error.message })
                  )
                )
              ),
            { discard: true }
          )
        }),
      install: input =>
        Effect.gen(function* () {
          yield* requireDeployer(input, input.actor)
          const existing = yield* findKit(db, input)

          if (existing === undefined || existing.source !== 'npm')
            return yield* installVersion({ ...input, wanted: undefined, pinnedVersion: null })

          const current = yield* currentVersion(db, existing.id)

          if (current === undefined) {
            const [adopted] = yield* db
              .update(kits)
              .set({ carriedForUserId: input.actor.userId ?? null })
              .where(eq(kits.id, existing.id))
              .returning()

            return yield* check(adopted ?? existing)
          }

          if (current.deployedForUserId !== input.actor.userId)
            yield* db
              .update(kitVersions)
              .set({
                deployedForUserId: input.actor.userId ?? null,
                deployedByActorType: input.actor.actorType,
                deployedByActorId: input.actor.actorId
              })
              .where(eq(kitVersions.id, current.id))

          return yield* check(existing)
        }),
      preview: input =>
        Effect.gen(function* () {
          const registry = yield* NpmRegistry
          const version = input.version ?? (yield* followedVersionIn(db, input.name, input.workspaceId)).version

          const [held] = yield* db
            .select()
            .from(npmKitVersions)
            .where(and(eq(npmKitVersions.name, input.name), eq(npmKitVersions.version, version)))
            .limit(1)

          if (held !== undefined) {
            const archives =
              held.setupDigests.length === 0
                ? []
                : yield* db.select().from(kitBundles).where(inArray(kitBundles.digest, held.setupDigests))

            return kitPreview({
              name: input.name,
              version: held.version,
              declarations: held.declarationsJson,
              setupArchives: archives.map(row => ({ digest: row.digest, archive: row.bundle }))
            })
          }

          const kit = yield* registry.kit(input.name, version).pipe(Effect.mapError(fromNpm))

          return kitPreview(kit)
        }),
      pin: input =>
        Effect.gen(function* () {
          yield* requireDeployer(input, input.actor)
          const row = yield* requireInstalled(input)
          const current = yield* currentVersion(db, row.id)

          if (current?.npmVersion !== input.version)
            return yield* installVersion({
              ...input,
              wanted: input.version,
              pinnedVersion: input.version,
              expectedInstall: { id: row.id }
            })

          const [pinned] = yield* db
            .update(kits)
            .set({ pinnedVersion: input.version })
            .where(eq(kits.id, row.id))
            .returning()

          return installSummary(pinned ?? row, current)
        }),
      unpin: input =>
        Effect.gen(function* () {
          yield* requireDeployer(input, input.actor)

          const row = yield* requireInstalled(input)

          const [unpinned] = yield* db.update(kits).set({ pinnedVersion: null }).where(eq(kits.id, row.id)).returning()

          return yield* check(unpinned ?? row)
        }),
      ownerKits: scope => ownerChainKits(db, scope).pipe(Effect.map(kits => ({ kits }))),
      installs: scope =>
        Effect.gen(function* () {
          const rows = yield* db
            .select({ row: kits, version: kitInstallVersionColumns })
            .from(kits)
            .leftJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
            .where(and(ownedBy(scope), eq(kits.source, 'npm')))
            .orderBy(kits.name)

          return rows.map(({ row, version }) => installSummary(row, version ?? undefined))
        }),
      chain: person =>
        db.transaction(tx =>
          Effect.gen(function* () {
            const scopes = yield* personScopes(tx, person)

            for (const scope of scopes) yield* resolveCarriedInstalls(tx, scope)

            const skipped = yield* tx
              .select({ name: kits.name, problem: kits.problem })
              .from(kits)
              .where(
                and(
                  or(...scopes.map(chainInstalls)),
                  notExists(
                    tx
                      .select({ id: kitVersions.id })
                      .from(kitVersions)
                      .where(and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
                  )
                )
              )
              .orderBy(kits.name)

            return {
              kits: yield* chainKits(tx, scopes),
              skipped: skipped.map(({ name, problem }) => ({ name, problem: problem ?? 'it has no version yet' }))
            }
          })
        ),
      chainSetup: person =>
        Effect.gen(function* () {
          const kits = yield* chainKits(db, yield* personScopes(db, person))

          const [stored] = kits.some(kit => kit.setupDigest === person.digest)
            ? yield* db
                .select({ bundle: kitBundles.bundle })
                .from(kitBundles)
                .where(eq(kitBundles.digest, person.digest))
                .limit(1)
            : []

          if (stored === undefined) return yield* new ApplicationNotFoundError('No Kit of yours has that setup')

          return new TextDecoder().decode(stored.bundle)
        }),
      followReleases: workspaceIds =>
        Effect.gen(function* () {
          if (workspaceIds?.length === 0) return 0

          const registry = yield* NpmRegistry
          const inWorkspaces = workspaceIds === undefined ? undefined : inArray(kits.workspaceId, workspaceIds)

          const unpinned = yield* db
            .select({ row: kits, current: kitInstallVersionColumns, metadata: organizations.metadata })
            .from(kits)
            .innerJoin(organizations, eq(organizations.id, kits.workspaceId))
            .leftJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
            .where(and(eq(kits.source, 'npm'), isNull(kits.pinnedVersion), inWorkspaces))

          // A pinned install carried from the old Kit model gets its version here, as no Run's start fetches it.
          const carriedPinned = yield* db
            .select()
            .from(kits)
            .where(
              and(
                eq(kits.source, 'npm'),
                isNotNull(kits.pinnedVersion),
                inWorkspaces,
                notExists(
                  db
                    .select({ id: kitVersions.id })
                    .from(kitVersions)
                    .where(and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
                )
              )
            )

          const groups = new Map<string, ReleaseGroup>()

          for (const { row, current, metadata } of unpinned) {
            const channel = workspaceReleaseChannel(metadata)
            const key = `${row.name} ${channel}`
            const group = groups.get(key) ?? { name: row.name, channel, installs: [] }

            group.installs.push({ row, current: current ?? undefined })
            groups.set(key, group)
          }

          const recordAll = (installs: readonly ReadInstall[], problem: string | null, channel: ReleaseChannel) =>
            Effect.forEach(installs, install => recordChecked(install, problem, channel), { discard: true })

          const failAfter = (duration: typeof lookupTimeout | typeof installTimeout, message: string) => ({
            duration,
            orElse: () => Effect.fail(new ApplicationError('npm_unreachable', message))
          })

          const moveGroup = (group: ReleaseGroup, followed: Followed) =>
            Effect.gen(function* () {
              const moving = group.installs.filter(({ current }) => movesTo(current, followed))

              yield* recordAll(
                group.installs.filter(install => !moving.includes(install)),
                null,
                group.channel
              )

              const [first] = moving

              if (first === undefined) return

              // Fetched once for the group, so a failing or slow npm costs one request, not one per install.
              const refused = yield* heldKit(group.name, followed.version, scopeOf(first.row).workspaceId).pipe(
                Effect.andThen(requireServedKit),
                Effect.timeoutOrElse(
                  failAfter(installTimeout, `Installing ${group.name} took over ${installTimeout}; trying again`)
                ),
                Effect.as(undefined),
                Effect.catch(error => Effect.succeed(error.message))
              )

              if (refused !== undefined) return yield* recordAll(moving, refused, group.channel)

              yield* Effect.forEach(moving, ({ row, current }) => check(row, { followed, current }), { discard: true })
            })

          const follow = (group: ReleaseGroup) =>
            registry.latest(group.name, group.channel).pipe(
              Effect.mapError(fromNpm),
              Effect.timeoutOrElse(
                failAfter(lookupTimeout, `npm did not answer for ${group.name} within ${lookupTimeout}; trying again`)
              ),
              Effect.matchEffect({
                onFailure: error => recordAll(group.installs, error.message, group.channel),
                onSuccess: version => moveGroup(group, { version, channel: group.channel })
              }),
              Effect.catch(error =>
                Effect.logWarning('kit.follow_failed').pipe(
                  Effect.annotateLogs({ kit: group.name, channel: group.channel, error: error.message })
                )
              )
            )

          yield* Effect.forEach(
            [
              ...[...groups.values()].map(follow),
              ...carriedPinned.map(row =>
                check(row).pipe(
                  Effect.catch(error =>
                    Effect.logWarning('kit.follow_failed').pipe(
                      Effect.annotateLogs({ kit: row.name, error: error.message })
                    )
                  )
                )
              )
            ],
            effect => effect,
            { concurrency: 'unbounded', discard: true }
          )

          return groups.size
        }),
      pruneBundles: Effect.gen(function* () {
        const before = toDate((yield* currentDate).getTime() - bundleRetentionMs)

        yield* db
          .delete(kitVersions)
          .where(
            and(
              eq(kitVersions.status, 'dev'),
              lt(kitVersions.deployedAt, before),
              notExists(db.select({ id: runs.id }).from(runs).where(eq(runs.kitVersionId, kitVersions.id)))
            )
          )

        const deleted = yield* db
          .delete(kitBundles)
          .where(
            and(
              lt(kitBundles.referencedAt, before),
              notExists(
                db
                  .select({ id: kitVersions.id })
                  .from(kitVersions)
                  .where(eq(kitVersions.bundleDigest, kitBundles.digest))
              ),
              notExists(
                db
                  .select({ id: kitVersions.id })
                  .from(kitVersions)
                  .where(sql`${kitBundles.digest} = ANY(${kitVersions.setupDigests})`)
              ),
              notExists(
                db
                  .select({ name: npmKitVersions.name })
                  .from(npmKitVersions)
                  .where(eq(npmKitVersions.bundleDigest, kitBundles.digest))
              ),
              notExists(
                db
                  .select({ name: npmKitVersions.name })
                  .from(npmKitVersions)
                  .where(sql`${kitBundles.digest} = ANY(${npmKitVersions.setupDigests})`)
              ),
              notExists(db.select({ id: runs.id }).from(runs).where(eq(runs.kitBundleDigest, kitBundles.digest))),
              notExists(
                db
                  .select({ id: runs.id })
                  .from(runs)
                  .where(
                    sql`${runs.kitPinsJson} @> jsonb_build_array(jsonb_build_object('setupDigest', ${kitBundles.digest}))`
                  )
              )
            )
          )
          .returning({ digest: kitBundles.digest })

        return deleted.length
      })
    })
  })
)
