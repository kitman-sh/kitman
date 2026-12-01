const wordsOf = (id: string) => {
  const words = id.split(/[-_\s/@.]+/).filter(word => word.length > 0)

  return words.length > 0 ? words : [id]
}

/** The first `length` letters of a one-word id, else the first word's initial and the second word's first `length - 1` letters. */
const markOf = (id: string, length: number) => {
  const [first = '', second] = wordsOf(id)
  const letters = second === undefined ? first.slice(0, length) : (first[0] ?? '') + second.slice(0, length - 1)

  return letters.toUpperCase()
}

/** A short mark for each Agent id: two letters, lengthened while another id shares them. */
export const agentMarks = (ids: readonly string[]): ReadonlyMap<string, string> => {
  const longest = Math.max(2, ...ids.map(id => id.length))
  const marks = new Map<string, string>()

  const assign = (group: readonly string[], length: number) => {
    for (const [mark, sharing] of Map.groupBy(group, id => markOf(id, length))) {
      if (sharing.length === 1) marks.set(sharing[0] ?? mark, mark)
      else if (length >= longest) sharing.forEach((id, index) => marks.set(id, markOf(id, 2) + String(index + 1)))
      else assign(sharing, length + 1)
    }
  }

  assign([...new Set(ids)], 2)

  return marks
}

/** The Loops with a role that uses the Agent, each with those roles. */
export const loopsUsingAgent = <Loop extends { readonly agents?: Readonly<Record<string, string>> }>(
  loops: readonly Loop[],
  agentId: string
) =>
  loops.flatMap(loop => {
    const roles = Object.entries(loop.agents ?? {}).flatMap(([role, agent]) => (agent === agentId ? [role] : []))

    return roles.length > 0 ? [{ loop, roles }] : []
  })

type AgentSource = { readonly layer: string; readonly kit: string }

/** The layer and Kit every Agent resolves from, or undefined when they differ. */
export const sharedAgentSource = (items: readonly AgentSource[]): AgentSource | undefined => {
  const [first] = items

  if (first === undefined) return undefined

  return items.every(item => item.layer === first.layer && item.kit === first.kit)
    ? { layer: first.layer, kit: first.kit }
    : undefined
}
