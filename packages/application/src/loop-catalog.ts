import {
  AgentCapabilities,
  AgentEfforts,
  AgentSandboxNetwork,
  antigravityRejectsEffort,
  LoopDescription,
  LoopLayers,
  resolveAgentRules,
  resolveAgentWithProvenance,
  resolveLayered,
  scopedAgentRulesForAgent,
  RoutingRoles,
  WorkDomains,
  type AgentFallback,
  type AgentFieldSource,
  type AgentListing,
  type AgentRule,
  type AgentRuleResolution,
  type LayerListings,
  LoopManifest,
  callableLoopOf,
  type LoopDetail,
  type LoopLayer,
  type ModelProfile,
  type ProgramAgent,
  type ProgramAgentScopedRule,
  type ProgramLoop,
  type ProgramLoopListing,
  type ResolvedProgramAgent,
  type ResolvedProgramAgentSources,
  type ResolvedAgentWithProvenance
} from '@kitman/core'
import { CarriedKit, formerWhenClauseName, whenClauseName } from '@kitman/core/kit-declarations'
import { LoopOutline } from '@kitman/core/loop-outline'
import { loopSteps } from '@kitman/core/run-steps'
import type { RunKitPin } from '@kitman/core/kit-setup'
import { SetupArchive } from '@kitman/core/kit-setup'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { kitBundles, kits, kitVersions, runs } from '@kitman/db'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { loopSchedules, schedulesOfLoop, schedulesWithoutLoop, type LoopsOf, type ScheduleOffer } from './loop-schedule'
import { teamWhenClauseSwitches, whenClausesOff } from './when-clause-switches'
import { currentDate } from '@kitman/core/time'
import { listAgentRules } from './agent-rule'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { listModelProfiles } from './model-profile'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

/** A Loop a Kit version declares: that version's bundle and the Loop's manifest. */
export type LoopListing = {
  readonly id: string
  readonly digest: string
  readonly manifest: JsonValue
  readonly publishedAt: Date
  /** The Kit that declares it; a dev version has none. */
  readonly kit?: string
  /**
   * The Kit version, which a Run of this Loop pins, and the person its automatic starts act for, who must still be
   * in the Owner when the version was `installed` rather than deployed.
   */
  readonly kitVersion: { readonly id: string; readonly deployedForUserId?: string; readonly installed?: true }
}

type KitLoop = LoopListing & { readonly kit: string }

type KitAgent = AgentListing & { readonly kit: string; readonly kitVersion: string }

export type LoopScope = {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  /** A Run's pinned Kit version; when it is a dev version, its Agents come before every deployed one. */
  readonly pinnedVersionId?: string | null | undefined
}

/** An Owner chain with, for a person's sync, their own installs nearest. */
export type KitChainScope = LoopScope & { readonly userId?: string | undefined }

/** The npm installs of the Owner chain `scope` names. */
export const chainInstalls = (scope: KitChainScope) =>
  and(
    eq(kits.source, 'npm'),
    eq(kits.workspaceId, scope.workspaceId),
    or(
      eq(kits.layer, 'workspace'),
      scope.teamId === undefined ? undefined : eq(kits.teamId, scope.teamId),
      scope.userId === undefined ? undefined : eq(kits.userId, scope.userId)
    )
  )

/** Deployed sorts before npm, so a deployed Kit wins an id an installed one also declares. */
const kitPrecedence = [kits.source, kits.name] as const

/** Each current Kit version in scope, with just the `part` of its declarations a caller reads. */
const currentVersions = (db: Reader, scope: LoopScope, part: 'loops' | 'agents' | 'carried') =>
  db
    .select({
      name: kits.name,
      layer: kits.layer,
      userId: kits.userId,
      source: kits.source,
      versionId: kitVersions.id,
      deployedForUserId: kitVersions.deployedForUserId,
      digest: kitVersions.bundleDigest,
      declared: sql<JsonValue | null>`${kitVersions.declarationsJson} -> ${part}::text`,
      carried: sql<JsonValue | null>`${kitVersions.declarationsJson} -> 'carried'`,
      deployedAt: kitVersions.deployedAt
    })
    .from(kits)
    .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
    .where(
      and(
        eq(kits.workspaceId, scope.workspaceId),
        scope.teamId === undefined ? isNull(kits.teamId) : or(isNull(kits.teamId), eq(kits.teamId, scope.teamId))
      )
    )
    .orderBy(...kitPrecedence)

/** The Owner chain's current versions; a person's own installs reach only their sync. */
const ownerVersions = (db: Reader, scope: LoopScope, part: 'loops' | 'agents') =>
  Effect.map(currentVersions(db, scope, part), rows =>
    rows.flatMap(({ layer, ...row }) => (layer === 'personal' ? [] : [{ ...row, layer }]))
  )

/**
 * Drops each entry of a carried Kit another Kit of its layer carries at a higher version, so a shared Kit's Loops
 * and Agents, and those it removed, follow the version its setup pins.
 */
const highestKitCopies = <A extends { readonly id: string }>(
  rows: readonly { readonly layer: LoopLayer; readonly carried: JsonValue | null; readonly entries: A[] }[],
  kind: 'loops' | 'agents'
) => {
  const kits = rows.map(row => carriedIn(row.carried))

  return rows.map((row, index) => ({
    layer: row.layer,
    entries: row.entries.filter(entry => {
      const kit = kits[index]?.find(carried => carried[kind].includes(entry.id))

      return (
        kit === undefined ||
        !rows.some(
          (other, at) =>
            other.layer === row.layer &&
            kits[at]?.some(copy => copy.name === kit.name && isHigherVersion(copy.version, kit.version))
        )
      )
    })
  }))
}

/** Entries of each layer: deployed Kits, then installed ones, each in name order. */
const byLayer = <A>(rows: readonly { readonly layer: LoopLayer; readonly entries: A[] }[]) => {
  const inLayer = (layer: LoopLayer) => rows.filter(row => row.layer === layer).flatMap(row => row.entries)

  return { team: inLayer('team'), workspace: inLayer('workspace') }
}

/** The Agents of the dev version a Run pins, which stand in for their deployed definitions in that Run. */
const devAgents = (db: Reader, scope: LoopScope) =>
  Effect.gen(function* () {
    if (scope.pinnedVersionId === undefined || scope.pinnedVersionId === null) return []

    const [version] = yield* db
      .select({
        id: kitVersions.id,
        agents: sql<JsonValue | null>`${kitVersions.declarationsJson} -> 'agents'`
      })
      .from(kitVersions)
      .where(
        and(
          eq(kitVersions.id, scope.pinnedVersionId),
          eq(kitVersions.status, 'dev'),
          eq(kitVersions.workspaceId, scope.workspaceId)
        )
      )
      .limit(1)

    const agents = version?.agents

    if (version === undefined) return []

    return Object.entries(RuntimeType.isJsonObject(agents) ? agents : {}).flatMap(([id, agent]): KitAgent[] =>
      RuntimeType.isJsonObject(agent) ? [{ ...agentFields(agent), id, kit: 'dev', kitVersion: version.id }] : []
    )
  })

/** An Agent's declared fields; anything else is ignored. */
const agentFields = (agent: { readonly [field: string]: JsonValue }) => ({
  ...(RuntimeType.isString(agent.extends) ? { extends: agent.extends } : undefined),
  ...(RuntimeType.isString(agent.instructions) ? { instructions: agent.instructions } : undefined),
  ...agentRole(agent.role),
  ...agentDomain(agent.domain),
  ...(RuntimeType.isString(agent.harness) ? { harness: agent.harness } : undefined),
  ...(RuntimeType.isString(agent.model) ? { model: agent.model } : undefined),
  ...agentEffort(agent.effort),
  ...agentFallbacks(agent.fallbacks),
  ...agentTools(agent.tools),
  ...agentSkills(agent.skills),
  ...agentNetwork(agent.network),
  ...(agent.sandbox === 'docker' ? { sandbox: 'docker' as const } : undefined),
  ...(agent.webSearch === 'blocked' ? { webSearch: 'blocked' as const } : undefined),
  ...(RuntimeType.isBoolean(agent.toolless) ? { toolless: agent.toolless } : undefined)
})

const agentRole = (role: JsonValue | undefined): Pick<AgentListing, 'role'> => {
  const known = RoutingRoles.find(candidate => candidate === role)

  return known === undefined ? {} : { role: known }
}

const agentDomain = (domain: JsonValue | undefined): Pick<AgentListing, 'domain'> => {
  const known = WorkDomains.find(candidate => candidate === domain)

  return known === undefined ? {} : { domain: known }
}

const agentEffort = (effort: JsonValue | undefined): Pick<AgentListing, 'effort'> => {
  const known = AgentEfforts.find(candidate => candidate === effort)

  return known === undefined ? {} : { effort: known }
}

const agentTools = (tools: JsonValue | undefined): Pick<AgentListing, 'tools'> =>
  Array.isArray(tools)
    ? { tools: AgentCapabilities.filter(capability => tools.some((tool: JsonValue) => tool === capability)) }
    : {}

const agentSkills = (skills: JsonValue | undefined): Pick<AgentListing, 'skills'> =>
  Array.isArray(skills) ? { skills: skills.filter(RuntimeType.isString) } : {}

const agentFallbacks = (fallbacks: JsonValue | undefined): Pick<AgentListing, 'fallbacks'> =>
  Array.isArray(fallbacks) ? { fallbacks: fallbacks.flatMap(agentFallback) } : {}

const agentFallback = (fallback: JsonValue): readonly AgentFallback[] => {
  if (!RuntimeType.isJsonObject(fallback) || !RuntimeType.isString(fallback.harness)) return []
  const { harness, model, effort } = fallback
  const known = agentEffort(effort)

  if ((model !== undefined && !RuntimeType.isString(model)) || (effort !== undefined && known.effort === undefined))
    return []

  return [{ harness, ...(model === undefined ? undefined : { model }), ...known }]
}

const agentNetwork = (network: JsonValue | undefined): Pick<AgentListing, 'network'> => {
  if (network === 'open') return { network }

  if (RuntimeType.isJsonObject(network) && Array.isArray(network.hosts))
    return { network: { hosts: network.hosts.filter(RuntimeType.isString) } }

  return {}
}

/** Every layer's Loops for a Workspace, and for a Team in it when given. */
export const loopListings = (db: Reader, scope: LoopScope): Effect.Effect<LayerListings<KitLoop>, Error> =>
  Effect.map(ownerVersions(db, scope, 'loops'), rows =>
    byLayer(
      highestKitCopies(
        rows.map(row => ({
          layer: row.layer,
          carried: row.carried,
          entries: (Array.isArray(row.declared) ? row.declared : []).flatMap((manifest): KitLoop[] =>
            RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.id)
              ? [
                  {
                    id: manifest.id,
                    digest: row.digest,
                    manifest,
                    publishedAt: row.deployedAt,
                    kit: row.name,
                    kitVersion: {
                      id: row.versionId,
                      ...(row.deployedForUserId === null ? undefined : { deployedForUserId: row.deployedForUserId }),
                      ...(row.source === 'npm' ? { installed: true as const } : undefined)
                    }
                  }
                ]
              : []
          )
        })),
        'loops'
      )
    )
  )

/** The Loop an id resolves to for a Workspace and Team, nearest layer first. */
export const resolveProgramLoop = (
  db: Reader,
  input: LoopScope & { readonly loop: string; readonly below?: LoopLayer }
) =>
  Effect.map(loopListings(db, input), listings =>
    resolveLayered(input.loop, listings, input.below === undefined ? {} : { below: input.below })
  )

/**
 * The Loop a Child Run of `parentRunId` runs: as `resolveProgramLoop` finds it, else as the Kit version the parent
 * started on declares it, which a Kit update may have renamed or removed since. A Kit removed since starts nothing more,
 * and a Team's Kit reaches no other Team.
 */
export const resolveChildLoop = (
  db: Reader,
  input: LoopScope & { readonly loop: string; readonly parentRunId: string }
) =>
  Effect.gen(function* () {
    const current = yield* resolveProgramLoop(db, input)

    if (current !== undefined) return current

    const [pinned] = yield* db
      .select({
        teamId: runs.teamId,
        layer: runs.loopLayer,
        versionId: kitVersions.id,
        digest: kitVersions.bundleDigest,
        manifest: sql<JsonValue | null>`jsonb_path_query_first(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop)', jsonb_build_object('loop', ${input.loop}::text))`,
        deployedAt: kitVersions.deployedAt
      })
      .from(runs)
      .innerJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
      .where(
        and(
          eq(runs.id, input.parentRunId),
          eq(runs.workspaceId, input.workspaceId),
          inArray(kitVersions.status, ['current', 'superseded'])
        )
      )
      .limit(1)

    if (pinned === undefined || pinned.layer === null) return undefined

    if (pinned.layer === 'team' && pinned.teamId !== (input.teamId ?? null)) return undefined

    if (pinned.manifest === null) return undefined

    return {
      layer: pinned.layer,
      entry: {
        id: input.loop,
        digest: pinned.digest,
        manifest: pinned.manifest,
        publishedAt: pinned.deployedAt,
        kitVersion: { id: pinned.versionId }
      } satisfies LoopListing
    }
  })

/** The Loop a dev version declares, which only the person who built it may run. */
export const devLoop = (
  db: Reader,
  input: { readonly workspaceId: string; readonly versionId: string; readonly loop: string; readonly userId: string }
) =>
  Effect.gen(function* () {
    const [version] = yield* db
      .select()
      .from(kitVersions)
      .where(
        and(
          eq(kitVersions.id, input.versionId),
          eq(kitVersions.status, 'dev'),
          eq(kitVersions.workspaceId, input.workspaceId)
        )
      )
      .limit(1)

    if (version === undefined) return yield* new ApplicationNotFoundError('Dev version not found')

    if (version.deployedForUserId !== input.userId)
      return yield* new ApplicationError('forbidden', 'Only the author of a dev version starts Runs of it')
    const declarations = RuntimeType.isJsonObject(version.declarationsJson) ? version.declarationsJson : {}

    const manifest = (Array.isArray(declarations.loops) ? declarations.loops : []).find(
      loop => RuntimeType.isJsonObject(loop) && loop.id === input.loop
    )

    if (manifest === undefined)
      return yield* new ApplicationError('loop_not_published', `The dev version declares no Loop "${input.loop}"`)

    return {
      id: input.loop,
      digest: version.bundleDigest,
      manifest,
      publishedAt: version.deployedAt,
      kitVersion: { id: version.id }
    } satisfies LoopListing
  })

const decodeCarried = Schema.decodeUnknownOption(Schema.Array(CarriedKit))

const carriedIn = (declared: JsonValue | null | undefined) => Option.getOrElse(decodeCarried(declared), () => [])

const precedence = (version: string) => {
  const [core = '', pre] = version.split('+')[0]?.split(/-(.*)/su) ?? []

  return { core: core.split('.').map(Number), pre: pre?.split('.') }
}

const compareIdentifiers = (left: string, right: string) => {
  const numeric = /^\d+$/u

  if (numeric.test(left) && numeric.test(right)) return Number(left) - Number(right)

  if (numeric.test(left) !== numeric.test(right)) return numeric.test(left) ? -1 : 1

  return Number(left > right) - Number(left < right)
}

/** Semver precedence: build metadata ignored, a pre-release below its release, its identifiers compared in turn. */
const isHigherVersion = (candidate: string, current: string) => {
  const next = precedence(candidate)
  const known = precedence(current)

  for (const index of [0, 1, 2]) {
    const difference = (next.core[index] ?? 0) - (known.core[index] ?? 0)

    if (difference !== 0) return difference > 0
  }

  if (next.pre === undefined || known.pre === undefined) return next.pre === undefined && known.pre !== undefined

  for (let index = 0; index < Math.min(next.pre.length, known.pre.length); index++) {
    const difference = compareIdentifiers(next.pre[index] ?? '', known.pre[index] ?? '')

    if (difference !== 0) return difference > 0
  }

  return next.pre.length > known.pre.length
}

const layerRank = { personal: -1, team: 0, workspace: 1 } as const

/**
 * The Kit versions a Run admitted in `scope` pins, in priority order: the nearest layer first, a layer's Kits in
 * name order, each Kit's Kits as its build carries them. A Kit carried twice is pinned once, where it first
 * appears, at the highest version its nearest Owner carries. A dev version's Kits stand where its deployed Kit's would.
 */
export const kitPins = (db: Reader, scope: KitChainScope & { readonly devVersionId?: string | undefined }) =>
  chainKitPins(db, scope).pipe(
    Effect.map(pins =>
      pins.map(({ name, version, setupDigest, layer }): RunKitPin => ({ name, version, setupDigest, layer }))
    )
  )

/** The Kits of the Owner chain `scope` names, nearest first, each deployed or installed. */
export const ownerChainKits = (db: Reader, scope: KitChainScope) =>
  chainKitPins(db, scope).pipe(
    Effect.map(pins =>
      pins.map(pin => ({
        name: pin.name,
        version: pin.version,
        source: pin.source === 'deploy' ? ('deployed' as const) : ('installed' as const)
      }))
    )
  )

const decodeSetupArchive = Schema.decodeUnknownOption(Schema.fromJsonString(SetupArchive))

/** Sorted unique skill names provided by the Kits in the Owner's chain (Workspace, plus Team when given). */
export const ownerKitSkillNames = (db: Reader, scope: LoopScope): Effect.Effect<readonly string[], Error> =>
  Effect.gen(function* () {
    const pins = yield* kitPins(db, scope)
    const digests = [...new Set(pins.map(pin => pin.setupDigest))]

    if (digests.length === 0) return []

    const stored = yield* db
      .select({ bundle: kitBundles.bundle })
      .from(kitBundles)
      .where(inArray(kitBundles.digest, digests))

    const names = new Set<string>()

    for (const row of stored) {
      const archive = Option.getOrUndefined(decodeSetupArchive(new TextDecoder().decode(row.bundle)))

      for (const skill of archive?.setup.skills ?? []) names.add(skill.name)
    }

    return [...names].toSorted((a, b) => a.localeCompare(b))
  })

const chainKitPins = (db: Reader, scope: KitChainScope & { readonly devVersionId?: string | undefined }) =>
  Effect.gen(function* () {
    const rows = (yield* currentVersions(db, scope, 'carried'))
      .filter(row => row.layer !== 'personal' || row.userId === scope.userId)
      .map(row => ({ name: row.name, layer: row.layer, source: row.source, carried: carriedIn(row.declared) }))
      .toSorted((left, right) => layerRank[left.layer] - layerRank[right.layer])

    const [dev] =
      scope.devVersionId === undefined
        ? []
        : yield* db
            .select({ carried: sql<JsonValue | null>`${kitVersions.declarationsJson} -> 'carried'` })
            .from(kitVersions)
            .where(
              and(
                eq(kitVersions.id, scope.devVersionId),
                eq(kitVersions.status, 'dev'),
                eq(kitVersions.workspaceId, scope.workspaceId)
              )
            )
            .limit(1)

    const devCarried = carriedIn(dev?.carried)
    const devKit = devCarried[0]?.name
    const devLayer = scope.teamId === undefined ? 'workspace' : 'team'

    const chain =
      devKit === undefined
        ? rows
        : rows.some(row => row.name === devKit)
          ? rows.map(row => (row.name === devKit ? { ...row, carried: devCarried } : row))
          : [{ name: devKit, layer: devLayer, source: 'deploy', carried: devCarried } as const, ...rows]

    const pins = new Map<string, RunKitPin & { readonly source: string }>()

    for (const row of chain)
      for (const kit of row.carried) {
        const known = pins.get(kit.name)

        if (known === undefined)
          pins.set(kit.name, {
            name: kit.name,
            version: kit.version,
            setupDigest: kit.setup,
            layer: row.layer,
            source: row.source
          })
        else if (known.layer === row.layer && isHigherVersion(kit.version, known.version))
          pins.set(kit.name, { ...known, version: kit.version, setupDigest: kit.setup })
      }

    return [...pins.values()]
  })

export const agentListings = (db: Reader, scope: LoopScope): Effect.Effect<LayerListings<KitAgent>, Error> =>
  Effect.gen(function* () {
    const deployed = byLayer(
      highestKitCopies(
        (yield* ownerVersions(db, scope, 'agents')).map(row => ({
          layer: row.layer,
          carried: row.carried,
          entries: Object.entries(RuntimeType.isJsonObject(row.declared) ? row.declared : {}).flatMap(
            ([id, agent]): KitAgent[] =>
              RuntimeType.isJsonObject(agent)
                ? [{ ...agentFields(agent), id, kit: row.name, kitVersion: row.versionId }]
                : []
          )
        })),
        'agents'
      )
    )

    const dev = yield* devAgents(db, scope)

    return {
      ...deployed,
      team: [...dev, ...deployed.team.filter(agent => !dev.some(own => own.id === agent.id))]
    }
  })

/** The Agent an id resolves to, merged with what it extends and keeping field/extends-chain provenance. */
export const resolveProgramAgentWithProvenance = (db: Reader, input: LoopScope & { readonly agent: string }) =>
  Effect.flatMap(agentListings(db, input), listings =>
    Effect.try({
      try: () => resolveAgentWithProvenance(input.agent, listings),
      catch: error => new ApplicationError('agent_unresolved', error instanceof Error ? error.message : String(error))
    })
  )

/** The Agent an id resolves to, merged with what it extends. */
export const resolveProgramAgent = (db: Reader, input: LoopScope & { readonly agent: string }) =>
  Effect.map(resolveProgramAgentWithProvenance(db, input), resolved =>
    resolved === undefined
      ? undefined
      : { layer: resolved.layer, agent: resolved.agent, fieldLayers: resolved.fieldLayers }
  )

export const buildProgramAgent = (
  merged: ResolvedAgentWithProvenance,
  entry: KitAgent,
  ruleResolution: AgentRuleResolution,
  extra: {
    readonly role?: string
    readonly loop?: string
    readonly scopedRules?: readonly ProgramAgentScopedRule[]
  } = {}
): ProgramAgent => {
  const baseMeta = {
    ...(extra.role === undefined ? undefined : { role: extra.role }),
    ...(extra.loop === undefined ? undefined : { loop: extra.loop }),
    layer: merged.layer,
    kit: entry.kit,
    ...(entry.extends === undefined ? undefined : { extends: entry.extends }),
    ...(extra.scopedRules === undefined || extra.scopedRules.length === 0
      ? undefined
      : { scopedRules: [...extra.scopedRules] })
  }

  if (ruleResolution.rules.length === 0)
    return {
      ...merged.agent,
      ...baseMeta,
      fieldLayers: merged.fieldLayers
    }

  const rules = [...ruleResolution.rules]

  const profiles = ruleResolution.profiles.length === 0 ? undefined : [...ruleResolution.profiles]

  const skillsPatched = ruleResolution.skills !== undefined
  const instructionsPatched = ruleResolution.instructions !== undefined

  const contentOverrides = {
    ...(skillsPatched ? { skills: ruleResolution.skills } : undefined),
    ...(instructionsPatched ? { instructions: ruleResolution.instructions } : undefined)
  }

  const stripPatchedLayers = (layers: typeof merged.fieldLayers) => {
    const { skills: _sl, instructions: _il, ...rest } = layers

    return {
      ...rest,
      ...(skillsPatched || layers.skills === undefined ? undefined : { skills: layers.skills }),
      ...(instructionsPatched || layers.instructions === undefined ? undefined : { instructions: layers.instructions })
    }
  }

  if (ruleResolution.candidates !== undefined && ruleResolution.candidates.length > 0) {
    const [primary, ...rest] = ruleResolution.candidates

    const { harness: _h, model: _m, effort: _e, fallbacks: _f, ...restAgent } = merged.agent

    const { harness: _hl, model: _ml, effort: _el, fallbacks: _fl, ...restFieldLayers } = merged.fieldLayers

    return {
      ...restAgent,
      ...contentOverrides,
      ...(primary === undefined
        ? undefined
        : {
            harness: primary.choice.harness,
            ...(primary.choice.model === undefined ? undefined : { model: primary.choice.model }),
            ...(primary.choice.effort === undefined ? undefined : { effort: primary.choice.effort })
          }),
      ...(rest.length === 0 ? undefined : { fallbacks: rest.map(candidate => candidate.choice) }),
      ...baseMeta,
      fieldLayers: stripPatchedLayers(restFieldLayers),
      rules,
      ...(profiles === undefined ? undefined : { profiles })
    }
  }

  if (ruleResolution.effort !== undefined) {
    const { effort: _el, ...restFieldLayers } = merged.fieldLayers
    const effort = ruleResolution.effort
    const primaryRejectsEffort = antigravityRejectsEffort(merged.agent.harness, merged.agent.model)

    const fallbacks = merged.agent.fallbacks?.map(fallback =>
      fallback.effort === undefined && !antigravityRejectsEffort(fallback.harness, fallback.model)
        ? { ...fallback, effort }
        : fallback
    )

    return {
      ...merged.agent,
      ...contentOverrides,
      ...(primaryRejectsEffort ? undefined : { effort }),
      ...(fallbacks === undefined ? undefined : { fallbacks }),
      ...baseMeta,
      fieldLayers: stripPatchedLayers(primaryRejectsEffort ? merged.fieldLayers : restFieldLayers),
      rules
    }
  }

  return {
    ...merged.agent,
    ...contentOverrides,
    ...baseMeta,
    fieldLayers: stripPatchedLayers(merged.fieldLayers),
    rules
  }
}

const toScopedRuleSummary = (rule: AgentRule): ProgramAgentScopedRule => {
  const fields: ('candidates' | 'effort' | 'skills' | 'instructions')[] = []

  if (rule.set.candidates !== undefined) fields.push('candidates')

  if (rule.set.effort !== undefined) fields.push('effort')

  if (rule.set.skills !== undefined) fields.push('skills')

  if (rule.set.instructions !== undefined) fields.push('instructions')

  return {
    ruleId: rule.id,
    revision: rule.revision,
    owner: rule.owner,
    ...(rule.match.loop === undefined ? undefined : { loop: rule.match.loop }),
    ...(rule.match.role === undefined ? undefined : { role: rule.match.role }),
    fields
  }
}

export const buildResolvedAgentSources = (
  merged: ResolvedAgentWithProvenance,
  ruleResolution: AgentRuleResolution
): ResolvedProgramAgentSources => {
  const layerSource = (layer: LoopLayer | undefined): AgentFieldSource | undefined =>
    layer === undefined ? undefined : { kind: 'layer', layer }

  const ruleSourceOf = (ref: {
    readonly ruleId: string
    readonly revision: number
    readonly owner: { readonly workspaceId: string; readonly teamId?: string }
  }): AgentFieldSource => ({
    kind: 'agent_rule',
    ruleId: ref.ruleId,
    revision: ref.revision,
    owner: ref.owner
  })

  const lastRuleWithField = (field: 'skills' | 'instructions') => {
    for (let index = ruleResolution.rules.length - 1; index >= 0; index -= 1) {
      const rule = ruleResolution.rules[index]

      if (rule?.fields.includes(field)) return rule
    }

    return undefined
  }

  let harness = layerSource(merged.fieldLayers.harness)
  let model = layerSource(merged.fieldLayers.model)
  let effort = layerSource(merged.fieldLayers.effort)
  let fallbacks = layerSource(merged.fieldLayers.fallbacks)
  let skills = layerSource(merged.fieldLayers.skills)
  let instructions = layerSource(merged.fieldLayers.instructions)
  const tools = layerSource(merged.fieldLayers.tools)
  const network = layerSource(merged.fieldLayers.network)
  const sandbox = layerSource(merged.fieldLayers.sandbox)
  const webSearch = layerSource(merged.fieldLayers.webSearch)
  const toolless = layerSource(merged.fieldLayers.toolless)

  if (
    ruleResolution.candidatesRule !== undefined &&
    ruleResolution.candidates !== undefined &&
    ruleResolution.candidates.length > 0
  ) {
    const candidatesRule = ruleResolution.candidatesRule
    const [primary, ...rest] = ruleResolution.candidates

    if (primary !== undefined) {
      const primarySourceRef = primary.source

      const expandedProfile =
        primarySourceRef.kind === 'profile'
          ? ruleResolution.profiles.find(profile => profile.profileId === primarySourceRef.profileId)
          : undefined

      const primarySource: AgentFieldSource =
        expandedProfile !== undefined
          ? {
              kind: 'profile',
              name: expandedProfile.name,
              profileId: expandedProfile.profileId,
              revision: expandedProfile.revision,
              owner: expandedProfile.owner,
              ruleId: candidatesRule.ruleId,
              ruleRevision: candidatesRule.revision,
              ruleOwner: candidatesRule.owner
            }
          : ruleSourceOf(candidatesRule)

      harness = primarySource
      model = primary.choice.model === undefined ? undefined : primarySource

      if (primary.effortSource === 'candidate') effort = primarySource
      else if (primary.effortSource === 'effort_rule' && ruleResolution.effortRule !== undefined)
        effort = ruleSourceOf(ruleResolution.effortRule)
      else if (primary.effortSource === 'base') effort = layerSource(merged.fieldLayers.effort)
      else effort = undefined
    }

    fallbacks = rest.length > 0 ? ruleSourceOf(candidatesRule) : undefined
  } else if (
    ruleResolution.effortRule !== undefined &&
    ruleResolution.effort !== undefined &&
    !antigravityRejectsEffort(merged.agent.harness, merged.agent.model)
  ) {
    effort = ruleSourceOf(ruleResolution.effortRule)
  }

  if (ruleResolution.skills !== undefined) {
    const skillsRule = lastRuleWithField('skills')

    if (skillsRule !== undefined) skills = ruleSourceOf(skillsRule)
  }

  if (ruleResolution.instructions !== undefined) {
    const instructionsRule = lastRuleWithField('instructions')

    if (instructionsRule !== undefined) instructions = ruleSourceOf(instructionsRule)
  }

  return {
    ...(instructions === undefined ? undefined : { instructions }),
    ...(harness === undefined ? undefined : { harness }),
    ...(model === undefined ? undefined : { model }),
    ...(effort === undefined ? undefined : { effort }),
    ...(fallbacks === undefined ? undefined : { fallbacks }),
    ...(tools === undefined ? undefined : { tools }),
    ...(skills === undefined ? undefined : { skills }),
    ...(network === undefined ? undefined : { network }),
    ...(sandbox === undefined ? undefined : { sandbox }),
    ...(webSearch === undefined ? undefined : { webSearch }),
    ...(toolless === undefined ? undefined : { toolless })
  }
}

export const loadAgentRuleContext = (db: Reader, scope: LoopScope) =>
  Effect.gen(function* () {
    const workspaceRules = (yield* listAgentRules(db, { workspaceId: scope.workspaceId })).items

    const teamRules =
      scope.teamId === undefined
        ? []
        : (yield* listAgentRules(db, { workspaceId: scope.workspaceId, teamId: scope.teamId })).items

    const profiles: readonly ModelProfile[] =
      workspaceRules.length === 0 && teamRules.length === 0
        ? []
        : (yield* listModelProfiles(db, {
            workspaceId: scope.workspaceId,
            ...(scope.teamId === undefined ? undefined : { teamId: scope.teamId })
          })).items

    const hasSkillRule = [...workspaceRules, ...teamRules].some(rule => rule.set.skills !== undefined)

    const providedSkills = hasSkillRule
      ? new Set(
          yield* ownerKitSkillNames(db, {
            workspaceId: scope.workspaceId,
            teamId: scope.teamId
          })
        )
      : undefined

    return { workspaceRules, teamRules, profiles, providedSkills }
  })

/**
 * Resolves one Agent for a Workspace and optional Team (and optional Loop), returning the same
 * fields as `programAgents` plus explicit per-field `sources` naming the layer, Agent Rule, or
 * Model Profile that set each field.
 */
export const resolvedAgent = (
  db: Reader,
  scope: LoopScope & { readonly agent: string; readonly loop?: string | undefined }
): Effect.Effect<ResolvedProgramAgent, Error> =>
  Effect.gen(function* () {
    const listings = yield* agentListings(db, scope)
    const { workspaceRules, teamRules, profiles, providedSkills } = yield* loadAgentRuleContext(db, scope)

    const merged = yield* Effect.try({
      try: () => resolveAgentWithProvenance(scope.agent, listings),
      catch: error => new ApplicationError('agent_unresolved', error instanceof Error ? error.message : String(error))
    })

    const entry = resolveLayered(scope.agent, listings)?.entry

    if (merged === undefined || entry === undefined)
      return yield* new ApplicationNotFoundError(`Agent "${scope.agent}" not found`)

    if (scope.loop !== undefined) {
      const requestedLoop = scope.loop
      const loopListing = yield* loopListings(db, scope)
      const resolvedLoop = resolveLayered(requestedLoop, loopListing)

      if (resolvedLoop === undefined) return yield* new ApplicationNotFoundError(`Loop "${requestedLoop}" not found`)

      const { loop } = programLoop(requestedLoop, resolvedLoop)

      const matchingRoles = Object.entries(loop.agents ?? {})
        .filter(([, id]) => id === scope.agent)
        .map(([role]) => role)
        .toSorted((left, right) => left.localeCompare(right))

      const role = matchingRoles[0]

      const ruleResolution = resolveAgentRules({
        target: {
          agent: { id: scope.agent, extendsChain: merged.extendsChain },
          ...(role === undefined ? undefined : { role }),
          loop: requestedLoop
        },
        workspaceRules,
        teamRules,
        profiles,
        baseEffort: merged.agent.effort,
        baseSkills: merged.agent.skills,
        baseInstructions: merged.agent.instructions,
        ...(providedSkills === undefined ? undefined : { providedSkills })
      })

      return {
        ...buildProgramAgent(merged, entry, ruleResolution, {
          ...(role === undefined ? undefined : { role }),
          loop: requestedLoop
        }),
        sources: buildResolvedAgentSources(merged, ruleResolution)
      }
    }

    const unscopedWorkspaceRules = workspaceRules.filter(
      rule => rule.match.loop === undefined && rule.match.role === undefined && rule.match.facts === undefined
    )

    const unscopedTeamRules = teamRules.filter(
      rule => rule.match.loop === undefined && rule.match.role === undefined && rule.match.facts === undefined
    )

    const allRules = [...workspaceRules, ...teamRules]

    const ruleResolution = resolveAgentRules({
      target: {
        agent: { id: scope.agent, extendsChain: merged.extendsChain }
      },
      workspaceRules: unscopedWorkspaceRules,
      teamRules: unscopedTeamRules,
      profiles,
      baseEffort: merged.agent.effort,
      baseSkills: merged.agent.skills,
      baseInstructions: merged.agent.instructions,
      ...(providedSkills === undefined ? undefined : { providedSkills })
    })

    const scopedRules = scopedAgentRulesForAgent(allRules, {
      id: scope.agent,
      extendsChain: merged.extendsChain
    }).map(toScopedRuleSummary)

    return {
      ...buildProgramAgent(merged, entry, ruleResolution, { scopedRules }),
      sources: buildResolvedAgentSources(merged, ruleResolution)
    }
  })

/**
 * Each Agent as it resolves for a Workspace and Team, merged with the chain it extends and
 * patched by unconditional Agent Rules (with Model Profiles expanded).
 *
 * - Without `loop`: applies rules with no `loop` or `role` key; lists scoped rules under `scopedRules`.
 * - With `loop`: resolves each role declared by that Loop with every rule matching that Loop and role.
 */
export const programAgents = (db: Reader, scope: LoopScope & { readonly loop?: string | undefined }) =>
  Effect.gen(function* () {
    const listings = yield* agentListings(db, scope)
    const { workspaceRules, teamRules, profiles, providedSkills } = yield* loadAgentRuleContext(db, scope)

    if (scope.loop !== undefined) {
      const requestedLoop = scope.loop
      const loopListing = yield* loopListings(db, scope)
      const resolvedLoop = resolveLayered(requestedLoop, loopListing)

      if (resolvedLoop === undefined) return yield* new ApplicationNotFoundError(`Loop "${requestedLoop}" not found`)

      const { loop } = programLoop(requestedLoop, resolvedLoop)

      const roleEntries = Object.entries(loop.agents ?? {}).toSorted(([left], [right]) => left.localeCompare(right))

      return yield* Effect.forEach(roleEntries, ([role, agentId]) =>
        Effect.try({
          try: (): ProgramAgent => {
            const merged = resolveAgentWithProvenance(agentId, listings)
            const entry = resolveLayered(agentId, listings)?.entry

            if (merged === undefined || entry === undefined) throw new Error(`Agent "${agentId}" resolves to nothing`)

            const ruleResolution = resolveAgentRules({
              target: {
                agent: { id: agentId, extendsChain: merged.extendsChain },
                role,
                loop: requestedLoop
              },
              workspaceRules,
              teamRules,
              profiles,
              baseEffort: merged.agent.effort,
              baseSkills: merged.agent.skills,
              baseInstructions: merged.agent.instructions,
              ...(providedSkills === undefined ? undefined : { providedSkills })
            })

            return buildProgramAgent(merged, entry, ruleResolution, { role, loop: requestedLoop })
          },
          catch: error =>
            new ApplicationError('agent_unresolved', error instanceof Error ? error.message : String(error))
        })
      )
    }

    const unscopedWorkspaceRules = workspaceRules.filter(
      rule => rule.match.loop === undefined && rule.match.role === undefined && rule.match.facts === undefined
    )

    const unscopedTeamRules = teamRules.filter(
      rule => rule.match.loop === undefined && rule.match.role === undefined && rule.match.facts === undefined
    )

    const allRules = [...workspaceRules, ...teamRules]
    const ids = [...new Set(LoopLayers.flatMap(layer => listings[layer].map(agent => agent.id)))].sort()

    return yield* Effect.forEach(ids, id =>
      Effect.try({
        try: (): ProgramAgent => {
          const merged = resolveAgentWithProvenance(id, listings)
          const entry = resolveLayered(id, listings)?.entry

          if (merged === undefined || entry === undefined) throw new Error(`Agent "${id}" resolves to nothing`)

          const ruleResolution = resolveAgentRules({
            target: {
              agent: { id, extendsChain: merged.extendsChain }
            },
            workspaceRules: unscopedWorkspaceRules,
            teamRules: unscopedTeamRules,
            profiles,
            baseEffort: merged.agent.effort,
            baseSkills: merged.agent.skills,
            baseInstructions: merged.agent.instructions,
            ...(providedSkills === undefined ? undefined : { providedSkills })
          })

          const scopedRules = scopedAgentRulesForAgent(allRules, {
            id,
            extendsChain: merged.extendsChain
          }).map(toScopedRuleSummary)

          return buildProgramAgent(merged, entry, ruleResolution, { scopedRules })
        },
        catch: error => new ApplicationError('agent_unresolved', error instanceof Error ? error.message : String(error))
      })
    )
  })

export const programLoop = (id: string, resolved: { readonly layer: LoopLayer; readonly entry: KitLoop }) => {
  const manifest = RuntimeType.isJsonObject(resolved.entry.manifest) ? resolved.entry.manifest : {}
  const offers = Array.isArray(manifest.offers) ? manifest.offers : []

  return {
    manifest,
    loop: {
      id,
      title: RuntimeType.isString(manifest.title) ? manifest.title : id,
      ...(RuntimeType.isString(manifest.version) ? { version: manifest.version } : undefined),
      ...(Schema.is(LoopDescription)(manifest.description) ? { description: manifest.description } : undefined),
      layer: resolved.layer,
      digest: resolved.entry.digest,
      ...(RuntimeType.isString(manifest.outcome) ? { outcome: manifest.outcome } : undefined),
      offers: offers.flatMap(offer =>
        RuntimeType.isJsonObject(offer) &&
        RuntimeType.isString(offer.id) &&
        RuntimeType.isString(offer.title) &&
        RuntimeType.isString(offer.loop)
          ? [{ id: offer.id, title: offer.title, loop: offer.loop }]
          : []
      ),
      publishedAt: resolved.entry.publishedAt.toISOString(),
      kit: resolved.entry.kit,
      agents: Option.getOrElse(Schema.decodeUnknownOption(LoopManifest.fields.agents)(manifest.agents), () => ({}))
    } satisfies ProgramLoop
  }
}

const scheduleOffer = (manifest: JsonObject) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(LoopManifest.fields.schedule)(manifest.schedule))

/** The Loops of the Workspace and of each of its Teams, in one read of just their ids and the Schedules they offer. */
const workspaceLoopsOf = (db: Reader, workspaceId: string) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({
        teamId: kits.teamId,
        layer: kits.layer,
        carried: sql<JsonValue | null>`${kitVersions.declarationsJson} -> 'carried'`,
        loops: sql<
          readonly { readonly id: JsonValue; readonly schedule: JsonValue }[] | null
        >`(SELECT jsonb_agg(jsonb_build_object('id', loop -> 'id', 'schedule', loop -> 'schedule')) FROM jsonb_path_query(${kitVersions.declarationsJson}, '$.loops[*]') AS loop)`
      })
      .from(kits)
      .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
      .where(eq(kits.workspaceId, workspaceId))
      .orderBy(...kitPrecedence)

    const ownLoops = (teamId: string | null): ReadonlyMap<string, ScheduleOffer | undefined> => {
      const owned = rows.flatMap(({ layer, loops, ...row }) =>
        layer === 'personal' || row.teamId !== teamId
          ? []
          : [
              {
                layer,
                carried: row.carried,
                entries: (loops ?? []).flatMap(({ id, schedule }) =>
                  RuntimeType.isString(id) ? [{ id, offer: scheduleOffer({ schedule }) }] : []
                )
              }
            ]
      )

      return new Map(
        highestKitCopies(owned, 'loops')
          .flatMap(({ entries }) => entries)
          // The first Kit to declare an id wins it, and a Map keeps the last.
          .toReversed()
          .map(({ id, offer }) => [id, offer])
      )
    }

    const ofWorkspace = ownLoops(null)

    const ofTeams = new Map(
      [...new Set(rows.map(({ teamId }) => teamId))].flatMap(teamId =>
        teamId === null ? [] : [[teamId, new Map([...ofWorkspace, ...ownLoops(teamId)])] as const]
      )
    )

    const loopsOf: LoopsOf = teamId => (teamId === null ? undefined : ofTeams.get(teamId)) ?? ofWorkspace

    return loopsOf
  })

/**
 * Each Loop as it resolves for a Workspace and Team, with its layer, digest, the Schedule it offers with each place it is
 * turned on, and every Schedule of it, whichever Team's the reader may see.
 */
export const programLoops = (db: Reader, scope: LoopScope) =>
  Effect.gen(function* () {
    const listings = yield* loopListings(db, scope)
    const ids = [...new Set(LoopLayers.flatMap(layer => listings[layer].map(listing => listing.id)))].sort()

    const loops = ids.flatMap(id => {
      const found = resolveLayered(id, listings)

      return found === undefined ? [] : [programLoop(id, found).loop]
    })

    const schedules = yield* loopSchedules(db, {
      workspaceId: scope.workspaceId,
      teamId: scope.teamId,
      loopIds: ids,
      loopsOf: yield* workspaceLoopsOf(db, scope.workspaceId),
      now: yield* currentDate
    })

    return loops.map((loop): ProgramLoopListing => ({
      ...loop,
      ...(schedules.get(loop.id) ?? { schedules: [] })
    }))
  })

/** The Workspace's Schedules that start no Loop their Team, or the Workspace, has. */
export const unboundSchedules = (db: Reader, workspaceId: string) =>
  Effect.flatMap(workspaceLoopsOf(db, workspaceId), loopsOf => schedulesWithoutLoop(db, workspaceId, loopsOf))

/** Refuses a Loop that neither the Workspace nor any of its Teams has deployed. */
export const requireDeployedLoop = (db: Reader, input: { readonly workspaceId: string; readonly loop: string }) =>
  Effect.flatMap(
    db
      .select({ id: kitVersions.id })
      .from(kits)
      .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
      .where(
        and(
          eq(kits.workspaceId, input.workspaceId),
          sql`jsonb_path_exists(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop)', jsonb_build_object('loop', ${input.loop}::text))`
        )
      )
      .limit(1),
    ([found]) =>
      found === undefined
        ? Effect.fail(
            new ApplicationError(
              'loop_not_deployed',
              `The Loop "${input.loop}" is not deployed in this Workspace. Deploy it first, then save the template.`
            )
          )
        : Effect.void
  )

/** A Loop manifest's outline; none for a Loop built before the build read outlines. */
export const manifestOutline = (manifest: JsonValue | undefined) =>
  RuntimeType.isJsonObject(manifest)
    ? Option.getOrUndefined(Schema.decodeUnknownOption(LoopOutline)(manifest.outline))
    : undefined

/** The Loop an id resolves to, with the Agent each of its roles uses and its When Clauses, on or off in a Team. */
export const programLoopDetail = (db: Reader, input: LoopScope & { readonly loop: string }) =>
  Effect.gen(function* () {
    const resolved = resolveLayered(input.loop, yield* loopListings(db, input))

    if (resolved === undefined) return undefined
    const { manifest, loop } = programLoop(input.loop, resolved)
    const outline = manifestOutline(manifest)
    const isOn = input.teamId === undefined ? undefined : yield* teamWhenClauseSwitches(db, input.teamId)
    const offBy = yield* whenClausesOff(db, input)
    const declared = Option.getOrElse(Schema.decodeUnknownOption(LoopManifest.fields.when)(manifest.when), () => [])

    return {
      ...loop,
      ...callableLoopOf(input.loop, manifest),
      ...(outline === undefined ? undefined : { outline, ...loopSteps(outline) }),
      when: declared.map(clause => {
        const name = whenClauseName(clause)
        const off = offBy(input.loop, name, formerWhenClauseName(clause, declared))
        const named = { ...clause, name, ...(off === undefined ? undefined : { offBy: off }) }

        return isOn === undefined
          ? named
          : { ...named, on: isOn({ loop: input.loop, event: clause.event, optIn: clause.optIn }) }
      }),
      ...(yield* schedulesOfLoop(db, {
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        loopId: input.loop,
        loopsOf: yield* workspaceLoopsOf(db, input.workspaceId),
        now: yield* currentDate
      }))
    } satisfies NonNullable<LoopDetail['resolved']>
  })

/**
 * The manifest a Run was admitted with: its Kit version's declaration of its Loop. Postgres picks the Loop out, so
 * the rest of the Kit's declarations stay in the database.
 */
export const runManifest = (db: Reader, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    if (run.kitVersionId === null) return undefined

    const [declared] = yield* db
      .select({
        manifest: sql<JsonValue | null>`jsonb_path_query_first(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop)', jsonb_build_object('loop', ${run.loopId}::text))`
      })
      .from(kitVersions)
      .where(eq(kitVersions.id, run.kitVersionId))
      .limit(1)

    return declared?.manifest ?? undefined
  })

/**
 * runManifest for many Runs, reading each Kit version they share once, and without the Loops' outlines, which are most
 * of a Kit's megabytes.
 */
export const runManifests = (db: Reader, rows: readonly (typeof runs.$inferSelect)[]) =>
  Effect.gen(function* () {
    const versionIds = [...new Set(rows.flatMap(run => (run.kitVersionId === null ? [] : [run.kitVersionId])))]

    const loopIds = [...new Set(rows.map(run => run.loopId))]

    const declared =
      versionIds.length === 0
        ? []
        : yield* db
            .select({
              id: kitVersions.id,
              loops: sql<JsonObject>`(select coalesce(jsonb_object_agg(picked.id, picked.manifest), '{}'::jsonb) from (select distinct on (loop.value ->> 'id') loop.value ->> 'id' as id, loop.value - 'outline' as manifest from jsonb_path_query(${kitVersions.declarationsJson}, '$.loops[*] ? (@.type() == "object")') with ordinality as loop(value, place) where ${inArray(sql`loop.value ->> 'id'`, loopIds)} order by loop.value ->> 'id', loop.place) as picked)`
            })
            .from(kitVersions)
            .where(inArray(kitVersions.id, versionIds))

    const loopsOf = new Map(declared.map(version => [version.id, new Map(Object.entries(version.loops))]))

    return (run: typeof runs.$inferSelect) =>
      run.kitVersionId === null ? undefined : loopsOf.get(run.kitVersionId)?.get(run.loopId)
  })

export const declaredNetwork = (manifest: JsonValue | undefined) =>
  RuntimeType.isJsonObject(manifest) ? decodeNetwork(manifest.network) : undefined

const decodeNetwork = (network: JsonValue | undefined) =>
  Schema.decodeUnknownOption(AgentSandboxNetwork)(network).pipe(Option.getOrUndefined)

/** The Secrets a Loop's manifest declares. */
export const declaredSecrets = (manifest: JsonValue | undefined) => {
  const secrets = RuntimeType.isJsonObject(manifest) ? manifest.secrets : undefined

  return Array.isArray(secrets) ? secrets.filter(RuntimeType.isString) : []
}
