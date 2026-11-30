import type { GlobalSearchItem, Me } from '@kitman/core'
import { isWorkspaceAdmin } from './settings'

export type GlobalSearchKind = 'task' | 'loop' | 'runner' | 'approval' | 'context' | 'docs' | 'settings'

export type GlobalSearchCandidate = {
  readonly id: string
  readonly kind: GlobalSearchKind
  readonly title: string
  readonly subtitle: string
  readonly to: string
  readonly keywords?: readonly string[]
  readonly adminOnly?: boolean
  readonly task?: GlobalSearchItem['task']
}

export type GlobalSearchResult = GlobalSearchCandidate & {
  readonly group: string
}

export type GlobalSearchGroup = {
  readonly label: string
  readonly results: readonly GlobalSearchResult[]
}

const groupLabels = {
  task: 'Tasks',
  loop: 'Loops',
  runner: 'Runners',
  approval: 'Approvals',
  context: 'Context',
  docs: 'Docs',
  settings: 'Settings'
} satisfies Record<GlobalSearchKind, string>

const groupOrder: GlobalSearchKind[] = ['task', 'loop', 'runner', 'approval', 'context', 'settings', 'docs']

export function staticGlobalSearchCandidates(isAdmin: boolean): GlobalSearchCandidate[] {
  const candidates: GlobalSearchCandidate[] = [
    {
      id: 'approvals',
      kind: 'approval',
      title: 'Approvals',
      subtitle: 'Review proposals and loop changes',
      to: '/knowledge?tab=proposals',
      keywords: ['proposal', 'loop change', 'review']
    },
    {
      id: 'context',
      kind: 'context',
      title: 'Context',
      subtitle: 'ContextPacks, Memory, Decisions, Kits, and AgentEnvironment',
      to: '/knowledge',
      keywords: ['memory', 'decision', 'kit', 'agent environment']
    },
    {
      id: 'settings',
      kind: 'settings',
      title: 'Settings',
      subtitle: 'Workspace, team, integrations, runners, and access controls',
      to: '/settings',
      keywords: ['workspace', 'team', 'repo bindings', 'runner defaults']
    },
    {
      id: 'docs',
      kind: 'docs',
      title: 'Docs',
      subtitle: 'Operator and agent guides',
      to: '/knowledge/docs',
      keywords: ['guide', 'operators', 'agents']
    }
  ]

  return candidates.filter(candidate => !candidate.adminOnly || isAdmin)
}

export function buildGlobalSearchGroups(input: {
  readonly candidates: readonly GlobalSearchCandidate[]
  /** Results the API already matched and pages: all of them are kept, so each loaded page adds rows. */
  readonly matched?: readonly GlobalSearchCandidate[]
  readonly query: string
  readonly me?: Me
  readonly limitPerGroup?: number
}) {
  const query = input.query.trim().toLocaleLowerCase()
  const isAdmin = isWorkspaceAdmin(input.me)
  const limit = input.limitPerGroup ?? 6
  const grouped = new Map<GlobalSearchKind, GlobalSearchResult[]>()

  for (const candidate of input.matched ?? []) {
    grouped.set(candidate.kind, [
      ...(grouped.get(candidate.kind) ?? []),
      { ...candidate, group: groupLabels[candidate.kind] }
    ])
  }

  for (const candidate of input.candidates) {
    if (candidate.adminOnly && !isAdmin) continue

    if (query && !candidateMatches(candidate, query)) continue

    const results = grouped.get(candidate.kind) ?? []

    if (results.length >= limit) continue
    results.push({ ...candidate, group: groupLabels[candidate.kind] })
    grouped.set(candidate.kind, results)
  }

  return groupOrder.flatMap(kind => {
    const results = grouped.get(kind) ?? []

    return results.length === 0 ? [] : [{ label: groupLabels[kind], results }]
  })
}

function candidateMatches(candidate: GlobalSearchCandidate, query: string) {
  const haystack = [candidate.title, candidate.subtitle, candidate.kind, ...(candidate.keywords ?? [])]
    .join(' ')
    .toLocaleLowerCase()

  return haystack.includes(query)
}
