import type { SimilarItem, SimilarKind, SimilarOwner, SimilarResult } from '@kitman/core'

export const RelatedWorkGroupLabel = 'Related work'

export const RelatedWorkLexicalNotice = 'Found by words only'

export const similarPaletteKinds = ['task', 'memory', 'decision'] as const satisfies readonly SimilarKind[]

export const similarKindLabels = {
  task: 'Task',
  memory: 'Memory',
  decision: 'Decision',
  run_output: 'Run output',
  review_finding: 'Review finding',
  kitman_feedback: 'Feedback',
  doc: 'Docs'
} satisfies Record<SimilarKind, string>

export const similarKindIcons = {
  task: 'i-lucide-circle-dot',
  memory: 'i-lucide-brain',
  decision: 'i-lucide-book-open',
  run_output: 'i-lucide-terminal',
  review_finding: 'i-lucide-message-square-warning',
  kitman_feedback: 'i-lucide-message-square',
  doc: 'i-lucide-file-text'
} satisfies Record<SimilarKind, string>

// Mirrors `TaskKeyPattern` in packages/core/src/task-key.ts (case-insensitive for palette input).
const TaskKeyPattern = /^[A-Z][A-Z0-9]{1,11}-[1-9][0-9]*$/i

export function normalizeSimilarQuery(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

export function hasSearchWords(value: string): boolean {
  const trimmed = value.trim()

  if (TaskKeyPattern.test(trimmed)) return false

  return /[\p{L}\p{N}]/u.test(trimmed)
}

/** Extracts and URI-decodes the id after `prefix` in a route hash, returning undefined on mismatch or malformed encoding. */
export function decodeHashId(hash: string, prefix: string): string | undefined {
  if (!hash.startsWith(prefix)) return undefined

  try {
    return decodeURIComponent(hash.slice(prefix.length))
  } catch {
    return undefined
  }
}

/** Allows only relative in-app paths (rejects absolute URLs and protocol-relative `//` or `/\` links). */
export function isSafeInternalLink(link: string): boolean {
  return link.startsWith('/') && !link.startsWith('//') && !link.startsWith('/\\')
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
