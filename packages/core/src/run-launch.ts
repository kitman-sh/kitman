import type { JsonObject, JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import type { TaskOutcome } from './task-outcome'

export type LaunchOutcome = TaskOutcome

/** Where and how a developer launched: their checkout, and the words they typed. */
export type LaunchContext = {
  /** The Team the request names; it wins over the repository's. */
  readonly teamId?: string
  readonly remoteUrl?: string
  /** A repository chosen outright, as the web's New run form does. */
  readonly repoBindingId?: string
  readonly branch?: string
  readonly words?: string
  /** A Task key in the words is text, as New run from words means them. */
  readonly plainWords?: boolean
}

/** What the control plane knows that a launch may point at. */
export type LaunchCandidates = {
  readonly repositories: readonly {
    readonly repoBindingId: string
    readonly teamId: string | null
    readonly repositoryUrl: string
  }[]
  /** Open ChangeRequests in those repositories. */
  readonly changeRequests: readonly {
    readonly id: string
    readonly repoBindingId: string
    readonly number?: number
    readonly sourceBranch?: string
  }[]
  /** Merged ChangeRequests the words name by `!N`, for a Loop that takes one as `mergedChangeRequestId`. */
  readonly mergedChangeRequests?: readonly {
    readonly id: string
    readonly repoBindingId: string
    readonly number: number
  }[]
}

/** A Task's open ChangeRequest, as a launch names it to a person. */
export type LaunchChangeRequest = {
  readonly id: string
  readonly title: string
  readonly url: string
  readonly repoBindingId: string
}

export type LaunchTask =
  | { readonly kind: 'tracker'; readonly key: string }
  | { readonly kind: 'words'; readonly words: string }

export type InferredLaunch = {
  readonly teamId?: string
  readonly repoBindingId?: string
  readonly branch?: string
  readonly changeRequestId?: string
  /** The Task's open ChangeRequests, when the Loop needs one and only a person can say which. */
  readonly changeRequestChoices?: readonly LaunchChangeRequest[]
  readonly trackerKeys: readonly string[]
  readonly task?: LaunchTask
  readonly outcome?: LaunchOutcome
  /** Loop Input fields; `taskId` is left to whoever makes the Task. */
  readonly input: JsonObject
  /** Required Loop Input fields nothing filled. */
  readonly missing: readonly string[]
}

/** host/owner/name of a git remote, so SSH and HTTPS remotes of one repository match. */
export const repositoryKey = (url: string) =>
  url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):(?!\d+\/)/, '$1/')
    .replace(/^([^/:]+):\d+\//, '$1/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')

/** `!N`, as words name a ChangeRequest by its number. */
const changeRequestReferences = /(?:^|\s)!([1-9][0-9]*)\b/g

/** The ChangeRequest numbers words name as `!N`. */
export const changeRequestNumbersIn = (words: string | undefined) =>
  [...(words ?? '').matchAll(changeRequestReferences)].flatMap(match => (match[1] === undefined ? [] : [match[1]]))

/** The words past the ChangeRequests they name as `!N`; empty when that is all they say. */
export const pastChangeRequestReferences = (words: string | undefined) =>
  (words ?? '').replace(changeRequestReferences, ' ').replace(/\s+/g, ' ').trim()

const trackerKeyPattern = /\b([A-Z][A-Z0-9]{1,9})-([1-9][0-9]*)\b/g

/** Words name keys in capitals; branch names often lower-case them. */
const trackerKeysIn = (text: string | undefined) =>
  [...(text ?? '').matchAll(trackerKeyPattern)].map(match => `${match[1]}-${match[2]}`)

const outcomeWords: readonly (readonly [RegExp, LaunchOutcome])[] = [
  [/^(feat|feature)\b/, 'feature'],
  [/^(fix|bug|bugfix|hotfix)\b/, 'bug'],
  [/^refactor/, 'refactor'],
  [/^(docs?|document)\b/, 'docs'],
  [/^(migrat)/, 'migration'],
  [/^(perf|performance|optimi[sz]e)\b/, 'performance'],
  [/^(investigat|spike)/, 'investigation']
]

const outcomeOf = (text: string | undefined) =>
  outcomeWords.find(([pattern]) => pattern.test((text ?? '').trim().toLowerCase()))?.[1]

/** Input fields Kitman sets at admission, so neither a caller nor an Input Default gives them. */
export const kitmanSuppliedInputFields: readonly string[] = ['taskCriteria']

const referenced = (schema: JsonObject, defs: JsonValue | undefined, seen: ReadonlySet<string>) => {
  const ref = schema.$ref

  if (RuntimeType.isString(ref) && ref.startsWith('#/$defs/')) {
    const target = RuntimeType.isJsonObject(defs) ? defs[ref.slice('#/$defs/'.length)] : undefined

    return { refs: seen.has(ref) || !RuntimeType.isJsonObject(target) ? [] : [target], seen: new Set([...seen, ref]) }
  }

  return { refs: [], seen }
}

const membersOf = (schema: JsonObject, keyword: 'anyOf' | 'oneOf' | 'allOf') =>
  Array.isArray(schema[keyword]) ? schema[keyword].filter(RuntimeType.isJsonObject) : []

const declaresIn = (
  schema: JsonObject,
  field: string,
  defs: JsonValue | undefined,
  seen: ReadonlySet<string>
): boolean => {
  const { refs, seen: next } = referenced(schema, defs, seen)

  return (
    (RuntimeType.isJsonObject(schema.properties) && schema.properties[field] !== undefined) ||
    [...refs, ...membersOf(schema, 'anyOf'), ...membersOf(schema, 'oneOf'), ...membersOf(schema, 'allOf')].some(
      member => declaresIn(member, field, defs, next)
    )
  )
}

const requiresIn = (
  schema: JsonObject,
  field: string,
  defs: JsonValue | undefined,
  seen: ReadonlySet<string>
): boolean => {
  const { refs, seen: next } = referenced(schema, defs, seen)
  const alternatives = [membersOf(schema, 'anyOf'), membersOf(schema, 'oneOf')].filter(members => members.length > 0)

  return (
    (Array.isArray(schema.required) && schema.required.includes(field)) ||
    [...refs, ...membersOf(schema, 'allOf')].some(member => requiresIn(member, field, defs, next)) ||
    alternatives.some(members => members.every(member => requiresIn(member, field, defs, next)))
  )
}

/** Whether any form a Loop Input JSON Schema accepts declares this top-level field, through `$ref` and unions. */
export const declaresInputField = (schema: JsonObject, field: string) =>
  declaresIn(schema, field, schema.$defs, new Set())

/** Whether every form a Loop Input JSON Schema accepts requires this top-level field. */
export const requiresInputField = (schema: JsonObject, field: string) =>
  requiresIn(schema, field, schema.$defs, new Set())

/** A Loop Input JSON Schema's top-level fields, behind a `$ref` if it has one. */
export const launchInputSchema = (schema: JsonObject) => {
  const ref = schema.$ref
  const defs = schema.$defs

  const resolved =
    RuntimeType.isString(ref) && ref.startsWith('#/$defs/') && RuntimeType.isJsonObject(defs)
      ? defs[ref.slice('#/$defs/'.length)]
      : schema

  const target = RuntimeType.isJsonObject(resolved) ? resolved : {}
  const properties = RuntimeType.isJsonObject(target.properties) ? target.properties : {}

  return {
    properties,
    required: Array.isArray(target.required) ? target.required.filter(RuntimeType.isString) : []
  }
}

const isTextField = (schema: JsonValue | undefined) => RuntimeType.isJsonObject(schema) && schema.type === 'string'

/**
 * What a launch means: the Team, repository, branch, open ChangeRequest, Task and Outcome its context points at,
 * and the Loop Input they fill. The words fill a `words` field, or else the one required text field left other than
 * `taskId` and `changeRequestId`. A launch given a `projectId` is for that Project, so its words make or name no Task.
 * A Loop that requires a ChangeRequest the launch does not point at takes the Task's only open one. A Loop that takes a
 * `mergedChangeRequestId` takes the merged ChangeRequest a `!N` names.
 */
export const inferLaunch = (launch: {
  readonly context: LaunchContext
  /** A Loop that does not write, such as Release, keeps its base branch rather than take the checkout's. */
  readonly loop: { readonly input: JsonObject; readonly outcome?: LaunchOutcome; readonly writes?: boolean }
  readonly candidates: LaunchCandidates
  /** The open ChangeRequests of the Task the launch is for. */
  readonly taskChangeRequests?: readonly LaunchChangeRequest[]
  readonly given?: JsonObject
}): InferredLaunch => {
  const { context, candidates } = launch
  const words = context.words?.trim() || undefined

  const repository = candidates.repositories.find(candidate =>
    context.repoBindingId === undefined
      ? context.remoteUrl !== undefined && repositoryKey(candidate.repositoryUrl) === repositoryKey(context.remoteUrl)
      : candidate.repoBindingId === context.repoBindingId
  )

  const teamId = context.teamId ?? repository?.teamId ?? undefined
  const [, referenced] = [...(words ?? '').matchAll(changeRequestReferences)][0] ?? []

  const inContext = candidates.changeRequests.find(candidate =>
    referenced === undefined
      ? repository !== undefined &&
        candidate.repoBindingId === repository.repoBindingId &&
        context.branch !== undefined &&
        candidate.sourceBranch === context.branch
      : String(candidate.number) === referenced &&
        (repository === undefined || candidate.repoBindingId === repository.repoBindingId)
  )

  const schema = launchInputSchema(launch.loop.input)

  const mergedMatches =
    referenced === undefined || !('mergedChangeRequestId' in schema.properties)
      ? []
      : (candidates.mergedChangeRequests ?? []).filter(
          candidate =>
            String(candidate.number) === referenced &&
            (repository === undefined || candidate.repoBindingId === repository.repoBindingId)
        )

  // `!N` of several repositories names none of them: the Run is told which by its repository.
  const merged = mergedMatches.length === 1 ? mergedMatches[0] : undefined

  // An optional field stays empty: there the Loop opens its own ChangeRequest, or reviews what it was told to.
  // A `!N` that matches nothing is not swapped for another ChangeRequest.
  const ofTask =
    inContext === undefined &&
    referenced === undefined &&
    launch.given?.changeRequestId === undefined &&
    schema.required.includes('changeRequestId')
      ? (launch.taskChangeRequests ?? [])
      : []

  const ofTheTask = ofTask.length === 1 ? ofTask[0] : undefined
  const changeRequest = inContext ?? ofTheTask
  // The Run works in the repository of the Task's ChangeRequest it takes.
  const repoBindingId = ofTheTask?.repoBindingId ?? repository?.repoBindingId ?? merged?.repoBindingId

  const trackerKeys = [
    ...new Set([
      ...(context.plainWords === true ? [] : trackerKeysIn(words)),
      ...trackerKeysIn(context.branch?.toUpperCase())
    ])
  ]

  const [trackerKey] = trackerKeys

  const onlyReference = words !== undefined && words.replace(changeRequestReferences, '').trim() === ''

  const forMission = launch.given?.projectId !== undefined

  const task: LaunchTask | undefined = forMission
    ? undefined
    : trackerKey === undefined
      ? words === undefined || onlyReference
        ? undefined
        : { kind: 'words', words }
      : { kind: 'tracker', key: trackerKey }

  const outcome = launch.loop.outcome ?? outcomeOf(context.branch) ?? outcomeOf(words)

  const inferred = {
    repoBindingId,
    branch: launch.loop.writes === false ? undefined : context.branch,
    changeRequestId: changeRequest?.id,
    mergedChangeRequestId: merged?.id,
    outcome,
    words
  } satisfies { readonly [field: string]: string | undefined }

  const input: { [field: string]: JsonValue } = {}

  for (const [field, value] of Object.entries(inferred))
    if (value !== undefined && field in schema.properties) input[field] = value

  const textField = schema.required.filter(
    field =>
      !(field in input) &&
      field !== 'taskId' &&
      field !== 'changeRequestId' &&
      field !== 'mergedChangeRequestId' &&
      isTextField(schema.properties[field])
  )

  if (words !== undefined && !('words' in schema.properties) && textField.length === 1 && textField[0] !== undefined)
    input[textField[0]] = words

  const filled = { ...input, ...launch.given }

  return {
    ...(teamId === undefined ? undefined : { teamId }),
    ...(repoBindingId === undefined ? undefined : { repoBindingId }),
    ...(context.branch === undefined ? undefined : { branch: context.branch }),
    ...(changeRequest === undefined ? undefined : { changeRequestId: changeRequest.id }),
    ...(ofTask.length > 1 ? { changeRequestChoices: ofTask } : undefined),
    trackerKeys,
    ...(task === undefined ? undefined : { task }),
    ...(outcome === undefined ? undefined : { outcome }),
    input: filled,
    missing: schema.required.filter(
      field =>
        !(field in filled) && !(field === 'taskId' && task !== undefined) && !kitmanSuppliedInputFields.includes(field)
    )
  }
}
