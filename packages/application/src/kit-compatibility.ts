import { hostSteps, lentSteps } from '@kitman-sh/sdk/program'
import { LoopRequirements } from '@kitman/core/kit-declarations'
import { LoopOutline, type OutlineNode } from '@kitman/core/loop-outline'
import type { JsonValue } from '@kitman/core/runtime-type'
import { kits, kitVersions } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

const sdkHostSteps: ReadonlySet<string> = new Set(hostSteps.map(step => step.id))

/** The Steps an outline names that every Kitman serves outside its host Steps, as `ask` and `agent`. */
const builtInSteps: ReadonlySet<string> = new Set(
  [...lentSteps.keys(), 'agent'].filter(step => !sdkHostSteps.has(step))
)

export const ControlPlaneRelease = Context.Reference<{
  readonly version?: string
  readonly hostSteps: ReadonlySet<string>
}>('kitman/application/ControlPlaneRelease', {
  defaultValue: () => ({ hostSteps: sdkHostSteps })
})

const decodeBuiltKit = Schema.decodeUnknownOption(
  Schema.Struct({ carried: Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })) })
)

const decodeLoop = Schema.decodeUnknownOption(
  Schema.Struct({ requires: Schema.optionalKey(LoopRequirements), outline: Schema.optionalKey(LoopOutline) })
)

// A defined Step's own name is not lent; its default body is what its outline holds.
const outlineSteps = (outline: readonly OutlineNode[]): readonly string[] =>
  outline.flatMap(node => {
    switch (node.kind) {
      case 'step':
        return node.defined === true ? outlineSteps(node.outline ?? []) : [node.step]
      case 'branch':
        return [...outlineSteps(node.nodes ?? []), ...node.paths.flatMap(path => outlineSteps(path.nodes))]
      case 'all':
      case 'first':
        return node.paths.flatMap(path => outlineSteps(path.nodes))
      case 'repeat':
      case 'many':
      case 'phase':
        return outlineSteps(node.nodes)
      default:
        return []
    }
  })

const unservedBy = (loops: readonly JsonValue[]) =>
  Effect.map(ControlPlaneRelease, release => {
    const decoded = loops.flatMap(loop => Option.toArray(decodeLoop(loop)))

    // Every host Step the bundle's SDK can call, and any other its outline names, as a bundle built before `requires` does.
    const needed = decoded.flatMap(({ requires, outline }) => [
      ...(requires?.hostSteps ?? []),
      ...outlineSteps(outline ?? []).filter(step => !builtInSteps.has(step))
    ])

    return {
      steps: [...new Set(needed)].filter(step => !release.hostSteps.has(step)),
      kitman: decoded.find(({ requires }) => requires?.kitman !== undefined)?.requires?.kitman,
      running: release.version
    }
  })

type Unserved = Effect.Success<ReturnType<typeof unservedBy>>

const refusal = (subject: string, unserved: Unserved) =>
  Effect.gen(function* () {
    const running =
      unserved.running ??
      Option.getOrUndefined(
        yield* Config.option(Config.NonEmptyString('KITMAN_VERSION')).pipe(Effect.orElseSucceed(() => Option.none()))
      )

    const needed = unserved.kitman === undefined ? 'a newer Kitman' : `Kitman ${unserved.kitman} or newer`
    const self = running === undefined ? 'this Kitman' : `this Kitman (${running})`

    return new ApplicationError(
      'kit_needs_newer_kitman',
      `${subject} needs ${needed}: it calls host Steps ${self} does not serve (${unserved.steps.join(', ')}). Upgrade Kitman, or use a version of the Kit built for this one`
    )
  })

export const requireServedHostSteps = (kit: string, declarations: { readonly loops?: JsonValue }) =>
  Effect.gen(function* () {
    const unserved = yield* unservedBy(Array.isArray(declarations.loops) ? declarations.loops : [])

    if (unserved.steps.length > 0) return yield* yield* refusal(kit, unserved)
  })

export const servesLoop = (manifest: JsonValue) =>
  Effect.map(unservedBy([manifest]), unserved => unserved.steps.length === 0)

const builtKit = (declarations: JsonValue | undefined) =>
  Option.match(decodeBuiltKit(declarations), {
    onNone: () => undefined,
    onSome: ({ carried: [built] }) => (built === undefined ? undefined : `${built.name}@${built.version}`)
  })

/** `loop` names the refused Loop in place of its Kit version, for a caller that may not read that Kit. */
export const requireRunnableLoop = (
  db: Reader,
  manifest: JsonValue,
  versionId: string,
  options: { readonly loop?: string } = {}
) =>
  Effect.gen(function* () {
    const unserved = yield* unservedBy([manifest])

    if (unserved.steps.length === 0) return

    if (options.loop !== undefined) return yield* yield* refusal(`Loop "${options.loop}"`, unserved)

    const [version] = yield* db
      .select({
        name: kits.name,
        number: kitVersions.number,
        npmName: kitVersions.npmName,
        npmVersion: kitVersions.npmVersion,
        declarations: kitVersions.declarationsJson
      })
      .from(kitVersions)
      .leftJoin(kits, eq(kits.id, kitVersions.kitId))
      .where(eq(kitVersions.id, versionId))
      .limit(1)

    const kit =
      version?.npmName != null && version.npmVersion !== null
        ? `${version.npmName}@${version.npmVersion}`
        : version?.name != null
          ? `${version.name} version ${version.number}`
          : `Dev version ${version?.number ?? ''} of ${builtKit(version?.declarations) ?? 'its Kit'}`

    return yield* yield* refusal(kit, unserved)
  })
