import type { AgentFallback } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  agentDetailTabs,
  agentListTabs,
  type AgentDetailTab,
  type AgentListTab,
  type NavigationQuery
} from '~~/shared/types/route-contract'

/** Resolves the Agents list page's `tab` query parameter, defaulting to `agents`. */
export const agentListTab = (query: NavigationQuery): AgentListTab => {
  const asked = query.tab

  return (RuntimeType.isString(asked) ? agentListTabs.find(tab => tab.value === asked)?.value : undefined) ?? 'agents'
}

/** Resolves an Agent detail page's `tab` query parameter, defaulting to `overview`. */
export const agentDetailTab = (query: NavigationQuery): AgentDetailTab => {
  const asked = query.tab

  return (
    (RuntimeType.isString(asked) ? agentDetailTabs.find(tab => tab.value === asked)?.value : undefined) ?? 'overview'
  )
}

/** Formats one Agent fallback entry in the same compact form as the CLI. */
export const formatAgentFallback = (fallback: AgentFallback) =>
  [fallback.harness, fallback.model, fallback.effort].filter(part => part !== undefined).join(' · ')

/** Formats an Agent's resolved fallback chain, or `None` when empty. */
export const formatAgentFallbacks = (fallbacks: readonly AgentFallback[] | undefined) => {
  if (fallbacks === undefined || fallbacks.length === 0) return 'None'

  return fallbacks.map(formatAgentFallback).join(', ')
}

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
