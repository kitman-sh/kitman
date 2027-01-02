import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import type { JsonValue } from './runtime-type'

/** What an id in an Event or a PM action can name. */
export const EntityKinds = [
  'person',
  'agent',
  'task',
  'mission',
  'vision',
  'workflow_state',
  'runner',
  'run',
  'release'
] as const

export type EntityKind = (typeof EntityKinds)[number]

export type EntityId = { readonly kind: EntityKind; readonly id: string }

/** An id a read returned, with the name to show for it. */
export const EntityRef = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(EntityKinds),
    name: Schema.Null,
    /** The reader may not see it, or it is gone. */
    hidden: Schema.Literal(true)
  }),
  Schema.Struct({ id: Schema.String, kind: Schema.Literal('task'), key: Schema.String, name: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal('run'),
    /** Its Loop's title. */
    name: Schema.String,
    taskKey: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(['person', 'agent', 'mission', 'vision', 'workflow_state', 'runner', 'release']),
    name: Schema.String
  })
])

export type EntityRef = typeof EntityRef.Type

/** What the id under each payload field names, whichever Event, Task change or PM fact holds it. */
const fieldKinds: ReadonlyMap<string, EntityKind> = new Map(
  Object.entries({
    userId: 'person',
    personId: 'person',
    requestedBy: 'person',
    assigneeId: 'person',
    previousAssigneeId: 'person',
    closedByUserId: 'person',
    delegatedByUserId: 'person',
    agentIdentityId: 'agent',
    taskId: 'task',
    taskIds: 'task',
    blockerTaskId: 'task',
    splitOffTaskId: 'task',
    gateTaskId: 'task',
    parentId: 'task',
    previousParentId: 'task',
    missionId: 'mission',
    projectId: 'mission',
    previousProjectId: 'mission',
    visionId: 'vision',
    stateId: 'workflow_state',
    fromStateId: 'workflow_state',
    toStateId: 'workflow_state',
    runnerId: 'runner',
    runId: 'run',
    runIds: 'run',
    parentRunId: 'run',
    childRunId: 'run',
    startedRunId: 'run',
    startedByRunId: 'run',
    failedChildRunId: 'run',
    retriedByRunId: 'run',
    deployRunId: 'run',
    byRunId: 'run',
    releaseId: 'release'
  } as const)
)

/** The Event types whose `from` and `to` hold ids, and what those name. */
const changedKinds: ReadonlyMap<string, EntityKind> = new Map([
  ['mission.vision_changed', 'vision'],
  ['mission.lead_changed', 'person'],
  ['vision.owner_changed', 'person']
])

const idsUnder = (value: JsonValue | undefined, kind: EntityKind): readonly EntityId[] =>
  (Array.isArray(value) ? value : [value]).flatMap(id => (RuntimeType.isString(id) && id !== '' ? [{ kind, id }] : []))

/** Every id `payload` holds, at any depth, with what it names; `type` is the Event type that carries it. */
export const idsNamedIn = (payload: JsonValue | undefined, type?: string): readonly EntityId[] => {
  if (Array.isArray(payload)) return payload.flatMap(item => idsNamedIn(item, type))

  if (!RuntimeType.isJsonObject(payload)) return []

  const changed = type === undefined ? undefined : changedKinds.get(type)

  return Object.entries(payload).flatMap(([field, value]) => {
    const kind = fieldKinds.get(field) ?? (field === 'from' || field === 'to' ? changed : undefined)

    if (kind !== undefined) return idsUnder(value, kind)

    if (field === 'otherTask' && RuntimeType.isJsonObject(value)) return idsUnder(value.id, 'task')

    return idsNamedIn(value)
  })
}

const runActorPrefix = 'run:'

/** The agent ids Kitman acts under itself; no agent has one. */
export const kitmanActorIds = {
  pmSubject: 'kitman-pm-subject',
  taskBlockers: 'kitman-task-blockers',
  oversight: 'kitman-oversight',
  disposal: 'kitman-disposal'
} as const

const isKitmanActorId = (id: string) => Object.values<string>(kitmanActorIds).includes(id)

type RecordedActor = {
  readonly type: 'human' | 'agent' | 'delegated_agent' | 'runner' | 'system'
  readonly id: string
  readonly delegatedByUserId?: string | undefined
  readonly runnerId?: string | undefined
}

/** Who acted: the person behind a tool, the Run an agent worked in, a Runner or an agent; nobody when Kitman did. */
export const actorEntity = (actor: RecordedActor): EntityId | undefined => {
  switch (actor.type) {
    case 'human':
      return { kind: 'person', id: actor.id }
    case 'delegated_agent':
      return actor.delegatedByUserId === undefined
        ? { kind: 'agent', id: actor.id }
        : { kind: 'person', id: actor.delegatedByUserId }
    case 'runner':
      return { kind: 'runner', id: actor.runnerId ?? actor.id }
    case 'agent':
      if (isKitmanActorId(actor.id)) return undefined

      return actor.id.startsWith(runActorPrefix)
        ? { kind: 'run', id: actor.id.slice(runActorPrefix.length) }
        : { kind: 'agent', id: actor.id }
    case 'system':
      return undefined
  }
}

export const actorEntities = (actor: RecordedActor | undefined): readonly EntityId[] => {
  const entity = actor === undefined ? undefined : actorEntity(actor)

  return entity === undefined ? [] : [entity]
}

type RunActor = {
  readonly actorType: 'human' | 'agent' | 'delegated_agent' | 'runner'
  readonly actorId: string
  readonly delegatedByUserId?: string | undefined
  readonly runnerId?: string | undefined
}

export const actorOfRunEvent = ({ actorType, actorId, ...actor }: RunActor): RecordedActor => ({
  ...actor,
  type: actorType,
  id: actorId
})

export const distinctEntities = (ids: readonly EntityId[]): readonly EntityId[] => [
  ...new Map(ids.map(entity => [`${entity.kind}:${entity.id}`, entity])).values()
]
