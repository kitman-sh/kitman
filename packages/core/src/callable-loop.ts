import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type CallableLoop, LoopCapabilities, type LoopEnd } from './kit-declarations'
import { loopInputFields } from './loop-input-fields'
import { anyFailure, endsFailing, LoopOutline, type OutlineEnd, type OutlineNode } from './loop-outline'
import type { JsonObject, JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'

const tagsOf = (failure: string) => failure.split(' | ')

/** What of a failing end goes past a failure handler with these labels; none when it catches it all. */
const pastHandler = (labels: readonly string[], end: LoopEnd): LoopEnd | undefined => {
  if (labels.includes(anyFailure)) return undefined

  if (end.failure === undefined) return end
  const rest = tagsOf(end.failure).filter(tag => !labels.flatMap(tagsOf).includes(tag))

  return rest.length === 0 ? undefined : { ...end, failure: rest.join(' | ') }
}

const endOf = ({ statuses, failure, fails, runtime }: OutlineEnd): LoopEnd => ({
  ...(statuses === undefined ? undefined : { statuses }),
  ...(failure === undefined ? undefined : { failure }),
  ...(fails === true ? { fails } : undefined),
  ...(runtime === true ? { runtime } : undefined)
})

const isFailing = (end: LoopEnd) => end.failure !== undefined || end.fails === true

/** `inStep`: the nodes are a defined Step's own, whose returns go on after it rather than end the Run. */
const endsIn = (nodes: readonly OutlineNode[], inStep: boolean): readonly LoopEnd[] =>
  nodes.flatMap((node): readonly LoopEnd[] => {
    switch (node.kind) {
      case 'end':
        return node.caught === true || (inStep && !endsFailing(node)) ? [] : [endOf(node)]
      case 'branch': {
        const tried = endsIn(node.nodes ?? [], inStep)
        const labels = node.on === 'failure' ? node.paths.map(path => path.label) : undefined

        return [
          ...(labels === undefined
            ? tried
            : tried.flatMap(end => (isFailing(end) ? (pastHandler(labels, end) ?? []) : [end]))),
          ...node.paths.flatMap(path => endsIn(path.nodes, inStep))
        ]
      }

      case 'all':
      case 'first':
        return node.paths.flatMap(path => endsIn(path.nodes, inStep))
      case 'repeat':
      case 'many':
      case 'phase':
        return endsIn(node.nodes, inStep)
      case 'step':
        return endsIn(node.outline ?? [], true)
      default:
        return []
    }
  })

/** Each way a Loop's outline says its Run can end, once each, in the order the outline holds them. */
export const loopEnds = (outline: LoopOutline): readonly LoopEnd[] => {
  const seen = new Map<string, LoopEnd>()

  for (const end of endsIn(outline, false)) {
    const key = JSON.stringify(end)

    if (!seen.has(key)) seen.set(key, end)
  }

  return [...seen.values()]
}

const objectOr = (value: JsonValue | undefined): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

const isCapability = (value: string): value is (typeof LoopCapabilities)[number] =>
  LoopCapabilities.some(capability => capability === value)

/** Every capability a manifest says its Run is granted, those this release no longer knows included. */
export const manifestCapabilities = (manifest: JsonObject): readonly string[] =>
  Array.isArray(manifest.capabilities) ? manifest.capabilities.filter(RuntimeType.isString) : []

/** A Loop's catalog entry, read from the manifest its id resolves to. */
export const callableLoopOf = (id: string, manifest: JsonObject): CallableLoop => {
  const inputSchema = objectOr(manifest.input)
  const outline = Option.getOrUndefined(Schema.decodeUnknownOption(LoopOutline)(manifest.outline))

  return {
    id,
    title: RuntimeType.isString(manifest.title) ? manifest.title : id,
    ...(RuntimeType.isString(manifest.version) ? { version: manifest.version } : undefined),
    input: loopInputFields(inputSchema),
    inputSchema,
    output: objectOr(manifest.output),
    ...(outline === undefined ? undefined : { ends: loopEnds(outline) }),
    capabilities: manifestCapabilities(manifest).filter(isCapability)
  }
}
