import type { RunGraph } from '@kitman/core'

export type GraphLines = 'order' | 'dependencies'

const placesOf = (graph: RunGraph) =>
  new Map(graph.columns.flatMap((nodes, column) => nodes.map((node, row) => [node.id, { node, column, row }] as const)))

export const needsEdges = (graph: RunGraph) => {
  const places = placesOf(graph)

  return graph.needs.flatMap(edge => {
    const from = places.get(edge.from)
    const to = places.get(edge.to)

    return from === undefined || to === undefined
      ? []
      : [
          {
            from: { id: edge.from, column: from.column, row: from.row },
            to: { id: edge.to, column: to.column, row: to.row }
          }
        ]
  })
}

/** "Needs KIT-12 Retry budget, …" per node that needs another: the lines' text equivalent. */
export const needsText = (graph: RunGraph) => {
  const places = placesOf(graph)
  const needed = new Map<string, string[]>()

  for (const edge of graph.needs) {
    const node = places.get(edge.to)?.node

    if (node === undefined) continue
    const task = node.child?.task

    needed.set(edge.from, [
      ...(needed.get(edge.from) ?? []),
      task === undefined ? node.name : `${task.key} ${task.title}`
    ])
  }

  return new Map([...needed].map(([id, names]) => [id, `Needs ${names.join(', ')}`]))
}

/** How the Steps graph draws its lines; undefined when it has no needs edges, so it offers no choice. */
export const graphLines = (graph: RunGraph, requested: string | undefined): GraphLines | undefined => {
  if (needsEdges(graph).length === 0) return undefined

  return requested === 'dependencies' ? 'dependencies' : 'order'
}
