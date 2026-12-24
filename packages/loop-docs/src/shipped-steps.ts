import * as BunServices from '@effect/platform-bun/BunServices'
import { readOutlines } from '@kitman-sh/sdk/build'
import * as sdk from '@kitman-sh/sdk/loop'
import type { StepDeclaration } from '@kitman-sh/sdk/loop'
import { definedSteps, stepManifests } from '@kitman-sh/sdk/loop/internal'
import { loops, steps as kitSteps } from '@kitman-sh/software-engineering'
import type { StepManifest } from '@kitman/core/kit-declarations'
import type { LoopOutline } from '@kitman/core/loop-outline'
import * as Effect from 'effect/Effect'
import path from 'node:path'

export const repositoryRoot = path.resolve(import.meta.dirname, '../../..')

/** Where the generated page and the CLI's list of each shipped Loop's Steps live, from the repository's root. */
export const generated = { page: 'docs/loops/steps.md', fork: 'apps/cli/src/shipped-steps.generated.json' } as const

const kitRoot = path.join(repositoryRoot, 'kits/software-engineering')

/** Where the shipped Steps are defined; a Step of another module, such as a test's, is left out. */
const shippedModules = ['packages/sdk/src/loop/', 'kits/software-engineering/src/']

export type ShippedStep = {
  readonly name: string
  /** The package that exports it. */
  readonly from: '@kitman-sh/sdk/loop' | '@kitman-sh/software-engineering'
  /** How that module exports it; a Step only another shipped Step calls is not exported. */
  readonly exported: string | undefined
  /** Where it is defined, from the repository's root. */
  readonly module: string
  readonly payload: StepManifest['payload']
  readonly success: StepManifest['success']
  readonly error: StepManifest['error']
  /** The shipped Loops whose outline calls it, by id. */
  readonly loops: readonly string[]
}

type From = ShippedStep['from']

/** A defined Step as an outline names it: the SDK's when its own outline is read from the SDK's source. */
const stepKey = (from: From, name: string) => `${from}:${name}`

const outlineFrom = (outline: LoopOutline | undefined): From =>
  outline?.[0]?.at.startsWith('@kitman-sh/sdk/') === true ? '@kitman-sh/sdk/loop' : '@kitman-sh/software-engineering'

/** The defined Steps an outline calls, inside other defined Steps too, in outline order. */
const definedStepsOf = (outline: LoopOutline): string[] =>
  outline.flatMap(node => {
    switch (node.kind) {
      case 'step':
        return [
          ...(node.defined === true ? [stepKey(outlineFrom(node.outline), node.step)] : []),
          ...definedStepsOf(node.outline ?? [])
        ]
      case 'branch':
        return [...definedStepsOf(node.nodes ?? []), ...node.paths.flatMap(way => definedStepsOf(way.nodes))]
      case 'all':
      case 'first':
        return node.paths.flatMap(way => definedStepsOf(way.nodes))
      case 'repeat':
      case 'many':
      case 'phase':
        return definedStepsOf(node.nodes)
      default:
        return []
    }
  })

/** Whether `exports` exports `declaration` under its own name. */
const exportsAsNamed = (exports: typeof sdk | typeof kitSteps, declaration: StepDeclaration | undefined) =>
  declaration !== undefined &&
  Object.entries(exports).some(([name, value]) => name === declaration.name && value === declaration)

/**
 * Every Step the SDK and the software-engineering Kit define, as the manifest declares them, with the Loops that call
 * each, and each Loop's Steps.
 */
export const shippedSteps = Effect.gen(function* () {
  const declared = definedSteps().filter(declaration =>
    shippedModules.some(module => declaration.definedAt?.startsWith(path.join(repositoryRoot, module)) === true)
  )

  const manifests = yield* stepManifests(declared)
  const outlines = yield* readOutlines(kitRoot)
  const loopSteps = new Map([...outlines].map(([loop, outline]) => [loop, new Set(definedStepsOf(outline))]))

  const steps = manifests.map((manifest, index): ShippedStep => {
    const declaration = declared[index]
    const module = path.relative(repositoryRoot, (manifest.definedAt ?? '').replace(/:\d+:\d+$/u, ''))
    const from: From = module.startsWith('kits/') ? '@kitman-sh/software-engineering' : '@kitman-sh/sdk/loop'

    const exported =
      from === '@kitman-sh/sdk/loop'
        ? exportsAsNamed(sdk, declaration)
          ? manifest.name
          : undefined
        : exportsAsNamed(kitSteps, declaration)
          ? `steps.${manifest.name}`
          : undefined

    return {
      name: manifest.name,
      from,
      exported,
      module,
      payload: manifest.payload,
      success: manifest.success,
      error: manifest.error,
      loops: Object.keys(loops).filter(loop => loopSteps.get(loop)?.has(stepKey(from, manifest.name)) === true)
    }
  })

  const byKey = new Map(steps.map(found => [stepKey(found.from, found.name), found]))

  /** Each shipped Loop's Steps, in outline order. */
  const byLoop = Object.fromEntries(
    Object.keys(loops).map(loop => [
      loop,
      [...(loopSteps.get(loop) ?? [])].flatMap(key => {
        const found = byKey.get(key)

        return found === undefined ? [] : [found]
      })
    ])
  )

  return { steps, byLoop }
}).pipe(Effect.provide(BunServices.layer))
