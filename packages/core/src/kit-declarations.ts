import * as Schema from 'effect/Schema'
import { AgentSandboxNetwork } from './agent-sandbox-policy'
import { canonicalJson } from './loop-version'
import { KitDigest, KitName } from './kit'
import { AgentCapabilities, AgentEfforts } from './loop-layers'
import { AgentFallback, LoopDescription, LoopVersion, ProgramLoop } from './loop'
import { LoopInputField } from './loop-input-fields'
import { LoopOutline } from './loop-outline'
import { LoopDisplayStep, LoopStepsSource } from './display-step'
import { ReadProjectCapability } from './mission-persisted-values'
import { RoutingRole, WorkDomain } from './model-routing'
import { PolicyValue } from './policy'
import { TaskOutcome } from './task-outcome'
import type { JsonObject, JsonValue } from './runtime-type'
import {
  isScheduleRule,
  ScheduleRule,
  ScheduleMisfirePolicies,
  ScheduleOverlapPolicies,
  type ScheduleMisfirePolicy,
  type ScheduleOverlapPolicy
} from './schedule'

/** `task`: a Run is held to its Task's goal and done-when list; otherwise to the declared ones. */
export const LoopIntent = Schema.Union([
  Schema.Literal('task'),
  Schema.Struct({
    goal: Schema.String.check(Schema.makeFilter((goal: string) => goal.trim() !== '' || 'a non-blank goal')),
    doneWhen: Schema.Array(Schema.String)
  })
])

export const LoopCapabilities = [
  'agent_work',
  'ask',
  'call',
  'verify',
  'change_request',
  'write_back',
  'post_comment',
  'create_tasks',
  'create_branch',
  'merge_change_request',
  'approve_change_request',
  'publish_release',
  'read_transcripts',
  'read_change_request',
  'measure',
  'claim',
  'propose',
  ReadProjectCapability.literal,
  'draft_update',
  'record_measure',
  'run_command',
  /** Brings the repository's Surfaces up for its Steps, with the Secrets their approved prepare hooks name. */
  'surfaces'
] as const

/** The roles a Loop can declare; the control plane gives a role's powers to any Loop that declares it. */
export const LoopRoles = ['review', 'release'] as const

export type LoopRole = (typeof LoopRoles)[number]

const JsonObject = Schema.Record(Schema.String, Schema.Json)

const SecretName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/))

const EventFilterValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null])

/** A When Clause's name, kebab-case, such as `milestone-done`. */
export const WhenClauseName = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/))

export { eventWhenClauseName, formerWhenClauseName, whenClauseName } from './when-clause-name'

/** Starts a Run on a matching Event, binding Event payload paths into the Loop Input. */
export const WhenClause = Schema.Struct({
  /** Unique in its Loop; a manifest built before When Clauses had names has none, and is named by its Event. */
  name: Schema.optionalKey(WhenClauseName),
  event: Schema.String,
  filter: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([EventFilterValue, Schema.Array(EventFilterValue)]))
  ),
  input: Schema.Record(Schema.String, Schema.String),
  /** Loop Input fields every Run it starts gets, under the bound ones. */
  values: Schema.optionalKey(JsonObject),
  /** Starts no Run in a Team until the Team turns it on. */
  optIn: Schema.optionalKey(Schema.Boolean),
  /** What a Team gets when it turns it on, in a sentence. */
  description: Schema.optionalKey(Schema.String)
})

/** What a Loop's bundle needs of the Kitman that runs it, as the SDK it was built with names it. */
export const LoopRequirements = Schema.Struct({
  /** Every host Step that SDK can call. */
  hostSteps: Schema.Array(Schema.String),
  /** The Kitman release that SDK belongs to; an SDK run from a checkout knows none. */
  kitman: Schema.optionalKey(Schema.String)
})

export type LoopRequirements = typeof LoopRequirements.Type

export const LoopScheduleScopes = ['workspace', 'team-repository'] as const

export type LoopScheduleScope = (typeof LoopScheduleScopes)[number]

/** A Schedule a Loop offers; `team-repository` turns on per Team and RepoBinding, `workspace` (the default) once. */
export const LoopScheduleOffer = Schema.Struct({
  rule: ScheduleRule,
  timezone: Schema.String,
  scope: Schema.optionalKey(Schema.Literals(LoopScheduleScopes))
})

export type LoopScheduleOffer = typeof LoopScheduleOffer.Type

/** What the control plane reads from a Loop without running it. */
export const LoopManifest = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  version: Schema.optionalKey(LoopVersion),
  description: Schema.optionalKey(LoopDescription),
  input: JsonObject,
  output: JsonObject,
  outcome: Schema.optionalKey(TaskOutcome),
  /** The role whose Input and Output fields the Loop's schemas carry, so the control plane reads them. */
  role: Schema.optionalKey(Schema.Literals(LoopRoles)),
  agents: Schema.Record(Schema.String, Schema.String),
  checkout: Schema.Literals(['none', 'read', 'write']),
  when: Schema.Array(WhenClause),
  offers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      loop: Schema.String,
      /** The Output field holding the offered Loop's Input; the offer shows only when the Output has it. */
      from: Schema.optionalKey(Schema.String)
    })
  ),
  capabilities: Schema.Array(Schema.Literals(LoopCapabilities)),
  /** The Loop's own capabilities, when the Loops it calls add others to `capabilities`. */
  ownCapabilities: Schema.optionalKey(Schema.Array(Schema.Literals(LoopCapabilities))),
  /** The names of the Secrets the Loop reads. */
  secrets: Schema.optionalKey(Schema.Array(SecretName)),
  /** The hosts the program calls besides Kitman, or `open`. */
  network: Schema.optionalKey(AgentSandboxNetwork),
  /** A Schedule a Workspace can turn on for the Loop; it is off until someone does. */
  schedule: Schema.optionalKey(LoopScheduleOffer),
  /** What a Run of the Loop is held to; a manifest built before it has none. */
  intent: Schema.optionalKey(LoopIntent),
  /** Whenever the Loop's own review judged the Task's scope, its Output holds that scope as `scope` and the head it delivered as `revision`. */
  reviewsScope: Schema.optionalKey(Schema.Boolean),
  /** The Steps, branches, repeats and ends the build read from `run`'s source; a manifest built before it has none. */
  outline: Schema.optionalKey(LoopOutline),
  /** A manifest built before it has none. */
  requires: Schema.optionalKey(LoopRequirements)
})

export type LoopManifest = typeof LoopManifest.Type

/** Where an offered Schedule is turned on: one opt-in for the Workspace, or one for each Team and repository. */
export const OfferedScheduleOptIn = Schema.Struct({
  team: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
  repository: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** The person who turned it on, whom its scheduled Runs act for. */
  by: Schema.String,
  nextRunAt: Schema.optionalKey(Schema.String)
})

export type OfferedScheduleOptIn = typeof OfferedScheduleOptIn.Type

/** The Schedule a Loop offers, with each place it is turned on; `on` and `nextRunAt` read the soonest of them. */
export const OfferedSchedule = Schema.Struct({
  ...LoopScheduleOffer.fields,
  on: Schema.Boolean,
  nextRunAt: Schema.optionalKey(Schema.String),
  optIns: Schema.Array(OfferedScheduleOptIn)
})

export type OfferedSchedule = typeof OfferedSchedule.Type

const NamedRecord = Schema.Struct({ id: Schema.String, name: Schema.String })

const scheduleTiming = {
  rule: ScheduleRule,
  timezone: Schema.String,
  /** The rule in words, at `timezone`'s times: "Every Monday at 09:00". */
  ruleText: Schema.String
}

/**
 * A Schedule of a Loop. An `offered` one comes from the Loop's Kit, once for each place it was ever turned on, or once
 * as `offered` when the reader sees none; `loops.setSchedule` switches it with its scope. Where the Loop no longer
 * offers it, it is listed while `on` and can only be turned off. A `team` one is a Team's own, which
 * `schedules.setEnabled` switches by `scheduleId`.
 */
export const LoopSchedule = Schema.Union([
  Schema.Struct({
    source: Schema.Literal('offered'),
    ...scheduleTiming,
    state: Schema.Literals(['on', 'offered', 'off']),
    /** A `team-repository` one names both once it was turned on there. */
    scope: Schema.Struct({
      kind: Schema.Literals(LoopScheduleScopes),
      team: Schema.optionalKey(NamedRecord),
      repository: Schema.optionalKey(NamedRecord)
    })
  }),
  Schema.Struct({
    source: Schema.Literal('team'),
    scheduleId: Schema.String,
    name: Schema.optionalKey(Schema.String),
    ...scheduleTiming,
    state: Schema.Literals(['on', 'off']),
    scope: Schema.Struct({
      kind: Schema.Literal('team'),
      team: NamedRecord,
      repository: Schema.optionalKey(NamedRecord)
    })
  })
])

export type LoopSchedule = typeof LoopSchedule.Type

/**
 * A Schedule with no Loop to start: a Team's from before Schedules named one, one whose Loop its Team, or the Workspace,
 * no longer has, or the one a Vision's catalog measure records on. The first two start nothing.
 */
export const UnboundSchedule = Schema.Struct({
  scheduleId: Schema.String,
  name: Schema.optionalKey(Schema.String),
  team: Schema.optionalKey(NamedRecord),
  repository: Schema.optionalKey(NamedRecord),
  /** The missing Loop it names. */
  loopId: Schema.optionalKey(Schema.String),
  /** An opt-in to the Schedule the missing Loop offered; `loops.setSchedule` turns it off with its Team and repository. */
  offered: Schema.optionalKey(Schema.Literal(true)),
  /** The measure whose settings set and stop it; `schedules.setEnabled` refuses it. */
  measure: Schema.optionalKey(Schema.Struct({ id: Schema.String, visionId: Schema.String })),
  ...scheduleTiming,
  state: Schema.Literals(['on', 'off'])
})

export type UnboundSchedule = typeof UnboundSchedule.Type

export const UnboundScheduleList = Schema.Struct({ items: Schema.Array(UnboundSchedule) })

export type UnboundScheduleList = typeof UnboundScheduleList.Type

/** A Loop as the catalog lists it, with the Schedule it offers and every Schedule of it the reader may see. */
export const ProgramLoopListing = Schema.Struct({
  ...ProgramLoop.fields,
  schedule: Schema.optionalKey(OfferedSchedule),
  schedules: Schema.Array(LoopSchedule)
})

export type ProgramLoopListing = (typeof ProgramLoopListing)['Type']

export const ProgramLoopList = Schema.Struct({ items: Schema.Array(ProgramLoopListing) })

export type ProgramLoopList = (typeof ProgramLoopList)['Type']

/** A way a Loop's Run can end, as its outline reads it: a returned `status`, a failure's tag, or one left to run time. */
export const LoopEnd = Schema.Struct({
  statuses: Schema.optionalKey(Schema.Array(Schema.String)),
  failure: Schema.optionalKey(Schema.String),
  fails: Schema.optionalKey(Schema.Boolean),
  runtime: Schema.optionalKey(Schema.Boolean)
})

export type LoopEnd = typeof LoopEnd.Type

/** What a caller reads of a Loop before calling it: what it takes, what it gives, what it needs and how it can end. */
export const CallableLoop = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  version: Schema.optionalKey(LoopVersion),
  /** Each top-level Input field, with its description, type, whether it is required and its default. */
  input: Schema.Array(LoopInputField),
  /** The JSON Schema Kitman checks a caller's Input against. */
  inputSchema: Schema.Record(Schema.String, Schema.Json),
  /** The JSON Schema its Output matched. */
  output: Schema.Record(Schema.String, Schema.Json),
  /** Each way its outline says it can end; a Loop built before outlines has none. */
  ends: Schema.optionalKey(Schema.Array(LoopEnd)),
  /** What its Run is granted, the Loops it calls included; a caller's Run must hold all of them. */
  capabilities: Schema.Array(Schema.Literals(LoopCapabilities))
})

export type CallableLoop = typeof CallableLoop.Type

/** A Loop as it resolves where it was asked about, with the Agent each role uses and what starts it. */
export const LoopDetail = Schema.Struct({
  id: Schema.String,
  resolved: Schema.optionalKey(
    Schema.Struct({
      ...ProgramLoop.fields,
      agents: LoopManifest.fields.agents,
      /** Each top-level Input field, with its description, type, whether it is required and its default. */
      input: Schema.Array(LoopInputField),
      /** The Loop's outline, read from its source; a Loop built before outlines has none (ADR-0102). */
      outline: Schema.optionalKey(LoopOutline),
      /** Its Steps by display name; a Loop built before outlines has none (ADR-0118). */
      steps: Schema.optionalKey(Schema.Array(LoopDisplayStep)),
      stepsSource: Schema.optionalKey(LoopStepsSource),
      inputSchema: CallableLoop.fields.inputSchema,
      output: CallableLoop.fields.output,
      ends: CallableLoop.fields.ends,
      capabilities: CallableLoop.fields.capabilities,
      /**
       * Each When Clause; read for a Team, whether its Team's switch starts Runs from it there; and the layer whose
       * Input Default turns it off, which starts none whatever the switch says.
       */
      when: Schema.Array(
        Schema.Struct({
          ...WhenClause.fields,
          on: Schema.optionalKey(Schema.Boolean),
          offBy: Schema.optionalKey(Schema.Literals(['team', 'workspace']))
        })
      ),
      /** The Schedule the Loop offers, and each Team and repository, or the Workspace, that turned it on. */
      schedule: Schema.optionalKey(OfferedSchedule),
      /** Every Schedule of the Loop the reader may see, offered or a Team's. */
      schedules: Schema.Array(LoopSchedule)
    })
  )
})

export type LoopDetail = (typeof LoopDetail)['Type']

/** An Agent as a Kit declares it, with its instructions already read from the repository. */
export const AgentDeclaration = Schema.Struct({
  extends: Schema.optionalKey(Schema.String),
  instructions: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(RoutingRole),
  domain: Schema.optionalKey(WorkDomain),
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  fallbacks: Schema.optionalKey(Schema.Array(AgentFallback)),
  tools: Schema.optionalKey(Schema.Array(Schema.Literals(AgentCapabilities))),
  skills: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  network: Schema.optionalKey(
    Schema.Union([Schema.Struct({ hosts: Schema.Array(Schema.String) }), Schema.Literal('open')])
  ),
  sandbox: Schema.optionalKey(Schema.Literal('docker')),
  webSearch: Schema.optionalKey(PolicyValue),
  toolless: Schema.optionalKey(Schema.Boolean)
})

export type AgentDeclaration = typeof AgentDeclaration.Type

const scheduleFields = {
  name: Schema.String.check(Schema.isMinLength(1)),
  loop: Schema.String,
  /** The Team's key; a Workspace Kit names one, and a Team Kit's Schedules run in its Team. */
  team: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(JsonObject),
  timezone: Schema.String,
  misfire: Schema.optionalKey(Schema.Literals(ScheduleMisfirePolicies)),
  overlap: Schema.optionalKey(Schema.Literals(ScheduleOverlapPolicies))
}

/** A recurring start of a Loop, as a Kit declares it: by cron, or by a daily or weekly calendar rule. */
export const ScheduleDeclaration = Schema.Union([
  Schema.Struct({
    ...scheduleFields,
    /** Five fields, minute hour day-of-month month day-of-week, read in `timezone`. */
    cron: Schema.String.check(
      Schema.makeFilter(cron => isScheduleRule({ cron }) || 'five cron fields, each within its range')
    )
  }),
  Schema.Struct({
    ...scheduleFields,
    rule: Schema.declare((value): value is ScheduleRule => isScheduleRule(value), {
      expected: 'a Schedule rule: frequency daily or weekly, hour, minute, and optionally second and daysOfWeek'
    })
  })
])

export type ScheduleDeclaration = typeof ScheduleDeclaration.Type

/** A Kit a build carries: itself or one it builds on, its setup archive's digest, and the Loops and Agents it brings. */
export const CarriedKit = Schema.Struct({
  name: KitName,
  version: Schema.String.check(Schema.isMinLength(1)),
  setup: KitDigest,
  loops: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String)
})

export type CarriedKit = typeof CarriedKit.Type

/** A Step a Kit defines with `step`: its payload, results and errors as JSON Schema. */
export const StepManifest = Schema.Struct({
  name: Schema.String,
  payload: JsonObject,
  success: JsonObject,
  error: JsonObject
})

export type StepManifest = typeof StepManifest.Type

/** Everything a Kit declares, as its build encodes it and Kitman decodes it. */
export const KitDeclarations = Schema.Struct({
  loops: Schema.Array(LoopManifest),
  /** The Steps the built Kit itself defines, each name once. */
  steps: Schema.optionalKey(Schema.Array(StepManifest)),
  agents: Schema.Record(Schema.String, AgentDeclaration),
  schedules: Schema.optionalKey(Schema.Record(Schema.String, ScheduleDeclaration)),
  /** The built Kit first, then each Kit it builds on, once. */
  carried: Schema.optionalKey(Schema.Array(CarriedKit))
})

export type KitDeclarations = typeof KitDeclarations.Type

/** What a deploy does to one kind of record, by id. */
export type KitChanges = {
  readonly created: readonly string[]
  readonly changed: readonly string[]
  readonly removed: readonly string[]
}

/** What a deploy does to records a Kit owns, by key; `adopted` names the live record each key takes over. */
export type KitRecordChanges = KitChanges & {
  readonly adopted: readonly { readonly key: string; readonly id: string }[]
}

/** A Schedule as it is live, and as a Kit last deployed it. */
export type ScheduleRecord = {
  readonly name?: string
  readonly loop: string
  readonly teamId: string
  readonly input: JsonValue
  readonly rule: ScheduleRule
  readonly timezone: string
  readonly misfire: ScheduleMisfirePolicy
  readonly overlap: ScheduleOverlapPolicy
  readonly status: 'published' | 'disabled' | 'archived'
}

/** One version of a live record: its value, and who made it when. */
export type RecordChange<V> = {
  readonly value: V
  /** Unknown for records that keep no author. */
  readonly by?: { readonly actorType: string; readonly actorId: string }
  readonly at: string
}

export type RecordSnapshot<V> = {
  readonly owned: readonly OwnedRecord<V>[]
  readonly unowned: readonly { readonly id: string; readonly value: V }[]
}

/** A record a Kit owns; `history` runs oldest first and ends with the live value. */
export type OwnedRecord<V> = {
  readonly key: string
  readonly id: string
  readonly deployed: V
  readonly history: readonly RecordChange<V>[]
}

export type KitRecordKind = 'schedule'

export type RecordDrift = {
  readonly kind: KitRecordKind
  readonly key: string
  readonly field: string
  /** As the Kit last deployed it. */
  readonly declared: JsonValue
  readonly live: JsonValue
  readonly changedBy?: NonNullable<RecordChange<JsonObject>['by']>
  readonly changedAt?: string
}

export type KitPlanConflict =
  | {
      readonly kind: 'id_taken'
      readonly resource: 'loop' | 'agent'
      readonly id: string
      /** The other Kit in the layer that declares it. */
      readonly kit: string
    }
  | { readonly kind: 'not_for_team'; readonly declaration: string }
  | {
      readonly kind: 'schedule_team'
      readonly key: string
      /** `missing` in a Workspace Kit, `not_allowed` in a Team Kit, `unknown` for no such Team. */
      readonly problem: 'missing' | 'not_allowed' | 'unknown'
    }
  | { readonly kind: 'loop_unresolved'; readonly record: 'schedule'; readonly key: string; readonly loop: string }

/** A Loop or Agent the deploy removes that a record outside the Kit still names. */
export type KitPlanWarning = {
  readonly kind: 'still_named'
  readonly resource: 'loop' | 'agent'
  readonly id: string
  readonly record: string
}

/** A plan with conflicts cannot deploy. */
export type KitPlan = {
  readonly loops: KitChanges
  readonly agents: KitChanges
  readonly schedules: KitRecordChanges
  readonly drift: readonly RecordDrift[]
  readonly conflicts: readonly KitPlanConflict[]
  readonly warnings: readonly KitPlanWarning[]
}

const { requires: _requires, ...comparedLoopFields } = LoopManifest.fields

/** A Loop's requirements change with each release of the SDK that builds it, which changes nothing a plan shows. */
const sameLoop = Schema.toEquivalence(Schema.Struct(comparedLoopFields))

const sameAgent = Schema.toEquivalence(AgentDeclaration)

const same = <T>(a: T, b: T) => canonicalJson(a) === canonicalJson(b)

const changes = <T>(
  current: ReadonlyMap<string, T>,
  next: ReadonlyMap<string, T>,
  equal: (a: T, b: T) => boolean
): KitChanges => {
  const ids = (keep: (id: string) => boolean, from: ReadonlyMap<string, T>) => [...from.keys()].filter(keep).sort()

  return {
    created: ids(id => !current.has(id), next),
    changed: ids(id => {
      const before = current.get(id)
      const after = next.get(id)

      return before !== undefined && after !== undefined && !equal(before, after)
    }, next),
    removed: ids(id => !next.has(id), current)
  }
}

/** A Kit's layer, and where it puts its Schedules. */
export type KitPlanScope =
  | { readonly layer: 'team'; readonly teamId: string }
  | {
      readonly layer: 'workspace'
      /** The Workspace's Teams, by key. */
      readonly teams: ReadonlyMap<string, string>
    }

/** The Team a declared Schedule runs in, or why it has none. */
export const scheduleTeam = (
  declaration: ScheduleDeclaration,
  scope: KitPlanScope
): { readonly teamId: string } | { readonly problem: 'missing' | 'not_allowed' | 'unknown' } => {
  if (scope.layer === 'team')
    return declaration.team === undefined ? { teamId: scope.teamId } : { problem: 'not_allowed' }

  if (declaration.team === undefined) return { problem: 'missing' }
  const teamId = scope.teams.get(declaration.team)

  return teamId === undefined ? { problem: 'unknown' } : { teamId }
}

/** The live Schedule a declaration asks for. */
export const scheduleRecord = (declaration: ScheduleDeclaration, teamId: string): ScheduleRecord => ({
  name: declaration.name,
  loop: declaration.loop,
  teamId,
  input: declaration.input ?? {},
  rule: 'cron' in declaration ? { cron: declaration.cron } : declaration.rule,
  timezone: declaration.timezone,
  misfire: declaration.misfire ?? 'skip',
  overlap: declaration.overlap ?? 'skip',
  status: 'published'
})

/** The fields where a record's live value left what was deployed, each with the version that last changed it. */
export const recordDrift = (kind: RecordDrift['kind'], owned: OwnedRecord<JsonObject>): RecordDrift[] => {
  const live = owned.history.at(-1)?.value

  if (live === undefined) return []
  const fields = [...new Set([...Object.keys(owned.deployed), ...Object.keys(live)])].sort()

  return fields.flatMap(field => {
    if (same(owned.deployed[field], live[field])) return []

    const changer = owned.history.findLast(
      (change, index) => index === 0 || !same(change.value[field], owned.history[index - 1]?.value[field])
    )

    return [
      {
        kind,
        key: owned.key,
        field,
        declared: owned.deployed[field] ?? null,
        live: live[field] ?? null,
        ...(changer === undefined ? undefined : { changedAt: changer.at }),
        ...(changer?.by === undefined ? undefined : { changedBy: changer.by })
      }
    ]
  })
}

/**
 * What a deploy does to one kind of record a Kit owns. A key declared with no value cannot be placed, so it is
 * neither changed nor adopted; `adoptable` names the unowned record a first deploy takes over for a key.
 */
const ownedRecordChanges = <V>(input: {
  readonly declared: readonly (readonly [key: string, value: V | undefined])[]
  readonly owned: readonly OwnedRecord<V>[]
  readonly adoptable?: ((key: string, value: V) => readonly string[]) | undefined
}): KitRecordChanges => {
  const owned = new Map(input.owned.map(record => [record.key, record] as const))
  const declaredKeys = new Set(input.declared.map(([key]) => key))
  const adopted: { key: string; id: string }[] = []
  const created: string[] = []
  const changed: string[] = []

  for (const [key, value] of input.declared.toSorted(([a], [b]) => a.localeCompare(b))) {
    const record = owned.get(key)

    if (record !== undefined) {
      if (value !== undefined && !same(record.deployed, value)) changed.push(key)
      continue
    }

    const id =
      value === undefined
        ? undefined
        : input.adoptable?.(key, value).find(candidate => !adopted.some(adoption => adoption.id === candidate))

    if (id === undefined) created.push(key)
    else adopted.push({ key, id })
  }

  return {
    created,
    changed,
    removed: [...owned.keys()].filter(key => !declaredKeys.has(key)).sort(),
    adopted
  }
}

/**
 * Compares a Kit's current declarations with new ones. `others` are the other Kits in the same layer,
 * `elsewhere` what the layers beneath it declare, and `otherDeclarations` the kinds the new version declares besides
 * Loops, Agents and Schedules. `schedules` holds the Schedules the Kit owns and, for adoption, those no Kit owns;
 * `outside` the records outside the Kit that name a Loop or Agent.
 */
export const planKitDeploy = (input: {
  readonly scope: KitPlanScope
  readonly current?: KitDeclarations
  readonly next: KitDeclarations
  readonly otherDeclarations?: readonly string[]
  readonly others: readonly {
    readonly name: string
    readonly loops: readonly string[]
    readonly agents: readonly string[]
  }[]
  readonly elsewhere?: { readonly loops: readonly string[]; readonly agents: readonly string[] }
  readonly schedules?: {
    readonly owned: readonly OwnedRecord<ScheduleRecord>[]
    readonly unowned: readonly { readonly id: string; readonly value: ScheduleRecord }[]
  }
  readonly outside?: readonly { readonly record: string; readonly loop?: string; readonly agent?: string }[]
}): KitPlan => {
  const loopsOf = (declared: KitDeclarations | undefined) =>
    new Map((declared?.loops ?? []).map(loop => [loop.id, loop] as const))

  const agentsOf = (declared: KitDeclarations | undefined) => new Map(Object.entries(declared?.agents ?? {}))

  const taken = (resource: 'loop' | 'agent', ids: readonly string[]): KitPlanConflict[] =>
    ids.flatMap(id => {
      const owner = input.others.find(other => (resource === 'loop' ? other.loops : other.agents).includes(id))

      return owner === undefined ? [] : [{ kind: 'id_taken', resource, id, kit: owner.name }]
    })

  const loops = changes(loopsOf(input.current), loopsOf(input.next), sameLoop)
  const agents = changes(agentsOf(input.current), agentsOf(input.next), sameAgent)

  const resolvable = (resource: 'loop' | 'agent') =>
    new Set([
      ...(resource === 'loop' ? input.next.loops.map(loop => loop.id) : Object.keys(input.next.agents)),
      ...input.others.flatMap(other => (resource === 'loop' ? other.loops : other.agents)),
      ...((resource === 'loop' ? input.elsewhere?.loops : input.elsewhere?.agents) ?? [])
    ])

  const resolvableLoops = resolvable('loop')
  const resolvableAgents = resolvable('agent')

  const scheduleConflicts: KitPlanConflict[] = []

  const placedSchedules = Object.entries(input.next.schedules ?? {}).map(([key, declaration]) => {
    const placed = scheduleTeam(declaration, input.scope)

    if ('problem' in placed) scheduleConflicts.push({ kind: 'schedule_team', key, problem: placed.problem })

    if (!resolvableLoops.has(declaration.loop))
      scheduleConflicts.push({ kind: 'loop_unresolved', record: 'schedule', key, loop: declaration.loop })

    return [key, 'teamId' in placed ? scheduleRecord(declaration, placed.teamId) : undefined] as const
  })

  const schedules = ownedRecordChanges({
    declared: placedSchedules,
    owned: input.schedules?.owned ?? [],
    adoptable:
      input.current === undefined
        ? (_, value) =>
            (input.schedules?.unowned ?? [])
              .filter(live => live.value.name === value.name && live.value.teamId === value.teamId)
              .map(live => live.id)
        : undefined
  })

  const removedIds = { loop: new Set(loops.removed), agent: new Set(agents.removed) }

  const warnings = (input.outside ?? []).flatMap((reference): KitPlanWarning[] =>
    (
      [
        ['loop', reference.loop, resolvableLoops],
        ['agent', reference.agent, resolvableAgents]
      ] as const
    ).flatMap(([resource, id, stillResolves]) =>
      id !== undefined && removedIds[resource].has(id) && !stillResolves.has(id)
        ? [{ kind: 'still_named' as const, resource, id, record: reference.record }]
        : []
    )
  )

  return {
    loops,
    agents,
    schedules,
    drift: (input.schedules?.owned ?? []).flatMap(record => recordDrift('schedule', record)),
    conflicts: [
      ...taken(
        'loop',
        input.next.loops.map(loop => loop.id)
      ),
      ...taken('agent', Object.keys(input.next.agents)),
      ...(input.scope.layer === 'team'
        ? (input.otherDeclarations ?? []).map(declaration => ({ kind: 'not_for_team' as const, declaration }))
        : []),
      ...scheduleConflicts
    ],
    warnings
  }
}
