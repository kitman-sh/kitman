import type { LoopRole } from '@kitman/core/kit-declarations'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Schema from 'effect/Schema'
import { ReleaseScope } from '@kitman/core/release-trigger'
import { Severity } from './review'

/** A finding as the review role reads it: its id, and whether its severity blocks. */
export const ReviewRoleFinding = Schema.Struct({ id: Schema.String, severity: Severity })

/**
 * The Input fields the control plane reads from a review-role Run to approve with it, reuse it and cover a fix it read.
 * A Loop that declares `role: 'review'` carries each, with this type or a narrower one.
 */
export const ReviewRoleInput = Schema.Struct({
  /** The ChangeRequest it reviews. */
  changeRequestId: Schema.optional(Schema.String),
  /** The commit it diffed against: the ChangeRequest's target branch as `origin/<branch>`, or a commit on it. */
  base: Schema.optional(Schema.String),
  /** The revision it read. */
  head: Schema.optional(Schema.String),
  /** It read only these files of the change. */
  files: Schema.optional(Schema.Array(Schema.String)),
  /** With `files`, it also read everything since this revision. */
  since: Schema.optional(Schema.String),
  /** It read only what changed since this approved head. */
  approved: Schema.optional(Schema.String),
  /** Checks that fail on the head. */
  failing: Schema.optional(Schema.Array(Schema.String)),
  /** Tests verify never ran on the head. */
  notRun: Schema.optional(Schema.Array(Schema.String)),
  /** It read only the fix since this head, which an earlier review read. */
  reviewed: Schema.optional(Schema.String),
  /** The earlier review's open findings it follows up. */
  earlier: Schema.optional(Schema.Array(ReviewRoleFinding))
})

/** The Output fields the control plane reads from a review-role Run. */
export const ReviewRoleOutput = Schema.Struct({
  findings: Schema.Array(ReviewRoleFinding),
  /** Whether a finding stops the merge. */
  blocking: Schema.Boolean,
  /** Its judgement of the Task's scope; a review that judged none leaves it out. */
  scope: Schema.optional(Schema.Struct({ met: Schema.Boolean })),
  /** Checks that fail on the head. */
  failing: Schema.optional(Schema.Array(Schema.String))
})

/**
 * The Input fields the control plane reads from a release-role Run to deliver a Project with it: Release now sets them,
 * and a Project's delivery reads them back. A Loop that declares `role: 'release'` carries each.
 */
export const ReleaseRoleInput = Schema.Struct({
  /** The Milestone or Project whose completion started it, and the Tasks it ships. */
  releaseScope: Schema.optional(ReleaseScope),
  /** A release an earlier Run published at `revision` and failed after: this Run deploys `tag` and publishes nothing. */
  continues: Schema.optional(
    Schema.Struct({
      runId: Schema.String,
      tag: Schema.String,
      revision: Schema.String,
      previousTag: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String)
    })
  ),
  /** Whether it cuts a release candidate; `false` cuts the Project's version, whatever its scope. */
  candidate: Schema.optional(Schema.Boolean)
})

/**
 * How a release-role Run ended. A Project's delivery counts `deployed`, `published`, `already_released` and
 * `nothing_to_release` as released and every other status as failed; a Loop may narrow the list.
 */
export const ReleaseRoleStatus = Schema.Literals([
  /** With `stopAfter: notes`: gated, cut and drafted, and nothing asked, landed or tagged. */
  'drafted',
  'gate_failed',
  /** No Runner started the services the gate's checks need, such as PostgreSQL, so they proved nothing about the code. */
  'services_not_started',
  /** A Runner the deploy may run on cannot give it the SSH agent it needs, so nothing was tagged. */
  'deploy_not_ready',
  /** With `land`, the Land Loop ended without merging. */
  'not_mergeable',
  'rejected',
  'deployed',
  /** A release candidate the deploy script published and did not deploy. */
  'published',
  /**
   * A tag made outside this Run, as by hand, already holds the revision: it recorded that tag as the Release, and
   * published and deployed nothing.
   */
  'already_released',
  'rolled_back',
  'deploy_failed',
  /** The deploy failed after production changed, and so did the rollback: production may be broken. */
  'rollback_failed',
  /** Production runs the tag, but the deploy script's export of it afterwards failed. */
  'export_failed',
  'timed_out',
  /** The Deploy Loop's guard found the target runs ChangeRequests the tag lacks, and nobody chose to deploy over them. */
  'not_deployed',
  /**
   * Its trigger is a Milestone or Project being done, and this Run was not started by one nor told to release now; or
   * it is `manual`, and a ready ChangeRequest started it.
   */
  'not_due',
  /**
   * Nothing has merged since the previous version, or a later version is tagged where it holds the revision, as when
   * another Release tagged it or a descendant first; never when a Milestone or Project started it.
   */
  'nothing_to_release',
  /** The bump's version is tagged where the revision does not reach it, as a patch cut from another branch. */
  'version_taken'
])

/** The Output fields the control plane reads from a release-role Run. */
export const ReleaseRoleOutput = Schema.Struct({ status: ReleaseRoleStatus })

/** Each role's Input and Output, by the fields the control plane reads. */
export const roleSchemas = {
  review: { input: ReviewRoleInput, output: ReviewRoleOutput },
  release: { input: ReleaseRoleInput, output: ReleaseRoleOutput }
} satisfies {
  readonly [role in LoopRole]: { readonly input: Schema.Top; readonly output: Schema.Top }
}

type Document = { readonly schema: JsonObject; readonly defs: JsonObject }

const documentOf = (schema: JsonObject): Document => ({
  schema,
  defs: RuntimeType.isJsonObject(schema.$defs) ? schema.$defs : {}
})

/** A pointer's tokens below `$defs`: the URI fragment percent-decoded, split on /, then each token's ~1 and ~0 unescaped. */
const pointerTokens = (escaped: string) => {
  const decoded = (() => {
    try {
      return decodeURIComponent(escaped)
    } catch {
      return escaped
    }
  })()

  return decoded.split('/').map(token => token.replaceAll('~1', '/').replaceAll('~0', '~'))
}

const pointed = (defs: JsonObject, tokens: readonly string[]): JsonValue | undefined =>
  tokens.reduce<JsonValue | undefined>((node, token) => {
    if (Array.isArray(node)) return /^(0|[1-9]\d*)$/.test(token) ? node[Number(token)] : undefined

    return RuntimeType.isJsonObject(node) && Object.hasOwn(node, token) ? node[token] : undefined
  }, defs)

const resolved = (value: JsonValue | undefined, defs: JsonObject, seen = new Set<string>()): JsonObject => {
  if (!RuntimeType.isJsonObject(value)) return {}
  const ref = value.$ref

  if (!RuntimeType.isString(ref) || !ref.startsWith('#/$defs/') || seen.has(ref)) return value
  seen.add(ref)

  return resolved(pointed(defs, pointerTokens(ref.slice('#/$defs/'.length))), defs, seen)
}

/** The property names of each object a schema admits, following `$ref` and splitting a union into its members. */
export const declaredVariants = (schema: JsonObject): readonly (readonly string[])[] => {
  const { defs } = documentOf(schema)

  const variantsOf = (value: JsonValue | undefined, seen: ReadonlySet<JsonObject>): readonly (readonly string[])[] => {
    const member = resolved(value, defs)

    if (seen.has(member)) return []
    const within = new Set(seen).add(member)
    const own = RuntimeType.isJsonObject(member.properties) ? Object.keys(member.properties) : []
    const members = [member.anyOf, member.oneOf].flatMap(union => (Array.isArray(union) ? union : []))

    if (members.length === 0) return [own]

    return members.flatMap(union => variantsOf(union, within).map(names => [...own, ...names]))
  }

  return variantsOf(schema, new Set())
}

const alternatives = (schema: JsonObject) => (Array.isArray(schema.anyOf) ? schema.anyOf : undefined)

const stringsOf = (value: JsonValue | undefined) => (Array.isArray(value) ? value.filter(RuntimeType.isString) : [])

/**
 * Why a value the Loop's schema admits may not be one the role's schema reads, at `path`; undefined when each is. The
 * role's every property must be declared, and each it requires required.
 */
const misfit = (
  loop: Document,
  role: Document,
  at: JsonValue | undefined,
  of: JsonValue | undefined,
  path: string
): string | undefined => {
  const mine = resolved(at, loop.defs)
  const theirs = resolved(of, role.defs)
  const mineAnyOf = alternatives(mine)

  if (mineAnyOf !== undefined)
    return mineAnyOf.map(option => misfit(loop, role, option, theirs, path)).find(problem => problem !== undefined)

  const theirsAnyOf = alternatives(theirs)

  if (theirsAnyOf !== undefined)
    return theirsAnyOf.some(option => misfit(loop, role, mine, option, path) === undefined)
      ? undefined
      : `${path} has another type`

  const type = theirs.type

  if (type === undefined) return undefined

  if (!(mine.type === type || (type === 'number' && mine.type === 'integer'))) return `${path} has another type`

  if (theirs.enum !== undefined) {
    const allowed = Array.isArray(theirs.enum) ? theirs.enum : []

    if (!Array.isArray(mine.enum) || !mine.enum.every(value => allowed.includes(value)))
      return `${path} takes values the role does not`
  }

  if (type === 'array') return misfit(loop, role, mine.items, theirs.items, `${path}[]`)

  if (type !== 'object') return undefined
  const properties = RuntimeType.isJsonObject(mine.properties) ? mine.properties : {}
  const required = stringsOf(mine.required)
  const needed = stringsOf(theirs.required)

  for (const [name, field] of Object.entries(RuntimeType.isJsonObject(theirs.properties) ? theirs.properties : {})) {
    const named = path === '' ? name : `${path}.${name}`

    if (properties[name] === undefined) return `${named} is missing`

    if (needed.includes(name) && !required.includes(name)) return `${named} is optional, and the role needs it always`
    const problem = misfit(loop, role, properties[name], field, named)

    if (problem !== undefined) return problem
  }

  return undefined
}

/** Why the Loop's JSON Schema does not carry the role's fields, or undefined when it does. */
export const roleMisfit = (loop: JsonObject, role: JsonObject) =>
  misfit(documentOf(loop), documentOf(role), loop, role, '')
