import type { SimilarItem, SimilarKind, SimilarOwner, SimilarResult } from '@kitman/core'

export const RelatedWorkGroupLabel = 'Related work'

export const RelatedWorkLexicalNotice = 'Found by words only'

export const similarPaletteKinds = ['task', 'memory', 'decision'] as const satisfies readonly SimilarKind[]

export const similarKindLabels = {
  task: 'Task',
  memory: 'Memory',
  decision: 'Decision',
  run_output: 'Run output',
  review_finding: 'Review finding'
} satisfies Record<SimilarKind, string>

export const similarKindIcons = {
  task: 'i-lucide-circle-dot',
  memory: 'i-lucide-brain',
  decision: 'i-lucide-book-open',
  run_output: 'i-lucide-terminal',
  review_finding: 'i-lucide-message-square-warning'
} satisfies Record<SimilarKind, string>

export function normalizeSimilarQuery(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

export function hasSearchWords(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value)
}

export function similarOwnerLabel(
  owner: SimilarOwner,
  teams: readonly { readonly id?: string; readonly name: string }[]
): string {
  if (owner.kind === 'workspace') return 'Workspace'

  return teams.find(team => team.id === owner.teamId)?.name ?? 'Team'
}

export function mergeSimilarPages(pages: readonly SimilarResult[]): SimilarResult | undefined {
  const latest = pages.at(-1)

  if (latest === undefined) return undefined

  const items = new Map<string, SimilarItem>()

  for (const page of pages) for (const item of page.items) items.set(`${item.kind}:${item.id}`, item)

  return { ...latest, items: [...items.values()] }
}

/** Drops Tasks that already appear in the palette's navigation results. */
export function dedupeRelatedItems(
  items: readonly SimilarItem[],
  navTaskIds: ReadonlySet<string>,
  navTos: ReadonlySet<string>
): readonly SimilarItem[] {
  return items.filter(item => item.kind !== 'task' || (!navTaskIds.has(item.id) && !navTos.has(item.link)))
}
