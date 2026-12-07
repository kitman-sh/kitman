import type { JsonObject, JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'

// mission-rename's migration, and only it, converts stored Project-shaped values with these; each leaves a Mission-shaped value as it is.

/** A release trigger, its layer, an Input Default layer or a When Clause name: `project` → `mission`. */
export const toMissionValue = (value: string): string => (value === 'project' ? 'mission' : value)

/** A stored Loop slug: `project-update` → `mission-update`. */
export const toMissionLoopSlug = (slug: string): string => (slug === 'project-update' ? 'mission-update' : slug)

export const toMissionValueOrNull = (value: string | null): string | null =>
  value === null ? null : toMissionValue(value)

/** Why a Run released on merge: `no_project` → `no_mission`. */
export const toMissionFallbackReason = (reason: string): string => (reason === 'no_project' ? 'no_mission' : reason)

const withField = (object: JsonObject, key: string, convert: (value: string) => string): JsonObject => {
  const value = object[key]

  return RuntimeType.isString(value) ? { ...object, [key]: convert(value) } : object
}

const renameKey = (object: JsonObject, from: string, to: string): JsonObject => {
  if (!(from in object) || to in object) return object
  const { [from]: value, ...rest } = object

  return value === undefined ? rest : { ...rest, [to]: value }
}

/** A resolved release trigger: its trigger, its layer and its fallback's reason. */
export const toMissionReleaseTrigger = (resolved: JsonValue): JsonValue => {
  if (!RuntimeType.isJsonObject(resolved)) return resolved
  const converted = withField(withField(resolved, 'trigger', toMissionValue), 'layer', toMissionValue)
  const fallback = converted.fallback

  return RuntimeType.isJsonObject(fallback)
    ? { ...converted, fallback: withField(fallback, 'reason', toMissionFallbackReason) }
    : converted
}

const releaseNames = new Map([
  ['projectId', 'missionId'],
  ['projectName', 'missionName'],
  ['closesProject', 'closesMission']
])

const scopeKeys = ['releaseScope', 'shipped']

/** The converter for a leaf value at this path, by the field names it ends with. */
const leafConverter = (path: readonly string[], scopeNamesMission: boolean) => {
  const last = path.at(-1)
  const parent = path.at(-2)

  if (last === 'kind' && (scopeNamesMission || (parent !== undefined && scopeKeys.includes(parent))))
    return toMissionValue

  if (parent === 'releaseWhen' && (last === 'trigger' || last === 'layer')) return toMissionValue

  if (path.slice(-3).join('.') === 'releaseWhen.fallback.reason') return toMissionFallbackReason

  return undefined
}

const convertLeaf = (value: JsonValue, convert: (value: string) => string): JsonValue =>
  RuntimeType.isString(value)
    ? convert(value)
    : Array.isArray(value)
      ? value.map(item => (RuntimeType.isString(item) ? convert(item) : item))
      : value

const convertRelease = (value: JsonValue, path: readonly string[]): JsonValue => {
  if (Array.isArray(value)) return value.map(item => convertRelease(item, path))

  if (!RuntimeType.isJsonObject(value)) return value
  const scopeNamesMission = 'projectId' in value || 'missionId' in value

  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      const segments = key.split('.').map(segment => releaseNames.get(segment) ?? segment)
      const renamed = segments.join('.')
      const name = renamed !== key && renamed in value ? key : renamed
      const fieldPath = [...path, ...name.split('.')]
      const convert = leafConverter(fieldPath, scopeNamesMission)

      return [name, convert === undefined ? convertRelease(field, fieldPath) : convertLeaf(field, convert)]
    })
  )
}

/**
 * A release.due payload, a Durable Wait's or Loop Event wait's filter, or a Release Run's Input or Output: projectId,
 * projectName and closesProject become missionId, missionName and closesMission at any depth and in dotted filter
 * paths, a Release scope's kind `project` becomes `mission`, and so does its releaseWhen.
 */
export const toMissionReleaseNames = (value: JsonValue): JsonValue => convertRelease(value, [])

/** A Durable Wait's alternatives, each with its own filter. */
export const toMissionWaitAlternatives = <Alternative extends { readonly filter?: JsonValue }>(
  alternatives: readonly Alternative[]
): readonly Alternative[] =>
  alternatives.map(alternative =>
    alternative.filter === undefined
      ? alternative
      : { ...alternative, filter: toMissionReleaseNames(alternative.filter) }
  )

const withLayers = (object: JsonValue | undefined, keys: readonly string[]) =>
  RuntimeType.isJsonObject(object)
    ? keys.reduce((converted, key) => withField(converted, key, toMissionValue), object)
    : object

const toMissionStarter = (starter: JsonValue | undefined) => {
  if (!RuntimeType.isJsonObject(starter) || starter.kind !== 'event') return starter
  const converted = withField(starter, 'whenClause', toMissionValue)

  return starter.type === 'release.due' && starter.payload !== undefined
    ? { ...converted, payload: toMissionReleaseNames(starter.payload) }
    : converted
}

/**
 * A stored Run Context: `project` → `mission`, `project` in its release trigger and base branch layer, and the When
 * Clause and release.due payload of the Event that started it.
 */
export const toMissionRunContext = (context: JsonObject): JsonObject => {
  const converted = { ...renameKey(context, 'project', 'mission') }
  const baseBranch = withLayers(converted.baseBranch, ['layer'])
  const startedBy = toMissionStarter(converted.startedBy)

  if (converted.releaseTrigger !== undefined)
    converted.releaseTrigger = toMissionReleaseTrigger(converted.releaseTrigger)

  if (baseBranch !== undefined) converted.baseBranch = baseBranch

  if (startedBy !== undefined) converted.startedBy = startedBy

  return converted
}

/** A Run's Input layers: each source's layer and When Clause. */
export const toMissionInputSources = <Source extends { readonly layer: string; readonly when?: string }>(
  sources: readonly Source[]
): readonly (Omit<Source, 'layer' | 'when'> & { readonly layer: string; readonly when?: string })[] =>
  sources.map(source => ({
    ...source,
    layer: toMissionValue(source.layer),
    ...(source.when === undefined ? undefined : { when: toMissionValue(source.when) })
  }))

/** A stored Input Default or When Clause switch; `off` and its values are kept, so a disabled start stays disabled. */
export const toMissionInputDefault = <Row extends { readonly loopSlug: string; readonly whenClause: string | null }>(
  row: Row
): Row => ({ ...row, loopSlug: toMissionLoopSlug(row.loopSlug), whenClause: toMissionValueOrNull(row.whenClause) })
