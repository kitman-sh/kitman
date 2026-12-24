import type { LoopOutline, OutlineNode } from '@kitman/core/loop-outline'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { freeTextComparisons } from './free-text'
import { loadGraph, type ModuleGraph } from './graph'
import { readKitOutlines, readLoopOutlines } from './read'

export { freeTextComparisons, type FreeTextComparison } from './free-text'

export { graphOf, loadGraph, type ModuleGraph } from './graph'

export { readKitOutlines, readLoopOutlines, type KitOutlines } from './read'

export { sdkSteps } from './sdk-steps.generated'

export class AgentUndeclared extends Schema.TaggedError<AgentUndeclared>()('AgentUndeclared', {
  loop: Schema.String,
  agent: Schema.String,
  at: Schema.String
}) {
  override get message() {
    return `Loop "${this.loop}" runs an agent Step as "${this.agent}" at ${this.at}, which its agents do not declare; add "${this.agent}" to the Loop's agents or call an agent it declares`
  }
}

export class OutlineUnread extends Schema.TaggedError<OutlineUnread>()('OutlineUnread', { reason: Schema.String }) {
  override get message() {
    return `The Kit's Loops do not read for their outlines: ${this.reason}`
  }
}

const readGraph = <A>(root: string, read: (graph: ModuleGraph) => A) =>
  loadGraph(root).pipe(
    Effect.map(read),
    Effect.mapError(error => new OutlineUnread({ reason: error.message }))
  )

export class FreeTextCompared extends Schema.TaggedError<FreeTextCompared>()('FreeTextCompared', {
  at: Schema.String,
  comparison: Schema.String
}) {
  override get message() {
    return `${this.at} branches on a free-text answer, in \`${this.comparison}\`. A Loop never branches on words: give the Question options, or declare the schema of its answer with \`answer\`, and Kitman checks the answer when it is given`
  }
}

/** Each Kit's Loops' outlines, as `readKitsOutlines` reads them, and where their code branches on free text. */
export const readKitsSource = (root: string) =>
  readGraph(root, graph => ({ outlines: readKitOutlines(graph), freeText: freeTextComparisons(graph) }))

/** Each Loop's outline by id, read from the source of the Kit in `root` and the Kits it imports; no Loop code runs. */
export const readOutlines = (root: string) => readGraph(root, readLoopOutlines)

/** Each Kit's Loops' outlines, read as `readOutlines` reads them, in priority order. */
export const readKitsOutlines = (root: string) => readGraph(root, readKitOutlines)

/** Every Step of an outline, those inside defined Steps included, and not those of Loops it calls. */
export const outlineSteps = (outline: LoopOutline): Extract<OutlineNode, { kind: 'step' }>[] =>
  outline.flatMap(node => {
    switch (node.kind) {
      case 'step':
        return [node, ...outlineSteps(node.outline ?? [])]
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

/** The first agent Step whose literal agent the Loop's `agents` does not declare. */
export const undeclaredAgent = (loop: string, outline: LoopOutline, agents: { readonly [role: string]: string }) => {
  const step = outlineSteps(outline).find(found => found.agent !== undefined && !Object.hasOwn(agents, found.agent))

  return step?.agent === undefined ? undefined : new AgentUndeclared({ loop, agent: step.agent, at: step.at })
}
